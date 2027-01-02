/** 記録のファイルの読み書き。途中で落ちても、書きかけの中身を読ませない。 */
import { randomUUID } from 'node:crypto';
import { linkSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { posix, win32 } from 'node:path';

export function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}
function isExisting(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'EEXIST';
}

/** 書いてある場所だけを見て、フォルダーの中か。リンクはたどらない。 */
export function isUnder(folder: string, path: string): boolean {
  const { isAbsolute, relative } = process.platform === 'win32' ? win32 : posix;
  const inside = relative(folder, path);
  return inside !== '' && !isAbsolute(inside) && inside.split(/[\\/]/)[0] !== '..';
}

/**
 * リンクをたどった先が、この場所の中か。場所が無ければ違う。
 * realは`realpathSync.native`で作る。大文字と小文字を区別しない置き場所では、これだけが元の綴りにそろえる。
 */
export function isInside(folder: string, real: string): boolean {
  let root: string;
  try {
    root = realpathSync.native(folder);
  } catch {
    return false;
  }
  return isUnder(root, real);
}

/** 無ければundefined。壊れていて読めないときは投げる。 */
export function readJson<T>(path: string): T | undefined {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T;
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

export function replace(path: string, text: string): void {
  const temporary = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temporary, text, { mode: 0o600 });
  renameSync(temporary, path);
}

/** 無いときだけ、中身がそろった形で作る。すでにあればfalse。 */
export function createOnce(path: string, text: string): boolean {
  const temporary = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temporary, text, { mode: 0o600 });
  try {
    linkSync(temporary, path);
    return true;
  } catch (error) {
    if (isExisting(error)) return false;
    throw error;
  } finally {
    rmSync(temporary, { force: true });
  }
}
