import {
  authorizeRoots,
  readOnlyRealPaths,
  type RootGrant,
  type SessionRoot,
} from '../session/rootGrants';
import type { ReviewJail } from './reviewJail';
import { createRootJail, findRootJailProblem } from './rootJail';
import type { AgySessionRootStore, PinnedRoot } from './sessionRootStore';

/** 足したリポジトリの許可と、読み取り専用のものがあるときの隔離。 */
export interface RootGuard {
  /** 足したときの実パスを添えた、足したリポジトリ。 */
  readonly roots: readonly PinnedRoot[];
  readonly grants: readonly RootGrant[];
  /** 隔離の中で書けなくする場所。読み取り専用のものが無ければ空。 */
  readonly protectedPaths: readonly string[];
  readonly jail: ReviewJail | undefined;
}

export const NO_ROOTS: RootGuard = { roots: [], grants: [], protectedPaths: [], jail: undefined };

/** 実パスを添える。添えてあるものは、足したときと同じ場所を指すかを確かめる。 */
export function pinRoots(
  roots: readonly (SessionRoot & { readonly realPath?: string })[],
  cwd: string,
): Pick<RootGuard, 'roots' | 'grants'> {
  const result = authorizeRoots(roots, cwd);
  if (!result.ok) throw new Error(result.reason);
  const pinned = roots.map(({ path, access, realPath }) => {
    const current = result.resolvedPaths.get(path);
    if (current === undefined) throw new Error(`フォルダが見つかりません: ${path}`);
    if (realPath !== undefined && realPath !== current)
      throw new Error(`足したときと別の場所を指しています: ${path}（足したとき: ${realPath}）`);
    return { path, access, realPath: current };
  });
  return { roots: pinned, grants: result.grants };
}

/**
 * 会話に足したリポジトリを確かめ直し、読み取り専用のものがあれば隔離を用意する（Issue #2776）。
 * 会話を開くagyを起動する前に、どの経路でも呼ぶ。守れなければ理由を例外で投げる。
 *
 * 会話の中から記録を書き換えて次に開くときの守りを外せないよう、記録の置き場も書けなくする。
 */
export async function prepareRootGuard(
  roots: readonly (SessionRoot & { readonly realPath?: string })[],
  cwd: string,
  store: AgySessionRootStore | undefined,
): Promise<RootGuard> {
  if (!roots.length) return NO_ROOTS;
  const pinned = pinRoots(roots, cwd);
  const readOnly = readOnlyRealPaths(pinned.grants);
  if (!readOnly.length) return { ...pinned, protectedPaths: [], jail: undefined };
  const protectedPaths = store ? [...readOnly, await store.prepareDir()] : readOnly;
  const problem = await findRootJailProblem(protectedPaths);
  if (problem !== undefined) throw new Error(problem);
  return { ...pinned, protectedPaths, jail: createRootJail(protectedPaths) };
}

/** `session/new`・`session/load`・`session/fork`へ足す引数。 */
export function additionalDirectoriesOf(
  grants: readonly RootGrant[],
): { additionalDirectories: string[] } | Record<string, never> {
  return grants.length ? { additionalDirectories: grants.map(({ realPath }) => realPath) } : {};
}
