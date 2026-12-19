/**
 * 案の作業フォルダーの差分を取り、適用先へ当てる（Issue #2439）。
 *
 * 差分は、indexの写しへ載せて作ったtreeと基点の間で取る。案のindexとブランチは変えない。
 * パッチはファイルのまま扱う。文字列に直すと、UTF-8以外のファイルの内容が壊れるため。
 * 適用は`git apply`に任せる。1か所でも合わなければ、何も書かずに失敗する。
 */

import * as fsPromises from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { GitCommandResult, GitCommandRunner } from '../orchestrator/worktree';
import type { CandidateFile } from '../webview/missionControl/candidateProtocol';

/** 大きなリポジトリの`git add -A`も待てる長さ。 */
const SNAPSHOT_TIMEOUT_MS = 5 * 60_000;
/** 画面へ出す差分の上限（バイト）。適用するパッチには掛けない。 */
export const DIFF_PREVIEW_MAX_BYTES = 512 * 1024;
const SUBMODULE_MODE = '160000';

export interface CandidateSnapshot {
  /** 今の内容（未コミットと未追跡を含む。gitが無視するファイルは含まない）のtree。 */
  tree: string;
  files: CandidateFile[];
  /** サブモジュール・入れ子のリポジトリの変更を含む。`git apply`では中身を運べない。 */
  hasSubmodule: boolean;
}

function output(result: GitCommandResult, what: string): string {
  if (result.code !== 0) {
    throw new Error(`${what}: ${result.stderr.trim() || `終了コード${result.code}`}`);
  }
  return result.stdout;
}

async function withTempDir<T>(work: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'agent-candidate-'));
  try {
    return await work(dir);
  } finally {
    await fsPromises.rm(dir, { recursive: true, force: true });
  }
}

/** `cwd`のindexを写す。写せなければHEADから作り直す。 */
async function copyIndex(cwd: string, target: string, git: GitCommandRunner): Promise<void> {
  const source = output(
    await git.run(['rev-parse', '--path-format=absolute', '--git-path', 'index'], cwd),
    'indexの場所を確認できませんでした',
  ).trim();
  try {
    const { mtimeMs } = await fsPromises.stat(source);
    await fsPromises.copyFile(source, target);
    // 写した時刻のままだと、元のindexと同時刻に変わったファイルをgitが「変更なし」と見なしうる
    const seconds = Math.floor(mtimeMs / 1000);
    await fsPromises.utimes(target, seconds, seconds);
  } catch {
    await fsPromises.rm(target, { force: true });
    output(
      await git.run(['read-tree', 'HEAD'], cwd, { env: { GIT_INDEX_FILE: target } }),
      'indexを作れませんでした',
    );
  }
}

/** `--numstat -z --no-renames`の1件は`追加\t削除\tパス`。バイナリの行数は`-`。 */
function parseNumstat(stdout: string): CandidateFile[] {
  return stdout
    .split('\0')
    .filter((entry) => entry !== '')
    .map((entry) => {
      const [added = '', deleted = '', ...rest] = entry.split('\t');
      const file: CandidateFile = { path: rest.join('\t') };
      return added === '-' ? file : { ...file, added: Number(added), deleted: Number(deleted) };
    });
}

/** `--raw -z`の見出し（`:旧mode 新mode …`）にサブモジュールがあるか。 */
function rawHasSubmodule(stdout: string): boolean {
  return stdout
    .split('\0')
    .some(
      (entry) =>
        entry.startsWith(':') && entry.slice(1).split(' ').slice(0, 2).includes(SUBMODULE_MODE),
    );
}

const DIFF_ARGS = ['diff', '--no-renames', '--no-ext-diff', '--no-textconv', '--no-color'];

/** 案の今の内容を、基点との差として読む。 */
export function captureCandidate(
  cwd: string,
  base: string,
  git: GitCommandRunner,
): Promise<CandidateSnapshot> {
  return withTempDir(async (dir) => {
    const index = path.join(dir, 'index');
    await copyIndex(cwd, index, git);
    const options = { env: { GIT_INDEX_FILE: index }, timeoutMs: SNAPSHOT_TIMEOUT_MS };
    output(await git.run(['add', '-A', '--', ':/'], cwd, options), '案の変更を読めませんでした');
    const tree = output(
      await git.run(['write-tree'], cwd, options),
      '案の変更を読めませんでした',
    ).trim();
    const [numstat, raw] = await Promise.all([
      git.run([...DIFF_ARGS, '--numstat', '-z', base, tree], cwd),
      git.run([...DIFF_ARGS, '--raw', '-z', base, tree], cwd),
    ]);
    return {
      tree,
      files: parseNumstat(output(numstat, '案の差分を読めませんでした')),
      hasSubmodule: rawHasSubmodule(output(raw, '案の差分を読めませんでした')),
    };
  });
}

/** 基点からtreeまでのパッチを一時ファイルに作り、`work`へ渡す。終わったら消す。 */
export function withPatch<T>(
  source: { cwd: string; base: string; tree: string },
  git: GitCommandRunner,
  work: (patchFile: string) => Promise<T>,
): Promise<T> {
  return withTempDir(async (dir) => {
    const file = path.join(dir, 'candidate.patch');
    output(
      await git.run(
        [
          ...DIFF_ARGS,
          '--binary',
          '--full-index',
          // 利用者の`diff.noprefix`・`diff.mnemonicPrefix`・`diff.context`に左右されない形にする
          '--src-prefix=a/',
          '--dst-prefix=b/',
          '--unified=3',
          `--output=${file}`,
          source.base,
          source.tree,
        ],
        source.cwd,
        { timeoutMs: SNAPSHOT_TIMEOUT_MS },
      ),
      '案の差分を作れませんでした',
    );
    return work(file);
  });
}

/** 画面へ出す差分。上限を超えた分は切る。 */
export async function readPatchPreview(
  patchFile: string,
  maxBytes = DIFF_PREVIEW_MAX_BYTES,
): Promise<{ diff: string; truncated: boolean }> {
  const handle = await fsPromises.open(patchFile, 'r');
  try {
    const buffer = Buffer.alloc(maxBytes + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const truncated = bytesRead > maxBytes;
    const text = buffer.subarray(0, Math.min(bytesRead, maxBytes)).toString('utf8');
    // 切れ目で行が途中になるので、最後の改行までにする
    return { diff: truncated ? text.slice(0, text.lastIndexOf('\n') + 1) : text, truncated };
  } finally {
    await handle.close();
  }
}

// 利用者の`apply.whitespace=error`で止まったり、`fix`で内容が変わったりしないようにする
const APPLY_ARGS = ['apply', '--whitespace=nowarn'];

/** 適用先（作業ツリーの最上位）へ当てられるか。当てられなければ理由の文。何も書かない。 */
export async function checkPatch(
  root: string,
  patchFile: string,
  git: GitCommandRunner,
): Promise<string | undefined> {
  const result = await git.run([...APPLY_ARGS, '--check', patchFile], root);
  return result.code === 0 ? undefined : result.stderr.trim() || 'パッチを当てられませんでした';
}

/** 適用先へ当てる。失敗したら理由の文。indexとブランチは変えない。 */
export async function applyPatch(
  root: string,
  patchFile: string,
  git: GitCommandRunner,
): Promise<string | undefined> {
  const result = await git.run([...APPLY_ARGS, patchFile], root, {
    timeoutMs: SNAPSHOT_TIMEOUT_MS,
  });
  return result.code === 0 ? undefined : result.stderr.trim() || 'パッチを当てられませんでした';
}
