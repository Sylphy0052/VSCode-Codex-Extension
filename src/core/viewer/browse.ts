/** 利用者がボタンで選んだ資料を、ブラウザーで開いてよいかと、写す場所を決める。 */
import { realpathSync, statSync } from 'node:fs';
import { isInside, isMissing, isUnder } from '../files';
import { usualFolders } from './document';
import { isElsewhere, readPlace, withoutSection, type Base } from './place';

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
  if (!isFile || !/\.html?$/i.test(real)) {
    return { refusal: `ブラウザーで開けるのは、HTMLのファイルだけ: ${real}` };
  }
  const folders = usualFolders(base.cwd);
  // 大文字と小文字を区別しない置き場所では、綴りを変えても同じ場所になる
  const isWrittenInside = folders
    .flatMap((folder) => [folder, realOf(folder)])
    .some((folder) => isUnder(folder.toLowerCase(), full.toLowerCase()));
  if (isWrittenInside && !folders.some((folder) => isInside(folder, real))) {
    return { refusal: `会話の作業場の外を指すリンクなので、開かない。本当の場所: ${real}` };
  }
  // リンクのまま開くと、後で先を差し替えられる
  return { path: real };
}

/** リンクをたどった先。無いか、たどれなければ、渡した場所のまま。 */
function realOf(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
}

/** 写す場所。isLocal: この機械の絶対の場所か。違えば、書いてある文のまま。 */
export function findToCopy(written: string, base: Base): { path: string; isLocal: boolean } {
  const asWritten = { path: withoutSection(written), isLocal: false };
  if (isElsewhere(written, base)) return asWritten;
  const full = readPlace(written, base)?.path;
  if (full === undefined) return asWritten;
  return { path: realOf(full), isLocal: true };
}
