/**
 * 複数のAIの議論（Issue #2418）で、参加者のCLIへ1回ずつ問いを送る口と、開始前の同意。
 *
 * 利用者の会話へは送らない。Claude Code・Codexは既存のheadless実行（ツール無し・
 * 読取専用・履歴を残さない）を、AntigravityはACPの単発の会話を使う。
 */
import * as vscode from 'vscode';
import { readClaudeConfig, readConfig, currentWorkspaceFolder } from '../config';
import { runHeadlessPromptDetailed, type HeadlessCliDeps } from '../loop/headlessCli';
import { Acp, executable as antigravityExecutable, record, str } from '../antigravity/acp';
import {
  plannedSends,
  SEND_LIMIT_DEFAULT,
  SEND_LIMIT_MAX,
  TIMEOUT_DEFAULT_SECONDS,
  TIMEOUT_MAX_SECONDS,
  TIMEOUT_MIN_SECONDS,
  type AskResult,
  type Participant,
  type RoundtablePort,
  type RoundtableRequest,
} from './roundtable';

export interface RoundtableSettings {
  sendLimit: number;
  timeoutMs: number;
}

/** 設定を読む。範囲外は既定値に倒す（議論を始められなくしない）。 */
export function readRoundtableSettings(): RoundtableSettings {
  const config = vscode.workspace.getConfiguration('agent.roundtable');
  const limit = config.get<number>('sendLimit', SEND_LIMIT_DEFAULT);
  const seconds = config.get<number>('timeoutSeconds', TIMEOUT_DEFAULT_SECONDS);
  return {
    sendLimit:
      Number.isInteger(limit) && limit >= 1 && limit <= SEND_LIMIT_MAX ? limit : SEND_LIMIT_DEFAULT,
    timeoutMs:
      (Number.isInteger(seconds) && seconds >= TIMEOUT_MIN_SECONDS && seconds <= TIMEOUT_MAX_SECONDS
        ? seconds
        : TIMEOUT_DEFAULT_SECONDS) * 1000,
  };
}

const PROVIDER_LABEL = {
  claude: 'Claude Code',
  codex: 'Codex',
  antigravity: 'Antigravity',
} as const;

/** 送信先1件の行。表示名が製品名と同じなら、かっこ内の製品名は省く（Issue #2549）。 */
function destinationLine(p: Participant): string {
  const provider = PROVIDER_LABEL[p.provider];
  const notes = [p.label === provider ? undefined : provider, p.model || undefined].filter(
    (n): n is string => n !== undefined,
  );
  return notes.length > 0 ? `・${p.label}（${notes.join('、')}）` : `・${p.label}`;
}

/** 同意の文面。送信先と、最大の送信回数・1回あたりの期限を示す。 */
export function consentDetail(request: RoundtableRequest, settings: RoundtableSettings): string {
  const destinations = request.participants.map(destinationLine).join('\n');
  const planned = plannedSends(request);
  return [
    '議題と各周の発言・整理を、次のCLIへ送ります。利用者の会話には送りません。',
    destinations,
    `送信は最大${Math.min(planned, request.sendLimit)}回（全員が${request.roundLimit}周話した場合${planned}回、上限${request.sendLimit}回）。`,
    `1回の期限は${settings.timeoutMs / 1000}秒です。失敗や取消でも回数は戻りません。`,
  ].join('\n');
}

export async function confirmRoundtable(
  request: RoundtableRequest,
  settings: RoundtableSettings,
): Promise<boolean> {
  if (!vscode.workspace.isTrusted) {
    void vscode.window.showWarningMessage('信頼したワークスペースでだけ議論を始められます。');
    return false;
  }
  const start = '議論を始める';
  const answer = await vscode.window.showWarningMessage(
    'AIの議論を始めますか？',
    { modal: true, detail: consentDetail(request, settings) },
    start,
  );
  return answer === start;
}

type AcpLike = Pick<Acp, 'initialize' | 'request' | 'cancel' | 'dispose'>;
type AcpEvents = ConstructorParameters<typeof Acp>[2];

export interface AntigravityDeps {
  create?: (file: string, cwd: string, events: AcpEvents) => AcpLike;
  executable?: () => string;
}

