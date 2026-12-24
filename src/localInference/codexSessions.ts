import type { AppServerConnectionPort } from '../appserver/connection';
import { readThreadResponseId, type JsonRpcMessage } from '../codex/jsonRpc';
import {
  codexLocalThreadParams,
  codexProviderKey,
  conflictingCodexArgs,
  isCodexLocalProvider,
  isCodexLocalThread,
} from './cliLaunch';
import type { LocalLaunch } from './launch';
import { LocalSessions, type LocalSessionsDeps } from './localSessions';

/** 会話の内容をモデルへ送る要求。推論先を照合していないローカルの会話では通さない。 */
const INFERENCE_METHODS: ReadonlySet<string> = new Set([
  'turn/start',
  'turn/steer',
  // 承認の確認役を変えられる。外部のモデルへ判断を渡さないよう、`turn/start`と同じくそろえる
  'thread/settings/update',
  'review/start',
  'thread/compact/start',
  'thread/approveGuardianDeniedAction',
]);

const UNVERIFIED = 'ローカルの会話ですが、推論先を照合していないため送信しません';
const UNKNOWN_PROVIDER = '会話で使っているモデルの提供元を確かめられません';
const UNRECORDED =
  'ローカルのモデルと交わした会話ですが、推論先の記録がありません。外部のモデルへ送らないよう、開きません';

type Params = Record<string, unknown>;

const asParams = (value: unknown): Params =>
  typeof value === 'object' && value !== null ? (value as Params) : {};

/** 会話の内容をこの端末の外へ出しうる引数で起動した接続では、ローカルの会話を断る（Issue #2759）。 */
function refuseConflictingArgs(connection: AppServerConnectionPort): void {
  const conflicts = conflictingCodexArgs(connection.launchArgs ?? []);
  if (conflicts.length > 0) {
    throw new Error(
      `起動引数の${conflicts.join('、')}が会話の内容を外へ送りうるため、ローカルの会話を使えません。設定 codex.additionalArgs から外し、ウィンドウを再読み込みしてください`,
    );
  }
}

/**
 * Codexの会話ごとの推論先の決定と、app-serverへの要求の関門（Issue #2422）。
 *
 * app-serverは全会話で共有するため、起動時の指定では推論先を分けられない。代わりに、すべての要求が
 * 通る接続を`guard`で包み、スレッドを読み込む要求へ推論先を足し、読み込んだ結果を確かめる。
 * 呼び出し側が推論先を渡し忘れても、クラウドの既定では動かない。
 */
export class CodexLocalSessions extends LocalSessions {
  /** 指定どおりの推論先で読み込まれたことを確かめたスレッド。 */
  private readonly verified = new Set<string>();
  /** ローカルの推論先の会話だと分かったが、記録が無いスレッド。 */
  private readonly unrecorded = new Set<string>();

  constructor(deps: LocalSessionsDeps) {
    super('codex', deps);
  }

  override mustStayLocal(threadId: string): boolean {
    return this.unrecorded.has(threadId) || super.mustStayLocal(threadId);
  }

  /** ローカルの推論先の会話だと分かったが、記録が無くて開けない会話か。 */
  isUnrecorded(threadId: string): boolean {
    return this.unrecorded.has(threadId);
  }

  /**
   * 記録の無い会話が、外部のモデルの会話であることを確かめる。会話の内容を別の会話へ渡す前に呼ぶ。
   * ローカルの推論先の会話だった場合と、app-serverから提供元を聞けなかった場合は例外にする。
   */
  async confirmCloud(connection: AppServerConnectionPort, threadId: string): Promise<void> {
    if (this.decisions.get(threadId) === 'cloud') {
      return;
    }
    const { result } = await connection.request('thread/read', { threadId, includeTurns: false });
    const provider = asParams(asParams(result)['thread'])['modelProvider'];
    this.refuseUnrecorded(threadId, provider);
    if (typeof provider !== 'string') {
      throw new Error(UNKNOWN_PROVIDER);
    }
    this.decisions.set(threadId, 'cloud');
  }

  /** 外部のモデルで動くと応答で分かったスレッドを覚え、分岐のたびに聞き直さない。 */
  private noteCloud(result: unknown): void {
    const threadId = readThreadResponseId(result);
    const provider = asParams(result)['modelProvider'];
    if (threadId !== undefined && typeof provider === 'string' && !isCodexLocalProvider(provider)) {
      this.decisions.set(threadId, 'cloud');
    }
  }

  private refuseUnrecorded(threadId: string, modelProvider: unknown): void {
    if (isCodexLocalProvider(modelProvider)) {
      this.unrecorded.add(threadId);
      throw new Error(UNRECORDED);
    }
  }

  /** 会話で使っている、照合を終えた推論先。 */
  launchOf(threadId: string): LocalLaunch | undefined {
    const decision = this.decisions.get(threadId);
    return decision === 'cloud' || !this.verified.has(threadId) ? undefined : decision;
  }

  /** `thread/start`で始めたスレッドを、ローカルの会話として記録する。最初の発言より前に呼ぶ。 */
  override async adopt(threadId: string, launch: LocalLaunch): Promise<void> {
    await super.adopt(threadId, launch);
    this.verified.add(threadId);
  }

