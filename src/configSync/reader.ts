/**
 * 3つのCLIのユーザー単位のMCP設定とスキルを共通形式へ読む（Issue #2414、計画2）。
 * 版は「宛先を読み直したときに変わっていないか」の照合に使う。
 */
import { dirname, join } from 'node:path';
import {
  hashSkillFiles,
  parseMcpServers,
  type ConfigCli,
  type McpParsed,
  type SkillEntry,
} from './model';
import {
  MAX_MCP_CONFIG_BYTES,
  listSkillDirs,
  readJsoncFile,
  readSkillDir,
  sha256Text,
  skillsVersion,
  type SkillProblem,
} from './files';

export interface SyncPaths {
  /** Claude Codeの全体設定（`.claude.json`）。`resolveClaudeGlobalConfig`で決める。 */
  claudeConfigFile: string;
  claudeSkillsDir: string;
  codexHome: string;
  codexSkillsDir: string;
  antigravityMcpFile: string;
  /** 優先順。先の置き場の同名を採る。 */
  antigravitySkillRoots: string[];
  /** 宛先として書く置き場（`antigravitySkillRoots`の先頭）。 */
  antigravitySkillsDir: string;
}

/** Antigravityがユーザーのスキルを探す置き場（優先順）。 */
export function antigravitySkillRoots(home: string): string[] {
  return [
    join(home, '.gemini', 'config', 'skills'),
    join(home, '.agents', 'skills'),
    join(home, '.gemini', 'antigravity-cli', 'skills'),
    join(home, '.gemini', 'skills'),
  ];
}

export function buildSyncPaths(input: {
  homedir: string;
  claudeHome: string;
  claudeConfigFile: string;
  codexHome: string | undefined;
}): SyncPaths {
  const codexHome = input.codexHome?.trim() ? input.codexHome : join(input.homedir, '.codex');
  const roots = antigravitySkillRoots(input.homedir);
  return {
    claudeConfigFile: input.claudeConfigFile,
    claudeSkillsDir: join(input.claudeHome, 'skills'),
    codexHome,
    codexSkillsDir: join(codexHome, 'skills'),
    antigravityMcpFile: join(input.homedir, '.gemini', 'config', 'mcp_config.json'),
    antigravitySkillRoots: roots,
    antigravitySkillsDir: roots[0] as string,
  };
}

/** Codexのapp-server経由の読み取り口（`AppServerClient`の一部）。 */
export interface CodexReadApi {
  readUserMcpConfig(): Promise<
    { ok: true; mcpServers: unknown; version: string; file: string } | { ok: false; error: string }
  >;
  listUserSkillPaths(
    cwd: string,
  ): Promise<{ ok: true; skills: { name: string; path: string }[] } | { ok: false; error: string }>;
}

export interface CliSnapshot {
  cli: ConfigCli;
  mcp: McpParsed[];
  skills: SkillEntry[];
  /** スキル名 → 置き場のディレクトリ（複写の元）。 */
  skillDirs: Map<string, string>;
  /** MCP設定の版とスキル一覧の版を畳んだ値。宛先を読み直して比べる。 */
  version: string;
  /** MCP設定だけの版。書き込み直前に読み直して比べる（Codexは`config/batchWrite`の`expectedVersion`）。 */
  mcpVersion: string;
  /** 読めなかったスキル。差分では`unsupported`の項目になる。 */
  skillProblems: SkillProblem[];
}

export type SnapshotResult = { ok: true; snapshot: CliSnapshot } | { ok: false; error: string };

function versionOf(mcpServers: unknown, skills: readonly SkillEntry[]): string {
  return sha256Text(`${JSON.stringify(mcpServers ?? {})}\n${skillsVersion(skills)}`);
}

async function readFileBased(
  cli: 'claude' | 'antigravity',
  configFile: string,
  roots: readonly string[],
): Promise<SnapshotResult> {
  const file = await readJsoncFile(
    configFile,
    cli === 'antigravity' ? MAX_MCP_CONFIG_BYTES : undefined,
  );
  if (!file.ok) return { ok: false, error: file.error };
  const servers = file.value['mcpServers'];
  const listing = await listSkillDirs(roots);
  if (listing.unreadableRoots.length > 0) {
    return {
      ok: false,
      error: `スキルの置き場を読めません: ${listing.unreadableRoots.join(', ')}`,
    };
  }
  return {
    ok: true,
    snapshot: {
      cli,
      mcp: parseMcpServers(cli, servers),
      skills: listing.skills,
      skillDirs: listing.dirs,
      version: versionOf(servers, listing.skills),
      mcpVersion: sha256Text(JSON.stringify(servers ?? {})),
      skillProblems: listing.problems,
    },
  };
}

async function readCodex(api: CodexReadApi, cwd: string): Promise<SnapshotResult> {
  const config = await api.readUserMcpConfig();
  if (!config.ok) return { ok: false, error: `Codexの設定を読めません: ${config.error}` };
  const listed = await api.listUserSkillPaths(cwd);
  if (!listed.ok) return { ok: false, error: `Codexのスキルを読めません: ${listed.error}` };
  const skills: SkillEntry[] = [];
  const skillDirs = new Map<string, string>();
  const skillProblems: SkillProblem[] = [];
  const seen = new Set<string>();
  // 同名は`skills/list`の順（Codexの優先順）の先を採る。安定ソートで同名の順を保つ
  const ordered = [...listed.skills].sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
  for (const item of ordered) {
    if (seen.has(item.name)) continue;
    seen.add(item.name);
    const dir = dirname(item.path);
    const read = await readSkillDir(dir);
    if (!read.ok) {
      skillProblems.push({ name: item.name, reason: read.error });
      continue;
    }
    skillDirs.set(item.name, dir);
    skills.push({ name: item.name, hash: hashSkillFiles(read.files) });
  }
  return {
    ok: true,
    snapshot: {
      cli: 'codex',
      mcp: parseMcpServers('codex', config.mcpServers),
      skills,
      skillDirs,
      version: versionOf(config.mcpServers, skills),
      mcpVersion: config.version,
      skillProblems,
    },
  };
}

export async function readSnapshot(
  cli: ConfigCli,
  paths: SyncPaths,
  codex: CodexReadApi,
  cwd: string,
): Promise<SnapshotResult> {
  if (cli === 'claude') {
    return readFileBased('claude', paths.claudeConfigFile, [paths.claudeSkillsDir]);
  }
  if (cli === 'antigravity') {
    return readFileBased('antigravity', paths.antigravityMcpFile, paths.antigravitySkillRoots);
  }
  return readCodex(codex, cwd);
}
