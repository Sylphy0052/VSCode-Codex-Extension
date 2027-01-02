/** AIの文から、CLIが作った画像の場所を拾う。文は信用せず、CLIの保存場所の中に実際にある物だけを返す。 */
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, normalize, sep } from 'node:path';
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

/** 古い順。同じ画像は1つにする。 */
export function picturesIn(text: string, folder: string): string[] {
  const found = new Set<string>();
  for (const line of text.split('\n')) {
    const ends = [...line.matchAll(END)].map((match) => match.index + match[0].length);
    if (ends.length === 0) continue;
    for (const { index } of line.matchAll(START)) {
      const after = ends.filter((end) => end > index).slice(0, MAX_ENDS);
      for (const end of after) {
        const real = realOf(line.slice(index, end), folder);
        if (real === undefined) continue;
        found.add(real);
        break;
      }
      if (found.size >= MAX_FOUND) return [...found];
    }
  }
  return [...found];
}

/** 書いてある場所の、リンクをたどった先。フォルダーの外か、無ければundefined。 */
function realOf(written: string, folder: string): string | undefined {
  // Markdownでは、記号の前に\を付けて書くことがある
  for (const each of new Set([written, written.replace(/\\(?=[^\w\s\\/])|\\(?=_)/g, '')])) {
    for (const path of readings(each)) {
      // 文にある別の場所は、ファイルがあるかも確かめない
      if (!normalize(path).startsWith(`${normalize(folder)}${sep}`)) continue;
      try {
        const real = realpathSync(path);
        if (isInside(folder, real)) return real;
      } catch {
        // その読み方のファイルは無い。次の読み方を試す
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
