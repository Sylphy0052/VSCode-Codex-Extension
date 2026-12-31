/** 引き継いだ前の会話の記録を、AIが読む長さの文にする。 */
import { CLI_NAMES } from '../../shared/model';
import { toLabel } from '../label';
import { toPast } from '../peers/words';
import type { Generation, Lineage, Voice, Who } from './chain';

/** 返す文の長さの目安。 */
const MAX_LIST = 6_000;
const MAX_DETAIL = 10_000;
const MAX_HIT = 400;
const MAX_FOLDER = 120;
const MAX_WORDS = 10;
/** 一覧で、利用者の始めの頼みを出す長さ。収まるまで短くする。 */
const FIRST_LENGTHS = [160, 80, 40];
/** 詳しい中身で、1件を出す長さ。[利用者と申し送り、ほか] */
const VOICE_LENGTHS: [number, number][] = [
  [6_000, 1_500],
  [4_000, 500],
  [3_000, 200],
  [1_500, 0],
  [500, 0],
  [150, 0],
];

const WHO_NAMES: Record<Who, string> = {
  user: '利用者',
  ai: 'AI',
  peer: '別の会話から届いた文',
  auto: '自動で送られた文',
  letter: '別の会話へ送った文',
  plan: 'AIの計画',
  note: '次の会話への申し送り',
};

/** 手元の時刻で、分まで。 */
function stamp(at: number | undefined): string {
  if (at === undefined) return '?';
  const two = (value: number): string => String(value).padStart(2, '0');
  const day = new Date(at);
  const date = [day.getFullYear(), two(day.getMonth() + 1), two(day.getDate())].join('-');
  return `${date} ${two(day.getHours())}:${two(day.getMinutes())}`;
}
const short = (text: string, max: number): string => toLabel(toPast(text), max);
function cut(text: string, max: number): string {
  const letters = [...text];
  return letters.length <= max
    ? text
    : `${letters.slice(0, max).join('')}…（残り${letters.length - max}字）`;
}
const taskIn = (text: string | undefined): string | undefined =>
  text === undefined ? undefined : /^作業: ?(.+)$/m.exec(text)?.[1];

/** その会話で始めにしたこと。引き継いで始めたなら、渡された作業。 */
function startOf({ voices }: Generation, before: Generation | undefined): string {
  const first = voices.find(({ who }) => who === 'user')?.text;
  const task = taskIn(first);
  if (task !== undefined) return `引き継いだ作業: ${task}`;
  const given = before?.voices.map(({ who, text }) => (who === 'note' ? taskIn(text) : undefined));
  const handed = given?.find((each) => each !== undefined);
  if (handed !== undefined) return `引き継いだ作業: ${handed}`;
  return first === undefined ? '始めの作業の記録が無い' : `始めの頼み: ${first}`;
}

function headOf(generation: Generation): string {
  const { from, to, cli, problem } = generation;
  return [
    `${stamp(from)}〜${stamp(to)}`,
    ...(cli === undefined ? [] : [CLI_NAMES[cli]]),
    ...(problem === undefined ? [] : [`記録に欠けがある: ${short(problem, MAX_HIT)}`]),
  ].join(' / ');
}

/** 会話の一覧。古い順。 */
export function listLineage({ generations, isCut }: Lineage): string {
  const origin = generations[0];
  const isWhole = !isCut && origin?.problem === undefined;
  const rows = (max: number): string[] =>
    generations.map((each, index) => {
      const start = toLabel(startOf(each, generations[index - 1]), max);
      const me = index === generations.length - 1 ? '（この会話）' : '';
      return `G${index + 1}${me} ${headOf(each)} / ${start}`;
    });
  const lengthOf = (lines: string[]): number => lines.join('\n').length;
  const fitting = FIRST_LENGTHS.map(rows).find((lines) => lengthOf(lines) <= MAX_LIST);
  let lines = fitting ?? rows(FIRST_LENGTHS.at(-1) ?? 0);
  if (lengthOf(lines) > MAX_LIST) {
    // 始めの目的と、最近の流れを残す
    const [first = '', ...rest] = lines;
    while (rest.length > 1 && lengthOf([first, ...rest]) > MAX_LIST) rest.shift();
    lines = [first, `（G2〜G${generations.length - rest.length}は省いた）`, ...rest];
  }
  return [
    `引き継ぎでつながる会話は${generations.length}個。古い順。`,
    ...(isCut ? ['これより前は、多すぎるので省いた。'] : []),
    ...(origin === undefined
      ? []
      : [
          `${isWhole ? '最初の目的' : 'たどれた中で最初の目的'}: ${toLabel(startOf(origin, undefined), 500)}`,
        ]),
    '',
    ...lines,
  ].join('\n');
}

