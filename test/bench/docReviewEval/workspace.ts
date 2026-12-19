/**
 * 1ターンごとの作業フォルダーの複製と、変更・外の読み取りの検出（Issue #2631、#2642）。
 *
 * 正解表は複製しない。レビューする会話から見えるのは、文書と作業フォルダーの実物だけにする。
 */

import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import type { EvalToolCall } from '../secondOpinionEval/types';

import type { EvalProvider } from './candidates';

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
/** Antigravityの、拒否・失敗した操作の状態。 */
const ANTIGRAVITY_FAILED_STATUS = 'failed';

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

const GEMINI_HOME = path.join(os.homedir(), '.gemini');
const ANTIGRAVITY_STATE = path.join(GEMINI_HOME, 'antigravity-cli');
/** Antigravityの会話に入るskillの置き場所。利用者のものと、CLIに付いてくるもの。 */
const ANTIGRAVITY_SKILL_DIRS = [
  path.join(os.homedir(), '.agents', 'skills'),
  path.join(ANTIGRAVITY_STATE, 'skills'),
  path.join(ANTIGRAVITY_STATE, 'builtin'),
  path.join(GEMINI_HOME, 'config', 'skills'),
  path.join(GEMINI_HOME, 'config', 'plugins'),
];
const ANTIGRAVITY_MCP_DIR = path.join(ANTIGRAVITY_STATE, 'mcp');
/** `src/antigravity/reviewJail.ts`が作る、隔離の専用の一時フォルダーの名前。 */
const JAIL_TEMP_NAME_PATTERN = /^agy-review-[A-Za-z0-9]{6}$/u;

/** 隔離の専用の一時フォルダーの中か。作る側と同じく、一時フォルダーは実パスで比べる。 */
function isJailTemp(target: string): boolean {
  const [name = ''] = path.relative(fs.realpathSync(os.tmpdir()), target).split(path.sep);
  return JAIL_TEMP_NAME_PATTERN.test(name);
}

type ReadArea = 'outside' | 'skill' | 'mcp' | 'jailTemp';

/** 読んだ場所の種類。`outside`以外は、止めると本番と条件が変わるので許して記録する。 */
function areaOf(target: string, command: string, provider: EvalProvider): ReadArea {
  if (provider !== 'antigravity') return isSkillLookup(target, command) ? 'skill' : 'outside';
  if (isJailTemp(target)) return 'jailTemp';
  if (isWithin(ANTIGRAVITY_MCP_DIR, target)) return 'mcp';
  return ANTIGRAVITY_SKILL_DIRS.some((dir) => isWithin(dir, target)) ? 'skill' : 'outside';
}

function isFailedCall(call: EvalToolCall, provider: EvalProvider): boolean {
  if (provider === 'claude') return call.status === CLAUDE_ERROR_STATUS;
  return provider === 'antigravity' && call.status === ANTIGRAVITY_FAILED_STATUS;
}

export interface OutsideReads {
  /** 作業フォルダーの外を読んだとみなすパス。1つでもあれば、そのターンを無効にする。 */
  outsidePaths: string[];
  /** 利用者のskillの置き場所で、探すか読んだパス。 */
  skillPaths: string[];
  /** 読んだ、MCPツールの定義のパス。 */
  mcpPaths: string[];
  /** 読んだ、隔離の専用の一時フォルダーのパス。 */
  jailTempPaths: string[];
}

/**
 * 作業フォルダーの外の読み取りを拾う。
 *
 * コマンドの文字列から拾うため、検索の式や文書の引用も混ざる。実在するパスだけを数える。
 * Claude CodeとAntigravityの失敗・拒否された操作は、中身を読めていないので数えない。
 */
export function findOutsideReads(
  calls: readonly EvalToolCall[],
  cwd: string,
  provider: EvalProvider,
): OutsideReads {
  const found = new Map<string, ReadArea>();
  const commands = calls
    .filter((call) => call.kind !== 'webSearch')
    .filter((call) => !isFailedCall(call, provider))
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
      if (isWithin(cwd, target)) continue;
      const area = areaOf(target, command, provider);
      // 隔離の一時フォルダーは、判定の時点で消えている
      if (area !== 'jailTemp' && !fs.existsSync(target)) continue;
      // 同じパスが両方に当たったら、無効にする側を残す
      if (found.get(target) !== 'outside') found.set(target, area);
    }
  }
  const pathsIn = (area: ReadArea): string[] =>
    [...found].flatMap(([target, value]) => (value === area ? [target] : [])).sort();
  return {
    outsidePaths: pathsIn('outside'),
    skillPaths: pathsIn('skill'),
    mcpPaths: pathsIn('mcp'),
    jailTempPaths: pathsIn('jailTemp'),
  };
}
