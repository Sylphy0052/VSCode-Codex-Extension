/**
 * 3つのCLI（Claude Code・Codex・Antigravity）の間でMCP設定とスキルを同期するための
 * 共通形式・変換・差分（Issue #2414）。入出力を持たない純関数だけを置く。
 *
 * 方針:
 * - 範囲はユーザー単位のMCPサーバーとスキル。
 * - 宛先へ写せないもの（転送方式・項目・認証情報）は黙って落とさず「未対応」にして理由を返す。
 * - 認証情報は複製しない。秘密らしい`env`・`headers`のキー、`Authorization`、oauth、URL内の資格情報は未対応にする。
 */
import { createHash } from 'node:crypto';
import { CREDENTIAL_KEY_PATTERN } from '../secondOpinion/redact';
import { isValidMcpServerName } from '../provider/mcpServers';

export type ConfigCli = 'claude' | 'codex' | 'antigravity';

export const CONFIG_CLIS: readonly ConfigCli[] = ['claude', 'codex', 'antigravity'];

export interface McpEntry {
  name: string;
  transport: 'stdio' | 'http';
  command: string | undefined;
  args: string[];
  env: Record<string, string>;
  cwd: string | undefined;
  url: string | undefined;
  headers: Record<string, string>;
  enabled: boolean;
}

/** 共通形式へ読めた項目か、読めなかった（未対応の）項目。 */
export type McpParsed = { ok: true; entry: McpEntry } | { ok: false; name: string; reason: string };

export interface SkillEntry {
  name: string;
  /** 中身（相対パスとバイト列）のsha256。 */
  hash: string;
}

export type DiffStatus = 'add' | 'update' | 'same' | 'unsupported';

export interface DiffItem {
  /** `mcp:<name>`または`skill:<name>`。選択の単位。 */
  id: string;
  kind: 'mcp' | 'skill';
  name: string;
  status: DiffStatus;
  /** `unsupported`の理由。 */
  reason?: string;
  /** 画面へ出す概要。`env`・`headers`は値を持たず、キー名だけにする。 */
  summary?: McpSummary;
}

export interface McpSummary {
  transport: 'stdio' | 'http';
  command?: string;
  url?: string;
  envKeys: string[];
  headerKeys: string[];
}

export interface ConfigDiff {
  items: DiffItem[];
}

type PlainObject = Record<string, unknown>;

function isPlainObject(value: unknown): value is PlainObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStringMap(value: unknown): value is Record<string, string> {
  return isPlainObject(value) && Object.values(value).every((v) => typeof v === 'string');
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === 'string');
}

/** 値が`null`のキーは「未設定」と同じ扱いにする（Codexの`config/read`が正規化して返すため）。 */
function definedKeys(raw: PlainObject): string[] {
  return Object.keys(raw).filter((key) => raw[key] !== null && raw[key] !== undefined);
}

const CREDENTIAL_HEADER_NAME =
  /^(authorization|proxy-authorization|cookie|x-api-key|x-auth-token|x-access-token)$/i;

/** 値そのものが秘密らしいか（キー名では分からない、引数や任意の名前のenv・headersの値）。 */
const CREDENTIAL_VALUE_PATTERN =
  /\bBearer\s+\S{8,}|\bBasic\s+[A-Za-z0-9+/=]{8,}|\bgh[pousr]_[A-Za-z0-9]{20,}|\bgithub_pat_[A-Za-z0-9_]{20,}|\bsk-[A-Za-z0-9_-]{16,}|\bxox[abprs]-[A-Za-z0-9-]{10,}|\bAKIA[0-9A-Z]{16}\b|\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/;

/** `--token=xxx`のような、秘密を引数で渡す形。 */
const CREDENTIAL_ARG_PATTERN =
  /^--?[A-Za-z0-9_-]*(?:api[-_]?key|secret|token|password|passwd|credentials?|auth)[A-Za-z0-9_-]*=\S+/i;

function credentialUrlReason(url: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return 'urlを解釈できず、認証情報の有無を確かめられない';
  }
  if (parsed.username !== '' || parsed.password !== '') {
    return 'urlに資格情報を含む';
  }
  for (const key of parsed.searchParams.keys()) {
    if (CREDENTIAL_KEY_PATTERN.test(key)) {
      return `urlの問い合わせ文字列に秘密らしいキー(${key})を含む`;
    }
  }
  return undefined;
}

