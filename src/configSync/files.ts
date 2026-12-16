/**
 * 設定同期（Issue #2414）のファイル入出力。MCP設定のJSONC読み込みと、スキルのディレクトリ走査・複写。
 * シンボリックリンクはたどらない。サイズと件数に上限を置き、壊れた設定は読まずに理由を返す。
 */
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { parse, parseTree, type Node, type ParseError } from 'jsonc-parser/lib/esm/main.js';
import { hashSkillFiles, isValidSkillName, type SkillEntry } from './model';

const MAX_CONFIG_BYTES = 32 * 1024 * 1024;
/** Antigravityの`mcp_config.json`の上限（`sidebarMcp.ts`と同じ1MB）。`.claude.json`は大きくなるため別。 */
export const MAX_MCP_CONFIG_BYTES = 1024 * 1024;
const MAX_SKILL_FILES = 500;
const MAX_SKILL_BYTES = 16 * 1024 * 1024;

export type JsonFile =
  | { ok: true; exists: false; text: ''; version: string; value: Record<string, unknown> }
  | { ok: true; exists: true; text: string; version: string; value: Record<string, unknown> }
  | { ok: false; error: string };

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** 同じオブジェクト内の重複キーがあるか（読み手によって後勝ち・先勝ちが割れるため拒否する）。 */
function hasDuplicateKey(node: Node | undefined): boolean {
  if (node === undefined) return false;
  if (node.type === 'object') {
    const seen = new Set<string>();
    for (const property of node.children ?? []) {
      const key = property.children?.[0]?.value;
      if (typeof key === 'string') {
        if (seen.has(key)) return true;
        seen.add(key);
      }
      if (hasDuplicateKey(property.children?.[1])) return true;
    }
    return false;
  }
  return (node.children ?? []).some((child) => hasDuplicateKey(child));
}

/**
 * 設定のJSONCを読む。無ければ空の設定として返す（`exists: false`）。
 * シンボリックリンク・ハードリンク・大きすぎるファイル・構文エラー・重複キーは読まない。
 */
export async function readJsoncFile(
  path: string,
  maxBytes: number = MAX_CONFIG_BYTES,
): Promise<JsonFile> {
  // 確かめた後に差し替えられないよう、O_NOFOLLOWで開いた実体をfstatで確かめてから読む
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return { ok: true, exists: false, text: '', version: sha256(''), value: {} };
    }
    if (code === 'ELOOP') return { ok: false, error: `${path}はシンボリックリンクです` };
    return { ok: false, error: `${path}を読めません` };
  }
  let text: string;
  try {
    const info = await handle.stat();
    if (!info.isFile()) return { ok: false, error: `${path}は通常のファイルではありません` };
    if (info.nlink > 1) return { ok: false, error: `${path}はハードリンクです` };
    if (info.size > maxBytes) return { ok: false, error: `${path}が大きすぎます` };
    text = await handle.readFile('utf8');
  } catch {
    return { ok: false, error: `${path}を読めません` };
  } finally {
    await handle.close().catch(() => undefined);
  }
  const errors: ParseError[] = [];
  const value: unknown = parse(text, errors, { allowTrailingComma: true });
  if (text.trim() === '') {
    return { ok: true, exists: true, text, version: sha256(text), value: {} };
  }
  if (errors.length > 0 || typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { ok: false, error: `${path}の形式を読めません` };
  }
  if (hasDuplicateKey(parseTree(text))) {
    return { ok: false, error: `${path}に重複したキーがあります` };
  }
  return {
    ok: true,
    exists: true,
    text,
    version: sha256(text),
    value: value as Record<string, unknown>,
  };
}

export interface SkillFile {
  path: string;
  content: Uint8Array;
  /** 元のパーミッション（複写先へ引き継ぐ。0600の鍵ファイルを0644にしない）。 */
  mode: number;
}

export type SkillDirRead =
  | {
      ok: true;
      files: SkillFile[];
      /** 読み飛ばしたもの（シンボリックリンク・ハードリンク・通常ファイル以外）の数。 */
      skipped: number;
    }
  | { ok: false; error: string };

const TOO_LARGE = 'スキルが大きすぎます';

/**
 * 通常ファイルを1つ読む。走査と読み込みの間にシンボリックリンクへ差し替えられても、
 * `O_NOFOLLOW`で開いて開いた実体を`fstat`で確かめるので、リンク先は読まない。
 * FIFOへ差し替えられても`O_NONBLOCK`で開くので止まらない。
 * シンボリックリンク・通常ファイル以外・ハードリンクは`skip`（読み飛ばす）。
 */
