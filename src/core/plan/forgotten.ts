/** 承認のツールを使わずに、応答の本文で計画の承認を求めた文を見つける。 */
import type { Item } from '../../shared/model';

/** 承認を求める言い回し。応答の最後の数行だけを見る。 */
const CAN = '(?:よい|良い|いい|よろしい|大丈夫|構わない|問題(?:は)?ない)';
const YOURS = '(?:ご|(?:あなた|利用者|ユーザー)の)';
const ASKING = new RegExp(
  [
    `(?:進めて|着手して|始めて|開始して|実装して|実行して|変更して|作業して)も?${CAN}`,
    '承認(?:を(?:お願い|求める|求めます|いただ|頂|もらえ|ください)|して(?:ください|いただ|頂|もらえ|よい|ほし)|いただけ)',
    // 「PRはレビューの承認待ち」のような状況の報告とは分ける
    `(?:^|[。、！!？?*・\\n-]\\s*|(?:計画|方針|進め方|手順|案)(?:の|への|に(?:は)?)?)${YOURS}?承認(?:を?(?:お待ち|待ち(?!の)|待つ|待って[いお])|が必要)`,
    `(?:着手|実装|変更|作業|進める)[^。\\n]{0,12}(?:${YOURS}|(?<!の))承認が必要`,
    `(?:計画|方針|進め方|手順|案)で(?:も)?(?:${CAN}|進めて|お願い)`,
    '(?:shall|should|may|can) I (?:proceed|go ahead|start|begin)',
    '(?:please|do you|could you) approve',
    'does (?:this|the) (?:plan|approach) (?:look|sound)',
  ].join('|'),
  'i',
);
const PLAN = /計画|方針|進め方|手順|実装案|変更案|\b(?:plan|approach|proposal)\b/i;
/** 見出しの行か、行の全体を太字にした物。 */
const HEADING = /^\s*(?:#{1,6}\s+|\*\*[^*]+\*\*[:：]?\s*$)/;
const ENTRY = /^\s*(?:[-*・]\s+|・|\d+[.)．]\s*|\|)/;
const MIN_ENTRIES = 2;
const LAST_LINES = 3;

/** 引用した言葉は、今の求めではない。 */
const QUOTED = /「[^」]*」|"[^"]*"|`[^`]*`/g;

const linesOf = (text: string): string[] => text.split('\n').filter((line) => line.trim() !== '');

/** 見出しに計画とあるか、最後に計画の承認を求めていて、手順が並んでいるか。 */
function isPlan(text: string, asking: string): boolean {
  const lines = linesOf(text);
  const isNamed = PLAN.test(asking) || lines.some((line) => HEADING.test(line) && PLAN.test(line));
  return isNamed && lines.filter((line) => ENTRY.test(line)).length >= MIN_ENTRIES;
}

/** 応答の本文にある、承認を求めている計画。無ければundefined。 */
export function forgottenPlan(items: readonly Item[]): string | undefined {
  const start = items.findLastIndex(
    ({ kind }) => kind === 'user' || kind === 'plan' || kind === 'question',
  );
  const texts = items.slice(start + 1).flatMap((item) => (item.kind === 'text' ? item.text : []));
  const last = texts.at(-1);
  if (last === undefined) return undefined;
  const asking = linesOf(last).slice(-LAST_LINES).join('\n');
  if (!ASKING.test(asking.replace(QUOTED, ''))) return undefined;
  if (isPlan(last, asking)) return last;
  // 計画を書いた後で、別の文として承認を求めることがある
  const whole = texts.slice(-2).join('\n\n');
  return isPlan(whole, asking) ? whole : undefined;
}
