/**
 * 公開の操作の前後に付けてよい、読むだけのコマンド。
 *
 * 公開と一緒に、聞かれずに囲いの外で動く。読むだけに見えても、変数を書き換える物（`printf -v`）や、
 * 設定しだいで別のコマンドを動かす物（`git status`）があるので、よく付く物だけを、使ってよい指定まで挙げる。
 * 挙げていない物は、公開と分けて実行させる。
 */
import { operands } from '../review/finding';
import type { Step } from '../review/shell';

const NO_FLAGS = /^(?!)/;
const LETTERS = /^-[A-Za-z0-9]+$/;
/** 使ってよい指定。指定ではない語は、読むファイルか探す文なので、ここでは見ない。 */
const FLAGS: ReadonlyMap<string, RegExp> = new Map([
  ...['true', 'pwd', 'sleep'].map((name) => [name, NO_FLAGS] as const),
  ...['cat', 'wc', 'ls', 'grep', 'egrep', 'fgrep', 'rg', 'jq'].map(
    (name) => [name, LETTERS] as const,
  ),
  ...['head', 'tail'].map((name) => [name, /^-(?:\d+|[nc]\d*)$/] as const),
  ['echo', /^/],
  ['cut', /^-[bcdf]/],
  ['tr', /^-[cds]+$/],
]);

/** `%G`は、署名を確かめる別のコマンドを動かす。 */
const LOG =
  /^-(?:\d+|n\d*|-(?:oneline|graph|decorate|no-decorate|no-merges|first-parent)|-(?:format|pretty)=(?:(?!%G)[\s\S])*)$/;
const REV_PARSE = /^--(?:short(?:=\d+)?|abbrev-ref|verify|quiet|show-toplevel)$/;
const REVISION = /^[\w./~^@{}+][\w./~^@{}+-]*$/;
const GH_HEAD = /^(?:pr|issue|run) (?:list|view|checks)$/;
const GH =
  /^(?:--(?:json|jq|state|head|base|limit|workflow|branch)(?:=[\s\S]*)?|-[qsHBLb]|(?!-)[\s\S]*)$/;

/** `sed`の文のうち、書き出しもほかのコマンドも動かさない形。 */
const SED =
  /^(?:[\d,$]*[pdq]|s([/|#,])(?:(?!\1)[^\\;\n]|\\.)*\1(?:(?!\1)[^\\;\n]|\\.)*\1[gpI\d]*)$/;

function isQuietGit(args: readonly string[]): boolean {
  let from = 0;
  while (args[from] === '-C') from += 2;
  const [sub, ...rest] = args.slice(from);
  const flags = sub === 'log' ? LOG : sub === 'rev-parse' ? REV_PARSE : undefined;
  return flags !== undefined && rest.every((arg) => flags.test(arg) || REVISION.test(arg));
}

/** 別のホストのリポジトリは読ませない。つなぐだけで、語に入れた中身が外へ出る。 */
const isQuietGh = ([topic = '', action = '', ...rest]: readonly string[]): boolean =>
  GH_HEAD.test(`${topic} ${action}`) && rest.every((arg) => GH.test(arg) && !arg.includes('://'));

const isQuietSed = (args: readonly string[]): boolean => {
  const flags = args.filter((arg) => arg.startsWith('-'));
  const [script = ''] = operands(args);
  return flags.every((flag) => /^-[nEr]+$/.test(flag)) && SED.test(script);
};

function isQuiet(name: string, args: readonly string[]): boolean {
  if (name === 'git') return isQuietGit(args);
  if (name === 'gh') return isQuietGh(args);
  if (name === 'sed') return isQuietSed(args);
  const flags = FLAGS.get(name);
  return flags !== undefined && args.every((arg) => !/^-./.test(arg) || flags.test(arg));
}

const isNowhere = ({ text }: { text: string }): boolean => text === '/dev/null';
export const writesNothing = ({ writes }: Step): boolean => writes.every(isNowhere);
/** `<`の先が`/dev/tcp/…`なら、開くだけで外へつながる。 */
export const readsNothing = ({ reads }: Step): boolean => reads.every(isNowhere);

export function isReading(step: Step): boolean {
  const [head, ...rest] = step.words;
  if (head === undefined || head.isOpen || step.inner.length > 0) return false;
  const args = rest.map(({ text }) => text);
  return writesNothing(step) && readsNothing(step) && isQuiet(head.text, args);
}
