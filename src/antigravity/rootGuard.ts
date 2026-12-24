import {
  authorizeRoots,
  readOnlyRealPaths,
  type RootGrant,
  type SessionRoot,
} from '../session/rootGrants';
import type { ReviewJail } from './reviewJail';
import { createRootJail, findRootJailProblem } from './rootJail';

/** 足したリポジトリの許可と、読み取り専用のものがあるときの隔離。 */
export interface RootGuard {
  readonly grants: readonly RootGrant[];
  readonly jail: ReviewJail | undefined;
}

/**
 * 会話に足したリポジトリを確かめ直し、読み取り専用のものがあれば隔離を用意する（Issue #2776）。
 * 会話を開くagyを起動する前に、どの経路でも呼ぶ。守れなければ理由を例外で投げる。
 */
export async function prepareRootGuard(
  roots: readonly SessionRoot[],
  cwd: string,
): Promise<RootGuard> {
  if (!roots.length) return { grants: [], jail: undefined };
  const result = authorizeRoots(roots, cwd);
  if (!result.ok) throw new Error(result.reason);
  const { grants } = result;
  const readOnly = readOnlyRealPaths(grants);
  if (!readOnly.length) return { grants, jail: undefined };
  const problem = await findRootJailProblem(readOnly);
  if (problem !== undefined) throw new Error(problem);
  return { grants, jail: createRootJail(readOnly) };
}

/** `session/new`・`session/load`・`session/fork`へ足す引数。 */
export function additionalDirectoriesOf(
  grants: readonly RootGrant[],
): { additionalDirectories: string[] } | Record<string, never> {
  return grants.length ? { additionalDirectories: grants.map(({ realPath }) => realPath) } : {};
}
