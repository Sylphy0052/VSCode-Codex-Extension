/**
 * 会話に追加した読み取り専用のリポジトリを、Antigravityから書けなくする隔離（Issue #2420）。
 * `vscode`に依存しない。
 *
 * ACPの`additionalDirectories`には読み取り専用の指定が無く、承認なしの設定やシェルのコマンドでは
 * 承認の要求も来ない。そのため`agy acp`を`bwrap`の中で動かし、読み取り専用のルートだけを
 * 読み取り専用で重ねて、書き込みをOSに止めさせる。ほかの場所は今まで通り書ける。
 */

import { execFile } from 'node:child_process';
import * as path from 'node:path';
import { attributeToRoot, type RootGrant } from '../session/rootGrants';
import { RESOLVER_DIRS, type ReviewJail } from './reviewJail';

const PROBE_TIMEOUT_MS = 5000;
/** 起動できない理由に添える、bwrapのエラーの文字数の上限。 */
const MAX_PROBE_DETAIL_CHARS = 200;
/** ACPのツールの種類のうち、ファイルを書き換えるもの。 */
const WRITING_KINDS: readonly unknown[] = ['edit', 'delete', 'move'];

/**
 * 承認の要求（`session/request_permission`の引数）が、読み取り専用のルートの中へ書き込むものなら、
 * その書き込み先を返す。照合はリンクをたどった実パスで行う。シェルのコマンドなど書き込み先を
 * 示さない要求は判定できないので、隔離（`rootJailArgs`）に止めさせる。
 */
export function findReadOnlyWrite(
  params: Record<string, unknown>,
  cwd: string,
  grants: readonly RootGrant[],
  realpath?: (p: string) => string,
): string | undefined {
  if (!grants.some((grant) => grant.access === 'read')) return undefined;
  const call = params['toolCall'];
  if (typeof call !== 'object' || call === null) return undefined;
  const { kind, locations } = call as { kind?: unknown; locations?: unknown };
  if (!WRITING_KINDS.includes(kind) || !Array.isArray(locations)) return undefined;
  for (const location of locations as unknown[]) {
    const target =
      typeof location === 'object' && location !== null
        ? (location as { path?: unknown }).path
        : undefined;
    if (typeof target !== 'string' || target === '') continue;
    const resolved = path.resolve(cwd, target);
    if (attributeToRoot(resolved, grants, realpath)?.access === 'read') return resolved;
  }
  return undefined;
}

/**
 * `bwrap`の引数。全体を書けるまま重ね、読み取り専用のルートだけを`--ro-bind`にする。
 * `/run`は空にする。DockerやWSLの仲介役のソケットを通すと、隔離の外から読み取り専用の
 * ルートへ書けるため。名前解決に要る置き場だけは読み取り専用で残す。
 *
 * `readOnly`は`realpath`で正規化した絶対パス。リンクを経由した書き込みも、行き先の実パスで止まる。
 */
export function rootJailArgs(readOnly: readonly string[]): string[] {
  return [
    ...['--bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/run'],
    ...RESOLVER_DIRS.flatMap((path) => ['--ro-bind-try', path, path]),
    ...readOnly.flatMap((path) => ['--ro-bind', path, path]),
    ...['--unshare-pid', '--die-with-parent', '--new-session', '--'],
  ];
}

/** 読み取り専用のルートを守る隔離を用意する。片付けるものは無い。 */
export function createRootJail(readOnly: readonly string[]): ReviewJail {
  const args = rootJailArgs(readOnly);
  return {
    wrap: (file, rest) => ({ file: 'bwrap', args: [...args, file, ...rest] }),
    dispose: () => undefined,
  };
}

/** 隔離の中でコマンドを1つ動かし、隔離を使えない理由があれば返す。 */
export async function findRootJailProblem(
  readOnly: readonly string[],
): Promise<string | undefined> {
  if (process.platform !== 'linux') {
    return '読み取り専用のリポジトリを守る隔離（bwrap）を、このOSでは使えません';
  }
  const { file, args } = createRootJail(readOnly).wrap('true', []);
  let stderr = '';
  try {
    await new Promise<void>((resolve, reject) => {
      execFile(file, args, { timeout: PROBE_TIMEOUT_MS }, (error, _stdout, err) => {
        stderr = String(err);
        if (error === null) resolve();
        else reject(error);
      });
    });
    return undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      return '読み取り専用のリポジトリを守るツール（bwrap）が見つかりません';
    // 原因を切り分けられるよう、bwrapの出したエラーの1行目を添える
    const detail = stderr.trim().split('\n')[0]?.slice(0, MAX_PROBE_DETAIL_CHARS) ?? '';
    return `読み取り専用のリポジトリを守る隔離（bwrap）を起動できません${detail ? `（${detail}）` : ''}`;
  }
}
