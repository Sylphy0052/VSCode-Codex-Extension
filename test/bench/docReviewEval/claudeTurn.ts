/**
 * 実物の`claude`で、文書レビューと同じ条件の1ターンを走らせる（Issue #2631）。
 *
 * 本番の経路は`openReadOnlySession` → `ClaudeChatViewManager.openTaskSession` →
 * `ClaudeStreamSession`。画面を通さず、同じ接続の部品へ同じ起動引数と承認の扱いを渡す。
 * 本番と違うのは、会話の記録をディスクへ残さない引数を足す点だけ。
 */

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';

import type { ChatState } from '../../../src/appserver/chatState';
import { RESEARCH_ONLY_CLAUDE_ARGS } from '../../../src/claude/researchOnlyArgs';
import { ClaudeStreamSession } from '../../../src/claude/streamSession';
import type { Logger } from '../../../src/log';
import type { ApprovalHandlerResult } from '../../../src/orchestrator/taskSession';
import type { TurnTokens } from '../../../src/provider/turnUsage';
import { consumeNdjson } from '../../../src/util/ndjson';

import type { EvalToolCall } from '../secondOpinionEval/types';

const CLAUDE_BIN = process.env['CLAUDE_BIN'] ?? 'claude';
/** 承認の要求のうち通すツール（`src/readOnlySession/readOnlySession.ts`と同じ）。 */
const ALLOWED_TOOL = 'WebSearch';
const DENY_MESSAGE = 'この会話では変更や質問はできません。読み取りとWeb検索だけで答えてください';
const NON_TOOL_ITEM_KINDS: ReadonlySet<string> = new Set([
  'agentMessage',
  'reasoning',
  'userMessage',
]);

export interface ClaudeTurnRequest {
  cwd: string;
  prompt: string;
  model: string;
  effort: string;
  timeoutMs: number;
  /** 指定すると、CLIの標準出力をそのまま書き出す。 */
  traceFile?: string | undefined;
}

export interface ClaudeTurnResult {
  response: string;
  latencyMs: number;
  turnTokens: TurnTokens | undefined;
  /** キャッシュ書き込みのうち5分保持の分。応答に無ければ`undefined`。 */
  cacheWrite5mTokens: number | undefined;
  /** CLIが出した換算額。単価表の計算と突き合わせるために残す。 */
  cliCostUsd: number | undefined;
  toolCalls: EvalToolCall[];
  deniedCount: number;
  error?: string;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** 標準出力から、最後の`result`を取り出す。`ChatState`には残らない内訳を読むため。 */
function lastResultMessage(stdout: string): Record<string, unknown> | undefined {
  return consumeNdjson(`${stdout}\n`)
    .values.filter((value) => value['type'] === 'result')
    .at(-1);
}

/**
 * このスクリプトをClaude Codeの中から起動すると、親の会話の環境変数が子へ渡る。
 * VS Codeから起動する本番には無いので外す。設定ディレクトリの指定だけは残す。
 */
export function removeInheritedClaudeEnv(env: NodeJS.ProcessEnv): void {
  for (const key of Object.keys(env)) {
    if (/^CLAUDE/u.test(key) && key !== 'CLAUDE_CONFIG_DIR') delete env[key];
  }
}

export async function runClaudeTurn(request: ClaudeTurnRequest): Promise<ClaudeTurnResult> {
  let stdout = '';
  let deniedCount = 0;
  const errors: string[] = [];
  const log: Logger = {
    info: () => undefined,
    warn: (message) => errors.push(String(message)),
    error: (message) => errors.push(String(message)),
    show: () => undefined,
  };
  let onState: ((state: ChatState) => void) | undefined;

  const session = new ClaudeStreamSession(
    () => CLAUDE_BIN,
    log,
    (state) => onState?.(state),
    () => undefined,
    () => undefined,
    (_approval, rawParams): Promise<ApprovalHandlerResult> => {
      if (rawParams['tool_name'] === ALLOWED_TOOL) {
        return Promise.resolve({ kind: 'auto', decision: 'accept' });
      }
      deniedCount += 1;
      return Promise.resolve({ kind: 'auto', decision: 'decline', message: DENY_MESSAGE });
    },
    (command, args, options) => {
      const child = spawn(command, [...args], { ...options, stdio: ['pipe', 'pipe', 'pipe'] });
      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('latin1');
      });
      return child;
    },
  );
  session.setSuppressSkillRetro(true);

  const startedAt = Date.now();
  let failure: string | undefined;
  try {
    session.start({
      cwd: request.cwd,
      target: { kind: 'new' },
      sessionId: randomUUID(),
      config: {
        model: request.model,
        effort: request.effort,
        permissionMode: 'manual',
        agent: '',
        additionalArgs: [...RESEARCH_ONLY_CLAUDE_ARGS, '--no-session-persistence'],
      },
    });
    failure = await new Promise<string | undefined>((resolve) => {
      let sawBusy = false;
      const timer = setTimeout(
        () => resolve(`${request.timeoutMs / 1000}秒以内に終わりませんでした`),
        request.timeoutMs,
      );
      onState = (state) => {
        if (state.busy) {
          sawBusy = true;
          return;
        }
        if (!sawBusy) return;
        clearTimeout(timer);
        resolve(state.turnFailed ? `ターンが失敗しました: ${errors.join(' / ')}` : undefined);
      };
      session.send(request.prompt);
    });
  } finally {
    onState = undefined;
    session.dispose();
  }

  const state = session.getState();
  // 文字の途中で切れた塊をまとめてから戻す
  const raw = Buffer.from(stdout, 'latin1').toString('utf8');
  if (request.traceFile !== undefined) fs.writeFileSync(request.traceFile, raw, 'utf8');
  const result = lastResultMessage(raw);
  const cacheCreation = asRecord(asRecord(result?.['usage'])?.['cache_creation']);
  return {
    response: state.turnResultText,
    latencyMs: Date.now() - startedAt,
    turnTokens: state.turnTokens,
    cacheWrite5mTokens: asNumber(cacheCreation?.['ephemeral_5m_input_tokens']),
    cliCostUsd: asNumber(result?.['total_cost_usd']),
    toolCalls: state.items
      .filter((item) => !NON_TOOL_ITEM_KINDS.has(item.kind))
      .map((item) => ({ kind: item.kind, detail: item.detail, status: item.status })),
    deniedCount,
    ...(failure === undefined ? {} : { error: failure }),
  };
}
