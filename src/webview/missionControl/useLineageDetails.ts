/** 年表の詳細の読み取り（Issue #2742）。CLIの会話記録は大きいので、見えた行の分は1件ずつ読む。 */
import type { RefObject } from 'preact';
import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import type { Bridge } from './bridge';
import type { McLineageEntry } from './protocol';

export type LineageDetail =
  | { status: 'loading' }
  | { status: 'error'; error: string }
  | { status: 'ok'; entry: McLineageEntry };

/**
 * 会話ごとの詳細。`request`は、`urgent`（行を開いた）ならすぐ、そうでなければ前の1件が終わって
 * から読む。読み終えた会話は読み直さない。失敗したか、読めない記録があった会話は、行を開き直すと
 * 読み直す。
 */
export function useLineageDetails(bridge: Bridge): {
  details: ReadonlyMap<string, LineageDetail>;
  request: (ref: string, urgent: boolean) => void;
} {
  const [details, setDetails] = useState<ReadonlyMap<string, LineageDetail>>(new Map());
  const started = useRef(new Set<string>());
  const waiting = useRef<string[]>([]);
  const running = useRef(false);
  const alive = useRef(true);
  useEffect(
    () => () => {
      alive.current = false;
    },
    [],
  );

  const read = useCallback(
    async (ref: string): Promise<void> => {
      if (started.current.has(ref)) return;
      started.current.add(ref);
      const put = (detail: LineageDetail): void => {
        if (alive.current) setDetails((prev) => new Map([...prev, [ref, detail]]));
      };
      put({ status: 'loading' });
      const result = await bridge
        .lineageDetail(ref)
        .catch(() => ({ ok: false as const, error: undefined }));
      const entry = result.ok ? result.lineageEntries?.[0] : undefined;
      if (entry === undefined || entry.unread) started.current.delete(ref);
      if (entry === undefined) {
        put({ status: 'error', error: result.error ?? '詳細を読み込めませんでした' });
      } else {
        put({ status: 'ok', entry });
      }
    },
    [bridge],
  );

  const request = useCallback(
    (ref: string, urgent: boolean): void => {
      if (urgent) {
        void read(ref);
        return;
      }
      waiting.current.push(ref);
      if (running.current) return;
      running.current = true;
      void (async () => {
        for (let next = waiting.current.shift(); next; next = waiting.current.shift()) {
          if (!alive.current) break;
          await read(next);
        }
        running.current = false;
      })();
    },
    [read],
  );
  return { details, request };
}

/** `active`の間、要素が見えたら1回だけ`onVisible`を呼ぶ。見えたかを調べられない環境ではすぐ呼ぶ。 */
export function useVisibleRef<T extends Element>(
  active: boolean,
  onVisible: () => void,
): RefObject<T | null> {
  const ref = useRef<T | null>(null);
  const callback = useRef(onVisible);
  callback.current = onVisible;
  useEffect(() => {
    if (!active || ref.current === null) return undefined;
    if (typeof IntersectionObserver === 'undefined') {
      callback.current();
      return undefined;
    }
    const observer = new IntersectionObserver((seen) => {
      if (!seen.some((entry) => entry.isIntersecting)) return;
      observer.disconnect();
      callback.current();
    });
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, [active]);
  return ref;
}
