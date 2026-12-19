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

const AGENT_HOMES = ['.codex', '.claude', '.agents'].map((name) => path.join(os.homedir(), name));
/** 中身を出さず、名前だけを並べるコマンド。 */
const LISTING_COMMAND_PATTERN = /(?:^|[\s'"])(?:ls|pwd)(?:\s|$)|\brg\b.*\s--files(?:\s|$)/u;

/**
 * 利用者のskillを探して読む操作か。
 *
 * 本番のCodexも、利用者の設定に従って同じように読む。止めると本番と条件が変わり、正解表は
 * ここに無いので、無効にはせず`skillPaths`へ残す。会話の記録など、ほかの中身を読んだら無効。
 */
function isSkillLookup(target: string, command: string): boolean {
  return AGENT_HOMES.some(
    (home) =>
      isWithin(path.join(home, 'skills'), target) ||
      target === path.join(home, 'AGENTS.md') ||
      (target === home && LISTING_COMMAND_PATTERN.test(command)),
  );
}

export interface OutsideReads {
  /** 作業フォルダーの外を読んだとみなすパス。1つでもあれば、そのターンを無効にする。 */
  outsidePaths: string[];
  /** 利用者のskillの置き場所で、探すか読んだパス。 */
  skillPaths: string[];
}

/**
 * 作業フォルダーの外の読み取りを拾う。
 *
 * コマンドの文字列から拾うため、検索の式や文書の引用も混ざる。実在するパスだけを数える。
 * Claude Codeの外の読み取りは承認で拒否されるので、失敗した操作は数えない。
 */
export function findOutsideReads(
  calls: readonly EvalToolCall[],
  cwd: string,
  provider: 'claude' | 'codex',
): OutsideReads {
  const outside = new Set<string>();
  const skills = new Set<string>();
  const commands = calls
    .filter((call) => call.kind !== 'webSearch')
    .filter((call) => provider !== 'claude' || call.status !== CLAUDE_ERROR_STATUS)
    .flatMap((call) => call.detail.split(/[;|\n]|&&/u));
  for (const command of commands) {
    const absolute = matches(command, ABSOLUTE_PATH_PATTERN).filter(
      (target) => !SYSTEM_PREFIXES.some((prefix) => target.startsWith(prefix)),
    );
    const relative = matches(command, RELATIVE_OUTSIDE_PATTERN).map((token) =>
      token.startsWith('..')
        ? path.resolve(cwd, token)
        : token.replace(/^(?:~|\$HOME)/u, os.homedir()),
    );
    for (const target of [...absolute, ...relative].map((item) => path.resolve(item))) {
      if (isWithin(cwd, target) || !fs.existsSync(target)) continue;
      (isSkillLookup(target, command) ? skills : outside).add(target);
    }
  }
  return { outsidePaths: [...outside].sort(), skillPaths: [...skills].sort() };
}
