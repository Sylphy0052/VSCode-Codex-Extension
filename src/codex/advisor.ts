import * as vscode from 'vscode';
import { openAdvisor } from '../advisor/advisor';
import type { Turn } from '../advisor/consult';
import type { AppServerConnectionPort } from '../appserver/connection';
import type { Logger } from '../log';
import { readThreadResponseId } from './jsonRpc';

interface CodexAdvisorOptions {
  connection: AppServerConnectionPort;
  log: Logger;
  cwd: string | undefined;
  resumeId: string | undefined;
  current(): Turn | undefined;
  closed(): boolean;
  busy(): boolean;
  budget: { used: number };
}

export async function openCodexAdvisor(options: CodexAdvisorOptions) {
  const { cwd, current, closed, budget, resumeId } = options;
  const advisor = await openAdvisor('codex', cwd, current, closed, budget);
  if (!advisor) return;
  if (resumeId && !(await prepareAdvisorResume(options, resumeId))) {
    advisor.dispose();
    if (!closed())
      void vscode.window.showWarningMessage(
        'Codexの接続を更新できないためAdvisorは無効です。作業終了後に会話を開き直してください。',
      );
    return;
  }
  if (!closed() && advisor.active()) return advisor;
  advisor.dispose();
}

// 読み込み済みのスレッドへのthread/resumeは古いMCP設定を使い続ける。
// 進行中の作業には触れず、対象の会話が待機中のときだけ購読を外す。
async function prepareAdvisorResume(
  { connection, log, closed, busy }: CodexAdvisorOptions,
  threadId: string,
): Promise<boolean> {
  try {
    await connection.ensureStarted();
    if (closed()) return false;
    const { result } = await connection.request('thread/read', {
      threadId,
      includeTurns: false,
    });
    if (closed() || readThreadResponseId(result) !== threadId) return false;
    const { thread } = result as { thread: { status?: { type?: string } } };
    if (thread.status?.type === 'notLoaded') return true;
    if (thread.status?.type !== 'idle' || busy()) return false;
    const reply = await connection.request('thread/unsubscribe', { threadId });
    const status = (reply.result as { status?: string } | undefined)?.status;
    // 共通画面で既に購読を解除していても、thread/readはidleを返すことがある。
    return status === 'unsubscribed' || status === 'notLoaded' || status === 'notSubscribed';
  } catch (error) {
    log.warn(
      `Advisorの再接続を準備できませんでした: ${error instanceof Error ? error.message : String(error)}`,
    );
    return false;
  }
}
