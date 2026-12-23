import type { JSX } from 'preact';
import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import type { AntigravityTabSession } from './antigravityDetail';
import type { Bridge, ReplyResult } from './bridge';
import type { ReadChildHistory } from './childHistoryView';
import { Conversation, type ConversationKeys, type TurnLogState } from './conversation';
import {
  hasOlderTurns,
  logFromPage,
  mergeTurnPage,
  TURN_PAGE_SIZE,
  type TurnLog,
  type TurnPage,
} from './turnLog';

/** 応答中に、末尾のやり取りを取り直す間隔。 */
export const REFRESH_MS = 2_000;

const pageOf = (result: ReplyResult): TurnPage => ({
  turns: result.turns ?? [],
  start: result.turnStart,
  total: result.turnTotal,
});

/**
 * Antigravityの会話詳細に出す、やり取りとツールの時間（Issue #2712）。
 *
 * 会話ごとに`key`を変えて作り直すこと。応答中は末尾を取り直し続け、一覧の行の
 * `turnsRevision`が変わったときも取り直す。画面を隠している間に始まって終わった応答も、これで出る。
 */
export function AntigravityConversation(props: {
  session: AntigravityTabSession;
  bridge: Bridge;
}): JSX.Element {
  const { session, bridge } = props;
  const { threadId, cwdFull } = session;
  const [log, setLog] = useState<TurnLogState | undefined>(undefined);
  const keysRef = useRef<ConversationKeys | null>(null);
  const isGone = useRef(false);
  /** 取り直しのたびに進める。古い要求の応答を、取り直した後のログへ混ぜない。 */
  const generation = useRef(0);
  const isRefreshing = useRef(false);
  /** 取り直しの途中でさらに変わったか。終わったらもう1回取る。 */
  const isStale = useRef(false);

  const fetchPage = useCallback(
    (before?: number): Promise<ReplyResult> =>
      bridge
        .antigravityTurns(
          { threadId, cwdFull },
          { limit: TURN_PAGE_SIZE, ...(before === undefined ? {} : { before }) },
        )
        .catch((e: unknown) => ({ ok: false, error: e instanceof Error ? e.message : String(e) })),
    [bridge, threadId, cwdFull],
  );

  const readChild = useCallback<ReadChildHistory>(
    (page) => bridge.antigravityChildHistory({ threadId, cwdFull }, page),
    [bridge, threadId, cwdFull],
  );

  const reload = useCallback((): void => {
    const own = ++generation.current;
    setLog({ status: 'loading' });
    void fetchPage().then((result) => {
      if (isGone.current || generation.current !== own) return;
      setLog(
        result.ok
          ? { status: 'ok', value: logFromPage(pageOf(result)) }
          : { status: 'error', error: result.error ?? 'やり取りを取り寄せられませんでした' },
      );
    });
  }, [fetchPage]);

  const refresh = useCallback((): void => {
    if (isRefreshing.current) {
      isStale.current = true;
      return;
    }
    isRefreshing.current = true;
    isStale.current = false;
    const own = generation.current;
    void fetchPage().then((result) => {
      isRefreshing.current = false;
      if (isGone.current) return;
      // 取り直しの失敗では、読めている内容を消さない
      if (generation.current === own && result.ok)
        setLog((prev) => ({
          status: 'ok',
          value: mergeTurnPage(prev?.status === 'ok' ? prev.value : undefined, pageOf(result)),
        }));
      if (isStale.current) refresh();
    });
  }, [fetchPage]);

  useEffect(() => {
    isGone.current = false;
    reload();
    return () => {
      isGone.current = true;
    };
  }, [reload]);

  const isIdle = session.activity === 'idle';
  const revision = session.tab.turnsRevision;
  const seen = useRef({ isIdle, revision });
  useEffect(() => {
    const { current } = seen;
    seen.current = { isIdle, revision };
    if (current.isIdle !== isIdle || current.revision !== revision) refresh();
  }, [isIdle, revision, refresh]);
  useEffect(() => {
    if (isIdle) {
      // 子を止めた記録は、応答が終わった後に書かれることがある（Issue #2713）
      const last = setTimeout(refresh, REFRESH_MS);
      return () => clearTimeout(last);
    }
    const timer = setInterval(refresh, REFRESH_MS);
    return () => clearInterval(timer);
  }, [isIdle, refresh]);

  /** 古いやり取りを読み足す。`all`なら会話の先頭まで続けて取る（検索のとき）。 */
  const loadOlder = (all: boolean): void => {
    if (log?.status !== 'ok' || log.value.olderLoading || !hasOlderTurns(log.value)) return;
    const own = generation.current;
    const setOlder = (change: (value: TurnLog) => TurnLog): void =>
      setLog((prev) =>
        prev?.status === 'ok' ? { status: 'ok', value: change(prev.value) } : prev,
      );
    const fetchBefore = async (before: number): Promise<void> => {
      const result = await fetchPage(before);
      if (isGone.current || generation.current !== own) return;
      if (!result.ok) {
        const olderError = result.error ?? '古いやり取りを取り寄せられませんでした';
        setOlder((value) => ({ ...value, olderLoading: false, olderError }));
        return;
      }
      const page = pageOf(result);
      // 進まない応答では止める（同じ位置を取り続けない）
      const next = page.start !== undefined && page.start < before ? page.start : 0;
      const hasMore = all && next > 0;
      setOlder((value) => ({ ...mergeTurnPage(value, page), olderLoading: hasMore }));
      if (hasMore) await fetchBefore(next);
    };
    setOlder((value) => ({ ...value, olderLoading: true, olderError: undefined }));
    void fetchBefore(log.value.start ?? 0);
  };

  return (
    <Conversation
      log={log}
      keysRef={keysRef}
      provider="antigravity"
      conversationKey={session.key}
      readChild={readChild}
      onReload={reload}
      onLoadOlder={() => loadOlder(false)}
      onLoadAll={() => loadOlder(true)}
    />
  );
}
