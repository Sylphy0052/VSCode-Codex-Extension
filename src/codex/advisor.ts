import { isDeepStrictEqual } from 'node:util';
import * as vscode from 'vscode';
import { ADVISOR_SERVER, openAdvisor } from '../advisor/advisor';
import { consultTool, type Turn } from '../advisor/consult';
import type { AppServerConnectionPort } from '../appserver/connection';
import type { Logger } from '../log';
import { readThreadResponseId } from './jsonRpc';

// 表示文は任意のフォームにも含まれる。Codex自身が発行したMCP実行承認だけを扱う。
export function consultApprovalArgs(params: Record<string, unknown>): unknown {
  const meta = params._meta;
  if (
    params.serverName !== ADVISOR_SERVER ||
    params.environmentId !== null ||
    params.mode !== 'form' ||
    !isDeepStrictEqual(params.requestedSchema, { type: 'object', properties: {} }) ||
    !meta ||
    typeof meta !== 'object' ||
    !('codex_approval_kind' in meta) ||
    meta.codex_approval_kind !== 'mcp_tool_call' ||
    !('tool_name' in meta) ||
    meta.tool_name !== consultTool.name ||
    !('tool_params' in meta)
  )
    return;
  return meta.tool_params;
}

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
