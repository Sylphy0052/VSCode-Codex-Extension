/** 利用者がボタンで選んだ資料を、ブラウザーで開いてよいかと、写す場所を決める。 */
import { realpathSync, statSync } from 'node:fs';
import { hasHidden } from '../../shared/htmlPaths';
import { isInside, isMissing, isUnder } from '../files';
import { usualFolders } from './document';
import { isElsewhere, readPlace, withoutSection, type Base } from './place';

const HIDDEN = '改行や見えない文字を含む場所なので、使わない';

/**
 * ブラウザーで開く資料の、リンクをたどった先の場所か、断る理由。
 * 作業場の外でも、書いてあるとおりの場所なら開く。作業場の中に見えて外を指すリンクは、応答を読んでも気付けないので断る。
 */
export function findForBrowser(
  written: string,
  base: Base,
): { path: string } | { refusal: string } {
  if (isElsewhere(written, base)) return { refusal: 'ほかの機械の資料は、ブラウザーで開けない' };
  const full = readPlace(written, base)?.path;
  if (full === undefined) return { refusal: '場所として読めない' };
  if (hasHidden(full)) return { refusal: HIDDEN };
  let real: string;
  let isFile: boolean;
  try {
    real = realpathSync.native(full);
    isFile = statSync(real).isFile();
  } catch (error) {
    return {
      refusal: isMissing(error)
        ? `その場所にファイルが無い: ${full}`
        : `ファイルを確かめられない: ${full}`,
    };
  }
  // 断る理由にも場所を出すので、先に見る
  if (hasHidden(real)) return { refusal: HIDDEN };
  if (!isFile || !/\.html?$/i.test(real)) {
    return { refusal: `ブラウザーで開けるのは、HTMLのファイルだけ: ${real}` };
  }
  const folders = usualFolders(base.cwd);
  // 大文字と小文字を区別しない置き場所では、綴りを変えても同じ場所になる
  const isWrittenInside = folders
    .flatMap((folder) => [folder, realOf(folder)])
    .some((folder) => isUnder(fold(folder), fold(full)));
  const isReallyInside = folders.some((folder) => isInside(folder, real));
  // 綴りの違いだけなら、リンクではない。区別する置き場所の、大文字だけが違う別のフォルダーもここで通す
  if (isWrittenInside && !isReallyInside && fold(real) !== fold(full)) {
    return { refusal: `会話の作業場の外を指すリンクなので、開かない。本当の場所: ${real}` };
  }
  // リンクのまま開くと、後で先を差し替えられる
  return { path: real };
}

/** 綴りの違いを無くす。大文字と小文字、濁点の書き方を区別しない置き場所がある。 */
const fold = (path: string): string => path.normalize('NFC').toUpperCase().toLowerCase();

/** リンクをたどった先。無いか、たどれなければ、渡した場所のまま。 */
function realOf(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
}

/**
 * 写す場所か、断る理由。isLocal: この機械の絶対の場所か。違えば、書いてある文のまま。
 * `%0A`のように書いた改行は、場所に直すと出てくる。写すと、貼った先で別のコマンドになりうる。
 */
export function findToCopy(
  written: string,
  base: Base,
): { path: string; isLocal: boolean } | { refusal: string } {
  const found = placeToCopy(written, base);
  return hasHidden(found.path) ? { refusal: HIDDEN } : found;
}

function placeToCopy(written: string, base: Base): { path: string; isLocal: boolean } {
  const asWritten = { path: withoutSection(written), isLocal: false };
  if (isElsewhere(written, base)) return asWritten;
  const full = readPlace(written, base)?.path;
  if (full === undefined) return asWritten;
  return { path: realOf(full), isLocal: true };
}
