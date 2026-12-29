import { appendFile, mkdir, open, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { dayFileName, readWorkHistory } from './workHistory';

/**
 * セッションごとのつながり記録（Issue #2372）。
 * `<globalStorage>/handoff/sessions/<sessionId>.jsonl`に、引き継ぎの親子とセッション間メッセージを
 * 1行1件で追記する。引き継ぎもメッセージも無いセッションにはファイルを作らない。
 */

/** 引き継ぎの記録はclaude・codexだけが書く。antigravityは分岐だけ（Issue #2721）。 */
export type SessionLinkProvider = 'claude' | 'codex' | 'antigravity';
export type SessionMessageKind = 'message' | 'question' | 'answer';

/** 1行の上限（バイト）。超える行は書かない（追記の原子性を保つため）。 */
export const SESSION_LINK_LINE_MAX = 8 * 1024;
export const SESSION_LINK_PREVIEW_MAX = 200;
export const READ_TAIL_MAX = 2 * 1024 * 1024;
const ISSUES_MAX = 20;
const URL_MAX = 300;
const FIELD_MAX = 200;
const SESSION_ID_PATTERN = /^[A-Za-z0-9-]+$/u;

export interface HandoffOutLink {
  kind: 'handoffOut';
  at: number;
  child: string;
  provider: SessionLinkProvider;
  trigger?: string | undefined;
  lineageId?: string | undefined;
  snapshot?: string | undefined;
  issues?: string[] | undefined;
}

export interface HandoffInLink {
  kind: 'handoffIn';
  at: number;
  parent: string;
  provider: SessionLinkProvider;
  lineageId?: string | undefined;
  snapshot?: string | undefined;
}

/** `msgKind`がメッセージの種別（`kind`は記録の種別）。peerは`session:…`か`run:<taskId>`。 */
export interface MessageLink {
  kind: 'msgOut' | 'msgIn';
  at: number;
  msgKind: SessionMessageKind;
  peer: string;
  questionId?: string | undefined;
  preview: string;
  bodyBytes: number;
}

export type SessionLinkRecord = HandoffOutLink | HandoffInLink | MessageLink;

/**
 * 会話の分岐の記録（Issue #2399）。分岐元に`forkOut{child}`、分岐先に`forkIn{parent}`を書く。
 * `readSessionLinks`は返さず（既存の年表に混ぜない）、`readRelationLinks`だけが読む。
 */
export interface ForkLink {
  kind: 'forkOut' | 'forkIn';
  at: number;
  /** 相手の会話ID。`forkOut`なら分岐先、`forkIn`なら分岐元。 */
  peer: string;
  provider: SessionLinkProvider;
}

type StoredLink = SessionLinkRecord | ForkLink;

/** パスの部品になるので`[A-Za-z0-9-]`だけを許す。 */
export function isValidSessionId(sessionId: string): boolean {
  return SESSION_ID_PATTERN.test(sessionId);
}

export function sessionLinksDir(baseDir: string): string {
  return join(baseDir, 'handoff', 'sessions');
}

export function sessionLinksPath(baseDir: string, sessionId: string): string | undefined {
  return isValidSessionId(sessionId)
    ? join(sessionLinksDir(baseDir), `${sessionId}.jsonl`)
    : undefined;
}

/**
 * ファイルを文字列で読む。`maxBytes`を超えるときは末尾`maxBytes`だけを読み、先頭の欠けた行を捨てる。
 * 読めなければ例外を投げる。大きさは開いたハンドルで測り、そのハンドルから測った分だけ読む。
 * 測ってから読むまでにファイルが伸びても、読む量は`maxBytes`を超えない。
 */
export async function readTailText(
  path: string,
  maxBytes: number = READ_TAIL_MAX,
): Promise<string> {
  return (await readTail(path, maxBytes)).text;
}

/** `readTailText`と同じ読み方で、先頭を切ったか（`cut`）も返す（Issue #2399）。 */
async function readTail(path: string, maxBytes: number): Promise<{ text: string; cut: boolean }> {
  const handle = await open(path, 'r');
  try {
    const size = (await handle.stat()).size;
    if (size <= maxBytes) {
      const whole = Buffer.alloc(size);
      const { bytesRead } = await handle.read(whole, 0, size, 0);
      return { text: whole.subarray(0, bytesRead).toString('utf8'), cut: false };
    }
    // 読み始めの直前1バイトも読む。それが改行なら読み始めが行頭なので先頭行を捨てない
    const buf = Buffer.alloc(maxBytes + 1);
    const { bytesRead } = await handle.read(buf, 0, maxBytes + 1, size - maxBytes - 1);
    const bytes = buf.subarray(0, bytesRead);
    if (bytes[0] === 0x0a) {
      return { text: bytes.subarray(1).toString('utf8'), cut: true };
    }
    const nl = bytes.indexOf(0x0a);
    // 改行バイトで切るので、多バイト文字の途中で切れた先頭は捨てる側に入る
    return { text: nl < 0 ? '' : bytes.subarray(nl + 1).toString('utf8'), cut: true };
  } finally {
    await handle.close();
  }
}

function clip(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length <= max ? text : chars.slice(0, max).join('');
}

function oneLine(text: string, max: number): string {
  return clip(text.replace(/\s+/gu, ' ').trim(), max);
}

function normalize(record: StoredLink): StoredLink {
  switch (record.kind) {
    case 'forkOut':
    case 'forkIn':
      return record;
    case 'handoffOut': {
      const issues = record.issues?.slice(0, ISSUES_MAX).map((u) => clip(u, URL_MAX));
      return {
        ...record,
        ...(record.trigger === undefined ? {} : { trigger: oneLine(record.trigger, FIELD_MAX) }),
        ...(issues === undefined || issues.length === 0 ? {} : { issues }),
      };
    }
    case 'handoffIn':
      return record;
    default:
      return { ...record, preview: oneLine(record.preview, SESSION_LINK_PREVIEW_MAX) };
  }
}

/**
 * 1件を追記する。sessionIdが不正・1行が上限超過・書込み失敗のときは書かずにfalseを返す
 * （記録の失敗で引き継ぎやメッセージを止めない）。
 */
export async function appendSessionLink(
  baseDir: string,
  sessionId: string,
  record: StoredLink,
): Promise<boolean> {
  const path = sessionLinksPath(baseDir, sessionId);
  if (path === undefined) {
    return false;
  }
  let normalized = normalize(record);
  let line = JSON.stringify(normalized) + '\n';
  if (Buffer.byteLength(line, 'utf8') > SESSION_LINK_LINE_MAX && normalized.kind === 'handoffOut') {
    // 親子のsessionIdは残し、issuesだけ捨てて書き直す
    const rest = { ...normalized };
    delete rest.issues;
    normalized = rest;
    line = JSON.stringify(normalized) + '\n';
  }
  if (Buffer.byteLength(line, 'utf8') > SESSION_LINK_LINE_MAX) {
    return false;
  }
  try {
    await mkdir(sessionLinksDir(baseDir), { recursive: true, mode: 0o700 });
    await appendFile(path, line, { encoding: 'utf8', mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function parseLine(line: string): StoredLink | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (typeof raw !== 'object' || raw === null) {
    return undefined;
  }
  const o = raw as Record<string, unknown>;
  const at = typeof o['at'] === 'number' && Number.isFinite(o['at']) ? o['at'] : undefined;
  const provider =
    o['provider'] === 'claude' || o['provider'] === 'codex' || o['provider'] === 'antigravity'
      ? o['provider']
      : undefined;
  if (at === undefined) {
    return undefined;
  }
  if (o['kind'] === 'handoffOut') {
    const child = str(o['child']);
    if (child === undefined || provider === undefined) {
      return undefined;
    }
    const issues = Array.isArray(o['issues'])
      ? o['issues'].filter((v): v is string => typeof v === 'string')
      : undefined;
    return {
      kind: 'handoffOut',
      at,
      child,
      provider,
      trigger: str(o['trigger']),
      lineageId: str(o['lineageId']),
      snapshot: str(o['snapshot']),
      issues,
    };
  }
  if (o['kind'] === 'forkOut' || o['kind'] === 'forkIn') {
    const peer = str(o['peer']);
    if (peer === undefined || provider === undefined || !isValidSessionId(peer)) {
      return undefined;
    }
    return { kind: o['kind'], at, peer, provider };
  }
  if (o['kind'] === 'handoffIn') {
    const parent = str(o['parent']);
    if (parent === undefined || provider === undefined) {
      return undefined;
    }
    return {
      kind: 'handoffIn',
      at,
      parent,
      provider,
      lineageId: str(o['lineageId']),
      snapshot: str(o['snapshot']),
    };
  }
  if (o['kind'] === 'msgOut' || o['kind'] === 'msgIn') {
    const msgKind = o['msgKind'];
    const peer = str(o['peer']);
    if (
      (msgKind !== 'message' && msgKind !== 'question' && msgKind !== 'answer') ||
      peer === undefined
    ) {
      return undefined;
    }
    return {
      kind: o['kind'],
      at,
      msgKind,
      peer,
      questionId: str(o['questionId']),
      preview: typeof o['preview'] === 'string' ? o['preview'] : '',
      bodyBytes: typeof o['bodyBytes'] === 'number' ? o['bodyBytes'] : 0,
    };
  }
  return undefined;
}

/** 記録を畳まずに全件読む。壊れた行は飛ばす。 */
async function readRawSessionLinks(baseDir: string, sessionId: string): Promise<StoredLink[]> {
  return (await readRawSessionLinksTail(baseDir, sessionId)).records;
}

/** 記録を読み、読む上限で古い行を切ったか（`cut`）も返す。 */
async function readRawSessionLinksTail(
  baseDir: string,
  sessionId: string,
): Promise<{ records: StoredLink[]; cut: boolean }> {
  const path = sessionLinksPath(baseDir, sessionId);
  if (path === undefined) {
    return { records: [], cut: false };
  }
  let text: string;
  let cut: boolean;
  try {
    ({ text, cut } = await readTail(path, READ_TAIL_MAX));
  } catch {
    return { records: [], cut: false };
  }
  const parsed: StoredLink[] = [];
  for (const line of text.split('\n')) {
    if (line.trim() === '') {
      continue;
    }
    const record = parseLine(line);
    if (record !== undefined) {
      parsed.push(record);
    }
  }
  return { records: parsed, cut };
}

/**
 * セッションの記録を読む。壊れた行は飛ばす。
 * - `handoffOut`は同じ親の作り直しで複数並びうるので、最後の1件だけを残す（前の子は放棄）
 * - `answer`はReloadをまたぐと重複しうるので、記録の種別とquestionIdで最初の1件だけを残す
 */
export async function readSessionLinks(
  baseDir: string,
  sessionId: string,
): Promise<SessionLinkRecord[]> {
  const parsed = (await readRawSessionLinks(baseDir, sessionId)).filter(
    (r): r is SessionLinkRecord => r.kind !== 'forkOut' && r.kind !== 'forkIn',
  );
  let lastOut = -1;
  parsed.forEach((r, i) => {
    if (r.kind === 'handoffOut') {
      lastOut = i;
    }
  });
  const seenAnswers = new Set<string>();
  return parsed.filter((r, i) => {
    if (r.kind === 'handoffOut') {
      return i === lastOut;
    }
    if ((r.kind === 'msgOut' || r.kind === 'msgIn') && r.msgKind === 'answer') {
      if (r.questionId === undefined) {
        return true;
      }
      const key = `${r.kind}:${r.questionId}`;
      if (seenAnswers.has(key)) {
        return false;
      }
      seenAnswers.add(key);
    }
    return true;
  });
}

export interface HandoffLinkInput {
  provider: SessionLinkProvider;
  parent: string;
  child: string;
  at?: number;
  trigger?: string | undefined;
  lineageId?: string | undefined;
  snapshot?: string | undefined;
  issues?: string[] | undefined;
}

/** 引き継ぎの親子を、親の`handoffOut`と子の`handoffIn`として書く。 */
export async function recordHandoffLinks(baseDir: string, input: HandoffLinkInput): Promise<void> {
  const at = input.at ?? Date.now();
  await appendSessionLink(baseDir, input.parent, {
    kind: 'handoffOut',
    at,
    child: input.child,
    provider: input.provider,
    trigger: input.trigger,
    lineageId: input.lineageId,
    snapshot: input.snapshot,
    issues: input.issues,
  });
  await appendSessionLink(baseDir, input.child, {
    kind: 'handoffIn',
    at,
    parent: input.parent,
    provider: input.provider,
    lineageId: input.lineageId,
    snapshot: input.snapshot,
  });
}

/** 自分のファイルの最後の`handoffIn`（親の系列IDとsnapshotを引く）。 */
export async function readHandoffIn(
  baseDir: string,
  sessionId: string,
  purpose: 'recall' | 'inherit' = 'recall',
): Promise<HandoffInLink | undefined> {
  // 親の記録は先頭付近にある。継承時だけ年表の読み取り上限を外す。
  if (purpose === 'inherit') {
    const path = sessionLinksPath(baseDir, sessionId);
    if (path === undefined) return undefined;
    const file = await open(path, 'r').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (!file) return undefined;
    let parent: HandoffInLink | undefined;
    try {
      for await (const line of file.readLines()) {
        if (!line.trim()) continue;
        const record = parseLine(line);
        if (!record) throw new Error('親子関係の記録に読めない行があります');
        if (record.kind === 'handoffIn') parent = record;
      }
      return parent;
    } finally {
      await file.close();
    }
  }
  const records = await readSessionLinks(baseDir, sessionId);
  for (let i = records.length - 1; i >= 0; i--) {
    const r = records[i];
    if (r?.kind === 'handoffIn') {
      return r;
    }
  }
  return undefined;
}

/**
 * 会話が属する引き継ぎ系列のID（Issue #2935）。引き継ぎの親を遡った、最初の会話のIDを使う。
 *
 * 系列ファイルのID（`lineageId`）は使わない。最初の引き継ぎまで決まらず、系列ファイルを作れなかった
 * ときに途中で変わるため。記録を読めなければ、別の系列と取り違えないよう`undefined`を返す。
 */
export async function lineageRootOf(
  baseDir: string,
  sessionId: string,
  logWarn: (message: string) => void,
): Promise<string | undefined> {
  const visited = new Set<string>();
  let current = sessionId;
  try {
    while (!visited.has(current)) {
      visited.add(current);
      const parent = (await readHandoffIn(baseDir, current, 'inherit'))?.parent;
      if (parent === undefined) {
        return current;
      }
      current = parent;
    }
    logWarn('引き継ぎの親子の記録が循環しているため、会話の系列を確かめられませんでした');
  } catch (e) {
    logWarn(`会話の系列を確かめられませんでした: ${e instanceof Error ? e.message : String(e)}`);
  }
  return undefined;
}

export interface MessageLinkInput {
  sessionId: string;
  direction: 'out' | 'in';
  msgKind: SessionMessageKind;
  peer: string;
  questionId?: string | undefined;
  body: string;
  at?: number;
}

/** メッセージ1件を`msgOut`/`msgIn`として書く。sessionIdが不正なら書かない。 */
export async function recordMessageLink(baseDir: string, input: MessageLinkInput): Promise<void> {
  await appendSessionLink(baseDir, input.sessionId, {
    kind: input.direction === 'out' ? 'msgOut' : 'msgIn',
    at: input.at ?? Date.now(),
    msgKind: input.msgKind,
    peer: input.peer,
    questionId: input.questionId,
    preview: input.body,
    bodyBytes: Buffer.byteLength(input.body, 'utf8'),
  });
}

const BACKFILL_MARKER = 'work-history-backfill.json';
const DAY_MS = 24 * 60 * 60 * 1000;

/** 完了した日付（`YYYY-MM-DD`）の翌日0時（ローカル時刻、ms）。読めなければ`undefined`（全期間を読む）。 */
async function readBackfillSince(baseDir: string): Promise<number | undefined> {
  try {
    const raw = JSON.parse(await readFile(join(sessionLinksDir(baseDir), BACKFILL_MARKER), 'utf8'));
    const done: unknown = (raw as { doneThrough?: unknown }).doneThrough;
    const m = typeof done === 'string' ? /^(\d{4})-(\d{2})-(\d{2})$/u.exec(done) : null;
    if (m === null) {
      return undefined;
    }
    const since = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + 1).getTime();
    return Number.isNaN(since) ? undefined : since;
  } catch {
    return undefined;
  }
}

/**
 * work-historyの`kind: handoff`行から`handoffOut`/`handoffIn`を書き写す（Issue #2372）。
 * 拡張の起動時に1回呼ぶ。何度走っても結果は変わらない（同じ子の`handoffOut`、既に親のある子の
 * `handoffIn`、より新しい`handoffOut`がある親の古い行は書かない）。完了した日付（前日まで）を
 * 記録の置き場に残し、次回はその翌日以降だけを読む。triggerは`unknown`、系列ID・snapshotは無い。
 * 書いた行数を返す。
 */
export async function backfillHandoffLinksFromWorkHistory(
  baseDir: string,
  now: number = Date.now(),
): Promise<number> {
  const since = await readBackfillSince(baseDir);
  const history = await readWorkHistory(baseDir, { kind: 'session', since });
  let written = 0;
  let failed = false;
  for (const r of history) {
    if (r.kind !== 'session' || r.event !== 'handoff' || r.childThreadId === undefined) {
      continue;
    }
    const parent = r.threadId;
    const child = r.childThreadId;
    if (!isValidSessionId(parent) || !isValidSessionId(child)) {
      continue;
    }
    const parentLinks = await readRawSessionLinks(baseDir, parent);
    const outExists = parentLinks.some(
      (l) => l.kind === 'handoffOut' && (l.child === child || l.at > r.at),
    );
    if (!outExists) {
      if (
        await appendSessionLink(baseDir, parent, {
          kind: 'handoffOut',
          at: r.at,
          child,
          provider: r.provider,
          trigger: 'unknown',
        })
      ) {
        written += 1;
      } else {
        failed = true;
      }
    }
    const childLinks = await readRawSessionLinks(baseDir, child);
    if (!childLinks.some((l) => l.kind === 'handoffIn')) {
      if (
        await appendSessionLink(baseDir, child, {
          kind: 'handoffIn',
          at: r.at,
          parent,
          provider: r.provider,
        })
      ) {
        written += 1;
      } else {
        failed = true;
      }
    }
  }
  if (failed) {
    // 1件でも書けなければ完了日を進めない（次回、冪等なので再度写せる）
    return written;
  }
  try {
    await mkdir(sessionLinksDir(baseDir), { recursive: true, mode: 0o700 });
    await writeFile(
      join(sessionLinksDir(baseDir), BACKFILL_MARKER),
      JSON.stringify({ doneThrough: dayFileName(now - DAY_MS).replace(/\.jsonl$/u, '') }),
      { encoding: 'utf8', mode: 0o600 },
    );
  } catch {
    // 残せなければ次回も全期間を読む（重複は書かないので結果は同じ）
  }
  return written;
}

/**
 * 分岐の親子を、分岐元の`forkOut`と分岐先の`forkIn`として書く（Issue #2399）。両方書けたら
 * `true`。片方だけ書けると、書けなかった側からは相手をたどれない（呼び出し側で記録に残す）。
 */
export async function recordForkLinks(
  baseDir: string,
  input: { provider: SessionLinkProvider; parent: string; child: string; at?: number },
): Promise<boolean> {
  if (input.parent === input.child) {
    // 自分自身への分岐は関係として残さない（書くべきものが無いので失敗ではない）
    return true;
  }
  const at = input.at ?? Date.now();
  const out = await appendSessionLink(baseDir, input.parent, {
    kind: 'forkOut',
    at,
    peer: input.child,
    provider: input.provider,
  });
  const into = await appendSessionLink(baseDir, input.child, {
    kind: 'forkIn',
    at,
    peer: input.parent,
    provider: input.provider,
  });
  return out && into;
}

/** 1つの会話の親か子（Issue #2399）。`peer`は相手の会話ID、`provider`は記録に書かれたCLI。 */
export interface RelationLink {
  kind: 'handoff' | 'fork';
  peer: string;
  provider: SessionLinkProvider;
  /** 記録した時刻（ms）。 */
  at?: number | undefined;
  /** 引き継ぎの契機（親の記録だけが持つ）。 */
  trigger?: string | undefined;
  /** 引き継ぎのときに書いた系列ファイルと申し送りの名前（Issue #2742）。 */
  lineageId?: string | undefined;
  snapshot?: string | undefined;
  /** 引き継ぎ元で作ったIssue・PRのURL（親の記録だけが持つ）。 */
  issues?: string[] | undefined;
  /** 作り直しで放棄した引き継ぎ先（同じ親に、後から書いた別の引き継ぎ先がある）。 */
  abandoned?: true | undefined;
}

/** 記録1行を、親か子の関係にする。関係でない記録（メッセージ）は`undefined`。 */
function relationOf(r: StoredLink): { side: 'parent' | 'child'; link: RelationLink } | undefined {
  switch (r.kind) {
    case 'handoffOut': {
      const { at, provider, trigger, lineageId, snapshot, issues } = r;
      return {
        side: 'child',
        link: {
          kind: 'handoff',
          peer: r.child,
          provider,
          at,
          trigger,
          lineageId,
          snapshot,
          issues,
        },
      };
    }
    case 'handoffIn': {
      const { at, provider, lineageId, snapshot } = r;
      return {
        side: 'parent',
        link: { kind: 'handoff', peer: r.parent, provider, at, lineageId, snapshot },
      };
    }
    case 'forkOut':
      return {
        side: 'child',
        link: { kind: 'fork', peer: r.peer, provider: r.provider, at: r.at },
      };
    case 'forkIn':
      return {
        side: 'parent',
        link: { kind: 'fork', peer: r.peer, provider: r.provider, at: r.at },
      };
    default:
      return undefined;
  }
}

/**
 * 1つの会話の親と子を、記録どおりに全部返す（Issue #2399）。`readSessionLinks`と違い、
 * 作り直しで放棄した引き継ぎ先も残す（その会話から作られたことは変わらないため）。重複は1件にする。
 * 記録が読む上限（`READ_TAIL_MAX`）を超えて古い行を読めなかったときは`partial`を立てる。
 */
export async function readRelationLinks(
  baseDir: string,
  sessionId: string,
): Promise<{ parents: RelationLink[]; children: RelationLink[]; partial: boolean }> {
  const parents = new Map<string, RelationLink>();
  const children = new Map<string, RelationLink>();
  const { records, cut } = await readRawSessionLinksTail(baseDir, sessionId);
  /** 最後に書いた引き継ぎ先。それより前の引き継ぎ先は作り直しで放棄したもの（`readSessionLinks`と同じ）。 */
  let lastChild: string | undefined;
  for (const record of records) {
    if (record.kind === 'handoffOut' && record.child !== sessionId) lastChild = record.child;
    const relation = relationOf(record);
    if (relation === undefined || relation.link.peer === sessionId) continue;
    const { link } = relation;
    (relation.side === 'parent' ? parents : children).set(
      `${link.kind}:${link.provider}:${link.peer}`,
      link,
    );
  }
  return {
    parents: [...parents.values()],
    children: [...children.values()].map((link) =>
      link.kind === 'handoff' && link.peer !== lastChild ? { ...link, abandoned: true } : link,
    ),
    partial: cut,
  };
}
