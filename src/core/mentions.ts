/** `@`の候補の並べ方。 */
import { basename } from 'node:path/posix';

/** 小さいほど近い。合わなければundefined。 */
function distance(path: string, query: string): number | undefined {
  const [whole, name] = [path.toLowerCase(), basename(path).toLowerCase()];
  if (name === query) return 0;
  if (name.startsWith(query)) return 1;
  if (name.includes(query)) return 2;
  if (whole.includes(query)) return 3;
  let at = 0;
  for (const letter of query) {
    at = whole.indexOf(letter, at) + 1;
    if (at === 0) return undefined;
  }
  return 4;
}

/** 入力に近い順。同じ近さなら、短いパスを先にする。 */
export function rankPaths(paths: readonly string[], query: string, limit: number): string[] {
  const wanted = query.toLowerCase();
  return paths
    .flatMap((path) => {
      const far = distance(path, wanted);
      return far === undefined ? [] : [{ path, far }];
    })
    .sort((a, b) => a.far - b.far || a.path.length - b.path.length || (a.path < b.path ? -1 : 1))
    .slice(0, limit)
    .map(({ path }) => path);
}
