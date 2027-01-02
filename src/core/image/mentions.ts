/**
 * CLIが作った画像を、AIの文と、保存場所に増えた物から拾う。文は信用せず、CLIの保存場所の中に実際にある物だけを返す。
 */
import { readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isInside } from '../files';

/** 場所の書き始め。「場所は/home/…」のように、空白を挟まずに書くことがある。 */
const START =
  /file:\/\/|(?<![\w~])~(?=\/)|(?<![\w/.~%:-])\/(?!\/)|(?<![A-Za-z0-9])[A-Za-z]:[\\/]/gi;
const END = /\.(?:png|jpe?g|webp)(?![A-Za-z0-9])/gi;
/** 1か所の書き始めから試す、終わりの数。名前の中に「.png」がある物のため。 */
const MAX_ENDS = 10;
/** 1つの応答から出す数。 */
const MAX_FOUND = 10;
/** 1行のうち見る長さと、1つの応答で試す場所の数。長い文で、拡張機能を止めないため。 */
const MAX_LINE = 10_000;
const MAX_TRIES = 1_000;
/** その読み方の場所には、ファイルが無いと分かる失敗。 */
const ABSENT = new Set(['ENOENT', 'ENOTDIR', 'ENAMETOOLONG', 'ERR_INVALID_ARG_VALUE']);

/** ファイルの時刻は、時計より少し前の値になることがある。早めに見て、重なった分は会話の側で除く。 */
const CLOCK_GAP_MS = 50;

export interface Found {
  /** 古い順。同じ画像は1つにする。 */
  paths: string[];
  /** あるかを確かめられない画像があれば、その理由。 */
  problem?: string;
}
export function picturesIn(text: string, folder: string): Found {
  const found = new Set<string>();
  let [tries, problem] = [0, undefined as string | undefined];
  const result = (): Found => ({
    paths: [...found],
    ...(problem === undefined ? {} : { problem }),
  });
  for (const full of text.split('\n')) {
    const line = full.slice(0, MAX_LINE);
    const ends = [...line.matchAll(END)].map((match) => match.index + match[0].length);
    if (ends.length === 0) continue;
    for (const { index } of line.matchAll(START)) {
      const after = ends.filter((end) => end > index).slice(0, MAX_ENDS);
      for (const end of after) {
        tries += 1;
        if (tries > MAX_TRIES) return result();
        const real = realOf(line.slice(index, end), folder, (reason) => (problem ??= reason));
        if (real === undefined) continue;
        found.add(real);
        break;
      }
      if (found.size >= MAX_FOUND) return result();
    }
  }
  return result();
}

/**
 * フォルダーの直下に、sinceより後にできた画像。AIが返事に場所を書かないことがあるので、文とは別に見る。
 * Antigravityがここへ置くのは、作った画像だけ（利用者が渡した画像は、中の別のフォルダーに入る。1.6.7で確かめた）。
 */
export function newPicturesIn(folders: readonly string[], since: number): Found {
  const made: { path: string; at: number }[] = [];
  let problem: string | undefined;
  // 1つを読めなくても、残りは出す
  const attempt = <T>(read: () => T): T | undefined => {
    try {
      return read();
    } catch (error) {
      if (!ABSENT.has((error as NodeJS.ErrnoException).code ?? '')) problem ??= reasonOf(error);
      return undefined;
    }
  };
  for (const folder of folders) {
    for (const entry of attempt(() => readdirSync(folder, { withFileTypes: true })) ?? []) {
      if (!entry.isFile() || !/\.(?:png|jpe?g|webp)$/i.test(entry.name)) continue;
      attempt(() => {
        const path = realpathSync.native(join(folder, entry.name));
        const at = statSync(path).mtimeMs;
        if (at >= since - CLOCK_GAP_MS) made.push({ path, at });
      });
    }
  }
  const paths = made.sort((a, b) => a.at - b.at).map(({ path }) => path);
  const rest = paths.slice(MAX_FOUND);
  if (rest.length > 0) {
    problem ??= `1度に出すのは${MAX_FOUND}枚まで。残りの${rest.length}枚は${dirname(rest[0] ?? '')}にある`;
  }
  return { paths: paths.slice(0, MAX_FOUND), ...(problem === undefined ? {} : { problem }) };
}

const reasonOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** 書いてある場所の、リンクをたどった先。フォルダーの外か、無ければundefined。 */
function realOf(
  written: string,
  folder: string,
  onProblem: (reason: string) => void,
): string | undefined {
  // Markdownでは、記号の前に\を付けて書くことがある
  for (const each of new Set([written, written.replace(/\\(?=[^\w\s\\/])|\\(?=_)/g, '')])) {
    for (const path of readings(each)) {
      // 文にある別の場所は、ファイルがあるかも確かめない
      if (!normalize(path).startsWith(`${normalize(folder)}${sep}`)) continue;
      try {
        const real = realpathSync.native(path);
        if (isInside(folder, real)) return real;
      } catch (error) {
        // 無ければ、次の読み方を試す
        if (!ABSENT.has((error as NodeJS.ErrnoException).code ?? '')) onProblem(reasonOf(error));
      }
    }
  }
  return undefined;
}

/** 書いてある文の読み方。`%20`は、空白のことも、名前そのもののこともある。 */
function readings(written: string): string[] {
  const attempt = (read: () => string): string[] => {
    try {
      return [read()];
    } catch {
      return []; // `%`の後が、文字の番号ではない
    }
  };
  if (/^file:/i.test(written)) {
    const plain = written.replace(/^file:\/\//i, '');
    return [...attempt(() => fileURLToPath(written)), plain];
  }
  const full = written.startsWith('~') ? join(homedir(), written.slice(1)) : written;
  return [full, ...attempt(() => decodeURIComponent(full))];
}
