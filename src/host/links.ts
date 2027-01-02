import { env, Position, Range, Uri, window } from 'vscode';
import { readPlace } from '../core/viewer/place';
import { isWsl } from './place';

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
  const target = readPlace(href, { cwd, isWsl: isWsl() });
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
