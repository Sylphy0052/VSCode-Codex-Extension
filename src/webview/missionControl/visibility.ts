/**
 * Mission Controlの画面が見えている間だけ動くタイマー（Issue #2336）。
 *
 * VS Codeは残してあるWebview（`retainContextWhenHidden`）を隠しても`document.hidden`を
 * 変えないため、拡張側が`visibility`で知らせる。ブラウザー版はタブの`document.hidden`で分かる。
 */

let isHostVisible = true;
const listeners = new Set<() => void>();

function isViewVisible(): boolean {
  return isHostVisible && !globalThis.document?.hidden;
}

function notify(): void {
  if (!isViewVisible()) return;
  for (const listener of listeners) listener();
}

globalThis.document?.addEventListener('visibilitychange', notify);

export function setHostVisible(visible: boolean): void {
  isHostVisible = visible;
  notify();
}

function onVisible(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/** `setInterval`。見えない間は呼ばず、回を飛ばしていたら見えた時点で1回呼ぶ。戻り値で止める。 */
export function visibleInterval(run: () => void, ms: number): () => void {
  let isSkipped = false;
  const runOrSkip = (): void => {
    isSkipped = !isViewVisible();
    if (!isSkipped) run();
  };
  const timer = setInterval(runOrSkip, ms);
  const off = onVisible(() => {
    if (isSkipped) runOrSkip();
  });
  return () => {
    clearInterval(timer);
    off();
  };
}

/** `setTimeout`。期限に画面が見えなければ、見えた時点で呼ぶ。戻り値で止める。 */
export function visibleTimeout(run: () => void, ms: number): () => void {
  let off: (() => void) | undefined;
  const timer = setTimeout(() => {
    if (isViewVisible()) {
      run();
      return;
    }
    off = onVisible(() => {
      off?.();
      run();
    });
  }, ms);
  return () => {
    clearTimeout(timer);
    off?.();
  };
}
