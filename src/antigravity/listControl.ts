/**
 * Mission Controlの一覧からAntigravityのタブを操作する処理（Issue #2654）のうち、会話の状態に
 * 依らない部分。
 */

/** 受け付けた操作の結果。断ったときは理由の文を持つ例外にする。 */
export type ListControlOutcome = 'sent' | 'queued' | 'done';

/** 控えておく送信の数。同じ送信が届き直すのは直後だけなので、古いものから捨てる。 */
export const MAX_REMEMBERED_SENDS = 200;

/** 同じ操作IDの送信を1回だけ行い、2回目からは1回目の結果（断った理由も含む）を返す。 */
export class SendLog {
  private readonly results = new Map<string, Promise<ListControlOutcome>>();

  once(
    operationId: string,
    run: () => Promise<ListControlOutcome>,
  ): { isRepeat: boolean; outcome: Promise<ListControlOutcome> } {
    const known = this.results.get(operationId);
    if (known !== undefined) return { isRepeat: true, outcome: known };
    const outcome = run();
    this.results.set(operationId, outcome);
    if (this.results.size > MAX_REMEMBERED_SENDS) {
      const [oldest] = this.results.keys();
      if (oldest !== undefined) this.results.delete(oldest);
    }
    return { isRepeat: false, outcome };
  }
}
