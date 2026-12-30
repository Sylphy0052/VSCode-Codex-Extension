/** `@`の候補にするファイル。 */
import { existsSync } from 'node:fs';
import { join, relative } from 'node:path';
import * as vscode from 'vscode';
import { git, NoGitError } from '../core/git';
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
async function listGit(cwd: string): Promise<string[] | undefined> {
  const kinds = ['--cached', '--others', '--exclude-standard', '--deduplicate'];
  try {
    const out = await git(cwd, ['ls-files', '-z', ...kinds]);
    return out
      .toString('utf8')
      .split('\0')
      .filter((path) => path !== '');
  } catch (error) {
    if (error instanceof NoGitError) return undefined;
    throw error;
  }
}
