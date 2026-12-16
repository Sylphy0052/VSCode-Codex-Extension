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
 * - 照合結果は provider＋実行環境＋アカウント参照 ごとに持つ。別の実行環境の会話へ表示名を使い回さない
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

interface Slot {
  generation: number;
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
      slot = { generation: 0, displayName: undefined, verifiedAt: undefined };
      this.slots.set(key, slot);
    }
    return slot;
  }

  /** 読み取りを始める前に呼び、返した世代を`record`へ渡す。 */
  begin(provider: string, environmentId: string): number {
    return this.slot(provider, environmentId).generation;
  }

  /** 認証が更新された（ログイン・ログアウト・アカウント切替）。以前の結果と読み取り中の応答を無効にする。 */
  invalidate(provider: string, environmentId: string): void {
    const slot = this.slot(provider, environmentId);
    slot.generation += 1;
    slot.displayName = undefined;
    slot.verifiedAt = undefined;
  }

  /**
   * 読み取りの結果を記録する。世代が進んでいれば（読み取り中に認証が更新された）捨てて`false`を返す。
   * 表示名は、ログイン済みで識別子が取れたときだけ入る。
   */
  record(
    provider: string,
    environmentId: string,
    generation: number,
    snapshot: AccountSnapshot,
    now: number,
  ): boolean {
    const slot = this.slot(provider, environmentId);
    if (slot.generation !== generation) return false;
    const identity =
      snapshot.ok && snapshot.account.loggedIn ? snapshot.account.identity : undefined;
    const name =
      identity === undefined ? '' : sanitizeInlineText(identity, DISPLAY_NAME_MAX).trim();
    slot.displayName = name === '' ? undefined : name;
    slot.verifiedAt = name === '' ? undefined : now;
    return true;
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
