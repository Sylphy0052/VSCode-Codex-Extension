/** Codexの`thread/tokenUsage/updated`（会話の累計）から、増えた分を出す（0.180.0で確かめた形）。 */
import type { Tokens } from '../../shared/spent';
import { record, text, type Raw } from './raw';

const FIELDS = [
  'inputTokens',
  'cachedInputTokens',
  'cacheWriteInputTokens',
  'outputTokens',
] as const;
type Counts = Record<(typeof FIELDS)[number], number>;

function countsOf(usage: Raw): Counts {
  const count = (key: keyof Counts): number => {
    const value = usage[key];
    return typeof value === 'number' && Number.isFinite(value) ? value : 0;
  };
  return {
    inputTokens: count('inputTokens'),
    cachedInputTokens: count('cachedInputTokens'),
    cacheWriteInputTokens: count('cacheWriteInputTokens'),
    outputTokens: count('outputTokens'),
  };
}
/** Codexの入力だけは、キャッシュから読んだ分を含む。 */
const toTokens = (counts: Counts): Tokens => ({
  input: Math.max(0, counts.inputTokens - counts.cachedInputTokens),
  cacheRead: counts.cachedInputTokens,
  cacheWrite: counts.cacheWriteInputTokens,
  output: counts.outputTokens,
});

/** 1つのプロセスで動く会話の、使った量。下位のエージェントと題は、別の会話の番号で届く。 */
export class CodexUsage {
  private readonly totals = new Map<string, Counts>();
  /** 会話ごとの、動いている応答の番号。 */
  private readonly turns = new Map<string, string>();
  /** 下位のエージェントのモデル。 */
  private readonly models = new Map<string, string>();

  modelOf(threadId: string): string {
    return this.models.get(threadId) ?? '';
  }

  /** 増えた分があれば返す。 */
  watch(method: string, params: Raw): Tokens | undefined {
    const id = text(params['threadId']);
    const item = record(params['item']);
    if (item['type'] === 'subAgentActivity' && text(item['model']) !== '') {
      this.models.set(text(item['agentThreadId']), text(item['model']));
    }
    switch (method) {
      case 'thread/settings/updated': {
        const model = text(record(params['threadSettings'])['model']);
        if (model !== '') this.models.set(id, model);
        return undefined;
      }
      case 'turn/started':
        this.turns.set(id, text(record(params['turn'])['id']));
        return undefined;
      case 'turn/completed':
        this.turns.delete(id);
        return undefined;
      case 'thread/tokenUsage/updated':
        return this.onTotal(id, text(params['turnId']), record(params['tokenUsage']));
    }
    return undefined;
  }

  private onTotal(id: string, turnId: string, usage: Raw): Tokens | undefined {
    const before = this.totals.get(id);
    const now = countsOf(record(usage['total']));
    this.totals.set(id, now);
    // 会話を開き直すと、前の応答の累計がもう1度届く
    if (this.turns.get(id) !== turnId) return undefined;
    // 前の累計が無いか減っていれば、最後の1回の分だけが確か
    if (before === undefined || FIELDS.some((key) => now[key] < before[key])) {
      return toTokens(countsOf(record(usage['last'])));
    }
    const more = (key: keyof Counts): number => now[key] - before[key];
    return toTokens({
      inputTokens: more('inputTokens'),
      cachedInputTokens: more('cachedInputTokens'),
      cacheWriteInputTokens: more('cacheWriteInputTokens'),
      outputTokens: more('outputTokens'),
    });
  }
}
