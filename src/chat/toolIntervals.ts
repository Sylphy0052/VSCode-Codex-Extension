/**
 * ツール呼び出しの時刻イベントから、実行時間と承認・回答待ちの時間を分けて求める純関数 (#2412)。
 *
 * - 待機は呼び出しの区間 [開始, 終了] に切り詰め、重なりを合併してから実行時間より引く
 * - 同じ (種類, 待機id, 時刻) の再送は1回に数える
 * - 開始・終了の欠落や順序の逆転では負の値を出さず、未確定 (partial) にする
 */

export type ToolEventKind = 'start' | 'end' | 'waitStart' | 'waitEnd';

export interface ToolEvent {
  readonly kind: ToolEventKind;
  /** 観測時刻 (epoch ms) */
  readonly at: number;
  readonly callId: string;
  /** 待機 (承認・質問) の識別子。waitStart / waitEnd の対応付けに使う */
  readonly waitId?: string;
}

export interface ToolSegment {
  readonly kind: 'active' | 'waiting';
  readonly startAt: number;
  readonly endAt: number;
}

/** 欠けている、または矛盾しているもの */
export type ToolIntervalMissing = 'start' | 'end' | 'waitEnd' | 'order';

export interface ToolIntervalResult {
  readonly callId: string;
  readonly startAt?: number | undefined;
  readonly endAt?: number | undefined;
  /** 実行時間 (待機を除く)。開始・終了がそろい順序が正しいときだけ入る */
  readonly activeMs?: number | undefined;
  /** 待機時間 (重なりは合併済み)。開始が分かっているときだけ入る */
  readonly waitingMs?: number | undefined;
  readonly segments: readonly ToolSegment[];
  readonly partial: boolean;
  readonly missing: readonly ToolIntervalMissing[];
}

interface Span {
  readonly startAt: number;
  readonly endAt: number;
}

