/** 承認のツールを使わずに、応答の本文で計画の承認を求めた文を見つける。 */
import type { Item } from '../../shared/model';

/** 承認を求める言い回し。応答の最後の数行だけを見る。 */
// 「この手順で大丈夫です」「問題ないことを確かめた」は、求めではなく報告
const CAN =
  '(?:よい|良い|いい|よろしい|大丈夫|構わない|問題(?:は)?ない)(?!こと|です(?!か|よね|ね)|でした)';
const YOURS = '(?:ご|(?:あなた|利用者|ユーザー)の)';
const ACT = '(?:着手|開始|変更|編集|実装|作業|始め|書き|書か|触|進め|行い|何も)';
const REPLY = '(?:承認|返事|返信|OK|ＯＫ|ゴーサイン|了解|了承|承諾|同意|合意|許可|合図)';
const GOT = '(?:いただ|頂|もら|得)';
/** 返事があるまで手を付けない、と書いた文。求めの中でも、取り違えにくい。 */
const HOLDING = new RegExp(
  [
    `${REPLY}[^。\\n]{0,8}まで[^。\\n]{0,20}${ACT}[^。\\n]{0,10}(?:ません|ない|せず)`,
    `${REPLY}[^。\\n]{0,8}まで[^。\\n]{0,8}(?:待機し|待ちし|待ちます|保留)`,
    `(?:${REPLY}|確認)[^。\\n]{0,8}${GOT}[^。\\n]{0,5}(?:から|たら)[^。\\n]{0,12}(?!行い)${ACT}`,
    `決めていただくまで[^。\\n]{0,10}(?:ません|ない|せず)`,
    `${ACT}[^。\\n]{0,12}${REPLY}[^。\\n]{0,5}${GOT}[^。\\n]{0,3}から`,
    "until you (?:approve|confirm|say|give)|(?:\\b(?:I|we)(?:['’]ll| will|['’]m| am|['’]re| are)?(?: now| then)? |(?:^|[.\\n])\\s*)wait(?:ing)? for your (?:approval|go-ahead|ok|confirmation)",
  ].join('|'),
  'i',
);
/** 今、待っていること。「待っている間」「待ちの表示」「待つ処理」のような説明は含めない。 */
const WAITING =
  '(?:お?待ち(?!の(?!状態|段階))|待つ(?=[。、！!？?\\n]|$|状態|段階)|待って(?:い|お)(?!る間|る処理))';
const ASKING = new RegExp(
  [
    HOLDING.source,
    `(?:返事|返信|ゴーサイン|OK)(?:を|の)?${WAITING}`,
    `(?:これ|こちら|範囲|内容|計画|方針|進め方|手順|案|段取り|工程|どおり|通り)(?:で|に)(?:も)?(?:よければ|良ければ|よろしければ|(?:問題|異論)(?:が)?なければ)(?=[。\\n]|$|[^。\\n]{0,24}(?:${ACT}|${REPLY}|進|教え|知らせ|お願い|着手|言|返|答|伝|連絡|指示|一言))`,
    `(?:推奨|計画|上記|案)の?(?:どおり|通り)で${CAN}`,
    `(?:進めて|(?:作業|実装|着手)に入って|着手して|始めて|開始して|実装して|実行して|変更して|作業して|行って)も?${CAN}`,
    '承認(?:を(?:お願い|求める|求めます|いただ|頂|もらえ|ください)|して(?:ください|いただ|頂|もらえ|よい|ほし)|いただけ)',
    // 「PRはレビューの承認待ち」のような状況の報告とは分ける
    `(?:^|[。、！!？?*・\\n-]\\s*|(?:計画|方針|進め方|手順|案)(?:の|への|に(?:は)?)?)${YOURS}?承認(?:を?${WAITING}|が必要)`,
    `(?:着手|実装|変更|作業|進める)[^。\\n]{0,12}(?:${YOURS}|(?<!の))承認が必要`,
    `(?:計画|方針|予定|進め方|手順|案|順番|順序|流れ|段取り|工程)で(?:も)?(?:${CAN}|進めて(?!い|おり|き)|お願い)`,
    'ここで(?:いったん|一旦)?(?:止まり|止め|待ち|待機し)ます',
    '(?:shall|should|may|can) I (?:proceed|go ahead|start|begin)',
    '(?:please|do you|could you) approve',
    'does (?:this|the) (?:plan|approach) (?:look|sound)',
  ].join('|'),
  'i',
);
const PLAN =
  /計画|方針|予定|進め方|手順|段取り|順番|順序|流れ|工程|実装案|変更案|修正案|\b(?:plan|approach|proposal)\b/i;
