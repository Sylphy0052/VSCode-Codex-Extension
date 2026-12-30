/** 入力欄の`@`と`/`。候補を出す所を見つけ、選んだ物を文に入れる。 */

/** 候補を出す所。fromからカーソルまでを、選んだ物に置き換える。 */
export interface Trigger {
  kind: 'file' | 'command';
  from: number;
  query: string;
}

/** 候補を探す長さの上限。空白の無い長い文を、ファイルの名前とみなさない。 */
const QUERY = /(?<![\w.@/])@([^\s@"]{0,200})$/;

/** カーソルの前が`@`か、文の始めの`/`なら、その場所。メールアドレスなどの`@`では出さない。 */
export function triggerAt(text: string, caret: number): Trigger | undefined {
  const before = text.slice(0, caret);
  const command = /^\/(\S*)$/.exec(before);
  if (command !== null) return { kind: 'command', from: 0, query: command[1] ?? '' };
  const file = QUERY.exec(before);
  if (file === null) return undefined;
  return { kind: 'file', from: file.index, query: file[1] ?? '' };
}

/** `@`で指せる名前か。`"`や改行のある名前は、途中で切れて別のファイルの指定や指示になる。 */
export function canMention(path: string): boolean {
  return !/["\p{Cc}\p{Cf}\u2028\u2029]/u.test(path);
}
/** 文の中で`@`が指しているかもしれない物。CLIは、囲みの中の`@`も読む。 */
export function mentionsIn(text: string): string[] {
  const found = text.matchAll(/(?<!\w)@(?:"([^"\n]+)"|([^\s"]+))/g);
  return [...new Set([...found].map(([, quoted, bare]) => quoted ?? bare ?? ''))];
}

/** `@`で指すファイル。空白があれば、CLIが1つのパスと読めるように囲む。 */
export function mentionOf(path: string): string {
  return /\s/.test(path) ? `@"${path}"` : `@${path}`;
}

/** 文の途中に入れる。前後の文とくっつくと、CLIが`@`や印を読めないことがある。 */
export function insertAt(
  text: string,
  from: number,
  to: number,
  part: string,
): { text: string; caret: number } {
  const before = text.slice(0, from);
  const after = text.slice(to);
  // 何行もある物は、囲みが行の頭に来るようにする
  const isBlock = part.includes('\n');
  const isApart = before === '' || (isBlock ? /\n$/ : /\s$/).test(before);
  const lead = isApart ? '' : isBlock ? '\n' : ' ';
  const tail = isBlock || /^\s/.test(after) ? '' : ' ';
  const head = `${before}${lead}${part}`;
  return { text: `${head}${tail}${after}`, caret: head.length + (isBlock ? 0 : 1) };
}

/** エディターで選んだ範囲を、場所の分かる形で文にする。lineは1から数える。 */
export function selectionText(selected: {
  path: string;
  from: number;
  to: number;
  text: string;
  language: string;
}): string {
  const { path, from, to, text, language } = selected;
  // 中に囲みがあっても、そこで終わったことにしない
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map(([run]) => run.length));
  const fence = '`'.repeat(longest + 1);
  const lines = from === to ? `${from}行目` : `${from}〜${to}行目`;
  return `${path} の${lines}:\n${fence}${language}\n${text}\n${fence}\n`;
}