/** 認証情報を含む項目の理由。含まなければ`undefined`。値は理由に入れない。 */
export function credentialReason(entry: McpEntry): string | undefined {
  for (const key of Object.keys(entry.env)) {
    if (CREDENTIAL_KEY_PATTERN.test(key)) {
      return `envに秘密らしいキー(${key})を含む`;
    }
  }
  for (const key of Object.keys(entry.headers)) {
    if (CREDENTIAL_HEADER_NAME.test(key) || CREDENTIAL_KEY_PATTERN.test(key)) {
      return `headersに認証情報らしいキー(${key})を含む`;
    }
  }
  for (const arg of entry.args) {
    if (CREDENTIAL_ARG_PATTERN.test(arg) || CREDENTIAL_VALUE_PATTERN.test(arg)) {
      return 'argsに秘密らしい値を含む';
    }
  }
  for (const [key, value] of [...Object.entries(entry.env), ...Object.entries(entry.headers)]) {
    if (CREDENTIAL_VALUE_PATTERN.test(value)) return `${key}の値が秘密らしい`;
  }
  return entry.url === undefined ? undefined : credentialUrlReason(entry.url);
}

function emptyEntry(name: string, transport: 'stdio' | 'http'): McpEntry {
  return {
    name,
    transport,
    command: undefined,
    args: [],
    env: {},
    cwd: undefined,
    url: undefined,
    headers: {},
    enabled: true,
  };
}

function fail(name: string, reason: string): McpParsed {
  return { ok: false, name, reason };
}

/**
 * 項目が持ちうるキーのうち、共通形式へ写せるもの。これ以外の値（`null`を除く）を持つ項目は
 * 写すと情報が落ちるため未対応にする。
 */
function checkKeys(
  name: string,
  raw: PlainObject,
  known: readonly string[],
  ignorable: PlainObject = {},
): McpParsed | undefined {
  for (const key of definedKeys(raw)) {
    if (known.includes(key)) continue;
    if (key in ignorable && raw[key] === ignorable[key]) continue;
    return fail(name, `共通形式へ写せない項目(${key})がある`);
  }
  return undefined;
}

function readCommon(
  name: string,
  raw: PlainObject,
  transport: 'stdio' | 'http',
  urlKey: string,
  headersKey: string,
): McpParsed {
  const entry = emptyEntry(name, transport);
  if (transport === 'stdio') {
    if (typeof raw['command'] !== 'string' || raw['command'] === '') {
      return fail(name, 'commandが無い');
    }
    entry.command = raw['command'];
    const args = raw['args'] ?? [];
    if (!isStringArray(args)) return fail(name, 'argsが文字列の配列でない');
    entry.args = args;
    const env = raw['env'] ?? {};
    if (!isStringMap(env)) return fail(name, 'envが文字列の対応表でない');
    entry.env = { ...env };
    if (raw['cwd'] !== undefined && raw['cwd'] !== null) {
      if (typeof raw['cwd'] !== 'string') return fail(name, 'cwdが文字列でない');
      entry.cwd = raw['cwd'];
    }
  } else {
    if (typeof raw[urlKey] !== 'string' || raw[urlKey] === '') return fail(name, 'urlが無い');
    entry.url = raw[urlKey];
    const headers = raw[headersKey] ?? {};
    if (!isStringMap(headers)) return fail(name, 'headersが文字列の対応表でない');
    entry.headers = { ...headers };
  }
  return { ok: true, entry };
}

/** Claude Codeの`mcpServers`（`.claude.json`の1項目）を共通形式へ読む。 */
export function parseClaudeMcp(name: string, raw: unknown): McpParsed {
  if (!isValidMcpServerName(name)) return fail(name, 'サーバー名が使えない文字を含む');
  if (!isPlainObject(raw)) return fail(name, '項目がオブジェクトでない');
  const type = raw['type'];
  if (type === 'sse' || type === 'ws') {
    return fail(name, `転送方式(${type})は他のCLIに無い`);
  }
  if (type !== undefined && type !== 'stdio' && type !== 'http') {
    return fail(name, `未知の転送方式(${String(type)})`);
  }
  const transport = type === 'http' || (type === undefined && 'url' in raw) ? 'http' : 'stdio';
  if (type === undefined && transport === 'http') {
    // `type`無しの`url`はClaude Codeがstdio扱いにして無視するため、有効な設定として写さない。
    return fail(name, 'typeが無いurl項目はClaude Codeが無視する');
  }
  const unknown = checkKeys(
    name,
    raw,
    transport === 'stdio' ? ['type', 'command', 'args', 'env'] : ['type', 'url', 'headers'],
  );
  if (unknown !== undefined) return unknown;
  return readCommon(name, raw, transport, 'url', 'headers');
}

