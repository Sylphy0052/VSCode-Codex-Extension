/** `@`の候補にするファイル。 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, relative } from 'node:path';
import { env as hostEnv } from 'node:process';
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
const LIMIT_MS = 10_000;
const MAX_OUTPUT = 64 * 1024 * 1024;

/** note: 候補と一緒に伝えること。 */
interface Found {
  paths: string[];
  note?: string;
}

export class FileList {
  private readonly lists = new Map<string, { at: number; found: Promise<Found> }>();

  /** 入力に近いファイル。フォルダーからのパスで返す。読めなければ投げる。 */
  async find(folder: string, query: string): Promise<Found> {
    const { paths, note } = await this.all(folder);
    const near = rankPaths(paths, query, SHOWN * SPARE)
      .filter((path) => canMention(path) && existsSync(join(folder, path)))
      .slice(0, SHOWN);
    return { paths: near, ...(note === undefined ? {} : { note }) };
  }

  private all(folder: string): Promise<Found> {
    const kept = this.lists.get(folder);
    if (kept !== undefined && Date.now() - kept.at < KEEP_MS) return kept.found;
    const found = readFiles(folder);
    this.lists.set(folder, { at: Date.now(), found });
    // 読めなかったときは、次に頼まれたら読み直す
    found.catch(() => this.lists.delete(folder));
    return found;
  }
}

async function readFiles(folder: string): Promise<Found> {
  const listed = await listGit(folder);
  if (listed !== undefined) return { paths: listed };
  const found = await vscode.workspace.findFiles(
    new vscode.RelativePattern(folder, '**/*'),
    '**/{node_modules,.git}/**',
    MAX_FOUND,
  );
  const paths = found.map(({ fsPath }) => relative(folder, fsPath).replaceAll('\\', '/'));
  if (found.length < MAX_FOUND) return { paths };
  const limit = MAX_FOUND.toLocaleString('ja-JP');
  return { paths, note: `ファイルが多いので、${limit}件の中から探している` };
}

/** Gitが無視する物を除いた一覧。Gitで管理していなければundefined。ほかの理由で読めなければ投げる。 */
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
  const options = {
    ...{ cwd, timeout: LIMIT_MS, maxBuffer: MAX_OUTPUT },
    env: { ...hostEnv, LC_ALL: 'C' },
  };
  return new Promise((resolve, reject) => {
    execFile(git, args, options, (error, stdout, stderr) => {
      if (error === null) resolve(stdout.split('\0').filter((path) => path !== ''));
      // 壊れたworktreeは「not a git repository: <場所>」と言う。これは読めない側に入れる
      else if (stderr.includes('not a git repository (or any')) resolve(undefined);
      else if (error.killed === true) reject(new Error('Gitの一覧が時間内に終わらない'));
      else reject(new Error(stderr.trim().split('\n')[0] || error.message));
    });
  });
}