function dedupe(events: readonly ToolEvent[]): ToolEvent[] {
  const seen = new Set<string>();
  const out: ToolEvent[] = [];
  for (const e of events) {
    const key = `${e.kind}\u0000${e.waitId ?? ''}\u0000${e.at}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(e);
  }
  return out;
}

function minAt(events: readonly ToolEvent[], kind: ToolEventKind): number | undefined {
  let min: number | undefined;
  for (const e of events) {
    if (e.kind === kind && (min === undefined || e.at < min)) min = e.at;
  }
  return min;
}

/** 区間を開始順に並べ、重なり・接触を合併する */
export function mergeSpans(spans: readonly Span[]): Span[] {
  const sorted = spans.filter((s) => s.endAt > s.startAt).sort((a, b) => a.startAt - b.startAt);
  const out: Span[] = [];
  for (const s of sorted) {
    const last = out[out.length - 1];
    if (last && s.startAt <= last.endAt) {
      out[out.length - 1] = { startAt: last.startAt, endAt: Math.max(last.endAt, s.endAt) };
    } else {
      out.push(s);
    }
  }
  return out;
}

function sumSpans(spans: readonly Span[]): number {
  return spans.reduce((acc, s) => acc + (s.endAt - s.startAt), 0);
}

interface WaitPairs {
  readonly spans: Span[];
  readonly hasReversed: boolean;
  /** 終わりが欠けた待機の始まり */
  readonly openStarts: number[];
}

/** 待機の始まりと終わりを待機idで対にする。id が無いものは時刻順に対にする */
function pairWaits(events: readonly ToolEvent[]): WaitPairs {
  const groups = new Map<string, { starts: number[]; ends: number[] }>();
  for (const e of events) {
    if (e.kind !== 'waitStart' && e.kind !== 'waitEnd') continue;
    const key = e.waitId !== undefined ? `id:${e.waitId}` : 'anon';
    const g = groups.get(key) ?? { starts: [], ends: [] };
    (e.kind === 'waitStart' ? g.starts : g.ends).push(e.at);
    groups.set(key, g);
  }
  const spans: Span[] = [];
  const openStarts: number[] = [];
  let hasReversed = false;
  for (const [key, g] of groups) {
    const starts = [...g.starts].sort((a, b) => a - b);
    const ends = [...g.ends].sort((a, b) => a - b);
    if (key !== 'anon') {
      // 同じ待機idは1つの待機。再送は最初の観測を採る
      const s = starts[0];
      const e = ends[0];
      if (s === undefined) {
        if (e !== undefined) hasReversed = true;
        continue;
      }
      if (e === undefined) {
        openStarts.push(s);
      } else if (e < s) {
        hasReversed = true;
      } else {
        spans.push({ startAt: s, endAt: e });
      }
      continue;
    }
    // id 無し: 始まりごとに、それ以降で最初の終わりを対にする
    let ei = 0;
    for (const s of starts) {
      while (ei < ends.length && (ends[ei] as number) < s) {
        hasReversed = true;
        ei += 1;
      }
      const e = ends[ei];
      if (e === undefined) {
        openStarts.push(s);
      } else {
        spans.push({ startAt: s, endAt: e });
        ei += 1;
      }
    }
    if (ei < ends.length) hasReversed = true;
  }
  return { spans, hasReversed, openStarts };
}

function clip(spans: readonly Span[], lo: number, hi: number): Span[] {
  const out: Span[] = [];
  for (const s of spans) {
    const startAt = Math.max(s.startAt, lo);
    const endAt = Math.min(s.endAt, hi);
    if (endAt > startAt) out.push({ startAt, endAt });
  }
  return out;
}

function buildSegments(startAt: number, endAt: number, waits: readonly Span[]): ToolSegment[] {
  const out: ToolSegment[] = [];
  let cursor = startAt;
  for (const w of waits) {
    if (w.startAt > cursor) out.push({ kind: 'active', startAt: cursor, endAt: w.startAt });
    out.push({ kind: 'waiting', startAt: w.startAt, endAt: w.endAt });
    cursor = w.endAt;
  }
  if (endAt > cursor) out.push({ kind: 'active', startAt: cursor, endAt });
  return out;
}

/**
 * 1つの呼び出しの実行時間・待機時間・区間を求める。
 * `events` に他の呼び出しのイベントが混ざっていてもよい (callId で絞る)。
 * `now` を渡すと、終了していない呼び出しの待機を now までで数える (計測中の表示用)。
 */
export function toolIntervals(
  callId: string,
  events: readonly ToolEvent[],
  now?: number,
): ToolIntervalResult {
  const own = dedupe(events.filter((e) => e.callId === callId));
  const startAt = minAt(own, 'start');
  const endAt = minAt(own, 'end');
  const missing = new Set<ToolIntervalMissing>();
  if (startAt === undefined) missing.add('start');
  if (endAt === undefined) missing.add('end');

  const waits = pairWaits(own);
  if (waits.hasReversed) missing.add('order');
  if (waits.openStarts.length > 0) missing.add('waitEnd');

  if (startAt !== undefined && endAt !== undefined && endAt < startAt) {
    missing.add('order');
    return { callId, startAt, endAt, segments: [], partial: true, missing: [...missing] };
  }

  if (startAt === undefined) {
    return { callId, endAt, segments: [], partial: true, missing: [...missing] };
  }

  // 終わりの欠けた待機は、呼び出しの終了 (無ければ now) までと見なす
  const hi = endAt ?? now;
  const openSpans =
    hi === undefined ? [] : waits.openStarts.map((s) => ({ startAt: s, endAt: hi }));
  const upper = hi ?? Number.POSITIVE_INFINITY;
  const merged = mergeSpans(clip([...waits.spans, ...openSpans], startAt, upper));
  const waitingMs = sumSpans(merged);

  if (endAt === undefined) {
    return {
      callId,
      startAt,
      waitingMs,
      segments: [],
      partial: true,
      missing: [...missing],
    };
  }

  const activeMs = Math.max(0, endAt - startAt - waitingMs);
  return {
    callId,
    startAt,
    endAt,
    activeMs,
    waitingMs,
    segments: buildSegments(startAt, endAt, merged),
    partial: missing.size > 0,
    missing: [...missing],
  };
}

export interface ToolIntervalSummary {
  /** 実行区間の合併 (並行の呼び出しは重ねて1回) */
  readonly elapsedMs: number;
  /** 実行時間の合計 (並行の呼び出しはそれぞれ数える) */
  readonly totalMs: number;
  /** 待機区間の合併 */
  readonly waitingMs: number;
  /** 実行時間が求まらず集計に入れなかった呼び出しの数 */
  readonly unresolved: number;
}

/** 複数の呼び出しの結果から、経過時間・延べ時間・待機の合計を求める */
export function aggregateIntervals(results: readonly ToolIntervalResult[]): ToolIntervalSummary {
  return summarizeTimings(results);
}

/**
 * 画面へ送るツール1件の時間 (#2412)。`state`は 計測中 / 確定 / 未確定 / 記録なし。
 * 記録はメモリ上だけにあるので、再起動や再読み込みの前の呼び出しは「記録なし」になる (#2700)
 */
export interface ToolTiming {
  readonly state: 'running' | 'done' | 'partial' | 'unrecorded';
  readonly activeMs?: number | undefined;
  readonly waitingMs?: number | undefined;
  /** 実行・待機の区間 (epoch ms)。並行の呼び出しの経過時間を合併で求めるのに使う */
  readonly segments?: readonly ToolSegment[] | undefined;
}

/** 1件に載せる区間の上限 */
export const MAX_TIMING_SEGMENTS = 32;

/** 記録の結果を画面向けに変える。`isRunning`は項目が今も実行中か */
export function toToolTiming(result: ToolIntervalResult, isRunning: boolean): ToolTiming {
  const onlyUnfinished = result.missing.every((m) => m === 'end' || m === 'waitEnd');
  // 区間を上限で切ると、画面の集計 (区間の合併) が足りなくなるので未確定にする
  const segmentsCut = result.segments.length > MAX_TIMING_SEGMENTS;
  const state =
    isRunning && result.startAt !== undefined && onlyUnfinished
      ? 'running'
      : result.partial || segmentsCut
        ? 'partial'
        : 'done';
  return {
    state,
    ...(result.activeMs !== undefined ? { activeMs: result.activeMs } : {}),
    ...(result.waitingMs !== undefined ? { waitingMs: result.waitingMs } : {}),
    ...(result.segments.length > 0
      ? { segments: result.segments.slice(0, MAX_TIMING_SEGMENTS) }
      : {}),
  };
}

function isNonNegativeFinite(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0;
}

/** 別ウィンドウ・別の版から届いた値を信用せずに読み解く。形が合わなければ undefined */
export function parseToolTiming(raw: unknown): ToolTiming | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const v = raw as Record<string, unknown>;
  if (v.state === 'unrecorded') return { state: 'unrecorded' };
  if (v.state !== 'running' && v.state !== 'done' && v.state !== 'partial') return undefined;
  const segments: ToolSegment[] = [];
  if (Array.isArray(v.segments)) {
    for (const s of v.segments.slice(0, MAX_TIMING_SEGMENTS)) {
      if (typeof s !== 'object' || s === null) continue;
      const seg = s as Record<string, unknown>;
      if (
        (seg.kind === 'active' || seg.kind === 'waiting') &&
        isNonNegativeFinite(seg.startAt) &&
        isNonNegativeFinite(seg.endAt) &&
        seg.endAt >= seg.startAt
      ) {
        segments.push({ kind: seg.kind, startAt: seg.startAt, endAt: seg.endAt });
      }
    }
  }
  const activeMs = isNonNegativeFinite(v.activeMs) ? v.activeMs : undefined;
  const segmentsCut = Array.isArray(v.segments) && v.segments.length > MAX_TIMING_SEGMENTS;
  // 確定と言いながら実行時間が無い・区間が上限を超える値は、欠測を隠さないよう未確定に落とす。
  // この版の送り手は上限で切って未確定にしてから送るので、区間の判定は別の版が書いた値への備え
  const state = v.state === 'done' && (activeMs === undefined || segmentsCut) ? 'partial' : v.state;
  return {
    state,
    ...(activeMs !== undefined ? { activeMs } : {}),
    ...(isNonNegativeFinite(v.waitingMs) ? { waitingMs: v.waitingMs } : {}),
    ...(segments.length > 0 ? { segments } : {}),
  };
}

/** 画面に出ている行の時間から集計する (区間の合併で経過時間を求める) */
export function summarizeTimings(
  timings: readonly Pick<ToolTiming, 'activeMs' | 'segments'>[],
): ToolIntervalSummary {
  const active: Span[] = [];
  const waiting: Span[] = [];
  let totalMs = 0;
  let unresolved = 0;
  for (const t of timings) {
    if (t.activeMs === undefined) {
      unresolved += 1;
      continue;
    }
    totalMs += t.activeMs;
    for (const s of t.segments ?? []) (s.kind === 'active' ? active : waiting).push(s);
  }
  return {
    elapsedMs: sumSpans(mergeSpans(active)),
    totalMs,
    waitingMs: sumSpans(mergeSpans(waiting)),
    unresolved,
  };
}
