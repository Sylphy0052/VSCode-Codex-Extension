import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * 1つの会話に追加する複数リポジトリのルート（Issue #2420、F193）。
 *
 * `path`は利用者が選んだパス、`access`は読み取りだけか編集もできるか。
 */
export interface SessionRoot {
  readonly path: string;
  readonly access: 'read' | 'write';
}

export interface RootGrant {
  /** `realpath`で正規化した絶対パス。 */
  readonly realPath: string;
  readonly access: 'read' | 'write';
}

export type AuthorizeRootsResult =
  | {
      readonly ok: true;
      readonly grants: readonly RootGrant[];
      /** 入力の`path`から`realPath`への対応。 */
      readonly resolvedPaths: ReadonlyMap<string, string>;
    }
  | { readonly ok: false; readonly reason: string };

/** `child`が`parent`と同じか、その配下か。 */
export function isSameOrInside(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/**
 * 追加ルートを実パスで正規化し、許可の一覧を作る。
 *
 * 存在しない・ディレクトリでない・重複・入れ子（追加ルート同士、またはcwdとの組）は
 * 拒否する。曖昧な対象は利用者に選び直してもらう。
 */
export function authorizeRoots(
  roots: readonly SessionRoot[],
  activeRoot: string,
  realpath: (p: string) => string = (p) => fs.realpathSync(p),
): AuthorizeRootsResult {
  let active: string;
  try {
    active = realpath(path.resolve(activeRoot));
  } catch {
    return { ok: false, reason: `作業フォルダが見つかりません: ${activeRoot}` };
  }
  const grants: RootGrant[] = [];
  const resolvedPaths = new Map<string, string>();
  for (const root of roots) {
    if (!path.isAbsolute(root.path)) {
      return { ok: false, reason: `絶対パスで指定してください: ${root.path}` };
    }
    // Claudeのdeny規則（glob）に特殊文字をそのまま入れると効かなくなるため、受け付けない
    if (/[*?[\]{}]/u.test(root.path)) {
      return { ok: false, reason: `パスに使えない文字（* ? [ ] { }）があります: ${root.path}` };
    }
    let real: string;
    try {
      real = realpath(root.path);
      if (!fs.statSync(real).isDirectory()) {
        return { ok: false, reason: `フォルダではありません: ${root.path}` };
      }
    } catch {
      return { ok: false, reason: `フォルダが見つかりません: ${root.path}` };
    }
    if (isSameOrInside(active, real) || isSameOrInside(real, active)) {
      return {
        ok: false,
        reason: `作業フォルダと重なっています。どちらを使うか選び直してください: ${root.path}`,
      };
    }
    for (const other of grants) {
      if (isSameOrInside(other.realPath, real) || isSameOrInside(real, other.realPath)) {
        return {
          ok: false,
          reason: `追加済みのフォルダと重なっています。どちらを使うか選び直してください: ${root.path}`,
        };
      }
    }
    grants.push({ realPath: real, access: root.access });
    resolvedPaths.set(root.path, real);
  }
  return { ok: true, grants, resolvedPaths };
}

/**
 * パスが属するルートを、実パスの最長一致で返す。どのルートにも入らなければ`undefined`。
 * 存在しないパスは、最も近い既存の親を`realpath`して照合する。
 */
export function attributeToRoot<T extends { readonly realPath: string }>(
  target: string,
  grants: readonly T[],
  realpath: (p: string) => string = (p) => fs.realpathSync(p),
): T | undefined {
  const real = realPathOrParent(path.resolve(target), realpath);
  let best: T | undefined;
  for (const grant of grants) {
    if (!isSameOrInside(grant.realPath, real)) continue;
    if (best === undefined || grant.realPath.length > best.realPath.length) best = grant;
  }
  return best;
}

/** 実パス。存在しないパスは、最も近い既存の親を`realpath`して残りを足す。 */
export function realPathOrParent(
  p: string,
  realpath: (p: string) => string = (target) => fs.realpathSync(target),
): string {
  const tail: string[] = [];
  let current = p;
  for (;;) {
    try {
      return path.join(realpath(current), ...tail);
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return p;
      tail.unshift(path.basename(current));
      current = parent;
    }
  }
}

/** 読取専用ルートの実パス一覧。 */
export function readOnlyRealPaths(grants: readonly RootGrant[]): string[] {
  return grants.filter((g) => g.access === 'read').map((g) => g.realPath);
}

/** 追加ルートの数と、1件のパスの長さの上限。 */
const MAX_SESSION_ROOTS = 8;
const MAX_ROOT_PATH_CHARS = 4096;

/** 信用しない値を`SessionRoot[]`に読み解く（Issue #2420）。形が違えば`undefined`。 */
export function parseSessionRoots(value: unknown): SessionRoot[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_SESSION_ROOTS) {
    return undefined;
  }
  const roots: SessionRoot[] = [];
  for (const item of value as unknown[]) {
    if (typeof item !== 'object' || item === null) {
      return undefined;
    }
    const { path: rootPath, access } = item as { path?: unknown; access?: unknown };
    if (
      typeof rootPath !== 'string' ||
      rootPath === '' ||
      rootPath.length > MAX_ROOT_PATH_CHARS ||
      rootPath.includes('\0') ||
      (access !== 'read' && access !== 'write')
    ) {
      return undefined;
    }
    roots.push({ path: rootPath, access });
  }
  return roots;
}
