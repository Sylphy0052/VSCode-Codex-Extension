/** Claude Codeの応答の終わりの`modelUsage`（会話の累計）から、増えた分を出す（2.1.358で確かめた形）。 */
import type { Spent, Tokens, Totals } from '../../shared/spent';
import { record, type Raw } from './raw';

const FIELDS = ['input', 'cacheRead', 'cacheWrite', 'output'] as const;
const count = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;

const totalOf = (usage: Raw): Tokens => ({
  input: count(usage['inputTokens']),
  cacheRead: count(usage['cacheReadInputTokens']),
  cacheWrite: count(usage['cacheCreationInputTokens']),
  output: count(usage['outputTokens']),
  ...(typeof usage['costUSD'] === 'number' ? { costUsd: count(usage['costUSD']) } : {}),
});
/** この応答の、本体の分。モデルの名前と金額は付いていない。 */
const ownOf = (usage: Raw): Tokens => ({
  input: count(usage['input_tokens']),
  cacheRead: count(usage['cache_read_input_tokens']),
  cacheWrite: count(usage['cache_creation_input_tokens']),
  output: count(usage['output_tokens']),
});

function growth(now: Tokens, before: Tokens | undefined): Tokens {
  const more = (key: (typeof FIELDS)[number]): number =>
    Math.max(0, now[key] - count(before?.[key]));
  return {
    input: more('input'),
    cacheRead: more('cacheRead'),
    cacheWrite: more('cacheWrite'),
    output: more('output'),
    ...(now.costUsd === undefined
      ? {}
      : { costUsd: Math.max(0, now.costUsd - count(before?.costUsd)) }),
  };
}
const sumOf = (totals: Totals, key: (typeof FIELDS)[number]): number =>
  Object.values(totals).reduce((sum, each) => sum + count(each[key]), 0);

/**
 * beforeは、この会話の前の累計。累計が付いていなければundefinedを返し、前の累計は変えない。
 * 下請けのAIと、CLIが動いている間の質問と題の分は、次の累計に混ざるので、分けられない。
 */
export function countClaude(
  result: Raw,
  { before, isResumed }: { before: Totals | undefined; isResumed: boolean },
): { totals: Totals; spent: Spent[] } | undefined {
  const usages = Object.entries(record(result['modelUsage']));
  if (usages.length === 0) return undefined;
  const totals = Object.fromEntries(
    usages.map(([model, usage]) => [model, totalOf(record(usage))]),
  );
  const own = ownOf(record(result['usage']));
  if (before === undefined && isResumed) {
    // 拡張機能が数え始める前の分は入れない
    const [model = ''] = usages.length === 1 ? Object.keys(totals) : [];
    return { totals, spent: [{ model, ...own }] };
  }
  // 増えた分は、少なくともこの応答の本体の分がある。足りなければ、CLIが0から数え直している
  const isRestarted =
    before !== undefined &&
    FIELDS.some((key) => sumOf(totals, key) - sumOf(before, key) < own[key]);
  const base = isRestarted ? undefined : before;
  const spent = Object.entries(totals).map(([model, now]) => ({
    model,
    ...growth(now, base?.[model]),
  }));
  return { totals, spent };
}
