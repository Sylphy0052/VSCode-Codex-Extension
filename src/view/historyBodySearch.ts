import type { SessionProvider } from '../orchestrator/sessionBridge';
import type {
  McHistorySearchHit,
  McHistorySearchResult,
  McHistorySearchSkip,
} from '../webview/missionControl/protocol';
import { findSnippet } from './handoffLedger';

/** 履歴の1行の本文。`recorded`が偽なら会話記録から読めず、代わりの文（依頼文など）。 */
export interface HistoryBody {
  text: string;
  recorded: boolean;
  /** 記録を最後まで読めた。偽なら読めた範囲だけ。 */
  complete: boolean;
  /** 本文に無い発言があるとき、検索できる範囲の説明（Issue #2787）。 */
  scope?: string | undefined;
  /** 会話記録が有るかを確かめられない・読めない。本文は検索しない（Issue #2801）。 */
  unreadable?: boolean | undefined;
  /** 直近の発言の控え。まだ記録に無い発言を拾うため、`text`で一致しなければ探す（Issue #2801）。 */
  recent?: string | undefined;
  /** 本文を読んだ会話記録のファイル。画面へは渡さない。 */
  file?: string | undefined;
}

/** 本文検索の対象にする行（一覧の順）。 */
export interface HistorySearchRow {
  opening: number;
  provider: SessionProvider;
}

/** 開いたときに表示する直近の発話の長さ。これより前の一致は表示範囲の外になる。 */
export const HISTORY_PREVIEW_MAX = 64000;
/** 検索語の長さの上限。 */
export const HISTORY_SEARCH_QUERY_MAX = 200;
/** 1ページで読む行・一致の上限と、1ページにかける時間の目安。 */
const PAGE_ROWS = 25;
const PAGE_HITS = 40;
const PAGE_MS = 400;
/** 一致の数はここで数え止める。 */
const COUNT_MAX = 99;

/** 一致を返した後に会話記録を読めなくなった行の説明。 */
export const REVOKED_REASON = '検索中に会話記録を読めなくなったため、抜粋を消しました';

const ANTIGRAVITY_SCOPE = 'Antigravityは、この拡張で開いた会話だけを検索します';

const PROVIDER_LABEL: Record<SessionProvider, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  antigravity: 'Antigravity',
};

function countMatches(lowered: string, query: string): number {
  let count = 0;
  for (let at = lowered.indexOf(query); at >= 0 && count < COUNT_MAX;) {
    count++;
    at = lowered.indexOf(query, at + query.length);
  }
  return count;
}

/** 1行の本文から一致を探す。一致しなければ`undefined`。`query`は小文字にしたもの。 */
export function matchHistoryBody(
  opening: number,
  text: string,
  query: string,
): McHistorySearchHit | undefined {
  const lowered = text.toLowerCase();
  const offset = lowered.indexOf(query);
  if (offset < 0) {
    return undefined;
  }
  return {
    opening,
    excerpt: findSnippet(text, query) ?? '',
    count: countMatches(lowered, query),
    offset,
    beyondPreview: offset + query.length <= text.length - HISTORY_PREVIEW_MAX,
  };
}

/**
 * 一覧の行を`cursor`から順に読み、本文の一致を返す（Issue #2397）。1ページは行数・一致の数・
 * 時間のどれかで打ち切り、続きを`nextCursor`で返す。`isCurrent`が偽になったら（新しい検索・
 * 一覧の取り直し）その場でやめて`stale`を返す。`body`が`undefined`を返した行は一覧から外れた
 * ものとして結果に入れない。本文は呼び出しの間だけ持ち、保存しない。
 */
export async function searchHistoryBodies(params: {
  rows: readonly HistorySearchRow[];
  query: string;
  cursor: number | undefined;
  generation: number;
  body: (opening: number) => Promise<HistoryBody | undefined>;
  isCurrent: () => boolean;
  now?: () => number;
}): Promise<McHistorySearchResult> {
  const { rows, generation, isCurrent } = params;
  const now = params.now ?? Date.now;
  const query = params.query.trim().toLowerCase();
  const stale = (): McHistorySearchResult => ({
    generation,
    stale: true,
    hits: [],
    skipped: [],
    scanned: 0,
    total: rows.length,
    partial: true,
  });
  const start =
    params.cursor === undefined ? 0 : rows.findIndex((row) => row.opening === params.cursor);
  if (start < 0 || query === '') {
    return stale();
  }
  const hits: McHistorySearchHit[] = [];
  const skipped: McHistorySearchSkip[] = [];
  const began = now();
  let index = start;
  while (index < rows.length) {
    if (
      index > start &&
      (index - start >= PAGE_ROWS || hits.length >= PAGE_HITS || now() - began >= PAGE_MS)
    ) {
      break;
    }
    const row = rows[index]!;
    index++;
    const body = await params.body(row.opening);
    if (!isCurrent()) {
      return stale();
    }
    if (body === undefined) {
      continue;
    }
    if (body.unreadable) {
      skipped.push({ opening: row.opening, reason: '会話記録を読めませんでした' });
      continue;
    }
    if (!body.recorded) {
      skipped.push({
        opening: row.opening,
        reason: row.provider === 'antigravity' ? ANTIGRAVITY_SCOPE : '会話記録が残っていません',
      });
      continue;
    }
    if (!body.complete) {
      skipped.push({
        opening: row.opening,
        reason: '記録を最後まで読めませんでした（読めた範囲だけ検索）',
      });
    }
    if (body.scope !== undefined) {
      const label = PROVIDER_LABEL[row.provider];
      skipped.push({ opening: row.opening, reason: `${label}の会話: ${body.scope}` });
    }
    const hit =
      matchHistoryBody(row.opening, body.text, query) ??
      matchHistoryBody(row.opening, body.recent ?? '', query);
    if (hit !== undefined) {
      hits.push(hit);
    }
  }
  const nextCursor = index < rows.length ? rows[index]!.opening : undefined;
  return {
    generation,
    stale: false,
    hits,
    skipped,
    scanned: index - start,
    total: rows.length,
    ...(nextCursor === undefined ? {} : { nextCursor }),
    partial: nextCursor !== undefined || skipped.length > 0,
  };
}