/**
 * Antigravityへ1回だけ問いを送る。会話を新しく作り、許可要求はすべて拒否し、終わったら閉じる。
 */
export async function askAntigravity(
  prompt: string,
  cwd: string,
  timeoutMs: number,
  signal: AbortSignal,
  deps: AntigravityDeps = {},
): Promise<AskResult> {
  if (signal.aborted) return { ok: false, reason: 'cancelled' };
  // 作業フォルダーが無いと、CLIが拡張ホストのカレントディレクトリで動いてしまう。
  if (!cwd) return { ok: false, reason: 'failed' };
  let text = '';
  let sessionId = '';
  let acp: AcpLike;
  try {
    const file = (deps.executable ?? antigravityExecutable)();
    acp = (deps.create ?? ((f, c, e) => new Acp(f, c, e)))(file, cwd, {
      update: (params) => {
        // 会話を作る前の通知は、この問いの応答ではない。
        if (!sessionId || params.sessionId !== sessionId) return;
        const update = record(params.update);
        const content = record(update.content);
        if (update.sessionUpdate === 'agent_message_chunk' && content.type === 'text')
          text += str(content.text);
      },
      // 議論の参加者にはファイルの変更やコマンドの実行を許さない。
      permission: async () => undefined,
      closed: () => {},
    });
  } catch {
    return { ok: false, reason: 'failed' };
  }
  let stop: (result: AskResult) => void = () => {};
  const stopped = new Promise<AskResult>((resolve) => (stop = resolve));
  // 先に結果を決めてから止める。子プロセスが既に終わっていてcancelが投げても、議論は止まらない。
  const halt = (reason: 'cancelled' | 'timeout') => {
    stop({ ok: false, reason });
    try {
      if (sessionId) acp.cancel(sessionId);
    } catch {
      // 後片付けのdisposeで子プロセスごと止める。
    }
  };
  const onAbort = () => halt('cancelled');
  signal.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => halt('timeout'), timeoutMs);
  const run = async (): Promise<AskResult> => {
    await acp.initialize();
    const created = await acp.request('session/new', { cwd, mcpServers: [] });
    sessionId = str(created.sessionId);
    if (!sessionId.trim()) return { ok: false, reason: 'failed' };
    const result = await acp.request('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: prompt }],
    });
    return result.stopReason === 'end_turn' && text.trim()
      ? { ok: true, text }
      : { ok: false, reason: 'failed' };
  };
  try {
    return await Promise.race([
      stopped,
      run().catch((): AskResult => ({ ok: false, reason: 'failed' })),
    ]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
    acp.dispose();
  }
}

export interface PortDeps {
  cwd?: string;
  timeoutMs: number;
  headless?: typeof runHeadlessPromptDetailed;
  antigravity?: typeof askAntigravity;
}

/** 参加者のCLIごとに送り分ける口を作る。 */
export function createRoundtablePort(deps: PortDeps): RoundtablePort {
  const cwd = deps.cwd ?? currentWorkspaceFolder()?.uri.fsPath ?? '';
  const headless = deps.headless ?? runHeadlessPromptDetailed;
  const antigravity = deps.antigravity ?? askAntigravity;
  return {
    async ask(p: Participant, prompt: string, signal: AbortSignal): Promise<AskResult> {
      if (signal.aborted) return { ok: false, reason: 'cancelled' };
      if (p.provider === 'antigravity') return antigravity(prompt, cwd, deps.timeoutMs, signal);
      const options: HeadlessCliDeps = {
        provider: p.provider,
        // 円卓はMission Controlで利用者が立てた議題で、特定の会話の内容は送らない
        conversationInference: 'cloud',
        executable:
          p.provider === 'claude' ? readClaudeConfig().executablePath : readConfig().executablePath,
        model: p.model ?? '',
        timeoutMs: deps.timeoutMs,
        signal,
        kind: 'roundtable',
        // 人が画面で結果を待っている。実行中の背景処理は打ち切らない。
        priority: 'stage',
      };
      const outcome = await headless(options, prompt);
      if (outcome.ok) return { ok: true, text: outcome.text };
      if (signal.aborted) return { ok: false, reason: 'cancelled' };
      return { ok: false, reason: outcome.reason === 'timeout' ? 'timeout' : 'failed' };
    },
  };
}
