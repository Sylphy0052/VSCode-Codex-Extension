/**
 * 公開の操作の前後に付けてよい、読むだけのコマンド。
 *
 * 公開と一緒に、聞かれずに囲いの外で動き、出た文はAIへ返る。読むだけに見えても、変数を書き換える物（`printf -v`）、
 * 設定しだいで別のコマンドを動かす物（`git status`）、囲いが隠す認証情報を出せる物（リンクの先を読む`cat`、`jq env`）がある。
 * ファイルは読ませず、前のコマンドの出力を絞る物と、過去の公開によく付いていた物だけを、引数の並びまで挙げる。
 * 挙げていない物は、公開と分けて実行させる。
 */
import type { Step } from '../review/shell';

/** 引数の並び。改行でつないだ文で見る。 */
const toShape = (source: string): RegExp => new RegExp(`^(?:${source})$`);
const NOTHING = toShape('');

/** `sed`の文のうち、書き出しもほかのコマンドも動かさない形。 */
const SED_SCRIPT = String.raw`[\d,$]*[pdq]|s([/|#,])(?:(?!\1)[^\\;\n]|\\.)*\1(?:(?!\1)[^\\;\n]|\\.)*\1[gpI\d]*`;
/** 前のコマンドの出力を絞る物。ファイルの名前は受けない。 */
const FILTERS: ReadonlyMap<string, RegExp> = new Map([
  ['cat', NOTHING],
  ['wc', toShape('-[clmw]+')],
  ...['head', 'tail'].map((name) => [name, toShape(String.raw`(?:-\d+|-[nc]\n?\d+)?`)] as const),
  ...['grep', 'egrep', 'fgrep'].map(
    (name) => [name, toShape(String.raw`(?:-(?:[EFPcinovwx]+|[ABCm]\d+)\n)*(?!-)[^\n]+`)] as const,
  ),
  ['sed', toShape(String.raw`(?:-[nEr]+\n)*(?:${SED_SCRIPT})`)],
]);

const REVISION = String.raw`[\w./~^@+][\w./~^@+-]*`;
/** ghが中で使うjqの文。`env`と`$ENV`で環境変数を出せるので、項目をたどる形だけを受ける。 */
const PATHS = `(?:${[
  String.raw`\.\w*(?!\w)`,
  String.raw`"[^"\\\n]*"`,
  // `{名前: 値}`の名前
  String.raw`(?<!\w)[A-Za-z_]\w*(?=\s*:)`,
  String.raw`(?<!\w)(?:length|map|select|join|first|last|not|and|or|\d+)(?!\w|\s*:)`,
  String.raw`@[ct]sv|[=!]=`,
  String.raw`[ |,:()[\]{}<>+-]`,
].join('|')})+`;
const VALUE = String.raw`[\w,./][\w,./-]*`;
/** それだけで動く物。 */
const SAYINGS: ReadonlyMap<string, RegExp> = new Map([
  ['echo', /^/],
  ['true', NOTHING],
  ['pwd', NOTHING],
  // 長く待たせると、確かめた後に書き換える間ができる
  ['sleep', toShape(String.raw`\d{1,2}`)],
  [
    'git',
    toShape(
      String.raw`(?:-C\n[^\n]+\n)*rev-parse(?:\n(?:--(?:short(?:=\d+)?|abbrev-ref|verify|quiet|show-toplevel)|${REVISION}))*`,
    ),
  ],
  [
    'gh',
    toShape(
      String.raw`(?:pr|issue|run)\n(?:list|view|checks)(?:\n(?:--(?:json|state|head|base|limit|workflow|branch)[\n=]${VALUE}|(?:--jq|-q)[\n=]${PATHS}|[\w][\w./-]*))*`,
    ),
  ],
]);

const isNowhere = ({ text }: { text: string }): boolean => text === '/dev/null';
export const writesNothing = ({ writes }: Step): boolean => writes.every(isNowhere);
/** `<`の先が`/dev/tcp/…`なら、開くだけで外へつながる。 */
export const readsNothing = ({ reads }: Step): boolean => reads.every(isNowhere);

export function isReading(step: Step): boolean {
  const [head, ...rest] = step.words;
  if (head === undefined || head.isOpen || step.inner.length > 0) return false;
  if (!writesNothing(step) || !readsNothing(step)) return false;
  const shape =
    SAYINGS.get(head.text) ?? (step.source === undefined ? undefined : FILTERS.get(head.text));
  const isSettled =
    head.text === 'echo' || rest.every(({ text, isOpen }) => !isOpen && !text.includes('\n'));
  return isSettled && shape?.test(rest.map(({ text }) => text).join('\n')) === true;
}
