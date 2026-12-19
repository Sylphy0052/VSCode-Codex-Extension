/** 候補1つへ1ターン頼み、結果を同じ形にそろえる（Issue #2631、#2642）。 */

import type { TurnTokens } from '../../../src/provider/turnUsage';
import type { EvalToolCall } from '../secondOpinionEval/types';
import { runCodexTurn } from '../secondOpinionEval/codexTurn';

import { runAntigravityTurn } from './antigravityTurn';
import { estimateCostUsd, type Candidate, type EvalProvider } from './candidates';
import { runClaudeTurn } from './claudeTurn';
import type { AntigravityEnvironment, TurnRecord } from './types';
import { copyWorkspace, findOutsideReads } from './workspace';

/** 1ターンの期限。`agent.docReview.timeoutSeconds`の既定と同じ。 */
export const TURN_TIMEOUT_MS = 600_000;

export type TurnOutcome = Omit<
  TurnRecord,
  'key' | 'phase' | 'round' | 'aspect' | 'candidate' | 'documentId'
>;

export interface TurnInput {
  candidate: Pick<Candidate, 'provider' | 'model' | 'effort'>;
  /** 複製元の作業フォルダー。 */
  workspace: string;
  prompt: string;
  traceFile?: string | undefined;
}

function countWebSearches(calls: readonly EvalToolCall[]): number {
  return calls.filter((call) => call.kind === 'webSearch').length;
}

interface ProviderResult {
  response: string;
  latencyMs: number;
  turnTokens: TurnTokens | undefined;
  cacheWrite5mTokens: number | undefined;
  cliCostUsd: number | undefined;
  toolCalls: EvalToolCall[];
  deniedCount: number;
  environment?: AntigravityEnvironment;
  error?: string | undefined;
}

type ProviderRequest = Parameters<typeof runAntigravityTurn>[0];

async function runProvider(
  provider: EvalProvider,
  request: ProviderRequest,
): Promise<ProviderResult> {
  if (provider === 'claude') return runClaudeTurn(request);
  const missing = { cacheWrite5mTokens: undefined, cliCostUsd: undefined };
  if (provider === 'antigravity') return { ...(await runAntigravityTurn(request)), ...missing };
  const { traceFile, ...rest } = request;
  const result = await runCodexTurn({
    ...rest,
    ...(traceFile === undefined ? {} : { traceFile }),
    researchOnly: true,
  });
  return { ...result, ...missing, turnTokens: result.turnTokens, deniedCount: 0 };
}

export async function runTurn(input: TurnInput): Promise<TurnOutcome> {
  const { provider, model, effort } = input.candidate;
  const copy = await copyWorkspace(input.workspace);
  try {
    const startedAt = new Date().toISOString();
    const request = {
      cwd: copy.dir,
      prompt: input.prompt,
      model,
      effort,
      timeoutMs: TURN_TIMEOUT_MS,
      ...(input.traceFile === undefined ? {} : { traceFile: input.traceFile }),
    };
    const result = await runProvider(provider, request);
    const webSearches = countWebSearches(result.toolCalls);
    const reads = findOutsideReads(result.toolCalls, copy.dir, provider);
    const filesChanged = await copy.isChanged();
    const tokens = result.turnTokens;
    const cost =
      tokens === undefined
        ? undefined
        : estimateCostUsd({
            provider,
            model,
            tokens,
            cacheWrite5mTokens: result.cacheWrite5mTokens,
            webSearches,
          });
    return {
      model,
      effort,
      startedAt,
      latencyMs: result.latencyMs,
      response: result.response,
      tokens: tokens ?? null,
      cacheWrite5mTokens: result.cacheWrite5mTokens ?? null,
      costUsd: cost ?? null,
      cliCostUsd: result.cliCostUsd ?? null,
      toolCalls: result.toolCalls,
      webSearches,
      deniedCount: result.deniedCount,
      ...reads,
      ...(result.environment === undefined ? {} : { environment: result.environment }),
      filesChanged,
      valid: reads.outsidePaths.length === 0,
      error: result.error ?? null,
    };
  } finally {
    await copy.dispose();
  }
}
