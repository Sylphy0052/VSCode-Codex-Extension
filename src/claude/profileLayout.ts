import { lstat, mkdir, readlink, symlink } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * プロファイルの設定ディレクトリの中身を整える（Issue #2427、計画の項目3）。
 *
 * CLIが中身を書き換えるだけのディレクトリと`CLAUDE.md`は、既定の設定ディレクトリへの
 * symlinkで共有する。資格情報・`.claude.json`・`projects`（履歴）は共有しない。
 * CLIが書き込む`settings.json`も共有せず、起動時に`--settings`で既定のものを読ませる。
 * （hooksと`enabledPlugins`が`--settings`で効くことは実測済み）
 */

/** 既定の設定ディレクトリへのsymlinkで共有するもの。 */
export const SHARED_ENTRIES: readonly string[] = [
  'skills',
  'agents',
  'rules',
  'commands',
  'plugins',
  'hooks',
  'CLAUDE.md',
];

/** CLIが`projects/`の下に作るディレクトリ名。作業ディレクトリの英数字以外を`-`にしたもの。 */
export function projectSlug(cwd: string): string {
  return cwd.replace(/[^A-Za-z0-9]/g, '-');
}

/** 既に正しいsymlinkなら何もしない。別の実体があれば触らず`false`を返す。 */
async function ensureSymlink(target: string, linkPath: string): Promise<boolean> {
  try {
    const info = await lstat(linkPath);
    return info.isSymbolicLink() && (await readlink(linkPath)) === target;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw e;
    }
  }
  await symlink(target, linkPath);
  return true;
}

async function exists(path: string): Promise<boolean> {
  return lstat(path).then(
    () => true,
    () => false,
  );
}

export interface LayoutResult {
  /** 共有symlinkを作った（または既に正しかった）もの。 */
  linked: string[];
  /** 既定側に無い、またはプロファイル側に別の実体があるため共有しなかったもの。 */
  skipped: string[];
}

/** 共有symlinkを作る。既定側に無いものは作らず、プロファイル側の別の実体は上書きしない。 */
export async function ensureProfileLayout(
  profileDir: string,
  defaultHome: string,
): Promise<LayoutResult> {
  await mkdir(profileDir, { recursive: true, mode: 0o700 });
  const result: LayoutResult = { linked: [], skipped: [] };
  for (const name of SHARED_ENTRIES) {
    const target = join(defaultHome, name);
    if (!(await exists(target))) {
      result.skipped.push(name);
      continue;
    }
    ((await ensureSymlink(target, join(profileDir, name))) ? result.linked : result.skipped).push(
      name,
    );
  }
  return result;
}

/**
 * プロジェクトのauto-memoryを既定側と共有する。`projects/<slug>/memory`を既定側へのsymlinkにする。
 * 既定側に`memory`が無ければ何もしない（CLIがプロファイル側へ作る）。
 */
export async function shareProjectMemory(
  profileDir: string,
  defaultHome: string,
  cwd: string,
): Promise<boolean> {
  const slug = projectSlug(cwd);
  const target = join(defaultHome, 'projects', slug, 'memory');
  if (!(await exists(target))) {
    return false;
  }
  const dir = join(profileDir, 'projects', slug);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  return ensureSymlink(target, join(dir, 'memory'));
}

/**
 * transcriptのパスが`<home>/profiles/<id>/projects/`の下なら、そのプロファイルのIDを返す。
 * 履歴の持ち主はパスで決まるため、resume・分岐・引き継ぎは元の会話のプロファイルで起動できる。
 */
export function profileIdFromTranscriptPath(home: string, filePath: string): string | undefined {
  const prefix = `${home}/profiles/`;
  if (!filePath.startsWith(prefix)) {
    return undefined;
  }
  const [id, projects] = filePath.slice(prefix.length).split('/');
  return id !== undefined && projects === 'projects' && /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/.test(id)
    ? id
    : undefined;
}
