import type { Stats } from 'node:fs';
import { readFile, readlink, realpath, stat, statfs } from 'node:fs/promises';
import { basename, isAbsolute, join } from 'node:path';
import { listeningProcesses } from '../process/portOwner';
import type { ModelBlob } from './ollamaRegistry';
import { serverAddress } from './serverRecord';

/**
 * モデルの保存先と空き容量（Issue #2434）。
 *
 * Ollamaは保存先をAPIで返さないため、待ち受けているプロセスの環境変数から求める。
 * 分からないときは`undefined`を返し、既定の場所だと推測しない。
 */

const STAT_BLOCK_BYTES = 512;

/** `/proc/<pid>/environ`の中身から、Ollamaと同じ決め方で保存先を求める。 */
export function modelsDirFromEnviron(environ: string): string | undefined {
  const env = new Map(
    environ.split('\0').flatMap((entry): [string, string][] => {
      const at = entry.indexOf('=');
      return at > 0 ? [[entry.slice(0, at), entry.slice(at + 1)]] : [];
    }),
  );
  const configured = (env.get('OLLAMA_MODELS') ?? '').trim().replace(/^["']+|["']+$/gu, '');
  const home = env.get('HOME') ?? '';
  const dir = configured !== '' ? configured : home === '' ? '' : join(home, '.ollama', 'models');
  // 相対パスは、サーバーの作業ディレクトリしだいで指す場所が変わる
  return isAbsolute(dir) ? dir : undefined;
}

/**
 * 接続先のモデルの保存先。Linuxで、同じ利用者が動かすOllamaのときだけ分かる。
 * SSHの転送などは、別のマシンのOllamaへつながるため、待ち受けていても対象にしない。
 */
export async function findModelStorage(baseUrl: string): Promise<string | undefined> {
  try {
    for (const pid of await listeningProcesses(serverAddress(baseUrl).port)) {
      const executable = await readlink(`/proc/${pid}/exe`);
      // 更新で実行ファイルが置き換わると、末尾に` (deleted)`が付く
      if (basename(executable).replace(/ \(deleted\)$/u, '') !== 'ollama') {
        continue;
      }
      const dir = modelsDirFromEnviron(await readFile(`/proc/${pid}/environ`, 'utf8'));
      return dir === undefined ? undefined : await realpath(dir);
    }
  } catch {
    // 調べている間に終了した、権限が無いなど。分からないものとして扱う
  }
  return undefined;
}

/** 保存先で使える空き容量。 */
export async function freeBytes(dir: string): Promise<number | undefined> {
  try {
    const { bavail, bsize } = await statfs(dir);
    return bavail * bsize;
  } catch {
    return undefined;
  }
}

const statOf = (path: string): Promise<Stats | undefined> => stat(path).catch(() => undefined);

/** 取得に必要な残りの容量。取得済みのファイルと、途中まで取得した分を除く。 */
export async function remainingBytes(dir: string, blobs: readonly ModelBlob[]): Promise<number> {
  const rest = await Promise.all(
    blobs.map(async ({ digest, size }) => {
      const path = join(dir, 'blobs', digest.replace(':', '-'));
      if ((await statOf(path)) !== undefined) {
        return 0;
      }
      // 途中のファイルは先に全体の大きさで作られる。書き込み済みの量は、使っているブロックで測る
      const partial = await statOf(`${path}-partial`);
      const written = partial === undefined ? 0 : partial.blocks * STAT_BLOCK_BYTES;
      return Math.max(0, size - written);
    }),
  );
  return rest.reduce((sum, bytes) => sum + bytes, 0);
}
