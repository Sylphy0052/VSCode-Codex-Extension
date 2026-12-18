import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ensureSymlink, exists, type LayoutResult } from '../claude/profileLayout';
import { isValidProfileId } from '../provider/profileIndex';

/**
 * Codexのプロファイルのホームの中身を整える（Issue #2427）。
 *
 * 中身を書き換えるだけのものは既定のホームへのsymlinkで共有する。資格情報（`auth.json`）・
 * `sessions`・sqlite・`session_index.jsonl`は共有も複写もしない。`config.toml`はCLIが信頼済み
 * フォルダなどを書き込むので、symlinkにすると片方の変更が他方へ及ぶ。追加時に1回だけ写す。
 */

/** 既定のホームへのsymlinkで共有するもの。 */
export const CODEX_SHARED_ENTRIES: readonly string[] = [
  'skills',
  'rules',
  'agents',
  'prompts',
  'plugins',
  'AGENTS.md',
];

const CREDENTIALS_STORE_LINE = 'cli_auth_credentials_store = "file"';
const CREDENTIALS_STORE_KEY = /^[ \t]*(["']?)cli_auth_credentials_store\1[ \t]*=/;

/**
 * `config.toml`のトップレベルの`cli_auth_credentials_store`の値。無ければ`undefined`（CLIの既定は
 * `file`）。最初のテーブル見出しより前の行だけを見る。追加時に、プロファイルの資格情報が
 * 既定と違う保存先（keyringなど）から`file`へ変わることを確認する判定に使う。
 */
export function readCredentialsStore(toml: string): string | undefined {
  let found: string | undefined;
  for (const line of toml.split('\n')) {
    if (/^[ \t]*\[/.test(line)) break;
    const m = /^[ \t]*["']?cli_auth_credentials_store["']?[ \t]*=[ \t]*["']([^"']*)["']/.exec(line);
    if (m !== null) found = m[1];
  }
  return found;
}

export interface CodexLayoutResult extends LayoutResult {
  /** `config.toml`を新しく作った（既にあれば触らない）。 */
  configWritten: boolean;
}

/** 状態DBの置き場所。残すと、プロファイルの会話が既定のアカウントのDBへ混ざる。 */
const SQLITE_HOME_KEY = /^[ \t]*(["']?)sqlite_home\1[ \t]*=/;

/**
 * `config.toml`のトップレベル（最初のテーブル見出しより前）で、`key`に一致する文の範囲を探す。
 * 複数行文字列・コメント・配列の中の似た行は数えない。
 */
function topLevelStatements(toml: string, key: RegExp): { start: number; end: number }[] {
  const spans: { start: number; end: number }[] = [];
  type State = 'normal' | 'basic' | 'literal' | 'multiBasic' | 'multiLiteral';
  let state: State = 'normal';
  let depth = 0;
  let atLineStart = true;
  let stmtStart = -1;
  let i = 0;
  while (i < toml.length) {
    if (state === 'normal' && depth === 0 && atLineStart) {
      const lineEnd = toml.indexOf('\n', i);
      const line = toml.slice(i, lineEnd === -1 ? toml.length : lineEnd);
      if (/^[ \t]*\[/.test(line)) {
        break;
      }
      if (key.test(line)) {
        stmtStart = i;
      }
    }
    atLineStart = false;
    const c = toml[i];
    if (state === 'normal') {
      if (c === '#') {
        const nl = toml.indexOf('\n', i);
        i = nl === -1 ? toml.length : nl;
        continue;
      }
      if (c === '"' || c === "'") {
        const triple = c.repeat(3);
        if (toml.startsWith(triple, i)) {
          state = c === '"' ? 'multiBasic' : 'multiLiteral';
          i += 3;
        } else {
          state = c === '"' ? 'basic' : 'literal';
          i += 1;
        }
        continue;
      }
      if (c === '[' || c === '{') {
        depth += 1;
      } else if (c === ']' || c === '}') {
        depth = Math.max(0, depth - 1);
      } else if (c === '\n') {
        if (depth === 0 && stmtStart >= 0) {
          spans.push({ start: stmtStart, end: i + 1 });
          stmtStart = -1;
        }
        atLineStart = true;
      }
      i += 1;
      continue;
    }
    if (state === 'basic' || state === 'multiBasic') {
      if (c === '\\') {
        i += 2;
        continue;
      }
      if (state === 'basic') {
        if (c === '"' || c === '\n') {
          state = 'normal';
          atLineStart = c === '\n';
        }
        i += 1;
      } else if (toml.startsWith('"""', i)) {
        state = 'normal';
        i += 3;
      } else {
        i += 1;
      }
      continue;
    }
    if (state === 'literal') {
      if (c === "'" || c === '\n') {
        state = 'normal';
        atLineStart = c === '\n';
      }
      i += 1;
      continue;
    }
    // multiLiteral
    if (toml.startsWith("'''", i)) {
      state = 'normal';
      i += 3;
    } else {
      i += 1;
    }
  }
  if (stmtStart >= 0 && i >= toml.length) {
    spans.push({ start: stmtStart, end: toml.length });
  }
  return spans;
}

/**
 * `config.toml`のトップレベル（最初のテーブル見出しより前）の`cli_auth_credentials_store`を
 * `"file"`にする。無ければ先頭へ足す。複数行文字列・コメント・配列の中の似た行は書き換えない。
 * keyringの保存先が`CODEX_HOME`ごとに分かれるかを確かめられないため、ファイル保存へ固定する。
 */
export function pinCredentialsStoreToFile(toml: string): string {
  const spans = topLevelStatements(toml, CREDENTIALS_STORE_KEY);
  if (spans.length === 0) {
    return `${CREDENTIALS_STORE_LINE}\n${toml}`;
  }
  // 末尾から置き換えて位置をずらさない。先頭の1件だけを残し、重複は消す
  let out = toml;
  for (let k = spans.length - 1; k >= 0; k -= 1) {
    const span = spans[k];
    if (span === undefined) continue;
    out = `${out.slice(0, span.start)}${k === 0 ? `${CREDENTIALS_STORE_LINE}\n` : ''}${out.slice(span.end)}`;
  }
  return out;
}

/** `config.toml`のトップレベルの`sqlite_home`を除く。状態DBを既定のアカウントと分けるため。 */
export function withoutSqliteHome(toml: string): string {
  let out = toml;
  for (const span of topLevelStatements(toml, SQLITE_HOME_KEY).reverse()) {
    out = out.slice(0, span.start) + out.slice(span.end);
  }
  return out;
}

/** 既定の`config.toml`を写す（プロファイル側に無いときだけ）。一時ファイルからのrenameで0600にする。 */
async function ensureConfig(profileDir: string, defaultHome: string): Promise<boolean> {
  const dest = join(profileDir, 'config.toml');
  if (await exists(dest)) {
    return false;
  }
  let source = '';
  try {
    source = await readFile(join(defaultHome, 'config.toml'), 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw e;
    }
  }
  const tmp = join(profileDir, `config.toml.${randomUUID()}.tmp`);
  try {
    await writeFile(tmp, pinCredentialsStoreToFile(withoutSqliteHome(source)), { mode: 0o600 });
    await rename(tmp, dest);
  } catch (e) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw e;
  }
  return true;
}

/** 共有symlinkを作り、`config.toml`を写す。既定側に無いものは作らず、別の実体は上書きしない。 */
export async function ensureCodexProfileLayout(
  profileDir: string,
  defaultHome: string,
): Promise<CodexLayoutResult> {
  await mkdir(profileDir, { recursive: true, mode: 0o700 });
  const result: CodexLayoutResult = {
    linked: [],
    skipped: [],
    conflicted: [],
    configWritten: false,
  };
  for (const name of CODEX_SHARED_ENTRIES) {
    const target = join(defaultHome, name);
    if (!(await exists(target))) {
      result.skipped.push(name);
      continue;
    }
    if (await ensureSymlink(target, join(profileDir, name))) {
      result.linked.push(name);
    } else {
      result.skipped.push(name);
      result.conflicted.push(name);
    }
  }
  result.configWritten = await ensureConfig(profileDir, defaultHome);
  return result;
}

/**
 * rolloutのパスが`<home>/profiles/<id>/sessions/`か`archived_sessions/`の下なら、そのプロファイルの
 * IDを返す。履歴の持ち主はパスで決まるため、resume・分岐は元の会話のプロファイルで起動できる。
 * `..`や`.`を含むパスは、プロファイルの外へ抜けうるので認めない。
 */
export function profileIdFromRolloutPath(home: string, filePath: string): string | undefined {
  // Windowsでは`\`区切りと`/`で連結したパスが混ざりうるので、`/`へそろえて比べる
  const toSlash = (p: string): string => p.replace(/\\/g, '/');
  const prefix = `${toSlash(home).replace(/\/+$/, '')}/profiles/`;
  const file = toSlash(filePath);
  if (!file.startsWith(prefix)) {
    return undefined;
  }
  const parts = file.slice(prefix.length).split('/');
  if (parts.some((part) => part === '..' || part === '.')) {
    return undefined;
  }
  const [id, dir, rest] = parts;
  if (id === undefined || !isValidProfileId(id)) {
    return undefined;
  }
  return (dir === 'sessions' || dir === 'archived_sessions') && rest !== undefined && rest !== ''
    ? id
    : undefined;
}
