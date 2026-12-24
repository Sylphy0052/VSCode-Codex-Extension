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
import type { GitMask } from './gitRemoteMask';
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

/** 隔離の中で作り直す場所。元のものを重ねると、`/run`のソケットなどがまた見えてしまう。 */
const REPLACED_DIRS: readonly string[] = ['/run', '/dev', '/proc'];

/**
 * 守る場所の親フォルダーを、浅い順に返す。自分自身へ重ねてマウント先にすると、改名も削除も
 * できなくなる（Issue #2776）。重ねないと、会話の中から親ごと移して同じパスに別のものを置き、
 * 次に開くときの守りを外せる。
 */
function pinnedAncestors(paths: readonly string[]): string[] {
  const ancestors = new Set<string>();
  for (const target of paths) {
    if (REPLACED_DIRS.some((dir) => target === dir || target.startsWith(`${dir}/`))) continue;
    for (let dir = path.dirname(target); dir !== path.dirname(dir); dir = path.dirname(dir))
      ancestors.add(dir);
  }
  return [...ancestors].sort((a, b) => a.length - b.length);
}

/**
 * `bwrap`の引数。全体を書けるまま重ね、読み取り専用のルートだけを`--ro-bind`にする。
 * `/run`は空にする。DockerやWSLの仲介役のソケットを通すと、隔離の外から読み取り専用の
 * ルートへ書けるため。名前解決に要る置き場だけは読み取り専用で残す。
 *
 * `readOnly`は`realpath`で正規化した絶対パス。リンクを経由した書き込みも、行き先の実パスで止まる。
 *
 * `gitMasks`は、Gitのリモートを隠す設定の写し（Issue #2762）。読み取り専用のルートの中の設定も
 * 覆えるよう、最後に重ねる。覆うだけなら書き込みは止めないので、`/run`と`/dev`は元のまま見せる。
 */
export function rootJailArgs(
  readOnly: readonly string[],
  gitMasks: readonly GitMask[] = [],
): string[] {
  const base =
    readOnly.length === 0 && gitMasks.length > 0
      ? ['--dev-bind', '/', '/', '--proc', '/proc']
      : [
          ...['--bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/run'],
          ...RESOLVER_DIRS.flatMap((path) => ['--ro-bind-try', path, path]),
        ];
  return [
    ...base,
    // 読み取り専用のルートの中を通る親もあるので、書けるまま重ねるのは先に済ませる
    ...pinnedAncestors(readOnly).flatMap((dir) => ['--bind', dir, dir]),
    ...readOnly.flatMap((path) => ['--ro-bind', path, path]),
    ...gitMasks.flatMap(({ source, target }) => [
      ...['--ro-bind', source, target],
      // 元の写しを書き換えると覆った先の中身も変わるので、写しも書けなくする
      ...['--ro-bind', source, source],
    ]),
    ...['--unshare-pid', '--die-with-parent', '--new-session', '--'],
  ];
}

/** 読み取り専用のルートを守り、Gitのリモートを隠す隔離を用意する。片付けるものは無い。 */
export function createRootJail(
  readOnly: readonly string[],
  gitMasks: readonly GitMask[] = [],
): ReviewJail {
  const args = rootJailArgs(readOnly, gitMasks);
  return {
    wrap: (file, rest) => ({ file: 'bwrap', args: [...args, file, ...rest] }),
    dispose: () => undefined,
  };
}

/** 隔離の中でコマンドを1つ動かし、隔離を使えない理由があれば返す。 */
export async function findRootJailProblem(
  readOnly: readonly string[],
  gitMasks: readonly GitMask[] = [],
): Promise<string | undefined> {
  const purpose =
    gitMasks.length === 0 ? '読み取り専用のリポジトリを守る' : 'Gitのリモートを隠して会話を動かす';
  if (process.platform !== 'linux') {
    return `${purpose}隔離（bwrap）を、このOSでは使えません`;
  }
  const { file, args } = createRootJail(readOnly, gitMasks).wrap('true', []);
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
      return `${purpose}ツール（bwrap）が見つかりません`;
    // 原因を切り分けられるよう、bwrapの出したエラーの1行目を添える
    const detail = stderr.trim().split('\n')[0]?.slice(0, MAX_PROBE_DETAIL_CHARS) ?? '';
    return `${purpose}隔離（bwrap）を起動できません${detail ? `（${detail}）` : ''}`;
  }
}
