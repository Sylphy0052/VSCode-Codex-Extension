/** 会話の全変更。会話の始めの控えとの違いを、道具の記録と突き合わせる。 */
import { existsSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import type { ChangedFile, ConversationChanges, Item } from '../shared/model';
import { near } from './adapters/raw';
import { compare, ignoredOf, type Base } from './snapshot';

const NO_BASE =
  '道具で変えたファイルだけを出している。コマンドによる変更と、変更前の中身は分からない';
const LATE = '前からある会話なので、この版で最初に発言を送った時からの変更を出している';
const LIMITED =
  'Gitが無視するファイルと、中にある別のリポジトリの中身は、道具で変えた物だけを出している';
const MIXED =
  '「そのほかの変更」には、コマンドと下位のエージェントのほか、同じフォルダーの別の会話や、あなたが変えた分も入る';

/** ファイルの時刻は、書いた時の時計より少し前になることがある。 */
const CLOCK_SLACK_MS = 10;

/** Gitは、リンクをたどった先の場所を返す。消えたファイルは、残っている親までたどる。 */
function realOf(path: string): string {
  if (existsSync(path)) return realpathSync(path);
  const parent = dirname(path);
  return parent === path ? path : join(realOf(parent), relative(parent, path));
}

/** サブモジュールなど、中にある別のリポジトリの物か。外側のGitは、その中身を答えない。 */
function isNested(root: string, path: string): boolean {
  for (let dir = dirname(path); dir.length > root.length; dir = dirname(dir)) {
    if (existsSync(join(dir, '.git'))) return true;
  }
  return false;
}
const isFolder = (path: string): boolean =>
  statSync(path, { throwIfNoEntry: false })?.isDirectory() === true;

/** 道具が変えたと、CLIが知らせたファイル。 */
function editedPaths(items: readonly Item[], cwd: string): string[] {
  const paths = items.flatMap((item) =>
    item.kind === 'tool' && item.status === 'done' ? (item.paths ?? []) : [],
  );
  return [...new Set(paths.map((path) => realOf(resolve(cwd, path))))];
}

const byPath = (a: ChangedFile, b: ChangedFile): number =>
  a.path.localeCompare(b.path, 'en', { numeric: true });

/** 変わったファイル。pathは絶対パス。控えと比べられなければ、その理由を投げる。 */
export async function readChanges(
  base: Base | undefined,
  items: readonly Item[],
  cwd: string,
): Promise<ConversationChanges> {
  const edited = editedPaths(items, cwd);
  const show = (path: string): string => near(path, realOf(cwd));
  const byTool = (path: string): ChangedFile => ({
    ...{ path, name: show(path), kind: 'unknown', isByTool: true, canDiff: false },
  });
  if (base === undefined) return { files: [], notes: ['まだ発言を送っていない'] };
  if ('problem' in base) {
    const notes = [`会話の始めの控えが無い: ${base.problem}`, NO_BASE];
    return { files: edited.map(byTool).sort(byPath), notes, isPartial: true };
  }
  const { root } = base;
  const found = await compare(base);
  const files = found.map(({ path, kind, from }): ChangedFile => {
    const full = join(root, path);
    // 中にある別のリポジトリは、フォルダーのまま1件になる
    return {
      ...{ path: full, name: show(full), kind, canDiff: !isFolder(full) },
      ...(from === undefined
        ? {}
        : { from: { path: join(root, from), name: show(join(root, from)) } }),
      isByTool: edited.includes(full),
    };
  });
  // 道具で変えたのに違いが無いのは、元に戻した物か、控えに入らない物。後の物だけを足す
  const known = new Set(files.map(({ path }) => path));
  const rest = edited.filter((path) => !known.has(path));
  const inside = new Map(
    rest.flatMap((path) => {
      const inRoot = relative(root, path);
      const isOutside = inRoot.startsWith('..') || isAbsolute(inRoot);
      return isOutside || isNested(root, path) ? [] : [[path, inRoot]];
    }),
  );
  const ignored = await ignoredOf(root, [...inside.values()]);
  const extra = rest.filter((path) => {
    const inRoot = inside.get(path);
    return inRoot === undefined || ignored.has(inRoot);
  });
  return {
    files: [...files, ...extra.map(byTool)].sort(byPath),
    notes: [
      ...(base.isLate === true ? [LATE] : []),
      LIMITED,
      ...(files.some(({ isByTool }) => !isByTool) ? [MIXED] : []),
    ],
  };
}

/** 最後に変わった時刻。消えたファイルは、残っている親で見る。 */
function changedAt(path: string): number {
  const found = statSync(path, { throwIfNoEntry: false });
  if (found !== undefined) return found.ctimeMs;
  const parent = dirname(path);
  return parent === path ? 0 : changedAt(parent);
}

/**
 * この時刻より後に変わったファイルの名前。会話の始めの状態に戻った物は入らない。
 * コマンドが変えた分が分からなければisPartial。控えと比べられなければ、その理由を投げる。
 */
export async function changedSince(
  since: number,
  base: Base | undefined,
  items: readonly Item[],
  cwd: string,
): Promise<{ names: string[]; isPartial: boolean }> {
  const { files, isPartial } = await readChanges(base, items, cwd);
  const recent = files.filter(({ path }) => changedAt(path) >= since - CLOCK_SLACK_MS);
  return {
    names: recent.map(({ name }) => name),
    isPartial: base === undefined || isPartial === true,
  };
}
