import { NO_SEARCH_RESULTS, type ChatItem } from '../appserver/chatState';

/** 圧縮の境目に付く情報。通知と会話記録でキーの書き方が違うため、読み取った値で受け取る。 */
export interface CompactionBoundary {
  /** 境目の行の`uuid`。応答中に出した項目と、記録から組み立てた項目が同じIDになる。 */
  id: string;
  trigger: unknown;
  tokensBefore: unknown;
  tokensAfter: unknown;
}

const TRIGGER_LABELS: ReadonlyMap<string, string> = new Map([
  ['auto', '自動'],
  ['manual', '手動'],
]);

/** 圧縮に関する項目のID。 */
export function compactionItemId(id: string): string {
  return 'compaction:' + id;
}

/** 圧縮の境目（`compact_boundary`）を会話の項目にする。応答中の通知と会話記録の両方で使う。 */
export function compactionBoundaryItem(boundary: Readonly<CompactionBoundary>): ChatItem {
  const { trigger, tokensBefore, tokensAfter } = boundary;
  const bits: string[] = [];
  if (typeof trigger === 'string' && trigger !== '') {
    bits.push(TRIGGER_LABELS.get(trigger) ?? trigger);
  }
  if (isTokenCount(tokensBefore) && isTokenCount(tokensAfter)) {
    bits.push(`${String(tokensBefore)} → ${String(tokensAfter)} トークン`);
  }
  return {
    id: compactionItemId(boundary.id),
    kind: 'contextCompaction',
    text: '',
    detail: bits.join(' ・ '),
    // 見出しが「会話を圧縮しました」なので、状態を重ねて出すと冗長になる
    status: undefined,
    turnId: undefined,
    diffs: [],
    searchResults: NO_SEARCH_RESULTS,
  };
}

function isTokenCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}
