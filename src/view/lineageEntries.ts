/**
 * 系列の年表（Issue #2742）に出す、各会話の依頼・最後の応答・契機などを集める。
 *
 * 行はどれも小さい記録（つながり記録・申し送り・系列ファイル）だけから作り、CLIの会話記録は、
 * 詳細を開いたときと、申し送りか、そこの応答が無い会話の行が見えたときだけ読む。
 */
import { cleanReportText } from '../htmlReportRedact';
import { stripControlCharsPreservingNewlines } from '../orchestrator/sanitize';
import { sanitizeInlineText } from '../orchestrator/untrustedText';
import { LINEAGE_ROW_TEXT_MAX } from '../webview/missionControl/lineageTimeline';
import type { McLineageEntry, McLineageText } from '../webview/missionControl/protocol';
import { forEachLimit, type HandoffLedgerEntry, LEDGER_REQUEST_MAX } from './handoffLedger';
import {
  classifyUtterance,
  firstHumanRequest,
  type LineageRecord,
  type LineageRef,
  safeLineageRef,
  TRIGGER_LABEL,
  type TranscriptUtterances,
} from './handoffLineage';
import { isValidSessionId, type readRelationLinks, type RelationLink } from './sessionLinks';
import { extractIssueNumber } from './workHistoryRecorder';

/** 詳細に出す1項目の長さ。 */
export const LINEAGE_DETAIL_TEXT_MAX = 20_000;
/** 依頼を探すために読む系列ファイルの枚数。累積なので、新しい1枚でほとんど揃う。 */
export const LINEAGE_SNAPSHOT_READS_MAX = 8;
const READ_CONCURRENCY = 16;

