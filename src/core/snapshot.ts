/**
 * 会話の始めの、作業場所の控え。後で今の状態と比べ、コマンドによる変更も見つける。
 * 一時の索引を使うので、利用者のファイルと索引は変わらない。控えはリポジトリの専用の参照に残す。
 */
import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { toText } from './edits';
import { git } from './git';

/** 会話の始めの控えか、取れなかった理由。 */
export type Base = ({ root: string; commit: string } | { problem: string }) & {
  at: string;
  /** 前からある会話の、途中で取った。 */
  isLate?: boolean;
};
export type Snapshot = Extract<Base, { commit: string }>;

/** 控えと今の違い。fromは、名前を変える前。 */
export interface Difference {
  path: string;
  kind: 'added' | 'changed' | 'deleted' | 'moved';
  from?: string;
}

const REF = 'refs/agent-sessions';
const WHO = { NAME: 'Agent Sessions', EMAIL: 'agent-sessions@localhost' };
const COMMITTER = Object.fromEntries(
  ['AUTHOR', 'COMMITTER'].flatMap((role) =>
    Object.entries(WHO).map(([key, value]) => [`GIT_${role}_${key}`, value]),
  ),
);

const line = (out: Buffer): string => out.toString('utf8').replace(/\r?\n$/, '');
const pathOf = async (cwd: string, name: string): Promise<string> =>
  line(await git(cwd, ['rev-parse', '--path-format=absolute', '--git-path', name]));

/** 今のファイルを全部入れた、一時の索引を使う。Gitが無視する物は入らない。 */
async function withIndex<T>(
  root: string,
  keepsObjects: boolean,
  use: (vars: Record<string, string>) => Promise<T>,
): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'agent-sessions-index-'));
  try {
    const [index, objects] = await Promise.all([pathOf(root, 'index'), pathOf(root, 'objects')]);
    const vars: Record<string, string> = { GIT_INDEX_FILE: join(dir, 'index') };
    // 今の索引から始めると、変わっていないファイルを読まずに済む
    if (existsSync(index)) await copyFile(index, join(dir, 'index'));
    if (!keepsObjects) {
      // 比べるだけのときは、利用者のリポジトリに中身を残さない
      const own = join(dir, 'objects');
      await mkdir(own);
      Object.assign(vars, {
        GIT_OBJECT_DIRECTORY: own,
        GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(objects),
      });
    }
    await git(root, ['add', '-A', '--', ':/'], { vars });
    return await use(vars);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** 控えを取る。取れないときも、理由を持った値を返す。 */
export async function takeBase(cwd: string, id: string, isLate: boolean): Promise<Base> {
  const about = { at: new Date().toISOString(), ...(isLate ? { isLate } : {}) };
  try {
    const root = line(await git(cwd, ['rev-parse', '--show-toplevel']));
    const commit = await withIndex(root, true, async (vars) => {
      const tree = line(await git(root, ['write-tree'], { vars }));
      const args = ['commit-tree', tree, '-m', '会話の始めの控え'];
      return line(await git(root, args, { vars: COMMITTER }));
    });
    await git(root, ['update-ref', `${REF}/${id}`, commit]);
    return { root, commit, ...about };
  } catch (error) {
    return { problem: error instanceof Error ? error.message : String(error), ...about };
  }
}

const KINDS: Record<string, Difference['kind']> = { A: 'added', D: 'deleted', R: 'moved' };

/** 控えの後に変わったファイル。読めなければ投げる。 */
export function compare({ root, commit }: Snapshot): Promise<Difference[]> {
  return withIndex(root, false, async (vars) => {
    const args = ['diff', '--cached', '--no-ext-diff', '--name-status', '-M', '-z', commit, '--'];
    const words = (await git(root, args, { vars })).toString('utf8').split('\0');
    const found: Difference[] = [];
    for (let at = 0; at + 1 < words.length;) {
      const [mark = '', first = '', second = ''] = words.slice(at, at + 3);
      const kind = KINDS[mark.charAt(0)] ?? 'changed';
      found.push(kind === 'moved' ? { path: second, kind, from: first } : { path: first, kind });
      at += kind === 'moved' ? 3 : 2;
    }
    return found;
  });
}

/** 渡したパスのうち、Gitが無視する物。 */
export async function ignoredOf(root: string, paths: string[]): Promise<Set<string>> {
  if (paths.length === 0) return new Set();
  try {
    const args = ['check-ignore', '-z', '--stdin'];
    const out = await git(root, args, { input: paths.join('\0') });
    return new Set(out.toString('utf8').split('\0').slice(0, -1));
  } catch (error) {
    // 1つも無いときは、何も言わずに失敗として終わる
    if ((error as Error).message.startsWith('Command failed')) return new Set();
    throw error;
  }
}

/** 控えの中身を、作業場所に置くときの形で返す。文字のファイルでなければ投げる。 */
export async function readBase({ root, commit }: Snapshot, path: string): Promise<string> {
  return toText(await git(root, ['cat-file', '--filters', `${commit}:${path}`]));
}
