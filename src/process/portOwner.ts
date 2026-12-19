/**
 * 待ち受けているポートの持ち主の確認（Issue #2430）。
 *
 * 開発サーバーの出力には、別のサーバー（接続先のAPIなど）のURLも出る。応答しただけで自分のポートと
 * 決めないよう、Linuxでは`/proc`で、待ち受けているソケットを起動したグループが持つかを見る。
 */

import { readdir, readFile, readlink } from 'node:fs/promises';

const TCP_LISTEN = '0A';

/** `/proc/net/tcp`の中身から、ポートで待ち受けているソケットのinodeを取り出す。 */
export function listeningInodes(table: string, port: number): string[] {
  const suffix = `:${port.toString(16).toUpperCase().padStart(4, '0')}`;
  return table
    .split('\n')
    .slice(1)
    .map((line) => line.trim().split(/\s+/u))
    .filter((f) => f[1]?.endsWith(suffix) === true && f[3] === TCP_LISTEN)
    .flatMap((f) => (f[9] === undefined ? [] : [f[9]]));
}

/** `/proc/<pid>/stat`のプロセスグループ。実行ファイル名は空白や括弧を含みうるので末尾の`)`から読む。 */
export function processGroupOf(stat: string): number | undefined {
  const field = stat
    .slice(stat.lastIndexOf(')') + 1)
    .trim()
    .split(/\s+/u)[2];
  const group = Number(field);
  return field !== undefined && Number.isSafeInteger(group) ? group : undefined;
}

/** 終了して回収を待つだけのプロセス（ゾンビ）か。 */
export function isZombieStat(stat: string): boolean {
  return stat
    .slice(stat.lastIndexOf(')') + 1)
    .trim()
    .startsWith('Z');
}

async function groupMembers(group: number): Promise<string[]> {
  const pids = (await readdir('/proc')).filter((name) => /^\d+$/u.test(name));
  const members = await Promise.all(
    pids.map(async (pid) => {
      const stat = await readFile(`/proc/${pid}/stat`, 'utf8').catch(() => '');
      return processGroupOf(stat) === group && !isZombieStat(stat) ? [pid] : [];
    }),
  );
  return members.flat();
}

async function holdsSocket(pid: string, sockets: ReadonlySet<string>): Promise<boolean> {
  const dir = `/proc/${pid}/fd`;
  const fds = await readdir(dir).catch(() => []);
  const links = await Promise.all(fds.map((fd) => readlink(`${dir}/${fd}`).catch(() => '')));
  return links.some((link) => sockets.has(link));
}

async function listeningSockets(port: number): Promise<Set<string>> {
  const tables = await Promise.all(
    ['/proc/net/tcp', '/proc/net/tcp6'].map((f) => readFile(f, 'utf8').catch(() => '')),
  );
  return new Set(
    tables.flatMap((t) => listeningInodes(t, port)).map((inode) => `socket:[${inode}]`),
  );
}

/** プロセスグループに、動いているプロセスが残っているか。`/proc`の無い環境では`false`。 */
export async function hasLiveGroup(group: number): Promise<boolean> {
  return (await groupMembers(group).catch((): string[] => [])).length > 0;
}

/**
 * ポートで待ち受けているのが、プロセスグループ`group`のプロセスか。
 * Linux以外では確かめられないので`undefined`を返す。
 */
export async function groupListensOn(
  group: number,
  port: number,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean | undefined> {
  if (platform !== 'linux') return undefined;
  const sockets = await listeningSockets(port);
  if (sockets.size === 0) return false;
  const members = await groupMembers(group);
  return (await Promise.all(members.map((pid) => holdsSocket(pid, sockets)))).some(Boolean);
}

/**
 * ポートで待ち受けているプロセス（Issue #2434）。Linux以外と、別の利用者のプロセスのように
 * 中を見られないものは含まない。
 */
export async function listeningProcesses(
  port: number,
  platform: NodeJS.Platform = process.platform,
): Promise<string[]> {
  if (platform !== 'linux') return [];
  const sockets = await listeningSockets(port);
  if (sockets.size === 0) return [];
  const pids = (await readdir('/proc')).filter((name) => /^\d+$/u.test(name));
  const holders = await Promise.all(pids.map((pid) => holdsSocket(pid, sockets)));
  return pids.filter((_, index) => holders[index]);
}