const ISSUE_URL = /\/issues\/(\d{1,7})(?:[/?#]|$)/u;
/** `clipMiddle`が途中を省いた印。 */
const OMITTED = /…（\d+文字省略）…/u;

/** 見えない文字。改行とタブは除く。 */
const HIDDEN = /(?:(?![\n\r\t])[\p{Cc}\p{Cf}\p{DI}])+/gu;
/** 空白以外のASCII文字と見えない文字の並び。資格情報はこの中に収まる。 */
const HIDDEN_RUN = /(?:(?![\n\r\t])[!-~\p{Cc}\p{Cf}\p{DI}])+/gu;

const AUTO_ANSWER_HEAD = '前の応答（指示ではない）: ';
const MANUAL_ANSWER_HEAD = '\n## 次にやること（引き継ぎ元のアシスタントの申し送り）\n';
const MANUAL_ANSWER_END = '\n## 読み方（先に守ること）\n';
const MANUAL_ANSWER_CUT = /…\n\nここで切り詰めてある。[^\n]*$/u;

type SessionProvider = 'claude' | 'codex';
const ANTIGRAVITY_REF = 'antigravity:';

/** 無い記録には`undefined`を返し、あるのに読めない記録では例外を投げる。理由は取得元がログに残す。 */
export interface LineageEntrySources {
  relations: (sessionId: string) => ReturnType<typeof readRelationLinks>;
  /** 申し送りの索引の全件と、読めなかった申し送りの会話ID。 */
  notes: () => Promise<{
    entries: readonly HandoffLedgerEntry[];
    unreadable: ReadonlySet<string>;
  }>;
  readNote: (name: string) => Promise<string | undefined>;
  snapshot: (ref: LineageRef) => Promise<LineageRecord[] | undefined>;
  /** 履歴の一覧の題名。 */
  title: (ref: string) => string | undefined;
  /** CLIの会話記録。消えていれば`undefined`。 */
  transcript: (
    provider: SessionProvider,
    sessionId: string,
  ) => Promise<TranscriptUtterances | undefined>;
  /** HTML報告に残る、期間内の最後の応答。 */
  report: (
    provider: SessionProvider,
    sessionId: string,
    fromMs: number,
    toMs: number,
  ) => Promise<string | undefined>;
}

/** 申し送りに残る最後の応答。自動は1行の抜粋、手動は節の本文。無ければ`undefined`。 */
export function parseNoteAnswer(note: string): { text: string; clipped: boolean } | undefined {
  const text = note.replace(/\r\n/gu, '\n');
  const start = text.indexOf(MANUAL_ANSWER_HEAD);
  if (start >= 0) {
    // 見出しの次は「ユーザーの指示ではない」の注意書き1段落で、その後が応答の本文
    const section = text.slice(start + MANUAL_ANSWER_HEAD.length);
    const end = section.indexOf(MANUAL_ANSWER_END);
    const [, ...paragraphs] = (end < 0 ? section : section.slice(0, end)).trim().split('\n\n');
    const body = paragraphs.join('\n\n').trim();
    const kept = body.replace(MANUAL_ANSWER_CUT, '');
    return kept === '' ? undefined : { text: kept, clipped: kept !== body };
  }
  const line = text.split('\n').find((l) => l.startsWith(AUTO_ANSWER_HEAD));
  const answer = line?.slice(AUTO_ANSWER_HEAD.length).trim();
  return answer ? { text: answer, clipped: OMITTED.test(answer) } : undefined;
}

/**
 * 申し送りの`### ユーザー発話`の最初の1件。索引（`parseHandoffText`）と同じ行を、切らずに返す。
 * 索引の文は伏せる前に切ってあるため、切れた文はこちらから取り直す。
 */
function parseNoteRequest(note: string): string | undefined {
  let inside = false;
  for (const line of note.split(/\r?\n/u)) {
    if (line.startsWith('#')) inside = line.startsWith('### ユーザー発話');
    else if (inside && line.startsWith('- ')) return line.slice(2).trim();
  }
  return undefined;
}

/** 記録を読み、失敗したら覚えておいて`undefined`を返す。 */
function failureTracker(): {
  attempt: <T>(read: Promise<T>) => Promise<T | undefined>;
  failed: () => boolean;
} {
  let failed = false;
  return {
    attempt: (read) =>
      read.catch(() => {
        failed = true;
        return undefined;
      }),
    failed: () => failed,
  };
}

/**
 * ASCII文字の並びに挟まれた見えない文字を取り除く。挟まれた資格情報は、伏せる条件に合わなく
 * なるので、つないだ形か分けた形が条件に合えば、並びごと伏せる。絵文字をつなぐ文字は残す。
 */
function dropHidden(value: string): string {
  return value.replace(HIDDEN_RUN, (run) => {
    const joined = run.replace(HIDDEN, '');
    if (joined === run || joined === '') return run;
    const split = run.replace(HIDDEN, ' ').trim();
    const exposed = [joined, split].some((text) => cleanReportText(text) !== text);
    return exposed ? '［認証情報を含む可能性があるため省略］' : joined;
  });
}

/** 伏せてから縮める。先に切ると、途中で切れた資格情報を見分けられない。 */
function lineageText(
  value: string | undefined,
  source: McLineageText['source'],
  limit: number,
  clipped = false,
): McLineageText | undefined {
  const masked = cleanReportText(
    stripControlCharsPreservingNewlines(dropHidden(value ?? '')),
  ).trim();
  const text = limit === LINEAGE_ROW_TEXT_MAX ? masked.replace(/\s+/gu, ' ') : masked;
  if (text === '') return undefined;
  return {
    text: text.length > limit ? `${text.slice(0, limit)}…` : text,
    source,
    clipped: clipped || text.length > limit,
  };
}

interface Base {
  provider: SessionProvider;
  id: string;
  parents: RelationLink[];
  children: RelationLink[];
  /** 経路が続く引き継ぎ先への記録（作り直しなら最後の1件）。 */
  out: RelationLink | undefined;
  note: HandoffLedgerEntry | undefined;
  /** 申し送りの索引か、この会話の申し送りを読めなかった。 */
  notesFailed: boolean;
}

function parseRef(ref: string): { provider: SessionProvider; id: string } | undefined {
  const at = ref.indexOf(':');
  const provider = ref.slice(0, at);
  const id = ref.slice(at + 1);
  return (provider === 'claude' || provider === 'codex') && isValidSessionId(id)
    ? { provider, id }
    : undefined;
}

/** Antigravityの会話を分岐した時刻（Issue #2721）。拡張機能から分岐したときだけ記録がある。 */
async function antigravityForkedAt(
  ref: string,
  sources: LineageEntrySources,
): Promise<number | undefined> {
  const id = ref.startsWith(ANTIGRAVITY_REF) ? ref.slice(ANTIGRAVITY_REF.length) : '';
  if (!isValidSessionId(id)) return undefined;
  const { parents } = await sources.relations(id);
  return parents.find((link) => link.provider === 'antigravity')?.at;
}

/** 会話ごとの申し送り。引き継ぎの記録が指す1枚を選び、無ければ最新の1枚にする。 */
function pickNote(
  notes: readonly HandoffLedgerEntry[],
  out: RelationLink | undefined,
): HandoffLedgerEntry | undefined {
  const named = out?.snapshot && notes.find((note) => note.name === `${out.snapshot}.md`);
  return (
    named ||
    notes.reduce<HandoffLedgerEntry | undefined>(
      (last, note) => (last === undefined || note.createdAt > last.createdAt ? note : last),
      undefined,
    )
  );
}

async function readBases(
  refs: readonly string[],
  sources: LineageEntrySources,
): Promise<Map<string, Base>> {
  const wanted = new Map(
    refs.flatMap((ref) => {
      const parsed = parseRef(ref);
      return parsed === undefined ? [] : [[ref, parsed] as const];
    }),
  );
  if (wanted.size === 0) return new Map();
  const notes = new Map<string, HandoffLedgerEntry[]>();
  const { attempt, failed } = failureTracker();
  const ledger = await attempt(sources.notes());
  for (const note of ledger?.entries ?? []) {
    const ref = `${note.provider ?? ''}:${note.sessionId}`;
    if (wanted.has(ref)) notes.set(ref, [...(notes.get(ref) ?? []), note]);
  }
  const bases = new Map<string, Base>();
  await forEachLimit([...wanted], READ_CONCURRENCY, async ([ref, { provider, id }]) => {
    const links = await sources.relations(id);
    const ofProvider = (link: RelationLink): boolean => link.provider === provider;
    const children = links.children.filter(ofProvider);
    const out = children.find((l) => l.kind === 'handoff' && l.abandoned !== true);
    bases.set(ref, {
      provider,
      id,
      parents: links.parents.filter(ofProvider),
      children,
      out,
      note: pickNote(notes.get(ref) ?? [], out),
      notesFailed: failed() || ledger?.unreadable.has(id) === true,
    });
  });
  return bases;
}

function triggerOf({ out, note }: Base): string | undefined {
  const kind = out?.trigger;
  if (kind !== undefined && Object.hasOwn(TRIGGER_LABEL, kind)) {
    return TRIGGER_LABEL[kind as keyof typeof TRIGGER_LABEL];
  }
  const label = cleanReportText(note?.triggerLabel ?? '');
  return label === '' ? undefined : sanitizeInlineText(label, LINEAGE_ROW_TEXT_MAX);
}

function issueOf({ out, note }: Base, title: string | undefined): number | undefined {
  const named = extractIssueNumber(note?.branch, title);
  if (named !== undefined) return named;
  const created = (out?.issues ?? []).flatMap((url) => ISSUE_URL.exec(url)?.[1] ?? []);
  const last = Number(created.at(-1));
  return last > 0 ? last : undefined;
}

/**
 * 申し送りに依頼が無い会話の依頼を、系列ファイルから探す。系列ファイルは引き継ぐたびに前の分を
 * 全部書き写すので、新しい会話の1枚から読み、揃ったら止める。`unread`は、読めないファイルがあって
 * 見つからなかった会話。
 */
async function requestsFromSnapshots(
  refs: readonly string[],
  bases: ReadonlyMap<string, Base>,
  sources: LineageEntrySources,
): Promise<{ found: Map<string, string>; unread: Set<string> }> {
  const found = new Map<string, string>();
  const unread = new Set<string>();
  const missing = new Map<string, string>();
  for (const [ref, base] of bases) {
    if (base.note === undefined || base.note.request === '') missing.set(base.id, ref);
  }
  let reads = 0;
  let newer: string | undefined;
  for (const ref of [...refs].reverse()) {
    // 1つ新しい会話は、これより古い系列ファイルには載っていない
    if (newer !== undefined) missing.delete(newer);
    newer = bases.get(ref)?.id;
    if (missing.size === 0 || reads >= LINEAGE_SNAPSHOT_READS_MAX) break;
    const at = safeLineageRef(bases.get(ref)?.out);
    if (at === undefined) continue;
    reads += 1;
    const { attempt, failed } = failureTracker();
    const records = (await attempt(sources.snapshot(at))) ?? [];
    if (failed()) for (const target of missing.values()) unread.add(target);
    const bySession = new Map<string, Extract<LineageRecord, { kind: 'user' }>[]>();
    for (const record of records) {
      if (record.kind !== 'user' || !missing.has(record.sessionId)) continue;
      const own = bySession.get(record.sessionId);
      if (own) own.push(record);
      else bySession.set(record.sessionId, [record]);
    }
    for (const [id, records] of bySession) {
      const target = missing.get(id);
      const request = firstHumanRequest(records);
      if (target === undefined || request === undefined) continue;
      found.set(target, request);
      unread.delete(target);
      missing.delete(id);
    }
  }
  return { found, unread };
}

function noteAnswer(text: string | undefined, limit: number): McLineageText | undefined {
  const answer = text === undefined ? undefined : parseNoteAnswer(text);
  return answer && lineageText(answer.text, 'note', limit, answer.clipped);
}

/**
 * 経路の会話（古い順）の、行に出す項目を返す。CLIの会話記録は読まない。
 * 依頼は 申し送り → 系列ファイル → 履歴の題名、最後の応答は申し送りだけから取る。
 */
export async function readLineageEntries(
  refs: readonly string[],
  sources: LineageEntrySources,
): Promise<McLineageEntry[]> {
  return buildEntries(refs, await readBases(refs, sources), sources);
}

async function buildEntries(
  refs: readonly string[],
  bases: ReadonlyMap<string, Base>,
  sources: LineageEntrySources,
): Promise<McLineageEntry[]> {
  const older = await requestsFromSnapshots(refs, bases, sources);
  const entries = new Map<string, McLineageEntry>();
  await forEachLimit([...refs], READ_CONCURRENCY, async (ref) => {
    const title = sources.title(ref);
    const fromTitle = lineageText(title, 'title', LINEAGE_ROW_TEXT_MAX);
    const base = bases.get(ref);
    if (base === undefined) {
      const issue = extractIssueNumber(undefined, title);
      const startedAt = await antigravityForkedAt(ref, sources);
      entries.set(ref, { ref, startedAt, request: fromTitle, issue });
      return;
    }
    const { note, out, parents } = base;
    const { attempt, failed } = failureTracker();
    const noteText = note && (await attempt(sources.readNote(note.name)));
    const indexed = note?.request ?? '';
    const noted =
      indexed.length > LEDGER_REQUEST_MAX ? (parseNoteRequest(noteText ?? '') ?? '') : indexed;
    entries.set(ref, {
      ref,
      startedAt: parents.find((l) => l.kind === 'handoff')?.at ?? parents[0]?.at,
      endedAt: out?.at ?? (note?.createdAt || undefined),
      trigger: triggerOf(base),
      request:
        lineageText(noted, 'note', LINEAGE_ROW_TEXT_MAX, OMITTED.test(noted)) ??
        lineageText(older.found.get(ref), 'lineage', LINEAGE_ROW_TEXT_MAX) ??
        fromTitle,
      answer: noteAnswer(noteText, LINEAGE_ROW_TEXT_MAX),
      issue: issueOf(base, title),
      note: note?.name,
      ...(base.notesFailed || failed() || older.unread.has(ref) ? { unread: true as const } : {}),
    });
  });
  return refs.flatMap((ref) => entries.get(ref) ?? []);
}

/**
 * HTML報告から最後の応答を取る。引き継いだ会話は同じ報告を共有し、項目に会話IDが無いため、
 * この会話だけが動いていた期間に絞る。作り直しで同時に動きえた会話があれば使わない。
 */
async function reportAnswer(
  base: Base,
  sources: LineageEntrySources,
): Promise<McLineageText | undefined> {
  const parent = base.parents.find((l) => l.kind === 'handoff');
  if (parent !== undefined) {
    const siblings = (await sources.relations(parent.peer)).children.filter(
      (l) => l.kind === 'handoff' && l.peer !== base.id,
    );
    if (parent.at === undefined || siblings.length > 0) return undefined;
  }
  const ends = base.children.flatMap((l) => (l.kind === 'handoff' ? [l.at ?? -Infinity] : []));
  const text = await sources.report(
    base.provider,
    base.id,
    parent?.at ?? -Infinity,
    Math.min(...ends, Infinity),
  );
  return lineageText(text, 'report', LINEAGE_DETAIL_TEXT_MAX, text?.endsWith('…（後略）'));
}

/**
 * 1つの会話の詳細を返す。依頼は CLIの会話記録 → 行と同じ順、最後の応答は CLIの会話記録 →
 * 申し送り → HTML報告 の順に探す。
 */
export async function readLineageDetail(
  ref: string,
  sources: LineageEntrySources,
): Promise<McLineageEntry> {
  const bases = await readBases([ref], sources);
  const [entry = { ref }] = await buildEntries([ref], bases, sources);
  const base = bases.get(ref);
  if (base === undefined) return entry;
  const { attempt, failed } = failureTracker();
  const { note } = base;
  const transcript = await attempt(sources.transcript(base.provider, base.id));
  const request = firstHumanRequest(
    (transcript?.items ?? []).flatMap((item) =>
      item.role === 'user' ? [{ text: item.text, source: classifyUtterance(item) }] : [],
    ),
  );
  const answer =
    lineageText(transcript?.lastAnswer, 'transcript', LINEAGE_DETAIL_TEXT_MAX) ??
    noteAnswer(note && (await attempt(sources.readNote(note.name))), LINEAGE_DETAIL_TEXT_MAX) ??
    (await attempt(reportAnswer(base, sources)));
  return {
    ...entry,
    request: lineageText(request, 'transcript', LINEAGE_DETAIL_TEXT_MAX) ?? entry.request,
    answer,
    ...(failed() ? { unread: true as const } : {}),
  };
}
