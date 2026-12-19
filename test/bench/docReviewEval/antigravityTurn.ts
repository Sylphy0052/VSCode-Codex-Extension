/**
 * 隔離した`agy acp`で、文書レビューを1ターン走らせる（Issue #2642）。
 *
 * 承認の拒否・続行・期限は、拡張機能と同じ`AntigravityReadOnlySession`に任せる。モデルとモードの
 * 固定と、送る直前の許可の再検査は`src/antigravity/chat.ts`の`prepareReview`と同じ手順だが、
 * あちらは`vscode`に依存するため、ここに接続を置く。
 */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { Acp, executable, record, rows, str, type Fields } from '../../../src/antigravity/acp';
import {
  AntigravityReadOnlySession,
  NO_COMMAND_NOTE,
  REVIEW_MODE,
} from '../../../src/antigravity/readOnlySession';
import {
  createReviewJail,
  findJailProblem,
  findPermissionGrant,
  type ReviewJail,
} from '../../../src/antigravity/reviewJail';
import { antigravityModelId } from '../../../src/docReview/settings';
import { sumTokenCounts, tokenCount, type TurnTokens } from '../../../src/provider/turnUsage';
import type { EvalToolCall } from '../secondOpinionEval/types';

import type { AntigravityEnvironment } from './types';

const VERSION_TIMEOUT_MS = 10_000;

/** 候補の失敗ではなく、計測する環境の問題。計測そのものを止める。 */
export class EnvironmentProblemError extends Error {}

export interface AntigravityTurnRequest {
  cwd: string;
  prompt: string;
  model: string;
  effort: string;
  timeoutMs: number;
  traceFile?: string | undefined;
}

export interface AntigravityTurnResult {
  response: string;
  latencyMs: number;
  turnTokens: TurnTokens | undefined;
  toolCalls: EvalToolCall[];
  deniedCount: number;
  environment: AntigravityEnvironment;
  error: string | undefined;
}

/** 1回の`session/prompt`の利用量。`inputTokens`はキャッシュを含まず、`outputTokens`は思考を含む。 */
function readTokens(usage: Fields): TurnTokens | undefined {
  const inputTokens = tokenCount(usage.inputTokens);
  const cachedInputTokens = tokenCount(usage.cachedReadTokens) ?? 0;
  const cacheWriteInputTokens = tokenCount(usage.cachedWriteTokens) ?? 0;
  const outputTokens = tokenCount(usage.outputTokens);
  const totalTokens = tokenCount(usage.totalTokens);
  if (inputTokens === undefined || outputTokens === undefined || totalTokens === undefined) {
    return undefined;
  }
  return {
    inputTokens,
    cachedInputTokens,
    cacheWriteInputTokens,
    outputTokens,
    totalInputTokens: sumTokenCounts(inputTokens, cachedInputTokens, cacheWriteInputTokens),
    totalTokens,
  };
}

/** 続行の依頼の分も足す。1回でも欠けていたら、合計は分からない。 */
function sumTokens(usages: readonly (TurnTokens | undefined)[]): TurnTokens | undefined {
  if (usages.length === 0 || usages.some((usage) => usage === undefined)) return undefined;
  const sum = (pick: (tokens: TurnTokens) => number | undefined): number | undefined =>
    sumTokenCounts(...usages.map((usage) => (usage === undefined ? undefined : pick(usage))));
  return {
    inputTokens: sum((tokens) => tokens.inputTokens),
    cachedInputTokens: sum((tokens) => tokens.cachedInputTokens),
    cacheWriteInputTokens: sum((tokens) => tokens.cacheWriteInputTokens),
    outputTokens: sum((tokens) => tokens.outputTokens),
    totalInputTokens: sum((tokens) => tokens.totalInputTokens),
    totalTokens: sum((tokens) => tokens.totalTokens),
  };
}

/** 対象の分からない操作の`detail`。 */
const EMPTY_DETAIL = JSON.stringify({});

/** 計測で記録する、操作の種類と対象。書き込む中身と、読んだ中身は残さない。 */
function describeCall(update: Fields): EvalToolCall {
  const name = str(update.name) || str(update.title);
  const input = { ...record(update.rawInput), ...record(update.args) };
  const shown = Object.entries(input).filter(([key]) => key !== 'Content');
  return {
    kind: name === 'search_web' ? 'webSearch' : name,
    // `file://`を外し、作業フォルダーの外のパスを拾えるようにする
    detail: JSON.stringify(Object.fromEntries(shown)).replaceAll('file://', ''),
    status: str(update.status) || undefined,
  };
}

const USER_SKILL_DIRS = [
  '.agents/skills',
  '.gemini/antigravity-cli/skills',
  '.gemini/config/skills',
];

/** 途中経過の通知は変わった項目だけのことがあるので、前の通知で分かった操作と対象を残す。 */
function mergeCall(before: EvalToolCall | undefined, after: EvalToolCall): EvalToolCall {
  if (before === undefined) return after;
  return {
    kind: after.kind || before.kind,
    detail: after.detail === EMPTY_DETAIL ? before.detail : after.detail,
    status: after.status ?? before.status,
  };
}

/** 会話で使えるコマンドのうち、利用者のskillの数。CLIに付いてくるものは数えない。 */
function countUserSkills(home: string, commands: readonly Fields[]): number {
  return commands.filter((command) =>
    USER_SKILL_DIRS.some((dir) => fs.existsSync(path.join(home, dir, str(command.name)))),
  ).length;
}

