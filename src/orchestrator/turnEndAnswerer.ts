import type { ChatItem } from '../appserver/chatState';
import { lastAgentMessage } from '../loop/loopEngineering';
import type { AnswererVerdict } from '../reflex/answererJudge';

/** ターン末の回答者判定を始めるまでの待ち（Issue #1912）。 */
export const TURN_END_JUDGE_DEBOUNCE_MS = 5_000;

/**
 * ターン末の問いかけの回答者判定（Issue #1708）。オーケストレーターがターンを終えて待機へ
 * 戻ったとき、直前の出力の問いかけをオーケストレーター自身が決めてよいとReflexが判定したら、
 * 自分で決めるよう促す次のターンを送る。ワークフローモードとオーケストレータモードの両方で使う。
 *
 * 促しは人の発言またはイベント1回につき1回まで。促しへの返答をまた判定して促し続けないため。
 * 送る側は、人の発言・イベントを送るたびと、外から始まったターン（会話画面からの発言）を
 * 見つけるたびに`reset`を呼ぶ。
 *
 * 促しはイベント送信の上限（`MAX_ORCHESTRATOR_EVENTS_PER_RUN`、`eventsSent`）に数えない。
 * 促しの回数は人の発言とイベントの回数を超えないので、イベント側の上限が促しの上限も兼ねる。
 * 数えると、促しの分だけ`taskFailed`・`runFinished`などの通知が早く打ち切られる（Issue #1726）。
 */
export class TurnEndAnswererNudge {
  private nudged = false;
  private judgedMessageId: string | undefined;
  /** `reset`のたびに進める。判定の間に次の発言・イベントが送られたら、古い判定では促さない。 */
  private epoch = 0;
  /** runの破棄後か。破棄後は判定しない（Issue #1918）。 */
  private disposed = false;
  /** 進行中のデバウンスの待ちを打ち切る関数。 */
  private readonly pendingWaits = new Set<() => void>();

  /**
   * @param debounceMs 待機へ戻ってから判定を始めるまでの待ち。この間に次の発言・イベントが送られたら
   *   判定しない（Issue #1912）。判定器の起動の半数超がこの判定で、その過半は直前の判定から10秒以内
   *   だった。イベントが続けて届くとOrchestratorは短いターンを繰り返し、判定の結果は次のターンが
   *   始まった時点で捨てられていた
   */
  constructor(private readonly debounceMs: number = TURN_END_JUDGE_DEBOUNCE_MS) {}

  reset(): void {
    this.nudged = false;
    this.epoch += 1;
  }

  /**
   * runの破棄（キャンセル・完了後のteardown）で呼ぶ（Issue #1918）。デバウンスの待ちを打ち切り、
   * 以後の判定もしない。呼ばないと、破棄後に待ちが明けて判定が1回走り、短命CLIを起動しうる。
   */
  dispose(): void {
    this.disposed = true;
    this.epoch += 1;
    for (const cancel of [...this.pendingWaits]) {
      cancel();
    }
  }

  /** `debounceMs`だけ待つ。`dispose`で打ち切られたらその時点で明ける。 */
  private wait(): Promise<void> {
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        this.pendingWaits.delete(done);
        resolve();
      };
      const timer = setTimeout(done, this.debounceMs);
      this.pendingWaits.add(done);
    });
  }

  /**
   * 待機へ戻ったときに呼ぶ。`deliver`は促しを送れたら`true`を返す（ターンの最中や引き継ぎ中など、
   * 送れない状態なら送らずに`false`）。同じ発言は二度判定しない。
   */
  async onIdle(
    items: readonly ChatItem[],
    judge: (lastMessage: string) => Promise<AnswererVerdict>,
    deliver: (text: string) => boolean,
  ): Promise<AnswererVerdict | undefined> {
    const message = lastAgentMessage(items);
    if (this.disposed || this.nudged || message === undefined || message.text.trim() === '') {
      return;
    }
    if (message.id === this.judgedMessageId) {
      return;
    }
    // 判定の失敗・送れなかったときも同じ発言は判定し直さない。待機のまま状態が変わるたびにReflexを
    // 呼び直さないため（促しが落ちても、問いはユーザーへ残るので安全側）
    this.judgedMessageId = message.id;
    const epoch = this.epoch;
    if (this.debounceMs > 0) {
      await this.wait();
      // 待つ間に次の発言・イベントが送られた、新しい出力の判定が始まった、またはrunが破棄された
      if (epoch !== this.epoch || this.nudged || this.judgedMessageId !== message.id) {
        // 判定せずに退いた発言は判定済みにしない。次のターンが新しい発言を出さずに終わったとき、
        // 同じ発言をもう一度判定にかけられるようにする
        if (this.judgedMessageId === message.id) {
          this.judgedMessageId = undefined;
        }
        return;
      }
    }
    let verdict: AnswererVerdict;
    try {
      verdict = await judge(message.text);
    } catch {
      return;
    }
    if (epoch !== this.epoch || this.nudged) {
      return;
    }
    if (verdict.kind === 'orchestrator' && deliver(buildAnswererNudge(verdict.summary))) {
      this.nudged = true;
    }
    return verdict;
  }
}

function buildAnswererNudge(summary: string): string {
  return [
    '直前の出力でユーザーへ問いかけましたが、回答者判定（Reflex）で、この問いはオーケストレーターが',
    `自分で決めてよいと判定しました（${summary}）。計画・Issue・コード・これまでの回答から自分で決めて`,
    '進めてください。ユーザーにしか決められない理由があるなら、その理由を添えて改めて問いかけてください。',
  ].join('');
}
