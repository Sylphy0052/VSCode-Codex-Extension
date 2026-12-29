/** 計画中に聞かずに通してよい操作の見分け。分からない物は、読むだけとみなさない。 */

/** 引数が何でも、書き込みも別のコマンドの起動もしないコマンド。 */
const READERS = new Set(
  (
    'ls cat head tail wc pwd which stat du df cut cmp diff md5sum sha256sum basename dirname ' +
    'realpath od cd echo true'
  ).split(' '),
);
/** 指定しだいで書き込みや起動ができるコマンドの、通さない指定。 */
const REFUSED: Record<string, RegExp> = {
  rg: /^--(?:pre|hostname-bin)/,
  // 中身がugrepの環境がある
  grep: /^--(?:filt|pag|sav|conf|view)|^-[a-zA-Z]*Q/,
  // 中身がbfsの環境では`-rm`などの別名が増えるので、通す指定だけを挙げる
  find: /^-(?!(?:i?name|i?path|i?regex|type|maxdepth|mindepth|size|[acm]time|[acm]min|newer|empty|prune|not|and|or|a|o|print0?|[EHLP]|\d+[a-zA-Z]?)$)/,
  // gitは指定の名前を途中まで書けるので、始まりで比べる
  git: /^--(?:o(?!neline$)|ext|text)/,
};
const GIT_READERS = new Set(
  'status log diff show blame rev-parse ls-files ls-tree describe shortlog'.split(' '),
);
/** 出力を捨てるか、まとめるだけの向け替え。 */
const HARMLESS_REDIRECT = /[ \t]2>(?:\/dev\/null|&1)(?=\s|$)/g;

interface Word {
  text: string;
  /** 引用符の外に、ファイル名へ広がる記号がある。 */
  isGlob: boolean;
}

/** コマンドを、つながった1つずつの単語の並びに分ける。読み解けない書き方があればundefined。 */
function split(command: string): Word[][] | undefined {
  const parts: Word[][] = [[]];
  let word: Word | undefined;
  const close = (): void => {
    if (word !== undefined) parts.at(-1)?.push(word);
    word = undefined;
  };
  for (let i = 0; i < command.length; i += 1) {
    const char = command.charAt(i);
    if (char === "'" || char === '"') {
      const end = command.indexOf(char, i + 1);
      const inside = command.slice(i + 1, end);
      if (end < 0 || (char === '"' && /[$`\\!]/.test(inside))) return undefined;
      word = { text: (word?.text ?? '') + inside, isGlob: word?.isGlob ?? false };
      i = end;
    } else if (/[ \t]/.test(char)) close();
    else if (/[;\n|]/.test(char) || command.startsWith('&&', i)) {
      close();
      parts.push([]);
      if (command.charAt(i + 1) === char && char !== ';') i += 1;
    } else if (/[$`\\<>&(){}!#=]/.test(char) && !(char === '=' && word !== undefined)) {
      return undefined;
    } else {
      word = {
        text: (word?.text ?? '') + char,
        isGlob: (word?.isGlob ?? false) || /[*?[]/.test(char),
      };
    }
  }
  close();
  return parts;
}

function isReader(words: Word[]): boolean {
  const [name, ...rest] = words;
  if (name === undefined) return true;
  if (READERS.has(name.text)) return true;
  const refused = REFUSED[name.text];
  if (refused === undefined || !Object.hasOwn(REFUSED, name.text)) return false;
  if (name.text === 'git' && !GIT_READERS.has(rest[0]?.text ?? '')) return false;
  // 広がった先のファイル名が、指定として読まれることがある
  return !rest.some((word) => word.isGlob || refused.test(word.text));
}

export function isReadCommand(command: string): boolean {
  const parts = split(command.trim().replace(HARMLESS_REDIRECT, ''));
  return parts !== undefined && parts.some((p) => p.length > 0) && parts.every(isReader);
}

const READ_VERBS = new Set(
  'explore get list search read fetch retrieve find recall resolve lookup describe view show'.split(
    ' ',
  ),
);
const WRITE_VERBS = new Set(
  (
    'create delete update add remove replace set write edit insert move rename send post put ' +
    'upload publish save start stop run execute click type fill submit merge close approve cancel ' +
    'install sync import apply reset clear mark archive upsert patch grant revoke invite comment ' +
    'reply generate deploy trigger restart kill push commit revert restore open append clone ' +
    'modify change alter drop destroy purge wipe truncate transfer pay order book register ' +
    'enable disable lock unlock assign rotate toggle swap flush sign query'
  ).split(' '),
);

const wordsOf = (name: string): string[] =>
  name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word !== '');

/** MCPの道具の名前が、読む動詞で始まり、書く動詞を含まないか。 */
export function isReadTool(server: string, tool: string): boolean {
  const own = new Set(wordsOf(server));
  const words = wordsOf(tool);
  // `docs`の`docs_search`のように、サーバーの名前から始まる物がある
  const verb = words.find((word) => !own.has(word));
  return verb !== undefined && READ_VERBS.has(verb) && !words.some((word) => WRITE_VERBS.has(word));
}
