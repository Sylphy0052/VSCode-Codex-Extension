/**
 * 設定同期の適用（Issue #2414、計画3）。
 *
 * 宛先を読み直して版が違えば書かずに`stale`を返し、退避してから選んだ分だけ反映し、
 * 読み直して照合し、失敗したら変更した分を逆順に戻す。
 */
import { randomBytes } from 'node:crypto';
import type { Dirent } from 'node:fs';
import { chmod, lstat, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { applyEdits, modify } from 'jsonc-parser/lib/esm/main.js';
import { replaceFile, withCliConfigLock } from '../claude/accountStore';
import {
  buildDiff,
  hashSkillFiles,
  selectItems,
  writeMcpEntry,
  type ConfigCli,
  type ConfigDiff,
  type DiffItem,
  type McpEntry,
} from './model';
import {
  MAX_MCP_CONFIG_BYTES,
  readJsoncFile,
  readSkillDir,
  sha256Text,
  skillTargetDir,
  writeNewFile,
} from './files';
import { readSnapshot, type CliSnapshot, type CodexReadApi, type SyncPaths } from './reader';

export interface CodexSyncApi extends CodexReadApi {
  writeMcpServers(
    edits: { name: string; value: Record<string, unknown> | null }[],
    expectedVersion: string,
  ): Promise<{ ok: true } | { ok: false; stale: boolean; error: string }>;
}

export interface SyncDeps {
  paths: SyncPaths;
  codex: CodexSyncApi;
  /** Codexの`skills/list`に渡す作業ディレクトリ。 */
  cwd: string;
  /** 退避の置き場（拡張のglobalStorage配下）。 */
  backupRoot: string;
  now: () => Date;
}

export type PreviewResult =
  { ok: true; diff: ConfigDiff; destVersion: string } | { ok: false; error: string };

export type SyncResult =
  | { ok: true; applied: string[]; backupDir: string; diff: ConfigDiff }
  | {
      ok: false;
      kind: 'stale' | 'invalid' | 'failed';
      error: string;
      /** 失敗後に元へ戻した（戻せなかった分は`restoreErrors`に残る）。 */
      rolledBack: boolean;
      restoreErrors: string[];
      backupDir?: string;
    };

function destSkillsRoot(cli: ConfigCli, paths: SyncPaths): string {
  return cli === 'claude'
    ? paths.claudeSkillsDir
    : cli === 'codex'
      ? paths.codexSkillsDir
      : paths.antigravitySkillsDir;
}

function mcpFileOf(cli: 'claude' | 'antigravity', paths: SyncPaths): string {
  return cli === 'claude' ? paths.claudeConfigFile : paths.antigravityMcpFile;
}

/** 宛先の別の置き場にある同名スキルは、書いても置き換わらないため未対応にする。 */
function markForeignSkills(diff: ConfigDiff, dest: CliSnapshot, root: string): ConfigDiff {
  return {
    items: diff.items.map((item) => {
      if (item.kind !== 'skill' || item.status !== 'update') return item;
      const dir = dest.skillDirs.get(item.name);
      if (dir !== undefined && dirname(dir) !== root) {
        return {
          ...item,
          status: 'unsupported',
          reason: `宛先の別の置き場（${dirname(dir)}）に同名のスキルがある`,
        } satisfies DiffItem;
      }
      return item;
    }),
  };
}

/**
 * 読めなかったスキルを差分の`unsupported`項目にする。
 * 同期元で読めない分は項目を足し、宛先で読めない同名は書くと壊れた中身を置き換えるため止める。
 */
function markUnreadableSkills(
  diff: ConfigDiff,
  source: CliSnapshot,
  dest: CliSnapshot,
): ConfigDiff {
  const destProblems = new Map(dest.skillProblems.map((p) => [p.name, p.reason]));
  const items = diff.items.map((item): DiffItem => {
    const reason = item.kind === 'skill' ? destProblems.get(item.name) : undefined;
    if (reason === undefined || item.status === 'unsupported') return item;
    return { ...item, status: 'unsupported', reason: `宛先の同名スキルを読めない（${reason}）` };
  });
  const known = new Set(items.map((item) => item.id));
  const unreadable = source.skillProblems
    .filter((p) => !known.has(`skill:${p.name}`))
    .map((p): DiffItem => ({
      id: `skill:${p.name}`,
      kind: 'skill',
      name: p.name,
      status: 'unsupported',
      reason: `読めない（${p.reason}）`,
    }));
  return { items: [...items, ...unreadable] };
}

interface Compared {
  source: CliSnapshot;
  dest: CliSnapshot;
  diff: ConfigDiff;
}

async function compare(
  from: ConfigCli,
  to: ConfigCli,
  deps: SyncDeps,
): Promise<{ ok: true; value: Compared } | { ok: false; error: string }> {
  if (from === to) return { ok: false, error: '同期元と同期先が同じです' };
  const source = await readSnapshot(from, deps.paths, deps.codex, deps.cwd);
  if (!source.ok) return { ok: false, error: source.error };
  const dest = await readSnapshot(to, deps.paths, deps.codex, deps.cwd);
  if (!dest.ok) return { ok: false, error: dest.error };
  const diff = markUnreadableSkills(
    markForeignSkills(
      buildDiff({
        target: to,
        fromMcp: source.snapshot.mcp,
        toMcp: dest.snapshot.mcp,
        fromSkills: source.snapshot.skills,
        toSkills: dest.snapshot.skills,
      }),
      dest.snapshot,
      destSkillsRoot(to, deps.paths),
    ),
    source.snapshot,
    dest.snapshot,
  );
  return { ok: true, value: { source: source.snapshot, dest: dest.snapshot, diff } };
}

/** プレビュー: 差分と、宛先の版（反映時に照合する）を返す。何も書かない。 */
export async function previewSync(
  from: ConfigCli,
  to: ConfigCli,
  deps: SyncDeps,
): Promise<PreviewResult> {
  const result = await compare(from, to, deps);
  if (!result.ok) return result;
  const { dest, diff } = result.value;
  return { ok: true, diff, destVersion: dest.version };
}

type McpEdit = { name: string; value: Record<string, unknown> | null };

/** 書く前の生の値（戻すときに使う。`null`は無かった）。 */
type McpBefore = Record<string, unknown>;

/** MCPを書く直前に、書き換える項目の元の値を退避する。 */
type SaveBefore = (before: McpBefore) => Promise<void>;

async function writeMcpFile(
  cli: 'claude' | 'antigravity',
  file: string,
  edits: McpEdit[],
  expectedMcpVersion: string | undefined,
  saveBefore: SaveBefore | undefined,
): Promise<{ ok: true; before: McpBefore } | { ok: false; stale: boolean; error: string }> {
  const task = async () => {
    const current = await readJsoncFile(
      file,
      cli === 'antigravity' ? MAX_MCP_CONFIG_BYTES : undefined,
    );
    if (!current.ok) return { ok: false as const, stale: false, error: current.error };
    const servers = current.value['mcpServers'];
    if (
      expectedMcpVersion !== undefined &&
      sha256Text(JSON.stringify(servers ?? {})) !== expectedMcpVersion
    ) {
      return { ok: false as const, stale: true, error: '宛先のMCP設定が変わりました' };
    }
    const existing = (typeof servers === 'object' && servers !== null ? servers : {}) as Record<
      string,
      unknown
    >;
    const before: McpBefore = {};
    let text = current.exists ? current.text : '{}';
    if (text.trim() === '') text = '{}';
    for (const edit of edits) {
      before[edit.name] = edit.name in existing ? existing[edit.name] : null;
      const changes = modify(text, ['mcpServers', edit.name], edit.value ?? undefined, {
        formattingOptions: {
          insertSpaces: true,
          tabSize: 2,
          eol: text.includes('\r\n') ? '\r\n' : '\n',
        },
      });
      text = applyEdits(text, changes);
    }
    // 書く前に退避する。退避できなければ宛先は触らない
    await saveBefore?.(before);
    if (!current.exists) await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    await replaceFile(file, Buffer.from(text.endsWith('\n') ? text : `${text}\n`), 0o600);
    return { ok: true as const, before };
  };
  try {
    return cli === 'claude' ? await withCliConfigLock(file, task) : await task();
  } catch (e) {
    return { ok: false, stale: false, error: e instanceof Error ? e.message : String(e) };
  }
}

async function writeMcp(
  cli: ConfigCli,
  deps: SyncDeps,
  edits: McpEdit[],
  expectedMcpVersion: string | undefined,
  saveBefore?: SaveBefore,
): Promise<{ ok: true; before: McpBefore } | { ok: false; stale: boolean; error: string }> {
  if (cli !== 'codex') {
    return writeMcpFile(cli, mcpFileOf(cli, deps.paths), edits, expectedMcpVersion, saveBefore);
  }
  const current = await deps.codex.readUserMcpConfig();
  if (!current.ok) return { ok: false, stale: false, error: current.error };
  const version = expectedMcpVersion ?? current.version;
  if (version !== current.version) {
    return { ok: false, stale: true, error: '宛先のMCP設定が変わりました' };
  }
  const servers = (
    typeof current.mcpServers === 'object' && current.mcpServers !== null ? current.mcpServers : {}
  ) as Record<string, unknown>;
  const before: McpBefore = {};
  for (const edit of edits) before[edit.name] = edit.name in servers ? servers[edit.name] : null;
  try {
    await saveBefore?.(before);
  } catch (e) {
    return { ok: false, stale: false, error: e instanceof Error ? e.message : String(e) };
  }
  const written = await deps.codex.writeMcpServers(edits, version);
  return written.ok ? { ok: true, before } : written;
}

function mcpEdits(to: ConfigCli, items: DiffItem[], source: CliSnapshot): McpEdit[] | string {
  const edits: McpEdit[] = [];
  for (const item of items) {
    if (item.kind !== 'mcp') continue;
    const parsed = source.mcp.find((m) => m.ok && m.entry.name === item.name);
    const entry: McpEntry | undefined = parsed?.ok === true ? parsed.entry : undefined;
    if (entry === undefined) return `${item.name}を同期元から読めません`;
    const written = writeMcpEntry(to, entry);
    if (!written.ok) return `${item.name}: ${written.reason}`;
    edits.push({ name: item.name, value: written.value });
  }
  return edits;
}

interface SkillUndo {
  dest: string;
  /** 置き換える前の退避（同じ置き場の中）。無ければ新規追加。 */
  old: string | undefined;
}

function randomSuffix(): string {
  return randomBytes(4).toString('hex');
}

/** 残す退避の世代数。 */
export const MAX_BACKUP_GENERATIONS = 20;
/** `syncConfig`が作る退避ディレクトリの名前（時刻-元-to-先-乱数）。これ以外は消さない。 */
const BACKUP_NAME =
  /^\d{4}-\d{2}-\d{2}T[\d-]+Z-(?:claude|codex|antigravity)-to-(?:claude|codex|antigravity)-[0-9a-f]{8}$/;

/**
 * 古い退避を消し、新しい方から`MAX_BACKUP_GENERATIONS`世代だけ残す。
 * 名前の先頭が時刻なので名前順が新旧順になる。シンボリックリンクと形の違う名前は触らない。
 * 片付けの失敗は反映の結果を覆さない。
 */
export async function pruneBackups(backupRoot: string): Promise<void> {
  let entries: Dirent[];
  try {
    entries = await readdir(backupRoot, { withFileTypes: true });
  } catch {
    return;
  }
  const old = entries
    .filter((entry) => entry.isDirectory() && BACKUP_NAME.test(entry.name))
    .map((entry) => entry.name)
    .sort()
    .slice(0, -MAX_BACKUP_GENERATIONS);
  for (const name of old) {
    await rm(join(backupRoot, name), { recursive: true, force: true }).catch(() => undefined);
  }
}

async function putSkill(
  name: string,
  sourceDir: string,
  expectedHash: string,
  root: string,
  backupDir: string,
  undo: SkillUndo[],
): Promise<string | undefined> {
  const dest = skillTargetDir(root, name);
  if (dest === undefined) return `${name}: スキル名が使えません`;
  const read = await readSkillDir(sourceDir);
  if (!read.ok) return `${name}: ${read.error}`;
  if (hashSkillFiles(read.files) !== expectedHash) return `${name}: 同期元のスキルが変わりました`;
  const tmp = join(root, `.cfgsync-tmp-${randomSuffix()}`);
  try {
    await mkdir(root, { recursive: true, mode: 0o700 });
    for (const file of read.files)
      await writeNewFile(join(tmp, file.path), file.content, file.mode);
  } catch (e) {
    await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
    return `${name}: ${e instanceof Error ? e.message : String(e)}`;
  }
  // 宛先がシンボリックリンクなら、リンクを実ディレクトリへ黙って置き換えない
  let destInfo;
  try {
    destInfo = await lstat(dest);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
      await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
      return `${name}: 宛先を調べられません（${e instanceof Error ? e.message : String(e)}）`;
    }
  }
  if (destInfo?.isSymbolicLink() === true) {
    await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
    return `${name}: 宛先のスキルがシンボリックリンクです`;
  }
  const existing = destInfo === undefined ? undefined : await readSkillDir(dest);
  if (existing !== undefined && (!existing.ok || existing.skipped > 0)) {
    // 退避へ全部を写せないものは置き換えない（成功時に古い版を消すため、写せない分が失われる）
    await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
    return `${name}: ${existing.ok ? '宛先のスキルに退避できないファイル（リンクなど）がある' : existing.error}`;
  }
  let old: string | undefined;
  try {
    if (existing !== undefined) {
      // 退避へ複写してから、同じ置き場の中でrenameして置き換える
      for (const file of existing.files) {
        await writeNewFile(join(backupDir, 'skills', name, file.path), file.content, 0o600);
      }
      old = join(root, `.cfgsync-old-${randomSuffix()}`);
      await rename(dest, old);
    }
    await rename(tmp, dest);
    undo.push({ dest, old });
    return undefined;
  } catch (e) {
    await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
    const message = `${name}: ${e instanceof Error ? e.message : String(e)}`;
    if (old === undefined) return message;
    try {
      await rename(old, dest);
      return message;
    } catch (restore) {
      const detail = restore instanceof Error ? restore.message : String(restore);
      return `${message}。元のスキルを戻せません（${detail}）。元の内容は${old}と退避先にあります`;
    }
  }
}

