/** 候補1つへ1ターン頼み、2社の結果を同じ形にそろえる（Issue #2631）。 */

import type { EvalToolCall } from '../secondOpinionEval/types';
import { runCodexTurn } from '../secondOpinionEval/codexTurn';

import { estimateCostUsd, type Candidate } from './candidates';
import { runClaudeTurn } from './claudeTurn';
import type { TurnRecord } from './types';
import { copyWorkspace, outsidePathsIn } from './workspace';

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
    const result =
      provider === 'claude'
        ? await runClaudeTurn(request)
        : {
            ...(await runCodexTurn({ ...request, researchOnly: true })),
            cacheWrite5mTokens: undefined,
            cliCostUsd: undefined,
            deniedCount: 0,
          };
    const webSearches = countWebSearches(result.toolCalls);
    const outsidePaths = outsidePathsIn(result.toolCalls, copy.dir, provider);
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
      outsidePaths,
      filesChanged,
      valid: outsidePaths.length === 0,
      error: result.error ?? null,
    };
  } finally {
    await copy.dispose();
  }
}
