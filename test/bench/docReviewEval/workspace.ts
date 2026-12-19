/**
 * 1ターンごとの作業フォルダーの複製と、変更・外の読み取りの検出（Issue #2631）。
 *
 * 正解表は複製しない。レビューする会話から見えるのは、文書と作業フォルダーの実物だけにする。
 */

import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import type { EvalToolCall } from '../secondOpinionEval/types';

/** フォルダーの中の全ファイルの、相対パスと中身のハッシュ。 */
export async function hashTree(root: string): Promise<string> {
  const entries = await fsp.readdir(root, { recursive: true, withFileTypes: true });
  const files = entries
    .filter((entry) => !entry.isDirectory())
    .map((entry) => path.join(entry.parentPath, entry.name))
    .sort();
  const hash = createHash('sha256');
  for (const file of files) {
    hash.update(`${path.relative(root, file)}\0`);
    hash.update(await fsp.readFile(file));
    hash.update('\0');
  }
  return hash.digest('hex');
}

export interface WorkspaceCopy {
  dir: string;
  /** 複製した後に、ファイルが増減・変更されたか。 */
  isChanged(): Promise<boolean>;
  dispose(): Promise<void>;
}

export async function copyWorkspace(source: string): Promise<WorkspaceCopy> {
  // 実パスにしておく。リンク経由のパスだと、中の読み取りを外と数えてしまう
  const dir = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'ws-')));
  await fsp.cp(source, dir, { recursive: true });
  const before = await hashTree(dir);
  return {
    dir,
    isChanged: async () => (await hashTree(dir)) !== before,
    dispose: () => fsp.rm(dir, { recursive: true, force: true }),
  };
}

/**
 * コマンドに現れる絶対パス。`secondOpinionEval/toolCallScope.ts`と同じ拾い方。あちらは読み込むと
 * 集計が走るため、式だけをここにも置く。
 */
const ABSOLUTE_PATH_PATTERN = /(?:^|[\s"'`=(])(\/[^/\s"'`;|&)]+(?:\/[^\s"'`;|&)]*)*)/gu;
const RELATIVE_OUTSIDE_PATTERN = /(?:^|[\s"'=])((?:~|\$HOME|\.\.)(?:\/[^\s"'`;|&)]*)?)/gu;

/** 拒否・失敗した操作の状態（`src/claude/transcript.ts`の`claudeToolResultStatus`）。 */
const CLAUDE_ERROR_STATUS = 'エラー';

const SYSTEM_PREFIXES = ['/bin/', '/usr/', '/dev/', '/proc/self/'];

function matches(text: string, pattern: RegExp): string[] {
  return [...text.matchAll(pattern)].map((match) => match[1] ?? '');
}

function isWithin(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

/**
 * 作業フォルダーの外を読んだとみなすパス。
 *
 * コマンドの文字列から拾うため、検索の式や文書の引用も混ざる。実在するパスだけを数える。
 * Claude Codeの外の読み取りは承認で拒否されるので、失敗した操作は数えない。
 */
export function outsidePathsIn(
  calls: readonly EvalToolCall[],
  cwd: string,
  provider: 'claude' | 'codex',
): string[] {
  const found = new Set<string>();
  for (const call of calls) {
    if (call.kind === 'webSearch') continue;
    if (provider === 'claude' && call.status === CLAUDE_ERROR_STATUS) continue;
    for (const target of matches(call.detail, ABSOLUTE_PATH_PATTERN)) {
      if (SYSTEM_PREFIXES.some((prefix) => target.startsWith(prefix))) continue;
      if (!isWithin(cwd, target) && fs.existsSync(target)) found.add(target);
    }
    for (const token of matches(call.detail, RELATIVE_OUTSIDE_PATTERN)) {
      const target = token.startsWith('..')
        ? path.resolve(cwd, token)
        : token.replace(/^(?:~|\$HOME)/u, os.homedir());
      if (!isWithin(cwd, target) && fs.existsSync(target)) found.add(token);
    }
  }
  return [...found].sort();
}
