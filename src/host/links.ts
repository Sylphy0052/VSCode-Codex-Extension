import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { env, Position, Range, Uri, window } from 'vscode';
import { fromWslPath } from '../shared/htmlPaths';

/** 会話の本文のリンクを開く。Webのページとファイルだけを扱い、コマンドなどは開かない。 */
export async function openLink(
  href: string,
  cwd: string | undefined,
  openHtml: (path: string) => void,
): Promise<void> {
  if (/^https?:\/\//i.test(href)) {
    await env.openExternal(Uri.parse(href, true));
    return;
  }
  const target = parseFileLink(href, cwd);
  if (target === undefined) {
    void window.showWarningMessage(`開けないリンク: ${href.slice(0, 200)}`);
    return;
  }
  if (/\.html?$/i.test(target.path)) {
    openHtml(target.path);
    return;
  }
  const at = new Position(Math.max(0, (target.line ?? 1) - 1), 0);
  try {
    await window.showTextDocument(Uri.file(target.path), { selection: new Range(at, at) });
  } catch {
    void window.showWarningMessage(`ファイルを開けない: ${target.path}`);
  }
}

/** `src/a.ts:12`、`src/a.ts#L12`、`file:///…` を、場所と行に分ける。 */
export function parseFileLink(
  href: string,
  cwd: string | undefined,
): { path: string; line?: number } | undefined {
  // 資料の中の節を指す `#節` は、ファイルの場所に含めない
  const file = fromWslPath(href).replace(/(\.html?)#.*$/i, '$1');
  const match = /^(.*?)(?:#L(\d+)(?:-L?\d+)?|:(\d+)(?::\d+)?)?$/.exec(file);
  const name = match?.[1] ?? '';
  const line = Number(match?.[2] ?? match?.[3]);
  let path: string;
  try {
    if (/^file:\/\//i.test(name)) path = fileURLToPath(name);
    else if (/^[a-z][a-z0-9+.-]+:/i.test(name) || name === '' || name.startsWith('#'))
      return undefined;
    else if (cwd === undefined) return undefined;
    else path = resolve(cwd, decodeURIComponent(name));
  } catch {
    return undefined;
  }
  return line > 0 ? { path, line } : { path };
}
