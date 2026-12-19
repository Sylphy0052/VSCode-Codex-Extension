import type { LocalInferenceResolver } from '../claude/streamSession';
import type { LocalInferenceEndpoint } from './endpoint';
import { managedSettingsRefusal } from './managedSettings';
import {
  prepareLocalLaunch,
  type LocalInferenceChoice,
  type LocalLaunch,
  type LocalLaunchResult,
} from './launch';
import type { LocalInferenceSelection, LocalInferenceSessionStore } from './sessionStore';
import type { TranscriptModels } from './transcriptModel';

/** 既存の会話（再開・復元・分岐）の推論先を照合した結果。 */
export type PreparedConversation =
  /** `launch`があればローカル、無ければクラウドの会話として起動してよい。 */
  | { ok: true; launch?: LocalLaunch }
  /** 起動してはならない。`suspected`は、記録が無く履歴のモデル名だけがローカルらしいとき。 */
  | { ok: false; message: string; suspected: boolean };

export interface ClaudeLocalSessionsDeps {
  endpoints: () => readonly LocalInferenceEndpoint[];
  /** Claude Codeの設定ディレクトリ（`~/.claude`）。 */
  configDir: string;
  /** 照合の差し替え口（テスト用）。 */
  prepare?: typeof prepareLocalLaunch;
  managedRefusal?: typeof managedSettingsRefusal;
}

const UNREADABLE =
  'ローカル推論の会話の記録を読めず、この会話がローカルだったかを確認できないため、起動しません';

/**
 * Claude Codeの会話ごとの推論先の決定（Issue #2422）。
 *
 * 照合は非同期、CLIの起動は同期なので、照合の結果をここへ覚えておき、起動の直前に
 * `resolve`で引く。決定が無い会話のうち、ローカルの会話かもしれないものは起動させない。
 */
export class ClaudeLocalSessions {
  private store: LocalInferenceSessionStore | undefined;
  private readonly decisions = new Map<string, 'cloud' | LocalLaunch>();
  /** 記録が無いのに、履歴のモデル名がローカルらしい会話。利用者が決めるまで外部へ送らない。 */
  private readonly suspected = new Set<string>();

  constructor(private readonly deps: ClaudeLocalSessionsDeps) {}

  setStore(store: LocalInferenceSessionStore): void {
    this.store = store;
  }

  /** 会話の内容を、別のモデルへ渡してはならないか。 */
  mustStayLocal(sessionId: string): boolean {
    return (
      this.suspected.has(sessionId) ||
      (this.decisions.get(sessionId) ?? 'cloud') !== 'cloud' ||
      this.store?.mustStayLocal('claude', sessionId) === true
    );
  }

  /** 記録が無く、ローカルの会話だったかを利用者が決めるまで待っているか。 */
  isSuspected(sessionId: string): boolean {
    return this.suspected.has(sessionId);
  }

  /** 会話の推論先。記録ファイルが途中で消えても、このウィンドウで照合した会話は覚えている値を返す。 */
  selectionOf(sessionId: string): LocalInferenceSelection | undefined {
    const stored = this.store?.get('claude', sessionId);
    const decision = this.decisions.get(sessionId);
    if (stored !== undefined || decision === undefined || decision === 'cloud') {
      return stored;
    }
    return {
      endpointId: decision.endpoint.id,
      modelId: decision.modelId,
      modelDigest: decision.modelDigest,
    };
  }

  /** CLIの起動の直前に呼ばれる。決まっていない会話を、クラウドの既定で起動させない。 */
  readonly resolve: LocalInferenceResolver = ({ kind, sessionId, sourceId }) => {
    const decision = sessionId === undefined ? undefined : this.decisions.get(sessionId);
    if (decision !== undefined && decision !== 'cloud') {
      const current = this.deps
        .endpoints()
        .find((endpoint) => endpoint.id === decision.endpoint.id);
      return current?.baseUrl === decision.endpoint.baseUrl
        ? decision
        : {
            refusal: `ローカル推論の接続先「${decision.endpoint.label}」の登録が、削除されたか変わっています`,
          };
    }
    const ids = [sessionId, sourceId].filter((id) => id !== undefined);
    const isRecorded = ids.some((id) => this.selectionOf(id) !== undefined);
    const isSuspected = ids.some((id) => this.suspected.has(id));
    if (isRecorded || isSuspected) {
      return { refusal: 'ローカルの会話ですが、推論先を照合していないため起動しません' };
    }
    if (decision === undefined && kind !== 'new' && this.store?.isUnreadable() === true) {
      return { refusal: UNREADABLE };
    }
    return 'cloud';
  };