async function readRegularFile(
  path: string,
  budget: number,
): Promise<{ content: Buffer; mode: number } | 'skip' | 'too-large'> {
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ELOOP') return 'skip';
    throw e;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink > 1) return 'skip';
    if (info.size > budget) return 'too-large';
    return { content: await handle.readFile(), mode: info.mode & 0o777 };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/**
 * スキルのディレクトリ以下の通常ファイルを読む。中のシンボリックリンクは読み飛ばし（`skipped`に数える）、
 * ディレクトリそのものがシンボリックリンクなら読まない。
 */
export async function readSkillDir(dir: string): Promise<SkillDirRead> {
  const files: SkillFile[] = [];
  let total = 0;
  let skipped = 0;
  async function walk(current: string, prefix: string): Promise<string | undefined> {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) {
        const failed = await walk(join(current, entry.name), relative);
        if (failed !== undefined) return failed;
      } else if (entry.isFile()) {
        if (files.length >= MAX_SKILL_FILES) return TOO_LARGE;
        const read = await readRegularFile(join(current, entry.name), MAX_SKILL_BYTES - total);
        if (read === 'skip') {
          skipped += 1;
          continue;
        }
        if (read === 'too-large') return TOO_LARGE;
        total += read.content.byteLength;
        if (total > MAX_SKILL_BYTES) return TOO_LARGE;
        files.push({ path: relative, content: read.content, mode: read.mode });
      } else {
        skipped += 1;
      }
    }
    return undefined;
  }
  try {
    if ((await lstat(dir)).isSymbolicLink()) {
      return { ok: false, error: `${dir}はシンボリックリンクです` };
    }
    const failed = await walk(dir, '');
    if (failed !== undefined) return { ok: false, error: `${dir}: ${failed}` };
  } catch {
    return { ok: false, error: `${dir}を読めません` };
  }
  return { ok: true, files, skipped };
}

/** 読めなかったスキルの名前と理由。 */
export interface SkillProblem {
  name: string;
  reason: string;
}

export interface SkillListing {
  skills: SkillEntry[];
  /** スキル名 → 置き場のディレクトリ。 */
  dirs: Map<string, string>;
  problems: SkillProblem[];
  /** 無いのではなく読めなかった置き場（空とみなすと全部が「追加」に見えるため、読み取り全体を失敗にする）。 */
  unreadableRoots: string[];
}

/**
 * 置き場を優先順に走査してスキルを列挙する。同名は先の置き場を採る。
 * `SKILL.md`を持つ直下のディレクトリだけをスキルとみなし、シンボリックリンクはたどらない。
 */
export async function listSkillDirs(roots: readonly string[]): Promise<SkillListing> {
  const listing: SkillListing = { skills: [], dirs: new Map(), problems: [], unreadableRoots: [] };
  // 読めなかった名前も「見た」に含める。CLIは先の置き場を使うため、後ろの同名を代わりに採らない
  const seen = new Set<string>();
  for (const root of roots) {
    let entries;
    try {
      entries = await readdir(root, { withFileTypes: true });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') listing.unreadableRoots.push(root);
      continue;
    }
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || seen.has(entry.name)) {
        continue;
      }
      const dir = join(root, entry.name);
      const read = await readSkillDir(dir);
      if (!read.ok) {
        seen.add(entry.name);
        listing.problems.push({ name: entry.name, reason: read.error });
        continue;
      }
      if (!read.files.some((file) => file.path === 'SKILL.md')) continue;
      seen.add(entry.name);
      listing.dirs.set(entry.name, dir);
      listing.skills.push({ name: entry.name, hash: hashSkillFiles(read.files) });
    }
  }
  return listing;
}

/** 名前が妥当なスキルだけに絞った一覧の版（名前とハッシュのsha256）。 */
export function skillsVersion(skills: readonly SkillEntry[]): string {
  return sha256(
    [...skills]
      .sort((a, b) => (a.name < b.name ? -1 : 1))
      .map((skill) => `${skill.name}\0${skill.hash}`)
      .join('\n'),
  );
}

export { sha256 as sha256Text };

/**
 * ファイルを新規に書く（`wx`・0600）。親ディレクトリは0700で作る。
 * スキルの複写に使う小さな書き込み口で、既存ファイルは上書きしない。
 */
export async function writeNewFile(path: string, content: Uint8Array, mode = 0o600): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const handle = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, mode);
  try {
    await handle.writeFile(content);
  } finally {
    await handle.close();
  }
}

/** スキル名が置き場の直下の1階層に収まることを確かめた上で、その置き場のパスを返す。 */
export function skillTargetDir(root: string, name: string): string | undefined {
  return isValidSkillName(name) ? join(root, name) : undefined;
}
