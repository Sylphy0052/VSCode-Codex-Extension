import type { RefObject } from 'preact';
import { useLayoutEffect } from 'preact/hooks';

/** 会話の欄の高さの下限（Issue #2825）。これより狭いときは、欄を縮めずに詳細をスクロールさせる。 */
export const MIN_LOG_HEIGHT_PX = 180;

/** 指示欄の下端と画面の下端の間に残す余白。 */
const BOTTOM_GAP_PX = 10;

/** 会話の欄の高さの上限。`othersHeight`は、詳細の上端から指示欄の下端までのうち会話の欄以外の高さ。 */
export function logMaxHeight(paneHeight: number, othersHeight: number): number {
  return Math.max(MIN_LOG_HEIGHT_PX, Math.floor(paneHeight - othersHeight - BOTTOM_GAP_PX));
}

/**
 * 指示欄の下端が画面に収まるように、会話の欄（`.conversation-log`）の高さの上限を決める（Issue #2825）。
 *
 * 要対応・処理時間の集計・指示欄の件数や行数で周りの高さが変わるので、CSSの固定値ではなく測って
 * 決める。会話が短ければ中身の高さのままになる。`mainRef`は題名から指示欄までの枠。
 */
export function useLogFit(mainRef: RefObject<HTMLElement | null>): void {
  useLayoutEffect(() => {
    const main = mainRef.current;
    const pane = main?.closest<HTMLElement>('[data-pane="detail"]') ?? null;
    if (main === null || pane === null || typeof ResizeObserver === 'undefined') {
      return undefined;
    }
    const fit = (): void => {
      // ブラウザー版の狭い画面はページ全体をスクロールする。高さの基準が無いのでCSSの既定に任せる
      if (getComputedStyle(pane).overflowY === 'visible') {
        main.style.removeProperty('--mc-log-max');
        return;
      }
      const log = main.querySelector<HTMLElement>('.conversation-log');
      if (log === null) {
        return;
      }
      const mainRect = main.getBoundingClientRect();
      const top = mainRect.top - pane.getBoundingClientRect().top + pane.scrollTop;
      const others = top + mainRect.height - log.getBoundingClientRect().height;
      main.style.setProperty(
        '--mc-log-max',
        `${String(logMaxHeight(pane.clientHeight, others))}px`,
      );
    };
    const observer = new ResizeObserver(fit);
    observer.observe(pane);
    observer.observe(main);
    fit();
    return () => observer.disconnect();
  }, [mainRef]);
}
