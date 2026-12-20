/**
 * Mission Controlの一覧からAntigravityのタブを操作する処理（Issue #2654）のうち、会話の状態に
 * 依らない部分。
 */

/**
 * 受け付けた操作の結果。断ったときは理由の文を持つ例外にする。`interrupting`は応答の停止を
 * 求めた段階で、指示は停止の完了を確かめてから送る（Issue #2400）。
 */
export type ListControlOutcome = 'sent' | 'queued' | 'interrupting' | 'done';

/** 控えておく送信の数。同じ送信が届き直すのは直後だけなので、古いものから捨てる。 */
export const MAX_REMEMBERED_SENDS = 200;

/** 同じ操作IDの送信を1回だけ行い、2回目からは1回目の結果（断った理由も含む）を返す。 */
export class SendLog {
  private readonly results = new Map<string, Promise<ListControlOutcome>>();
  /** 結果が決まった操作ID。まだ決まっていないものは捨てない（捨てると届き直しで2回送る）。 */
  private readonly settled = new Set<string>();

  once(
    operationId: string,
    run: () => Promise<ListControlOutcome>,
  ): { isRepeat: boolean; outcome: Promise<ListControlOutcome> } {
    const known = this.results.get(operationId);
    if (known !== undefined) return { isRepeat: true, outcome: known };
    const outcome = run();
    this.results.set(operationId, outcome);
    const settle = (): void => {
      this.settled.add(operationId);
      this.forgetOld();
    };
    outcome.then(settle, settle);
    return { isRepeat: false, outcome };
  }

  private forgetOld(): void {
    for (const id of this.results.keys()) {
      if (this.results.size <= MAX_REMEMBERED_SENDS) return;
      if (!this.settled.delete(id)) continue;
      this.results.delete(id);
    }
  }
}