  /** 接続を、ローカルの会話の要求を確かめる関門で包む。 */
  guard(connection: AppServerConnectionPort): AppServerConnectionPort {
    const request = (method: string, params: unknown): Promise<JsonRpcMessage> =>
      this.request(connection, method, params);
    return new Proxy(connection, {
      get: (target, key) => {
        if (key === 'request') {
          return request;
        }
        const value: unknown = Reflect.get(target, key, target);
        return typeof value === 'function' ? (value.bind(target) as unknown) : value;
      },
    });
  }

  private async request(
    connection: AppServerConnectionPort,
    method: string,
    params: unknown,
  ): Promise<JsonRpcMessage> {
    const threadId = asParams(params)['threadId'];
    if (typeof threadId !== 'string') {
      if (isCodexLocalProvider(asParams(params)['modelProvider'])) {
        refuseConflictingArgs(connection);
      }
      const response = await connection.request(
        method,
        method === 'thread/start' ? this.startParams(asParams(params)) : params,
      );
      if (method === 'thread/start') {
        this.noteCloud(response.result);
      }
      return response;
    }
    if (method === 'thread/resume' || method === 'thread/fork') {
      return this.load(connection, method, threadId, asParams(params));
    }
    if (
      INFERENCE_METHODS.has(method) &&
      (this.selectionOf(threadId) !== undefined || this.isUnrecorded(threadId))
    ) {
      refuseConflictingArgs(connection);
      return connection.request(method, this.inferenceParams(method, threadId, asParams(params)));
    }
    return connection.request(method, params);
  }

  /**
   * ローカルの会話の権限を調べるスレッド（Issue #2692）は、提供元とモデルの名前だけを持つ。
   * 照合を終えた会話の推論先から、残りの指定を補う。
   */
  private startParams(params: Params): Params {
    const { modelProvider, model } = params;
    if (!isCodexLocalProvider(modelProvider) || params['config'] !== undefined) {
      return params;
    }
    const launch = [...this.verified]
      .map((threadId) => this.launchOf(threadId))
      .find(
        (found) =>
          found !== undefined &&
          found.modelId === model &&
          codexProviderKey(found.endpoint) === modelProvider,
      );
    if (launch === undefined) {
      throw new Error('ローカルの推論先を確かめられないため、スレッドを始められません');
    }
    return { ...params, ...codexLocalThreadParams(launch) };
  }

  private inferenceParams(method: string, threadId: string, params: Params): Params {
    const launch = this.launchOf(threadId);
    const refusal = launch === undefined ? UNVERIFIED : this.endpointRefusal(launch);
    if (launch === undefined || refusal !== undefined) {
      throw new Error(refusal);
    }
    if (method !== 'turn/start' && method !== 'thread/settings/update') {
      return params;
    }
    // モデルとeffortは会話を始めたときのまま。画面の設定が残っていても、ここでそろえる
    const local: Params = { ...params, model: launch.modelId, approvalsReviewer: 'user' };
    delete local['effort'];
    return local;
  }

  private async load(
    connection: AppServerConnectionPort,
    method: 'thread/resume' | 'thread/fork',
    threadId: string,
    params: Params,
  ): Promise<JsonRpcMessage> {
    const selection = this.selectionOf(threadId);
    if (selection === undefined) {
      return this.loadUnrecorded(connection, method, threadId, params);
    }
    refuseConflictingArgs(connection);
    const prepared = await this.prepare(selection, selection.modelDigest);
    if (!prepared.ok) {
      throw new Error(prepared.message);
    }
    const { launch } = prepared;
    const response = await connection.request(method, {
      ...params,
      ...codexLocalThreadParams(launch, asParams(params['config'])),
    });
    const loadedId = readThreadResponseId(response.result);
    if (loadedId === undefined || !isCodexLocalThread(response.result, launch)) {
      if (method === 'thread/resume') {
        // 読み込み済みのスレッドが別の推論先に変わったかもしれない。以前の照合では送らせない
        this.verified.delete(threadId);
      }
      await this.discard(connection, loadedId);
      throw new Error('指定したローカルの推論先で会話を開けなかったため、中止しました');
    }
    if (method === 'thread/resume' || params['ephemeral'] === true) {
      // 一時的な分岐は保存されず、開き直せないため、記録ファイルへは書かない
      this.decisions.set(loadedId, launch);
      this.verified.add(loadedId);
    } else {
      try {
        await this.adopt(loadedId, launch);
      } catch (error) {
        await this.discard(connection, loadedId);
        throw error;
      }
    }
    return response;
  }

  /** 記録の無い会話を読み込む。app-serverがローカルの推論先の会話だと答えたら断る。 */
  private async loadUnrecorded(
    connection: AppServerConnectionPort,
    method: 'thread/resume' | 'thread/fork',
    threadId: string,
    params: Params,
  ): Promise<JsonRpcMessage> {
    // 分岐は提供元を引き継がずに外部のモデルへ切り替わるため、分岐する前に元の会話を見る
    if (method === 'thread/fork') {
      await this.confirmCloud(connection, threadId);
    }
    const response = await connection.request(method, params);
    try {
      this.refuseUnrecorded(threadId, asParams(response.result)['modelProvider']);
    } catch (error) {
      await this.discard(connection, readThreadResponseId(response.result));
      throw error;
    }
    this.noteCloud(response.result);
    return response;
  }

  /** 使わないと決めたスレッドの購読を外す。失敗しても、断る理由のほうを伝える。 */
  private async discard(
    connection: AppServerConnectionPort,
    threadId: string | undefined,
  ): Promise<void> {
    if (threadId !== undefined) {
      await connection.request('thread/unsubscribe', { threadId }).catch(() => undefined);
    }
  }
}
