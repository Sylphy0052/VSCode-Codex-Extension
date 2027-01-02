/** 応答や資料に書いてあるファイルの場所を、この機械の絶対の場所として読む。 */
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { posix, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fromWslPath } from '../../shared/htmlPaths';
import { isUnder } from '../files';

/** 場所を読むときの、書いた側の事情。 */
export interface Base {
  /** 相対の場所の起点。会話の作業場か、資料のあるフォルダー。無ければ、`file:`の場所だけを読む。 */
  cwd: string | undefined;
  /** WSLの中で動いているか。Windowsのドライブの場所を、中から見た場所に直す。 */
  isWsl: boolean;
}

const isWindows = (): boolean => process.platform === 'win32';
/** 2つの区切りで始まる場所。Windowsでは、ほかの機械の共有フォルダーを指す。 */
const SHARE = /^[\\/]{2}/;

/** 資料の中の節を指す `#節` を外す。 */
export const withoutSection = (name: string): string => name.replace(/(\.html?)#.*$/i, '$1');

/** `%20` などを戻す。戻せない `%` を含む名前は、そのまま返す。 */
function decode(name: string): string {
  try {
    return decodeURIComponent(name);
  } catch {
    return name;
  }
}

function toLocal(name: string, isWsl: boolean): string {
  const local = fromWslPath(name);
  const [, drive, rest] = (isWsl && /^([a-z]):[\\/](.*)$/i.exec(local)) || [];
  if (drive !== undefined && rest !== undefined) {
    return `/mnt/${drive.toLowerCase()}/${rest.replaceAll('\\', '/')}`;
  }
  return /^~[\\/]/.test(local) ? `${homedir()}/${local.slice(2)}` : local;
}

/** 読み方の候補。書いてあるままの名前を先にする。ファイルには触れない。読めなければ空。 */
function candidates(name: string, { cwd, isWsl }: Base): string[] {
  if (/^file:\/\//i.test(name)) {
    try {
      return [fileURLToPath(name, { windows: isWindows() })];
    } catch {
      return [];
    }
  }
  const isOther = /^[a-z][a-z0-9+.-]+:/i.test(name) || name === '' || name.startsWith('#');
  if (isOther || cwd === undefined) return [];
  const { resolve } = isWindows() ? win32 : posix;
  return [...new Set([name, decode(name)])].map((each) => resolve(cwd, toLocal(each, isWsl)));
}

/** `src/a.ts:12`、`src/a.ts#L12`、`file:///…` を、場所と行に分ける。場所として読めなければundefined。 */
export function readPlace(
  written: string,
  base: Base,
): { path: string; line?: number } | undefined {
  const file = withoutSection(fromWslPath(written));
  const match = /^(.*?)(?:#L(\d+)(?:-L?\d+)?|:(\d+)(?::\d+)?)?$/.exec(file);
  const line = Number(match?.[2] ?? match?.[3]);
  const places = candidates(match?.[1] ?? '', base);
  // `%20`をそのまま名前に含むファイルもある。読み方が2つあるときだけ、有無を見て決める
  const existing = places.length > 1 ? places.find((each) => existsSync(each)) : undefined;
  const path = existing ?? places.at(-1);
  if (path === undefined) return undefined;
  return line > 0 ? { path, line } : { path };
}

function hasHost(name: string): boolean {
  if (!/^file:/i.test(name)) return false;
  try {
    const { host, pathname } = new URL(name);
    return host !== '' || SHARE.test(decode(pathname));
  } catch {
    return true;
  }
}

/**
 * ほかの機械の場所か。ファイルには触れずに見分ける。
 * Windowsでは、有無を確かめるだけで、その名前のサーバーへ利用者の認証を送る。
 */
export function isElsewhere(written: string, base: Base): boolean {
  const name = withoutSection(written);
  const isShare =
    hasHost(name) || [name, decode(name)].some((each) => SHARE.test(fromWslPath(each)));
  if (!isWindows()) return isShare;
  const places = candidates(name, base);
  const { cwd } = base;
  // 作業場そのものが共有フォルダーにあれば、その中はもう使っている
  const isOwn =
    cwd !== undefined && places.length > 0 && places.every((each) => isUnder(cwd, each));
  return !isOwn && (isShare || places.some((each) => SHARE.test(each)));
}
