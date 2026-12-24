/**
 * 履歴の本文検索（Issue #2397）。検索はホストが直前に渡した一覧の行を順に読んで行い、ここでは
 * 世代の番号で古い応答を捨て、続きのページを取り寄せる。本文や索引は持たない（抜粋だけ）。
 */
import type { JSX } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { Bridge } from './bridge';
import { splitMatches } from './logic';
import type { McHistoryItem, McHistorySearchHit, McHistorySearchSkip } from './protocol';

/** 本文を検索する検索語の最短の長さ。 */
export const HISTORY_BODY_QUERY_MIN = 2;
/** 自動で続きを取り寄せるのは、一致がこの数になるまで。 */
const AUTO_HITS_MAX = 200;
const DEBOUNCE_MS = 300;

export interface HistoryBodySearch {
  /** 行の`opening.generation`ごとの一致。 */
  hits: ReadonlyMap<number, McHistorySearchHit>;
  skipped: readonly McHistorySearchSkip[];
  scanned: number;
  total: number;
  running: boolean;
  /** 続きがあるが、自動の取り寄せを止めた。 */
  hasMore: boolean;
  error?: string | undefined;
}

const IDLE: HistoryBodySearch = {
  hits: new Map(),
  skipped: [],
  scanned: 0,
  total: 0,
  running: false,
  hasMore: false,
};

/**
 * `enabled`のあいだ、検索語・一覧が変わるたびに検索をやり直す。古い検索の応答は世代の番号で
 * 捨てる。`more`で止めた続きを取り寄せる。
 */
export function useHistoryBodySearch(
  bridge: Bridge,
  enabled: boolean,
  query: string,
  items: readonly McHistoryItem[],
): { search: HistoryBodySearch; more: () => void } {
  const [search, setSearch] = useState<HistoryBodySearch>(IDLE);
  const generation = useRef(0);
  const next = useRef<number | undefined>(undefined);
  /** 今の世代で集めた結果（setStateの更新関数は後で呼ばれるため、ここで積む）。 */
  const acc = useRef<HistoryBodySearch>(IDLE);
  const trimmed = query.trim();
  // 一覧の取り直しで行の番号が変わったときだけやり直す（行の状態の書き換えではやり直さない）
  const last = items[items.length - 1];
  const listKey = `${String(items.length)}:${String(items[0]?.opening?.generation)}:${String(last?.opening?.generation)}`;

  const run = (gen: number, cursor: number | undefined): void => {
    acc.current = { ...acc.current, running: true, hasMore: false };
    setSearch(acc.current);
    void bridge.historySearch(trimmed, cursor, gen).then((reply) => {
      if (gen !== generation.current) return;
      const result = reply.historySearch;
      if (!reply.ok || result === undefined) {
        acc.current = {
          ...acc.current,
          running: false,
          error: reply.error ?? '本文を検索できませんでした',
        };
        setSearch(acc.current);
        return;
      }
      if (result.stale || result.generation !== gen) {
        // 今の世代なのに打ち切られた（拡張側で一覧を取り直した）。自動では検索し直さない
        acc.current = {
          ...acc.current,
          running: false,
          hasMore: false,
          error: '履歴の一覧が更新されたため検索を止めました。履歴を開き直してください。',
        };
        setSearch(acc.current);
        return;
      }
      next.current = result.nextCursor;
      const hits = new Map(acc.current.hits);
      for (const hit of result.hits) hits.set(hit.opening, hit);
      for (const opening of result.revoked ?? []) hits.delete(opening);
      const continues = result.nextCursor !== undefined && hits.size < AUTO_HITS_MAX;
      acc.current = {
        hits,
        skipped: [...acc.current.skipped, ...result.skipped],
        scanned: acc.current.scanned + result.scanned,
        total: result.total,
        running: continues,
        hasMore: result.nextCursor !== undefined && !continues,
      };
      setSearch(acc.current);
      if (continues) run(gen, result.nextCursor);
    });
  };

  useEffect(() => {
    const gen = ++generation.current;
    next.current = undefined;
    acc.current = IDLE;
    setSearch(IDLE);
    if (!enabled || trimmed.length < HISTORY_BODY_QUERY_MIN || items.length === 0) {
      return;
    }
    const timer = setTimeout(() => run(gen, undefined), DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [bridge, enabled, trimmed, listKey]);

  const more = (): void => {
    if (next.current !== undefined && !search.running) run(generation.current, next.current);
  };
  return { search, more };
}

/** 検索の進み具合と、読めなかった行の説明。 */
export function HistoryBodySearchStatus(props: {
  search: HistoryBodySearch;
  shortQuery: boolean;
  onMore: () => void;
}): JSX.Element | null {
  const { search } = props;
  if (props.shortQuery) {
    return (
      <p class="notice">本文は{String(HISTORY_BODY_QUERY_MIN)}文字以上の検索語で検索します。</p>
    );
  }
  const reasons = new Map<string, number>();
  for (const skip of search.skipped) reasons.set(skip.reason, (reasons.get(skip.reason) ?? 0) + 1);
  return (
    <div class="notice" aria-live="polite">
      <p>
        {search.running ? '本文を検索中… ' : '本文の検索: '}
        {String(search.scanned)}/{String(search.total)}件を読み、
        {String(search.hits.size)}件で一致
        {search.hasMore ? '（一致が多いため途中で止めました）' : ''}
        {search.hasMore && (
          <button type="button" class="btn" onClick={props.onMore}>
            続きを検索
          </button>
        )}
      </p>
      {[...reasons].map(([reason, count]) => (
        <p key={reason}>
          読めなかった・途中まで: {reason}（{String(count)}件）
        </p>
      ))}
      {search.error === undefined ? null : (
        <p class="error" role="alert">
          {search.error}
        </p>
      )}
    </div>
  );
}

/**
 * 履歴のプレビュー。`query`があれば一致を印で囲み、開いたときに最初の一致へ移る。本文で
 * 一致した行（`hit`）なのに表示範囲（直近の発話）に一致が無ければ、その旨を出す。
 */
export function HistoryPreview(props: {
  text: string;
  query: string;
  hit?: McHistorySearchHit | undefined;
}): JSX.Element {
  const ref = useRef<HTMLPreElement | null>(null);
  const query = props.query.trim();
  const parts = splitMatches(props.text, query);
  const matched = parts.some((part) => part.match);
  // 枠の中だけを動かす（scrollIntoViewは外側のダイアログまで動かす）。検索語の入力では動かさない
  useLayoutEffect(() => {
    const pre = ref.current;
    const mark = pre?.querySelector('mark');
    if (!pre || !mark) return;
    const offset = mark.getBoundingClientRect().top - pre.getBoundingClientRect().top;
    pre.scrollTop += offset - pre.clientHeight / 2;
  }, [props.text]);
  return (
    <>
      {props.hit !== undefined && !matched ? (
        <p class="notice">
          一致した箇所は表示している範囲（直近の発話）より前にあります。再開すると会話内検索で移れます。
        </p>
      ) : null}
      <pre
        ref={ref}
        aria-label="会話の履歴"
        style={{
          whiteSpace: 'pre-wrap',
          overflowWrap: 'anywhere',
          overflow: 'auto',
          maxHeight: '30vh',
        }}
      >
        {parts.map((part, i) => (part.match ? <mark key={i}>{part.text}</mark> : part.text))}
      </pre>
    </>
  );
}
