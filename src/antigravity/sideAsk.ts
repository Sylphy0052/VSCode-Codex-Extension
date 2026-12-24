/**
 * Antigravityの会話への一時質問（議論用、Issue #2418）の本体。
 *
 * 対象の会話を`session/fork`で複製し、複製側へだけ問う。ACPの接続は呼び出し側が組み立てる
 * （`create`）ので、テストでは偽物を渡せる。ACPには会話を消す・閉じる要求が無いため、複製した
 * 会話はAntigravity側の履歴に残り得る（`docs/discussion.md`）。
 */

import { record, str, type Fields } from './acp';

/** 一時質問（Claude/Codex）の回答上限とそろえ、残りは捨てる。 */
export const SIDE_ASK_MAX_ANSWER = 6000;

export interface SideAskAcp {
  initialize(): Promise<Fields>;
  request(method: string, params: Fields): Promise<Fields>;
  dispose(): void;
}

export interface SideAskEvents {
  update(params: Fields): void;
  permission(params: Fields, requestId: string | number): Promise<string | undefined>;
  closed(reason: string): void;
}

export type SideAskResult =
  { ok: true; text: string } | { ok: false; error: string; unsupported?: boolean };

export interface SideAskOptions {
  sourceId: string;
  cwd: string;
  text: string;
  signal: AbortSignal;
  timeoutMs: number;
  /** `session/fork`へ足す、会話に追加したリポジトリの指定。 */
  additionalDirectories: Fields;
  create(events: SideAskEvents): SideAskAcp;
  /** 複製した会話のIDが決まったら、問いを送る前に呼ぶ。投げれば問わない。 */
  onForked(forkedId: string): Promise<void>;
  /** 失敗を利用者向けの文にする。 */
  describeError(error: unknown): string;
}

export async function runSideAsk(options: SideAskOptions): Promise<SideAskResult> {
  const { sourceId, cwd, text, signal } = options;
  let forkedId = '';
  let answer = '';
  let acp: SideAskAcp | undefined;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    acp?.dispose();
  }, options.timeoutMs);
  const onAbort = () => acp?.dispose();
  signal.addEventListener('abort', onAbort, { once: true });
  const cancelled = (): SideAskResult | undefined => {
    if (timedOut) return { ok: false, error: '時間切れ' };
    if (signal.aborted) return { ok: false, error: '取り消されました。' };
    return undefined;
  };
  try {
    acp = options.create({
      update: (params) => {
        const update = record(params.update);
        const content = record(update.content);
        if (
          forkedId &&
          params.sessionId === forkedId &&
          update.sessionUpdate === 'agent_message_chunk' &&
          content.type === 'text'
        )
          answer = (answer + str(content.text)).slice(0, SIDE_ASK_MAX_ANSWER);
      },
      // 一時質問ではツールの実行を許可しない（取消として返す）
      permission: async () => undefined,
      closed: () => {},
    });
    const early = cancelled();
    if (early) return early;
    const caps = await acp.initialize();
    if (!record(caps.sessionCapabilities).fork) {
      return {
        ok: false,
        error: 'このAntigravity CLIは会話の複製に対応していません。',
        unsupported: true,
      };
    }
    const forked = await acp.request('session/fork', {
      cwd,
      mcpServers: [],
      sessionId: sourceId,
      ...options.additionalDirectories,
    });
    forkedId = str(forked.sessionId);
    if (!forkedId || forkedId === sourceId) return { ok: false, error: '複製に失敗しました。' };
    await options.onForked(forkedId);
    await acp.request('session/prompt', { sessionId: forkedId, prompt: [{ type: 'text', text }] });
    const late = cancelled();
    if (late) return late;
    return answer.trim() ? { ok: true, text: answer } : { ok: false, error: '回答が空でした。' };
  } catch (error) {
    return cancelled() ?? { ok: false, error: options.describeError(error) };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
    acp?.dispose();
  }
}