async function rollbackSkills(undo: SkillUndo[]): Promise<string[]> {
  const errors: string[] = [];
  for (const step of [...undo].reverse()) {
    try {
      await rm(step.dest, { recursive: true, force: true });
      if (step.old !== undefined) await rename(step.old, step.dest);
    } catch (e) {
      errors.push(
        `${step.dest}: ${e instanceof Error ? e.message : String(e)}（元の内容は退避先にあります）`,
      );
    }
  }
  return errors;
}

/**
 * 選んだ項目だけを同期先へ反映する。`destVersion`はプレビュー時の宛先の版。
 * 宛先が変わっていれば何も書かずに`stale`を返す。
 */
export async function syncConfig(
  request: { from: ConfigCli; to: ConfigCli; destVersion: string; selectedIds: string[] },
  deps: SyncDeps,
): Promise<SyncResult> {
  const fail = (
    kind: 'stale' | 'invalid' | 'failed',
    error: string,
    extra: { rolledBack?: boolean; restoreErrors?: string[]; backupDir?: string } = {},
  ): SyncResult => ({
    ok: false,
    kind,
    error,
    rolledBack: extra.rolledBack ?? false,
    restoreErrors: extra.restoreErrors ?? [],
    ...(extra.backupDir === undefined ? {} : { backupDir: extra.backupDir }),
  });

  const compared = await compare(request.from, request.to, deps);
  if (!compared.ok) return fail('failed', compared.error);
  const { source, dest, diff } = compared.value;
  if (dest.version !== request.destVersion) {
    return fail('stale', '同期先の設定がプレビュー後に変わりました。もう一度比較してください');
  }
  const selection = selectItems(diff, request.selectedIds);
  if (!selection.ok) return fail('invalid', selection.reason);
  const items = selection.items;
  if (items.length === 0) return fail('invalid', '反映する項目が選ばれていません');

  const edits = mcpEdits(request.to, items, source);
  if (typeof edits === 'string') return fail('invalid', edits);

  const stamp = deps.now().toISOString().replace(/[:.]/g, '-');
  const backupDir = join(
    deps.backupRoot,
    `${stamp}-${request.from}-to-${request.to}-${randomSuffix()}`,
  );
  try {
    await mkdir(backupDir, { recursive: true, mode: 0o700 });
    // 退避には上書き前のenv・headersの実値が入る。既存の置き場はmkdirのmodeが効かないので絞り直す
    await chmod(deps.backupRoot, 0o700);
  } catch (e) {
    return fail('failed', `退避先を作れません: ${e instanceof Error ? e.message : String(e)}`);
  }

  const restoreErrors: string[] = [];
  const undo: SkillUndo[] = [];
  let mcpBefore: McpBefore | undefined;

  const rollback = async (error: string): Promise<SyncResult> => {
    restoreErrors.push(...(await rollbackSkills(undo)));
    if (mcpBefore !== undefined) {
      const restore: McpEdit[] = Object.entries(mcpBefore).map(([name, value]) => ({
        name,
        value: value === null ? null : (value as Record<string, unknown>),
      }));
      const restored = await writeMcp(request.to, deps, restore, undefined);
      if (!restored.ok) restoreErrors.push(`MCP設定を戻せません: ${restored.error}`);
    }
    return fail('failed', error, {
      rolledBack: restoreErrors.length === 0,
      restoreErrors,
      backupDir,
    });
  };

  if (edits.length > 0) {
    const written = await writeMcp(request.to, deps, edits, dest.mcpVersion, (before) =>
      writeFile(join(backupDir, 'mcp-before.json'), JSON.stringify(before, null, 2), {
        mode: 0o600,
      }),
    );
    if (!written.ok) {
      return fail(written.stale ? 'stale' : 'failed', written.error, { backupDir });
    }
    mcpBefore = written.before;
  }

  const root = destSkillsRoot(request.to, deps.paths);
  for (const item of items) {
    if (item.kind !== 'skill') continue;
    const sourceDir = source.skillDirs.get(item.name);
    const hash = source.skills.find((s) => s.name === item.name)?.hash;
    if (sourceDir === undefined || hash === undefined) {
      return rollback(`${item.name}: 同期元のスキルを読めません`);
    }
    const problem = await putSkill(item.name, sourceDir, hash, root, backupDir, undo);
    if (problem !== undefined) return rollback(problem);
  }

  // 読み直して照合する
  const after = await compare(request.from, request.to, deps);
  if (!after.ok) return rollback(`反映後の照合に失敗しました: ${after.error}`);
  const remaining = items.filter(
    (item) => after.value.diff.items.find((i) => i.id === item.id)?.status !== 'same',
  );
  if (remaining.length > 0) {
    return rollback(`反映後の照合で差が残りました: ${remaining.map((i) => i.id).join(', ')}`);
  }

  // 成功: 置き換えた古いスキルは退避済みなので片付ける
  for (const step of undo) {
    if (step.old !== undefined) {
      // 反映は済んでいる。片付けの失敗で結果を覆さない（退避は`backupDir`にある）
      await rm(step.old, { recursive: true, force: true }).catch(() => undefined);
    }
  }
  await pruneBackups(deps.backupRoot);
  return { ok: true, applied: items.map((i) => i.id), backupDir, diff: after.value.diff };
}

/** 退避の中身を読む（テスト・復旧用）。 */
export async function readBackupMcp(backupDir: string): Promise<McpBefore> {
  const text = await readFile(join(backupDir, 'mcp-before.json'), 'utf8');
  return JSON.parse(text) as McpBefore;
}
