import { sanitizeInlineText } from '../orchestrator/untrustedText';
import type { AccountSnapshot } from './account';
import type { ConversationRef } from './conversation';

/**
 * 会話ごとの実行先とアカウントの表示（Issue #2403）。
 *
 * 認証中のアカウントの表示名は、CLIが答えたメールアドレスなどの識別子だけを使う。取れないものは
 * 推測せず「未確認」にする（Antigravityのように識別子を出さないCLIも）。トークンなどの生の認証情報は
 * 型に持たせない。
 *
 * 取り違えを防ぐ仕組み:
 * - 照合結果は provider＋実行環境 ごとに持つ。表示名は「その実行環境でCLIが今ログインしているアカウント」。
 *   会話の`accountRef`は不透明な参照（Claudeは会話ごとのUUID、Codexは固定値）で、別々の認証情報には
 *   結び付いていないため、キーに使わない。別の実行環境の会話へ表示名を使い回さない
 *   （アカウントを読んだ実行環境と会話の実行環境が違えば未確認）
 * - 認証の更新（`invalidate`）で世代が進み、更新前に始めた読み取りの応答（古い世代の`record`）は捨てる
 *
 * vscodeに依らない。
 */

export interface ConversationIdentity {
  /** 確認できた表示名。無ければ`undefined`（「未確認」と表示する）。 */
  displayName: string | undefined;
  /** 実行環境と作業場所の表示（`ローカル`・`WSL`など）。 */
  rootLabel: string;
  /** 表示名を確認できたか。`displayName`が有るときだけ真（webviewが「未確認」の分岐に使える）。 */
  verified: boolean;
  /** 表示名を確認した時刻（ms）。未確認なら`undefined`。 */
  verifiedAt: number | undefined;
}

const DISPLAY_NAME_MAX = 80;
const ROOT_LABEL_MAX = 40;

const ROOT_LABELS: Readonly<Record<string, string>> = {
  local: 'ローカル',
  wsl: 'WSL',
  'ssh-remote': 'SSH',
  'dev-container': 'Dev Container',
  'attached-container': 'コンテナ',
  codespaces: 'Codespaces',
  tunnel: 'トンネル',
};

/** 実行環境IDの表示。未知の値は1行化して短くする。 */
export function rootLabelFor(environmentId: string): string {
  return ROOT_LABELS[environmentId] ?? sanitizeInlineText(environmentId, ROOT_LABEL_MAX);
}

/** `begin`が返す、読み取りの世代と連番。 */
export interface ReadToken {
  generation: number;
  seq: number;
}

interface Slot {
  generation: number;
  /** 発行した読み取りの連番と、記録に使った最新の連番。古い連番の応答は捨てる。 */
  issuedSeq: number;
  appliedSeq: number;
  /** 世代が合う、取れた表示名。 */
  displayName: string | undefined;
  verifiedAt: number | undefined;
}

function slotKey(provider: string, environmentId: string): string {
  return `${provider}\u0000${environmentId}`;
}

export class IdentityResolver {
  private readonly slots = new Map<string, Slot>();

  private slot(provider: string, environmentId: string): Slot {
    const key = slotKey(provider, environmentId);
    let slot = this.slots.get(key);
    if (slot === undefined) {
      slot = {
        generation: 0,
        issuedSeq: 0,
        appliedSeq: 0,
        displayName: undefined,
        verifiedAt: undefined,
      };
      this.slots.set(key, slot);
    }
    return slot;
  }

  /** 読み取りを始める前に呼び、返したトークンを`record`へ渡す。 */
  begin(provider: string, environmentId: string): ReadToken {
    const slot = this.slot(provider, environmentId);
    slot.issuedSeq += 1;
    return { generation: slot.generation, seq: slot.issuedSeq };
  }

  /** 認証が更新された（ログイン・ログアウト・アカウント切替）。以前の結果と読み取り中の応答を無効にする。 */
  invalidate(provider: string, environmentId: string): void {
    const slot = this.slot(provider, environmentId);
    slot.generation += 1;
    slot.displayName = undefined;
    slot.verifiedAt = undefined;
  }

  /**
   * 読み取りの結果を記録する。世代が進んでいる（読み取り中に認証が更新された）か、より新しい読み取りの結果を
   * 記録済みなら、捨てて`false`を返す。
   * 表示名は、ログイン済みで識別子が取れたときだけ入る。
   */
  record(
    provider: string,
    environmentId: string,
    token: ReadToken,
    snapshot: AccountSnapshot,
    now: number,
  ): boolean {
    const slot = this.slot(provider, environmentId);
    if (slot.generation !== token.generation || token.seq < slot.appliedSeq) return false;
    slot.appliedSeq = token.seq;
    const identity =
      snapshot.ok && snapshot.account.loggedIn ? snapshot.account.identity : undefined;
    const name =
      identity === undefined ? '' : sanitizeInlineText(identity, DISPLAY_NAME_MAX).trim();
    const displayName = name === '' ? undefined : name;
    slot.displayName = displayName;
    slot.verifiedAt = displayName === undefined ? undefined : now;
    return true;
  }

  /**
   * アカウントを読んで記録する。表示名が変わったときだけ`onChange`を呼ぶ。読み取りが失敗したら
   * 未確認へ戻して（確認済みのまま残さない）例外をそのまま投げる。`onChange`の失敗は読み取りに影響させない。
   */
  async track(
    provider: string,
    environmentId: string,
    read: () => Promise<AccountSnapshot>,
    now: () => number,
    onChange: () => void,
  ): Promise<AccountSnapshot> {
    const token = this.begin(provider, environmentId);
    const before = this.displayNameOf(provider, environmentId);
    const notify = (): void => {
      if (this.displayNameOf(provider, environmentId) === before) return;
      try {
        onChange();
      } catch {
        // 表示の更新に失敗しても、アカウントの読み取り結果は返す
      }
    };
    let snapshot: AccountSnapshot;
    try {
      snapshot = await read();
    } catch (error) {
      if (this.record(provider, environmentId, token, { ok: false, reason: '取得に失敗' }, now())) {
        notify();
      }
      throw error;
    }
    if (this.record(provider, environmentId, token, snapshot, now())) notify();
    return snapshot;
  }

  /**
   * ログイン・ログアウトなどの認証を変える操作を挟む。操作の前後で世代を進める（操作中に始めた
   * 読み取りの応答が旧アカウントを書き戻さない）。成功しても失敗しても、終わったら`onChange`で表示を直す。
   */
  async around<T>(
    provider: string,
    environmentId: string,
    action: () => Promise<T>,
    onChange: () => void,
  ): Promise<T> {
    this.invalidate(provider, environmentId);
    try {
      return await action();
    } finally {
      this.invalidate(provider, environmentId);
      try {
        onChange();
      } catch {
        // 表示の更新に失敗しても、操作の結果は返す
      }
    }
  }

  private displayNameOf(provider: string, environmentId: string): string | undefined {
    return this.slots.get(slotKey(provider, environmentId))?.displayName;
  }

  /** 会話の実行先とアカウントの表示を引く。確認できなければ未確認。 */
  resolveIdentity(ref: Pick<ConversationRef, 'provider' | 'environmentId'>): ConversationIdentity {
    const slot = this.slots.get(slotKey(ref.provider, ref.environmentId));
    const rootLabel = rootLabelFor(ref.environmentId);
    return slot?.displayName === undefined
      ? { displayName: undefined, rootLabel, verified: false, verifiedAt: undefined }
      : { displayName: slot.displayName, rootLabel, verified: true, verifiedAt: slot.verifiedAt };
  }
}