/** 1つの会話の、発言と申し送り。 */
export function showGeneration({ generations }: Lineage, number: number): string {
  const shown = generations[number - 1];
  if (shown === undefined) return '';
  const { id, folder } = shown;
  const head = [
    `G${number} ${headOf(shown)}`,
    `会話の番号: ${id}`,
    ...(folder === undefined ? [] : [`作業場所: ${short(folder, MAX_FOLDER)}`]),
  ];
  if (shown.voices.length === 0) {
    const isMissing = shown.problem === undefined;
    const why = isMissing ? '発言の記録が無い。' : '発言の記録が無いか、読めない。';
    return [...head, why].join('\n');
  }
  const isKept = ({ who }: Voice): boolean => ['user', 'note', 'plan'].includes(who);
  // 残すと決めた物が無ければ、ある物を出す
  const hasKept = shown.voices.some(isKept);
  const isMain = (voice: Voice): boolean => !hasKept || isKept(voice);
  const blocks = ([main, other]: [number, number]): string[] =>
    shown.voices.flatMap((voice) => {
      const max = isMain(voice) ? main : other;
      return max === 0
        ? []
        : [`[${labelOf(voice)}]\n${cut(voice.text.replace(LABEL, '・$&'), max)}`];
    });
  const lengthOf = (parts: string[]): number => parts.join('\n\n').length;
  const fitting = VOICE_LENGTHS.map((lengths) => ({ lengths, parts: blocks(lengths) })).find(
    ({ parts }) => parts.length > 0 && lengthOf(parts) <= MAX_DETAIL,
  );
  const parts = fitting?.parts ?? blocks([150, 0]);
  while (parts.length > 2 && lengthOf(parts) > MAX_DETAIL) {
    parts.splice(Math.floor(parts.length / 2), 1);
  }
  const hidden = shown.voices.length - parts.length;
  const rest = hidden === 0 ? [] : [`（ほかに${hidden}件を省いた。queryで探せる）`];
  return [...head, '', parts.join('\n\n'), ...rest].join('\n');
}

/** 中身の行のうち、誰の文かの見出しに見える物。 */
const LABEL = new RegExp(`^[^\\S\\n]*[[［](?:${Object.values(WHO_NAMES).join('|')})`, 'gm');
const labelOf = ({ who, at }: Voice): string =>
  at === undefined ? WHO_NAMES[who] : `${WHO_NAMES[who]} ${stamp(at)}`;
const plain = (text: string): string => text.normalize('NFKC').toLowerCase();

interface Hit {
  generation: number;
  voice: Voice;
  line: string;
  score: number;
}

/** 語を含む行を、多く含む順、新しい順に選び、古い順に並べる。 */
export function searchLineage({ generations }: Lineage, query: string, only?: number): string {
  const words = [...new Set(plain(query).split(/\s+/))].filter((each) => each !== '');
  const wanted = words.slice(0, MAX_WORDS);
  const hits: Hit[] = [];
  /** 申し送りの行と、最後に出た会話。続けて引き継いだ同じ行は、初めに書かれた1つだけを出す。 */
  const noted = new Map<string, number>();
  generations.forEach(({ voices }, index) => {
    if (only !== undefined && index !== only - 1) return;
    // この会話に最後に届いた文は、今答えようとしている問いそのもの
    const asked = ({ who }: Voice): boolean => ['user', 'peer', 'auto'].includes(who);
    const last = index === generations.length - 1 ? voices.findLastIndex(asked) : -1;
    for (const voice of last < 0 ? voices : voices.slice(0, last)) {
      for (const line of voice.text.split('\n').map((each) => each.trim())) {
        const flat = plain(line);
        const score = wanted.filter((word) => flat.includes(word)).length;
        if (score === 0) continue;
        if (voice.who === 'note') {
          const before = noted.get(line);
          noted.set(line, index);
          if (before !== undefined && before >= index - 1) continue;
        }
        hits.push({ generation: index + 1, voice, line, score });
      }
    }
  });
  const problems = generations.flatMap(({ problem }, index) =>
    problem === undefined ? [] : [`G${index + 1}`],
  );
  const unread =
    problems.length === 0
      ? []
      : [`記録に欠けがあり、全部は探せていない会話: ${problems.join('、')}`];
  if (hits.length === 0) {
    const where = only === undefined ? `${generations.length}個の会話` : `G${only}`;
    return [
      `${where}の記録に、どの語も見つからない。短い語や別の言い方で探し直す。`,
      ...unread,
    ].join('\n');
  }
  const ranked = [...hits].reverse().sort((a, b) => b.score - a.score);
  const chosen = new Set<Hit>();
  let size = 0;
  for (const hit of ranked) {
    size += Math.min(hit.line.length, MAX_HIT) + 40;
    if (size > MAX_DETAIL) break;
    chosen.add(hit);
  }
  const shown = hits.filter((hit) => chosen.has(hit));
  const lines = shown.map(
    ({ generation, voice, line }) =>
      `G${generation} [${labelOf(voice)}] ${around(line, wanted, MAX_HIT)}`,
  );
  const hidden = hits.length - shown.length;
  return [
    `語を含む行が${hits.length}件。古い順。前後の文は、generationを渡して読む。`,
    ...(hidden === 0 ? [] : [`語の少ない物と古い物から${hidden}件を省いた。語を足すと絞れる。`]),
    ...unread,
    '',
    ...lines,
  ].join('\n');
}

/** 初めに当たった語の周り。 */
function around(line: string, words: string[], max: number): string {
  if (line.length <= max) return line;
  const flat = plain(line);
  const at = Math.min(...words.map((word) => flat.indexOf(word)).filter((found) => found >= 0));
  // 字の形をそろえると長さが変わるので、元の文での位置に直す
  let near = 0;
  let passed = 0;
  for (const letter of line) {
    if (passed >= at) break;
    passed += plain(letter).length;
    near += letter.length;
  }
  const from = Math.max(0, Math.min(near - max / 4, line.length - max));
  const part = line.slice(from, from + max).replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g, '');
  return `${from > 0 ? '…' : ''}${part}${from + max < line.length ? '…' : ''}`;
}
