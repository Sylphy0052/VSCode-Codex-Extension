/** `@`の候補にするファイル。 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, relative } from 'node:path';
import * as vscode from 'vscode';
import { findCommand } from '../core/adapters/command';
import { rankPaths } from '../core/mentions';
import { canMention } from '../shared/typing';

/** 画面に出す候補の数。 */
const SHOWN = 30;
/** 消したファイルが候補に混ざるので、多めに選んでから除く。 */
const SPARE = 3;
/** 1文字ごとに読み直さないよう、一覧を使い回す時間。 */
const KEEP_MS = 10_000;
/** Gitで管理していないフォルダーで探す数の上限。 */
const MAX_FOUND = 20_000;
const MAX_OUTPUT = 64 * 1024 * 1024;

export class FileList {
  private readonly lists = new Map<string, { at: number; paths: Promise<string[]> }>();

  /** 入力に近いファイル。フォルダーからのパスで返す。読めなければ投げる。 */
  async find(folder: string, query: string): Promise<string[]> {
    const ranked = rankPaths(await this.all(folder), query, SHOWN * SPARE);
    return ranked
      .filter((path) => canMention(path) && existsSync(join(folder, path)))
      .slice(0, SHOWN);
  }

  private all(folder: string): Promise<string[]> {
    const kept = this.lists.get(folder);
    if (kept !== undefined && Date.now() - kept.at < KEEP_MS) return kept.paths;
    const paths = readFiles(folder);
    this.lists.set(folder, { at: Date.now(), paths });
    // 読めなかったときは、次に頼まれたら読み直す
    paths.catch(() => this.lists.delete(folder));
    return paths;
  }
}

async function readFiles(folder: string): Promise<string[]> {
  const listed = await listGit(folder);
  if (listed !== undefined) return listed;
  const found = await vscode.workspace.findFiles(
    new vscode.RelativePattern(folder, '**/*'),
    '**/{node_modules,.git}/**',
    MAX_FOUND,
  );
  return found.map(({ fsPath }) => relative(folder, fsPath).replaceAll('\\', '/'));
}

/** Gitが無視する物を除いた一覧。Gitで管理していなければundefined。 */
function listGit(cwd: string): Promise<string[] | undefined> {
  // 見張りのコマンドをrepoの設定で決められるので、`@`を書いただけで動かさない
  const safe = ['-c', 'core.fsmonitor=false'];
  const args = [
    ...safe,
    'ls-files',
    '-z',
    '--cached',
    '--others',
    '--exclude-standard',
    '--deduplicate',
  ];
  // 名前だけで呼ぶと、Windowsではフォルダーの中の同じ名前の物が動くことがある
  const git = findCommand('git');
  if (git === undefined) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    execFile(git, args, { cwd, timeout: 10_000, maxBuffer: MAX_OUTPUT }, (error, stdout) => {
      resolve(error === null ? stdout.split('\0').filter((path) => path !== '') : undefined);
    });
  });
}
