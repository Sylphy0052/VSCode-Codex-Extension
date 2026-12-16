import type { TaskRunEngine } from '../orchestrator/taskRunState';
import type { FailedConversationTarget } from './missionControlRunsPort';

/**
 * 失敗した実行回の会話を開く（Issue #2413）。開いているタブは前面へ出し、閉じていれば会話の記録を
 * 確かめてから履歴として開く。どちらでも指示は送らない（開くだけで再実行しない）。
 */

/** CLIごとの会話の窓口。`ChatViewManager`・`ClaudeChatViewManager`と各CLIの記録の置き場が満たす。 */
export interface ConversationOpenerHost {
  /** 開いている会話のタブを前面へ出す。開いていなければ`false`。 */
  revealSession(sessionId: string): boolean;
  /** 会話の記録（Codexはrollout、Claude Codeはtranscript）のパス。消えていれば`undefined`。 */
  resolveRecord(sessionId: string): Promise<string | undefined>;
  /** 記録から会話を開く。指示は送らない。 */
  openThread(sessionId: string, title: string, cwd: string): Promise<void>;
}

/** 記録が消えた会話の理由（保存期限で消えた・手で消したなど、どちらとも区別できない）。 */
export const EXPIRED_CONVERSATION_REASON =
  '会話の記録が残っていません（保存期限を過ぎたか、削除されました）。別の実行回へは移りません';

export async function openFailedConversation(
  hosts: Readonly<Record<TaskRunEngine, ConversationOpenerHost>>,
  target: FailedConversationTarget,
): Promise<string | undefined> {
  const host = hosts[target.provider];
  if (host.revealSession(target.sessionId)) {
    return undefined;
  }
  let record: string | undefined;
  try {
    record = await host.resolveRecord(target.sessionId);
  } catch (e) {
    return `会話の記録を確かめられませんでした: ${e instanceof Error ? e.message : String(e)}`;
  }
  if (record === undefined) {
    return EXPIRED_CONVERSATION_REASON;
  }
  try {
    await host.openThread(target.sessionId, target.title, target.cwd);
  } catch (e) {
    // 共通画面で購読中の会話などは開けない。理由をそのまま返す
    return `会話を開けませんでした: ${e instanceof Error ? e.message : String(e)}`;
  }
  return undefined;
}