  /** 新しい会話の推論先を照合する。`expectedDigest`は、元の会話から引き継ぐときに渡す。 */
  async prepare(
    choice: LocalInferenceChoice,
    expectedDigest?: string,
    signal?: AbortSignal,
  ): Promise<LocalLaunchResult> {
    try {
      const refusal = await (this.deps.managedRefusal ?? managedSettingsRefusal)({
        configDir: this.deps.configDir,
      });
      const result =
        refusal === undefined
          ? await (this.deps.prepare ?? prepareLocalLaunch)(choice, {
              endpoints: this.deps.endpoints(),
              expectedDigest,
              ...(signal === undefined ? {} : { signal }),
            })
          : { ok: false as const, message: refusal };
      // 取り消した直後に照合が終わっていても、会話は始めない
      return signal?.aborted === true
        ? { ok: false, message: 'ローカルの推論先の確認を取り消しました' }
        : result;
    } catch (error) {
      return { ok: false, message: `ローカルの推論先を確かめられません（${reasonOf(error)}）` };
    }
  }

  /** 照合を終えた推論先を、会話のものとして保存する。CLIを起動する前に呼ぶ。 */
  async adopt(sessionId: string, launch: LocalLaunch): Promise<void> {
    if (this.store === undefined) {
      throw new Error('ローカル推論の会話の記録先がありません');
    }
    await this.store.set('claude', sessionId, {
      endpointId: launch.endpoint.id,
      modelId: launch.modelId,
      modelDigest: launch.modelDigest,
    });
    this.decisions.set(sessionId, launch);
  }

  /** 既にある会話を起動してよいかを照合する。`history`は履歴の応答に残っていたモデル。 */
  async prepareExisting(
    sessionId: string,
    history: TranscriptModels,
    signal?: AbortSignal,
  ): Promise<PreparedConversation> {
    const selection = this.selectionOf(sessionId);
    if (selection !== undefined) {
      const result = await this.prepare(selection, selection.modelDigest, signal);
      if (!result.ok) {
        return { ok: false, message: result.message, suspected: false };
      }
      this.decisions.set(sessionId, result.launch);
      return { ok: true, launch: result.launch };
    }
    if (this.decisions.get(sessionId) === 'cloud') {
      return { ok: true };
    }
    if (history.local !== undefined) {
      this.suspected.add(sessionId);
      return {
        ok: false,
        message: `履歴にローカルのモデル（${history.local}）の応答がありますが、推論先の記録がありません。外部へ送らないよう、表示だけにしています`,
        suspected: true,
      };
    }
    if (this.store?.isUnreadable() === true) {
      if (!history.hasCloud) {
        this.suspected.add(sessionId);
        return { ok: false, message: UNREADABLE, suspected: true };
      }
      // 履歴の応答がすべてクラウドのモデルなら、ローカルの会話ではない
      this.decisions.set(sessionId, 'cloud');
    }
    // 記録を読めなかった間の疑いは、読めるようになってローカルでないと分かれば解く
    this.suspected.delete(sessionId);
    return { ok: true };
  }

  /**
   * 分岐先を起動してよいかを照合し、元の会話の推論先を分岐先へ引き継ぐ。元がローカルの会話なら、
   * 戻り値を待ってから分岐先のタブを作る。
   */
  async prepareFork(
    sourceId: string,
    forkId: string,
    history: TranscriptModels,
    signal?: AbortSignal,
  ): Promise<PreparedConversation> {
    if (this.selectionOf(sourceId) !== undefined) {
      const prepared = await this.prepareExisting(sourceId, history, signal);
      if (prepared.ok && prepared.launch !== undefined) {
        try {
          await this.adopt(forkId, prepared.launch);
        } catch (error) {
          return {
            ok: false,
            message: `分岐先の推論先を記録できません（${reasonOf(error)}）`,
            suspected: false,
          };
        }
      }
      return prepared;
    }
    if (this.decisions.get(sourceId) === 'cloud') {
      this.allowCloud(forkId);
    }
    return this.prepareExisting(forkId, history);
  }

  /** 外部のモデルで動かしてよいと決まった会話（利用者の選択と、ローカルでは動かさない工程セッション）。 */
  allowCloud(sessionId: string): void {
    this.suspected.delete(sessionId);
    this.decisions.set(sessionId, 'cloud');
  }
}

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
