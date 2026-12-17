/**
 * 次の1件だけ「待機」か「割り込み」を選んで送る（Issue #2400）。
 *
 * 選択は1件の送信に付けて運び、会話の既定へは残さない。同じ`messageId`の送信は
 * 一度しか受け付けない（停止応答が遅れて二度届いても1通だけ送る）。
 */

/** 次の1件の送り方。`wait`は現在のターンの完了後、`interrupt`は待たずに取り込ませる。 */
export type SendMode = 'wait' | 'interrupt';

/** 送信の結果。`queued`は待機に積んだ、`accepted`は送った、`cancelled`は送らなかった。 */
export type SendOnceOutcome = 'queued' | 'accepted' | 'cancelled';

/** 値が`SendMode`か。不明な値は既定の`wait`として扱わせるため、呼び出し側で判定する。 */
export function parseSendMode(value: unknown): SendMode {
  return value === 'interrupt' ? 'interrupt' : 'wait';
}

const MAX_TRACKED_IDS = 256;

/** 受け付けた送信IDの控え。古いものから捨てる。 */
export class SendOnceRegistry {
  private readonly seen = new Map<string, SendOnceOutcome>();

  /**
   * この送信を受け付けてよいか。初めてなら`true`、同じIDの再送なら`false`。
   * IDが無い送信（古い画面）は常に受け付ける。
   */
  claim(messageId: string | undefined): boolean {
    if (messageId === undefined || messageId === '') {
      return true;
    }
    if (this.seen.has(messageId)) {
      return false;
    }
    this.seen.set(messageId, 'queued');
    if (this.seen.size > MAX_TRACKED_IDS) {
      const oldest = this.seen.keys().next();
      if (oldest.done !== true) {
        this.seen.delete(oldest.value);
      }
    }
    return true;
  }

  /** 結果を残す。送れなかったときは`forget`で控えを外し、利用者が再試行できるようにする。 */
  settle(messageId: string | undefined, outcome: SendOnceOutcome): void {
    if (messageId !== undefined && this.seen.has(messageId)) {
      this.seen.set(messageId, outcome);
    }
  }

  /** 送れなかった送信の控えを外す（再試行を許す）。 */
  forget(messageId: string | undefined): void {
    if (messageId !== undefined) {
      this.seen.delete(messageId);
    }
  }

  outcomeOf(messageId: string): SendOnceOutcome | undefined {
    return this.seen.get(messageId);
  }
}

/**
 * 1件を送る。同じIDは二重に送らず、失敗したら控えを外して例外をそのまま投げる。
 * `send`が`sent`を返せば`accepted`、`queued`を返せば`queued`。
 */
export async function sendOnce(
  registry: SendOnceRegistry,
  messageId: string | undefined,
  send: () => Promise<'sent' | 'queued'>,
): Promise<SendOnceOutcome> {
  if (!registry.claim(messageId)) {
    return 'cancelled';
  }
  try {
    const result = await send();
    const outcome: SendOnceOutcome = result === 'sent' ? 'accepted' : 'queued';
    registry.settle(messageId, outcome);
    return outcome;
  } catch (error) {
    registry.forget(messageId);
    throw error;
  }
}
