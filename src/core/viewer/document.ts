/** AIが画面に開こうとしたHTMLの資料が、開いてよい場所にあるかを確かめる。 */
import { realpathSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, relative, resolve } from 'node:path';
import { fromWslPath } from '../../shared/htmlPaths';

/** リンクをたどった先が、この場所の中か。場所が無ければ違う。 */
function isInside(folder: string, real: string): boolean {
  let root: string;
  try {
    root = realpathSync(folder);
  } catch {
    return false;
  }
  const inside = relative(root, real);
  return inside !== '' && !isAbsolute(inside) && inside.split(/[\\/]/)[0] !== '..';
}

/** 開いてよい資料の絶対パスか、断る理由。開いてよいのは、会話の作業場か一時フォルダーの中だけ。 */
export function findDocument(path: string, cwd: string): { path: string } | { refusal: string } {
  if (path === '') return { refusal: 'pathに、HTMLファイルの場所を書く' };
  const full = resolve(cwd, fromWslPath(path));
  let real: string;
  try {
    real = realpathSync(full);
  } catch (error) {
    const isGone = (error as NodeJS.ErrnoException).code === 'ENOENT';
    return { refusal: isGone ? 'その場所にファイルが無い' : `ファイルを確かめられない: ${full}` };
  }
  if (![cwd, tmpdir(), '/tmp'].some((folder) => isInside(folder, real))) {
    return { refusal: '会話の作業場と一時フォルダーの外にあるので、開けない' };
  }
  const isHtml = [full, real].every((each) => /\.html?$/i.test(each));
  if (!isHtml || !statSync(real).isFile()) return { refusal: '開けるのは、HTMLのファイルだけ' };
  return { path: full };
}
