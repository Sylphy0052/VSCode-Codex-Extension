import type { ProviderId } from '../provider/id';
import type { LocalInferenceEndpoint } from './endpoint';
import {
  prepareLocalLaunch,
  type LocalInferenceChoice,
  type LocalLaunch,
  type LocalLaunchResult,
} from './launch';
import type { LocalInferenceSelection, LocalInferenceSessionStore } from './sessionStore';

export interface LocalSessionsDeps {
  endpoints: () => readonly LocalInferenceEndpoint[];
  /** 照合の差し替え口（テスト用）。 */
  prepare?: typeof prepareLocalLaunch;
}

/** 会話で使うモデル。導入済みの一覧と突き合わせて状態を出すのに使う（Issue #2436）。 */
export interface LocalModelRef extends LocalInferenceSelection {
  /** 照合を終えた会話だけが持つ。登録が後から変わったことを見分ける。 */
  baseUrl?: string | undefined;
}

/** 照合の前（再開の途中など）は、保存した指定を使う。 */
export function localModelRefOf(
  launch: LocalLaunch | undefined,
  selection: LocalInferenceSelection | undefined,
): LocalModelRef | undefined {
  return launch === undefined
    ? selection
    : {
        endpointId: launch.endpoint.id,
        baseUrl: launch.endpoint.baseUrl,
        modelId: launch.modelId,
        modelDigest: launch.modelDigest,
      };
}

/** 会話ごとの推論先の決定のうち、CLIによらない部分（Issue #2422）。 */
export class LocalSessions {
  protected store: LocalInferenceSessionStore | undefined;
  protected readonly decisions = new Map<string, 'cloud' | LocalLaunch>();

  constructor(
    private readonly provider: ProviderId,
    private readonly baseDeps: LocalSessionsDeps,
  ) {}

  setStore(store: LocalInferenceSessionStore): void {
    this.store = store;
  }

  /** 会話の内容を、別のモデルへ渡してはならないか。 */
  mustStayLocal(sessionId: string): boolean {
    return (
      (this.decisions.get(sessionId) ?? 'cloud') !== 'cloud' ||
      this.store?.mustStayLocal(this.provider, sessionId) === true
    );
  }

  /** 会話の推論先。記録ファイルが途中で消えても、このウィンドウで照合した会話は覚えている値を返す。 */
  selectionOf(sessionId: string): LocalInferenceSelection | undefined {
    const stored = this.store?.get(this.provider, sessionId);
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

  /** 照合した接続先の登録が、削除も変更もされていないか。問題があれば断る理由を返す。 */
  protected endpointRefusal(launch: LocalLaunch): string | undefined {
    const current = this.baseDeps
      .endpoints()
      .find((endpoint) => endpoint.id === launch.endpoint.id);
    return current?.baseUrl === launch.endpoint.baseUrl
      ? undefined
      : `ローカル推論の接続先「${launch.endpoint.label}」の登録が、削除されたか変わっています`;
  }

  /** CLIに固有の事情で、ローカルの会話を始められない理由。 */
  protected environmentRefusal(): Promise<string | undefined> {
    return Promise.resolve(undefined);
  }

  /** 新しい会話の推論先を照合する。`expectedDigest`は、元の会話から引き継ぐときに渡す。 */
  async prepare(
    choice: LocalInferenceChoice,
    expectedDigest?: string,
    signal?: AbortSignal,
  ): Promise<LocalLaunchResult> {
    try {
      const refusal = await this.environmentRefusal();
      const result =
        refusal === undefined
          ? await (this.baseDeps.prepare ?? prepareLocalLaunch)(choice, {
              endpoints: this.baseDeps.endpoints(),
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

  /** 照合を終えた推論先を、会話のものとして保存する。会話の内容を送る前に呼ぶ。 */
  async adopt(sessionId: string, launch: LocalLaunch): Promise<void> {
    if (this.store === undefined) {
      throw new Error('ローカル推論の会話の記録先がありません');
    }
    await this.store.set(this.provider, sessionId, {
      endpointId: launch.endpoint.id,
      modelId: launch.modelId,
      modelDigest: launch.modelDigest,
    });
    this.decisions.set(sessionId, launch);
  }
}

export function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