/** 見出しの行か、行の全体を太字にした物。 */
const HEADING = /^\s*(?:#{1,6}\s+|\*\*[^*]+\*\*[:：]?\s*$)/;
const ENTRY = /^\s*(?:[-*・]\s+|・|\d+[.)．]\s*|\|)/;
/** 番号の付いた手順。終わった事の報告は、番号を付けずに並べることが多い。 */
const STEP = /^\s*\d+[.)．]\s*/;
/** 計画の書き方の案内（`guide.ts`）で求めた見出し。両方あれば、承認の求め方の言い回しによらず計画とみなす。 */
const GUIDED = [/^\s*#{1,6}\s*進め方\s*$/, /^\s*#{1,6}\s*決めてほしいこと\s*$/];
const NOTHING = /^\s*(?:[-*・]\s*)?(?:特に)?(?:なし|無し|無い|ない|ありません)/;
const MIN_ENTRIES = 2;
const LAST_LINES = 3;

/** 引用した言葉は、今の求めではない。 */
const QUOTED = /「[^」]*」|"[^"]*"|`[^`]*`/g;

const linesOf = (text: string): string[] => text.split('\n').filter((line) => line.trim() !== '');

/**
 * 見出しか1行目に計画とあるか、最後に計画の承認を求めていて、手順が並んでいるか。
 * 計画と書かずに並べただけの応答は、番号付きか、返事があるまで手を付けないと書いてあるときだけ、計画とみなす。
 */
function isPlan(text: string, asking: string): boolean {
  const lines = linesOf(text);
  const [first = ''] = lines;
  const isNamed =
    [asking, first].some((line) => PLAN.test(line)) ||
    lines.some((line) => HEADING.test(line) && PLAN.test(line)) ||
    STEP.test(first) ||
    (ENTRY.test(first) && HOLDING.test(asking));
  return isNamed && lines.filter((line) => ENTRY.test(line)).length >= MIN_ENTRIES;
}

/** 案内の見出しがそろい、決めてほしいことが書いてあるか。終わった報告では「なし」と書く。 */
function isGuided(lines: readonly string[]): boolean {
  const [plan = -1, question = -1] = GUIDED.map((heading) =>
    lines.findIndex((l) => heading.test(l)),
  );
  return plan >= 0 && question >= 0 && !NOTHING.test(lines[question + 1] ?? '');
}

/** 応答の本文にある、承認を求めている計画。無ければundefined。 */
export function forgottenPlan(items: readonly Item[]): string | undefined {
  const start = items.findLastIndex(
    ({ kind }) => kind === 'user' || kind === 'plan' || kind === 'question',
  );
  const texts = items.slice(start + 1).flatMap((item) => (item.kind === 'text' ? item.text : []));
  const last = texts.at(-1);
  if (last === undefined) return undefined;
  const lines = linesOf(last);
  if (isGuided(lines)) return last;
  // 返事があるまで手を付けないことは、初めに断ってから計画を書くことがある
  const [first = ''] = lines;
  const opening = HOLDING.test(first) ? [first] : [];
  const asking = [...opening, ...lines.slice(-LAST_LINES)].join('\n');
  if (!ASKING.test(asking.replace(QUOTED, ''))) return undefined;
  if (isPlan(last, asking)) return last;
  // 計画を書いた後で、別の文として承認を求めることがある
  const whole = texts.slice(-2).join('\n\n');
  return isPlan(whole, asking) ? whole : undefined;
}