/** Codexの`config/read`が返す`mcp_servers.<name>`を共通形式へ読む。 */
export function parseCodexMcp(name: string, raw: unknown): McpParsed {
  if (!isValidMcpServerName(name)) return fail(name, 'サーバー名が使えない文字を含む');
  if (!isPlainObject(raw)) return fail(name, '項目がオブジェクトでない');
  const transport = typeof raw['url'] === 'string' ? 'http' : 'stdio';
  const unknown = checkKeys(
    name,
    raw,
    transport === 'stdio'
      ? ['command', 'args', 'env', 'cwd', 'enabled']
      : ['url', 'http_headers', 'enabled'],
    { environment_id: 'local' },
  );
  if (unknown !== undefined) return unknown;
  const parsed = readCommon(name, raw, transport, 'url', 'http_headers');
  if (parsed.ok && raw['enabled'] === false) parsed.entry.enabled = false;
  return parsed;
}

/** Antigravityの`mcp_config.json`の`mcpServers.<name>`を共通形式へ読む。 */
export function parseAntigravityMcp(name: string, raw: unknown): McpParsed {
  if (!isValidMcpServerName(name)) return fail(name, 'サーバー名が使えない文字を含む');
  if (!isPlainObject(raw)) return fail(name, '項目がオブジェクトでない');
  const urlKey = typeof raw['serverUrl'] === 'string' ? 'serverUrl' : 'url';
  const transport = typeof raw[urlKey] === 'string' ? 'http' : 'stdio';
  const unknown = checkKeys(
    name,
    raw,
    transport === 'stdio'
      ? ['command', 'args', 'env', 'cwd', 'disabled']
      : [urlKey, 'headers', 'disabled'],
  );
  if (unknown !== undefined) return unknown;
  const parsed = readCommon(name, raw, transport, urlKey, 'headers');
  if (parsed.ok && raw['disabled'] === true) parsed.entry.enabled = false;
  return parsed;
}

export function parseMcpServers(cli: ConfigCli, servers: unknown): McpParsed[] {
  if (!isPlainObject(servers)) return [];
  const parse =
    cli === 'claude' ? parseClaudeMcp : cli === 'codex' ? parseCodexMcp : parseAntigravityMcp;
  return Object.keys(servers)
    .sort()
    .map((name) => parse(name, servers[name]));
}

export type McpWritten = { ok: true; value: PlainObject } | { ok: false; reason: string };

function nonEmpty<T extends object>(value: T): T | undefined {
  return Object.keys(value).length === 0 ? undefined : value;
}

/** 共通形式を宛先CLIの1項目へ変換する。写せない項目は理由を返す。 */
export function writeMcpEntry(cli: ConfigCli, entry: McpEntry): McpWritten {
  const credential = credentialReason(entry);
  if (credential !== undefined) return { ok: false, reason: credential };
  if (cli === 'codex' && entry.name.includes('.')) {
    // `config/batchWrite`のkeyPathはドット区切りで、`a.b`は`mcp_servers.a`の下の`b`になる
    return { ok: false, reason: 'Codexへは名前に「.」を含むサーバーを書けない' };
  }
  const out: PlainObject = {};
  const set = (key: string, value: unknown): void => {
    if (value !== undefined) out[key] = value;
  };
  if (cli === 'claude') {
    if (entry.cwd !== undefined)
      return { ok: false, reason: 'Claude Codeはユーザー単位のcwdを持たない' };
    if (!entry.enabled) return { ok: false, reason: 'Claude Codeは項目ごとの無効化を持たない' };
    if (entry.transport === 'stdio') {
      set('type', 'stdio');
      set('command', entry.command);
      set('args', entry.args);
      set('env', nonEmpty(entry.env));
    } else {
      set('type', 'http');
      set('url', entry.url);
      set('headers', nonEmpty(entry.headers));
    }
    return { ok: true, value: out };
  }
  if (cli === 'codex') {
    if (entry.transport === 'stdio') {
      set('command', entry.command);
      set('args', entry.args);
      set('env', nonEmpty(entry.env));
      set('cwd', entry.cwd);
    } else {
      set('url', entry.url);
      set('http_headers', nonEmpty(entry.headers));
    }
    if (!entry.enabled) out['enabled'] = false;
    return { ok: true, value: out };
  }
  if (entry.transport === 'stdio') {
    set('command', entry.command);
    set('args', entry.args);
    set('env', nonEmpty(entry.env));
    set('cwd', entry.cwd);
  } else {
    set('serverUrl', entry.url);
    set('headers', nonEmpty(entry.headers));
  }
  if (!entry.enabled) out['disabled'] = true;
  return { ok: true, value: out };
}

function sortedJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(sortedJson).join(',')}]`;
  if (isPlainObject(value)) {
    const keys = Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${sortedJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function sameEntry(a: McpEntry, b: McpEntry): boolean {
  return sortedJson(a) === sortedJson(b);
}

/** 画面へ出すURL。パスに秘密が入りうるため、接続先（origin）だけにする。 */
function displayUrl(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return '(urlを解釈できません)';
  }
}

export function summarizeMcp(entry: McpEntry): McpSummary {
  const summary: McpSummary = {
    transport: entry.transport,
    envKeys: Object.keys(entry.env).sort(),
    headerKeys: Object.keys(entry.headers).sort(),
  };
  if (entry.command !== undefined) summary.command = entry.command;
  if (entry.url !== undefined) summary.url = displayUrl(entry.url);
  return summary;
}

/**
 * 送信元のMCP項目を、宛先の現状と比べて 追加 / 更新 / 同じ / 未対応 に分ける。
 * 「更新」は同名で中身が違うもの。選んだときだけ上書きする。
 */
export function diffMcp(
  from: readonly McpParsed[],
  to: readonly McpParsed[],
  target: ConfigCli,
): DiffItem[] {
  const existing = new Map(
    to.map((parsed) => [parsed.ok ? parsed.entry.name : parsed.name, parsed]),
  );
  return from.map((source): DiffItem => {
    if (!source.ok) {
      return {
        id: `mcp:${source.name}`,
        kind: 'mcp',
        name: source.name,
        status: 'unsupported',
        reason: source.reason,
      };
    }
    const { entry } = source;
    const base = { id: `mcp:${entry.name}`, kind: 'mcp', name: entry.name } as const;
    const written = writeMcpEntry(target, entry);
    if (!written.ok) {
      return { ...base, status: 'unsupported', reason: written.reason };
    }
    const summary = summarizeMcp(entry);
    const current = existing.get(entry.name);
    if (current === undefined) return { ...base, status: 'add', summary };
    if (!current.ok) {
      return {
        ...base,
        status: 'update',
        reason: `宛先の同名項目は共通形式で読めない（${current.reason}）。上書きすると失われる`,
        summary,
      };
    }
    // 宛先の形へ一度写し直して比べる（宛先が持てない項目の差は「同じ」とみなす）
    const reread = parseMcpServers(target, { [entry.name]: written.value })[0];
    const same = reread?.ok === true && sameEntry(reread.entry, current.entry);
    return { ...base, status: same ? 'same' : 'update', summary };
  });
}

const SKILL_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

export function isValidSkillName(name: unknown): name is string {
  return typeof name === 'string' && SKILL_NAME_PATTERN.test(name) && !name.includes('..');
}

/** スキルの中身のハッシュ。相対パス順に、パスと本文を区切って畳む。 */
export function hashSkillFiles(files: readonly { path: string; content: Uint8Array }[]): string {
  const hash = createHash('sha256');
  for (const file of [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    hash.update(`${file.path}\0${file.content.byteLength}\0`);
    hash.update(file.content);
  }
  return hash.digest('hex');
}

export function diffSkills(from: readonly SkillEntry[], to: readonly SkillEntry[]): DiffItem[] {
  const existing = new Map(to.map((skill) => [skill.name, skill]));
  return [...from]
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map((skill): DiffItem => {
      const base = { id: `skill:${skill.name}`, kind: 'skill', name: skill.name } as const;
      if (!isValidSkillName(skill.name)) {
        return { ...base, status: 'unsupported', reason: 'スキル名が使えない文字を含む' };
      }
      const current = existing.get(skill.name);
      if (current === undefined) return { ...base, status: 'add' };
      return { ...base, status: current.hash === skill.hash ? 'same' : 'update' };
    });
}

export function buildDiff(input: {
  target: ConfigCli;
  fromMcp: readonly McpParsed[];
  toMcp: readonly McpParsed[];
  fromSkills: readonly SkillEntry[];
  toSkills: readonly SkillEntry[];
}): ConfigDiff {
  return {
    items: [
      ...diffMcp(input.fromMcp, input.toMcp, input.target),
      ...diffSkills(input.fromSkills, input.toSkills),
    ],
  };
}

export type SelectionResult = { ok: true; items: DiffItem[] } | { ok: false; reason: string };

/**
 * 画面から届いた選択idを、差分に照らして検証する。`add`と`update`だけが選べ、
 * 差分に無いid・重複・`same`・`unsupported`は拒否する（ホスト側の検証）。
 */
export function selectItems(diff: ConfigDiff, selectedIds: readonly string[]): SelectionResult {
  const byId = new Map(diff.items.map((item) => [item.id, item]));
  const seen = new Set<string>();
  const items: DiffItem[] = [];
  for (const id of selectedIds) {
    if (seen.has(id)) return { ok: false, reason: `選択idが重複している: ${id}` };
    seen.add(id);
    const item = byId.get(id);
    if (item === undefined) return { ok: false, reason: `差分に無い選択id: ${id}` };
    if (item.status !== 'add' && item.status !== 'update') {
      return { ok: false, reason: `反映できない項目が選ばれている: ${id}` };
    }
    items.push(item);
  }
  return { ok: true, items };
}