/** 利用者の設定で有効なMCPサーバーの数。設定が空なら0。 */
function countMcpServers(home: string): number {
  const file = path.join(home, '.gemini', 'config', 'mcp_config.json');
  const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim() : '';
  const servers = record(record(JSON.parse(text || '{}')).mcpServers);
  return Object.values(servers).filter((server) => record(server).disabled !== true).length;
}

interface Preparation {
  home: string;
  file: string;
  version: string;
  mcpServers: number;
  jail: ReviewJail;
}

/** 会話を開く前の準備。ここでの失敗は、どれも候補の出来ではなく環境の問題。 */
async function prepare(cwd: string): Promise<Preparation> {
  const home = os.homedir();
  const problem = findPermissionGrant(home) ?? (await findJailProblem(home, cwd));
  if (problem !== undefined) throw new EnvironmentProblemError(problem);
  try {
    const file = executable();
    const version = execFileSync(file, ['--version'], {
      encoding: 'utf8',
      timeout: VERSION_TIMEOUT_MS,
    }).trim();
    return {
      home,
      file,
      version,
      mcpServers: countMcpServers(home),
      jail: createReviewJail(home, cwd),
    };
  } catch (error) {
    throw new EnvironmentProblemError(error instanceof Error ? error.message : String(error));
  }
}

export async function runAntigravityTurn(
  request: AntigravityTurnRequest,
): Promise<AntigravityTurnResult> {
  const preparation = await prepare(request.cwd);
  try {
    return await runInJail(request, preparation);
  } finally {
    preparation.jail.dispose();
  }
}

async function runInJail(
  request: AntigravityTurnRequest,
  { home, file, version, mcpServers, jail }: Preparation,
): Promise<AntigravityTurnResult> {
  const modelId = antigravityModelId(request);
  const trace = (kind: string, value: unknown): void => {
    if (request.traceFile === undefined) return;
    fs.appendFileSync(request.traceFile, `${JSON.stringify({ kind, value })}\n`, 'utf8');
  };

  const deadline = Date.now() + request.timeoutMs;
  const calls = new Map<string, EvalToolCall>();
  const usages: (TurnTokens | undefined)[] = [];
  let commands: readonly Fields[] = [];
  let isOpened = false;
  let sessionId = '';
  let mode = '';
  let session: AntigravityReadOnlySession | undefined;
  let lastPrompt: Promise<unknown> = Promise.resolve();

  const acp = new Acp(
    file,
    request.cwd,
    {
      update: (params) => {
        const update = record(params.update);
        trace('update', update);
        if (sessionId !== '' && params.sessionId !== sessionId) return;
        if (update.sessionUpdate === 'available_commands_update') {
          commands = rows(update.availableCommands);
        }
        if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
          const id = str(update.toolCallId);
          calls.set(id, mergeCall(calls.get(id), describeCall(update)));
        }
        if (update.sessionUpdate === 'current_mode_update') mode = str(update.currentModeId);
        session?.observe(update);
      },
      question: async (params) => {
        trace('question', params);
        return { action: 'cancel' };
      },
      permission: async (params) => {
        trace('permission', params);
        return session?.deny(params);
      },
      closed: (reason) => {
        trace('closed', reason);
        session?.closed(reason);
      },
    },
    jail.wrap,
  );

  try {
    trace('capabilities', await acp.initialize());
    const started = await acp.request('session/new', { cwd: request.cwd, mcpServers: [] });
    trace('session/new', started);
    sessionId = str(started.sessionId);
    if (!rows(record(started.models).availableModels).some((item) => item.modelId === modelId)) {
      throw new EnvironmentProblemError(`会話で使えるモデルの一覧に${modelId}が無い`);
    }
    await acp.request('session/set_model', { sessionId, modelId });
    await acp.request('session/set_mode', { sessionId, modeId: REVIEW_MODE });
    mode = REVIEW_MODE;
    isOpened = true;

    session = new AntigravityReadOnlySession({
      sessionId,
      mode: () => mode,
      blocked: () => findPermissionGrant(home),
      prompt: async (text) => {
        const index = usages.push(undefined) - 1;
        const reply = acp.request('session/prompt', {
          sessionId,
          prompt: [{ type: 'text', text }],
        });
        lastPrompt = reply.then(
          (result) => {
            trace('session/prompt', result);
            usages[index] = readTokens(record(result.usage));
          },
          () => undefined,
        );
        const result = await reply;
        await lastPrompt;
        return {
          stopReason: str(result.stopReason),
          totalTokens: usages[index]?.totalTokens,
        };
      },
      cancel: () => acp.cancel(sessionId),
    });

    const startedAt = Date.now();
    const result = await session.ask(`${request.prompt}\n\n${NO_COMMAND_NOTE}`, {
      timeoutMs: Math.max(1, deadline - startedAt),
    });
    const latencyMs = Date.now() - startedAt;
    // 期限で止めたターンの利用量は、止まったときの応答に入っている
    await lastPrompt;
    return {
      response: result.ok ? result.text : '',
      latencyMs,
      turnTokens: sumTokens(usages),
      toolCalls: [...calls.values()],
      deniedCount: session.deniedCount(),
      environment: { version, modelId, skills: countUserSkills(home, commands), mcpServers },
      error: result.ok ? undefined : `${result.kind}: ${result.reason}`,
    };
  } catch (error) {
    if (isOpened || error instanceof EnvironmentProblemError) throw error;
    // 依頼を送る前の失敗は、候補の出来ではなくログインや接続の問題
    throw new EnvironmentProblemError(error instanceof Error ? error.message : String(error));
  } finally {
    acp.dispose();
  }
}
