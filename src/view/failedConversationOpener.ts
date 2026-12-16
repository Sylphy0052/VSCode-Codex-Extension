/**
 * 失敗した実行回の会話を開く（Issue #2413）。開いているタブは前面へ出し、閉じていれば会話の記録を
 * 確かめてから履歴として開く。どちらでも指示は送らない（開くだけで再実行しない）。
 */

import type { TaskRunEngine } from '../orchestrator/taskRunState';
import type { FailedConversationTarget } from './missionControlRunsPort';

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

/** 外部由来の会話idの形。CLIの会話idとして取りうる文字だけを通す。 */
const SESSION_REF_PATTERN = /^[A-Za-z0-9._:-]{1,200}$/;

/** 例外の詳細はwebviewへ返さず、ログにだけ残す。 */
export const OPEN_FAILED_REASON = '会話を開けませんでした';

/**
 * 失敗した実行回の会話を開く。開けなければ理由の文を返す。例外の詳細は`log`へだけ出す。
 */
export async function openFailedConversation(
  hosts: Readonly<Record<TaskRunEngine, ConversationOpenerHost>>,
  target: FailedConversationTarget,
  log?: (message: string) => void,
): Promise<string | undefined> {
  if (!SESSION_REF_PATTERN.test(target.sessionId)) {
    return '会話のidの形式が正しくないため開きません';
  }
  const host = hosts[target.provider];
  try {
    if (host.revealSession(target.sessionId)) {
      return undefined;
    }
  } catch (e) {
    log?.(`失敗した会話を前面へ出せませんでした: ${e instanceof Error ? e.message : String(e)}`);
    return OPEN_FAILED_REASON;
  }
  let record: string | undefined;
  try {
    record = await host.resolveRecord(target.sessionId);
  } catch (e) {
    log?.(`会話の記録を確かめられませんでした: ${e instanceof Error ? e.message : String(e)}`);
    return '会話の記録を確かめられませんでした';
  }
  if (record === undefined) {
    return EXPIRED_CONVERSATION_REASON;
  }
  try {
    await host.openThread(target.sessionId, target.title, target.cwd);
  } catch (e) {
    // 共通画面で購読中の会話などは開けない。詳細はログへ、画面へは定型文だけ返す
    log?.(`失敗した会話を開けませんでした: ${e instanceof Error ? e.message : String(e)}`);
    return OPEN_FAILED_REASON;
  }
  return undefined;
}
