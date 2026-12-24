/**
 * ポートで動いているサーバーが、会話の作業場所のものかの確認（Issue #2756）。
 *
 * 応答するかだけを見ると、同じポートを後から使い始めた別の作業場所のサーバーと区別できない。
 */

import { readlink, realpath, stat } from 'node:fs/promises';
import * as path from 'node:path';
import { listeningProcesses } from './portOwner';

/** 消えたフォルダーは実体をたどれないので、書かれたパスのまま比べる。 */
async function resolved(dir: string): Promise<string> {
  return realpath(dir).catch(() => path.resolve(dir));
}

/** `.git`（作業ツリーではファイル）がある、いちばん近い上位のフォルダー。 */
async function gitRootOf(dir: string): Promise<string | undefined> {
  const found = await stat(path.join(dir, '.git')).then(
    () => true,
    () => false,
  );
  if (found) return dir;
  const parent = path.dirname(dir);
  return parent === dir ? undefined : gitRootOf(parent);
}

function contains(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/**
 * `dir`で動くプログラムを、`place`とは別の作業場所のものと言えるか。
 * `place`の中と、`place`と同じGitの作業ツリーの中は同じ作業場所とする。
 */
export async function isOtherWorkspace(place: string, dir: string): Promise<boolean> {
  const [home, other] = await Promise.all([resolved(place), resolved(dir)]);
  if (contains(home, other)) return false;
  const [homeRoot, otherRoot] = await Promise.all([gitRootOf(home), gitRootOf(other)]);
  // Gitの外の上位（`/`やホームなど）で動くプログラムは、どの作業場所のものか分からない
  if (otherRoot === undefined) return !contains(other, home);
  return homeRoot !== otherRoot;
}

/**
 * 拡張が`dir`で起動したサーバーを、`place`とは別の作業場所のものと言えるか。
 * 起動した会話の作業フォルダーが分かっているので、隣のフォルダーや入れ子の作業ツリーも区別する。
 */
async function isManagedElsewhere(place: string, dir: string): Promise<boolean> {
  const [home, other] = await Promise.all([resolved(place), resolved(dir)]);
  if (!contains(home, other)) return true;
  return (await gitRootOf(home)) !== (await gitRootOf(other));
}

/** ポートで待ち受けているプロセスの作業フォルダー。見られないものは含まない。 */
async function listenerFolders(port: number): Promise<string[]> {
  const pids = await listeningProcesses(port);
  const folders = await Promise.all(
    pids.map((pid) => readlink(`/proc/${pid}/cwd`).catch(() => undefined)),
  );
  return folders.flatMap((dir) => (dir === undefined ? [] : [dir]));
}

/**
 * ポートを`place`以外の作業場所のプログラムが使っていれば、そのフォルダーを返す。
 * 見分けられないとき（Linux以外、別の利用者のプロセスなど）は`undefined`。
 *
 * @param managed 拡張が起動したサーバーがポートを使っていれば、その作業フォルダー
 */
export async function folderElsewhere(
  port: number,
  place: string,
  managed: string | undefined,
): Promise<string | undefined> {
  if (managed !== undefined)
    return (await isManagedElsewhere(place, managed)) ? managed : undefined;
  for (const dir of await listenerFolders(port)) if (await isOtherWorkspace(place, dir)) return dir;
  return undefined;
}
