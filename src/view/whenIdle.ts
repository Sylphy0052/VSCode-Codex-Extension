/**
 * 会話が待機に戻るのを待ってから1回だけ処理する共通部品（Issue #2622）。WebGPTとの議論の開始
 * （Issue #2051）と、議論の結論の返却で使う。`vscode`に依存しない。
 */

/** 待つ対象の会話。 */
export interface IdlePort {
  /** 会話がまだ開いているか。 */
  isOpen(): boolean;
  /** 応答中でも送信待ちでもないか。 */
  isIdle(): boolean;
  /** 状態の変化を購読する。戻り値で解除する。 */
  onStateChanged(listener: () => void): () => void;
}

export interface IdleWait {
  /** 待つのをやめる。`onIdle`も`onClosed`も呼ばない。決着済みなら何もしない。 */
  cancel(): void;
  /** 会話が閉じたことを知らせる。閉じた会話からは状態の変化が届かないため、持ち主が呼ぶ。 */
  notifyClosed(): void;
}

/**
 * 会話が待機に戻ったら`onIdle`を、その前に閉じたら`onClosed`を、合わせて1回だけ呼ぶ。
 * 既に待機中なら次のティックで呼ぶ。
 */
export function whenIdle(
  port: IdlePort,
  handlers: { onIdle: () => void; onClosed?: (() => void) | undefined },
): IdleWait {
  let done = false;
  let unsubscribe: () => void = () => undefined;
  const settle = (action?: () => void): void => {
    if (done) return;
    done = true;
    unsubscribe();
    action?.();
  };
  const check = (): void => {
    if (done) return;
    if (!port.isOpen()) settle(handlers.onClosed);
    else if (port.isIdle()) settle(handlers.onIdle);
  };
  // 状態の通知の中で自動返信やループが次の送信を始めることがあるため、1ティック待って
  // その結果を見てから判定する
  unsubscribe = port.onStateChanged(() => {
    setTimeout(check, 0);
  });
  // 待ち始める前にターンが既に終わっていた場合に備えて1回見る
  setTimeout(check, 0);
  return { cancel: () => settle(), notifyClosed: () => settle(handlers.onClosed) };
}

/** 待機の判定に使う、Codex・Claude Codeの会話の状態に共通の項目。 */
export interface IdleState {
  busy: boolean;
  queued: readonly unknown[];
  restore?: unknown;
}

/** 応答中でも、送信待ちでも、復元中でもないか。 */
export function isIdleState(state: IdleState): boolean {
  return !state.busy && state.queued.length === 0 && !state.restore;
}

export interface IdlePanel {
  disposed: boolean;
  session: { getState(): IdleState };
  stateListeners: Array<(state: never) => void>;
}

/** 会話を{@link IdlePort}として見せる。`isListed`は会話がまだビューの一覧にあるか。 */
export function panelIdlePort<TPanel extends IdlePanel>(
  entry: TPanel,
  isListed: (entry: TPanel) => boolean,
): IdlePort {
  return {
    isOpen: () => !entry.disposed && isListed(entry),
    isIdle: () => isIdleState(entry.session.getState()),
    onStateChanged: (listener) => {
      const wrapped = (): void => listener();
      entry.stateListeners.push(wrapped);
      return () => {
        const index = entry.stateListeners.indexOf(wrapped);
        if (index >= 0) entry.stateListeners.splice(index, 1);
      };
    },
  };
}
