import * as path from 'node:path';
import type { CodexConfig } from './types';
import { attributeToRoot, authorizeRoots, type SessionRoot } from '../session/rootGrants';

/** 追加ルートを持つ会話で、Codexが読取専用ルートを守れる実効設定か（Issue #2420）。 */
export function codexCanSeparateRoots(
  config: Pick<CodexConfig, 'sandbox' | 'bypassApprovalsAndSandbox'>,
): boolean {
  return config.sandbox === 'workspace-write' && !config.bypassApprovalsAndSandbox;
}

/**
 * 追加ルートをCodexの設定へ反映する（Issue #2420）。`turn/start`の直前（`configFor`）で毎回呼ぶ。
 *
 * - 書込可能な追加ルートの実パスを`sandboxWritableRoots`へ足す。読取専用ルートは足さないので、
 *   workspace-writeのsandboxが書込を拒否する（承認要求に回るパスは`approvals`側で拒否する）
 * - 実効設定が分離できないもの（空文字・`danger-full-access`・bypass）なら、
 *   `workspace-write`へ引き上げる。グローバル設定が後から変わっても保護が外れないようにするため
 * - `read-only`は書き換えない。どこにも書けないので、読取専用ルートも守られる（Issue #2692）
 * - 実パスの評価に失敗したら書込ルートを足さない（権限を狭める側へ倒す）
 */
export function applyRootsToCodexConfig(
  config: CodexConfig,
  roots: readonly SessionRoot[] | undefined,
  cwd: string | undefined,
): CodexConfig {
  if (roots === undefined || roots.length === 0) {
    return config;
  }
  const authorized = cwd === undefined ? undefined : authorizeRoots(roots, cwd);
  const writable =
    authorized?.ok === true
      ? authorized.grants.filter((g) => g.access === 'write').map((g) => g.realPath)
      : [];
  const isReadOnly = config.sandbox === 'read-only' && !config.bypassApprovalsAndSandbox;
  const enforce = !isReadOnly && !codexCanSeparateRoots(config);
  return {
    ...config,
    ...(enforce ? { sandbox: 'workspace-write', bypassApprovalsAndSandbox: false } : {}),
    sandboxWritableRoots: [...config.sandboxWritableRoots, ...writable],
  };
}

/**
 * 読取専用ルートへのファイル変更の承認を拒否する判定を作る（Issue #2420）。
 *
 * 新形式の承認要求はパスを持たず、項目から引いたパスで判定する。引けなかったとき、または
 * 実パスの評価に失敗したときは、読取専用ルートがあれば拒否する。相対パスは作業フォルダ基準で読む。
 */
export function readOnlyFileChangeDenier(
  getRoots: () => readonly SessionRoot[] | undefined,
  getCwd: () => string | undefined,
): (paths: readonly string[] | undefined) => boolean {
  return (paths) => {
    const roots = getRoots();
    const cwd = getCwd();
    if (roots === undefined || !roots.some((r) => r.access === 'read')) {
      return false;
    }
    if (paths === undefined || cwd === undefined) {
      return true;
    }
    const authorized = authorizeRoots(roots, cwd);
    if (!authorized.ok) {
      return true;
    }
    return paths.some(
      (p) => attributeToRoot(path.resolve(cwd, p), authorized.grants)?.access === 'read',
    );
  };
}
