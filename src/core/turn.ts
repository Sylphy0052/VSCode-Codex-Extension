/** 今の応答。何で始まり、まだ続いているか、今すぐ次の発言を送れるかを答える。 */
import type { Mode } from '../shared/model';
import type { Courier } from './courier';
import type { Direct } from './queue';
import type { Talk } from './talk';

/** 中断を頼んでから、CLIが終わりを知らせるのを待つ時間。過ぎたらCLIごと止める。 */
export const INTERRUPT_MS = 10_000;
const ANSWER_FIRST = '先に、許可か質問に答える';

export interface TurnHost {
  readonly talk: Talk;
  readonly courier: Courier;
  /** 読まれなかった発言を、待ち行列に戻す。 */
  takeBack(direct: Direct): void;
  /** 中断を頼んだのに、時間内に終わらなかった。 */
  onTimeout(): void;
}

export class Turn {
  private active = false;
  private unasked = false;
  private current: Mode | undefined;
  private at = Date.now();
  private index = 0;
  /** 今の応答を始めた、画面から直に送った発言。伏せる前の文を持つので、記録には残さない。 */
  private direct: Direct | undefined;
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly host: TurnHost) {}

  /** CLIが作業の途中か。計画の返事待ちは、CLIによって途中のことも、終わっていることもある。 */
  get isActive(): boolean {
    return this.active;
  }
  /** 今の応答を、CLIが発言を受け取らずに自分から始めたか。 */
  get isUnasked(): boolean {
    return this.unasked;
  }
  /** 今の応答の権限。応答の途中で選び直した物は、次の発言まで効かない。 */
  get mode(): Mode | undefined {
    return this.current;
  }
  /** 始まった応答の数。変わっていなければ、次の応答は始まっていない。 */
  get number(): number {
    return this.index;
  }
  /** 今の応答が始まった時刻。 */
  get startedAt(): number {
    return this.at;
  }

  /** 発言を送って始める。 */
  start(mode: Mode, direct: Direct | undefined): void {
    this.direct = direct;
    this.current = mode;
    this.begin(false);
  }
  /** CLIが自分から始めた。 */
  startUnasked(): void {
    this.begin(true);
  }
  /** 計画に答えて、待っていた応答を続ける。 */
  goOn(mode: Mode): void {
    this.current = mode;
    this.active = true;
  }
  /** 終わったか、CLIを手放した。 */
  stop(): void {
    this.active = false;
    this.clearLimit();
  }

  /** 応答が時間内に終わらなければ、CLIごと止める。 */
  limitStop(): void {
    this.clearLimit();
    this.timer = setTimeout(() => this.host.onTimeout(), INTERRUPT_MS);
    this.timer.unref();
  }
  clearLimit(): void {
    clearTimeout(this.timer);
  }

  /** 読まれなかった、画面から直に送った発言を待ち行列に戻す。 */
  takeBackDirect(): void {
    if (this.direct !== undefined) this.host.takeBack(this.direct);
    this.direct = undefined;
  }

  /** 今すぐは発言を送れない理由。待てば送れる。 */
  get busyReason(): string | undefined {
    const { courier, talk } = this.host;
    if (courier.isChecking) return '前に送った物が届いたかを確かめている。少し待ってから送る';
    if (talk.isWaiting) return ANSWER_FIRST;
    if (this.active) return '作業中。終わるか、中断してから送る';
    return undefined;
  }
  /** 待ち行列の指示を送れない理由。別の会話のAIと利用者が読む。 */
  get queueReason(): string | undefined {
    if (this.host.talk.isWaiting) return '相手の会話が、利用者の返事を待っている';
    return this.active ? '相手の会話が作業中' : undefined;
  }
  /** 応答の途中へ伝えられない理由。 */
  get whyNotTell(): string | undefined {
    if (this.host.talk.isWaiting) return ANSWER_FIRST;
    return this.active ? undefined : '作業中ではないので、途中へは伝えられない';
  }

  private begin(isUnasked: boolean): void {
    this.host.talk.startTurn();
    this.at = Date.now();
    this.index += 1;
    this.active = true;
    this.unasked = isUnasked;
  }
}
