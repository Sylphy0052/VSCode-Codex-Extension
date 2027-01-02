/**
 * CLIへ1回だけ届ける。計画への返事と、ほかのウィンドウからの発言で同じ手順を使う。
 * 送る前に印を残し、CLIが反応したら届いたとみなす。途中で落ちた物は、CLIの記録で確かめてから送り直す。
 */
import type { Delivery } from '../shared/model';
import type { AgentEvent, AgentProvider } from './agent';
import type { LetterBox } from './letters';
import { redact } from './redact';
import type { ConversationMeta } from './store';

/** 届いても、送った物をCLIが受け取った証しにならない出来事。 */
const NOT_REPLIES = new Set<AgentEvent['type']>([
  'begin',
  'told',
  'unread',
  'failure',
  'withdrawn',
  'profile',
  'agent',
  'context',
  'spent',
]);
export const isReply = ({ type }: AgentEvent): boolean => !NOT_REPLIES.has(type);

/** 届ける物。項目が変わるたびに作り直す。 */
export interface Letter {
  readonly id: string;
  readonly box: LetterBox;
  /** 知らせに出す名前。 */
  readonly name: string;
  readonly delivery: Delivery | undefined;
  /** 送った文に入れた、CLIの記録から探すための印。`/`コマンドには付けられないので無い。 */
  readonly marker: string | undefined;
  /** 答えた要求の、CLIの側の番号。次の発言として送る物には無い。 */
  readonly requestId?: string;
  /** 時間がたって、届いていないと分かっても送り直さない物の後始末。送り直してよければ無い。 */
  readonly giveUp?: () => void;
  /** CLIが読まないまま返した物を、待ち行列の先頭に戻す。計画への返事には無い。 */
  readonly takeBack?: () => void;
  /** 届き具合を画面と記録に残す。 */
  show(delivery: Exclude<Delivery, 'none'>): void;
  send(): void;
}

export interface CourierHost {
  readonly provider: AgentProvider | undefined;
  info(): Readonly<ConversationMeta>;
  find(id: string): Letter | undefined;
  notice(level: 'info' | 'error', text: string): void;
  /** 動かしているのがこのウィンドウか。送る前に必ず確かめる。 */
  holdOwner(): boolean;
}

export class Courier {
  /** 送ったが、CLIの反応をまだ見ていない物。 */
  private unconfirmed: string | undefined;
  /** 前に送った物が届いたかを、CLIの記録で確かめている途中の物。 */
  private readonly checking = new Set<string>();
  /** 閉じるか、ほかのウィンドウへ渡すたびに変える。その前に始めた確認の結果で送らないため。 */
  private life = 0;

  constructor(private readonly host: CourierHost) {}

  get isChecking(): boolean {
    return this.checking.size > 0;
  }

  /** 送り始めた印を残してから送る。ほかが同じ回を送り始めていれば、何もしない。 */
  deliver(letter: Letter, attempt = 1): void {
    if (!letter.box.claimSending(this.conversationId, letter.id, attempt)) return;
    letter.show('sending');
    this.unconfirmed = letter.id;
    try {
      letter.send();
    } catch (error) {
      // 渡せていない。CLIの反応を待ち続けない
      this.unconfirmed = undefined;
      throw error;
    }
  }

  /** CLIの反応か、届いたかの確認を待っている途中か。 */
  isWaitingFor(id: string): boolean {
    return this.unconfirmed === id || this.checking.has(id);
  }

  /** 途中で落ちた送信を、記録から続ける。 */
  recover(letter: Letter): void {
    const mark = letter.box.mark(this.conversationId, letter.id);
    if (mark === 'decided') {
      if (letter.giveUp === undefined) this.deliver(letter);
      else letter.giveUp();
    } else if (mark === 'sent' && letter.delivery !== 'sent') letter.show('sent');
    else if (mark === 'sending') this.verify(letter, false);
  }

  /** 届いたか確かめられなかった物を、利用者の判断で送り直すか、届いた物として扱う。 */
  redeliver(letter: Letter, shouldSend: boolean): void {
    if (letter.delivery !== 'unknown' || !this.host.holdOwner()) return;
    if (shouldSend) this.verify(letter, true);
    else this.confirm(letter);
  }

  /** CLIが反応した。直前に送った物は届いている。 */
  onReply(): void {
    const letter = this.takeUnconfirmed();
    if (letter !== undefined) this.confirm(letter);
  }

  /** CLIが、直前に送った物を読まないまま返した。ここから送った物でなければfalse。 */
  onUnread(): boolean {
    const letter = this.takeUnconfirmed();
    if (letter?.takeBack === undefined) letter?.show('unknown');
    else letter.takeBack();
    return letter !== undefined;
  }

  /** 送った物への反応を見る前に、CLIが止まった。 */
  lose(): void {
    this.takeUnconfirmed()?.show('unknown');
  }

  /** 始めてある確認の結果では、もう送らない。 */
  stopChecking(): void {
    this.life += 1;
    this.checking.clear();
  }

  /** ほかのウィンドウが引き取った。記録は新しい持ち主の物なので、結果を書かない。 */
  abandon(): void {
    this.stopChecking();
    this.unconfirmed = undefined;
  }

  private get conversationId(): string {
    return this.host.info().id;
  }

  private takeUnconfirmed(): Letter | undefined {
    const id = this.unconfirmed;
    this.unconfirmed = undefined;
    return id === undefined ? undefined : this.host.find(id);
  }

  /** CLIの記録を見て、届いていなければ送り直す。shouldSend: 利用者が送り直すと決めた。 */
  private verify(letter: Letter, shouldSend: boolean): void {
    const { id, marker, requestId } = letter;
    const { provider } = this.host;
    const { cwd, sessionRef: ref } = this.host.info();
    letter.show('sending');
    const by = requestId === undefined ? {} : { requestId };
    const check =
      provider === undefined || ref === undefined || marker === undefined
        ? Promise.resolve('unknown' as const)
        : provider.wasDelivered({ cwd, marker, ...by, ref }).catch(() => 'unknown' as const);
    this.checking.add(id);
    const { life } = this;
    check
      .then((result) => {
        if (life !== this.life) return;
        this.checking.delete(id);
        const current = this.host.find(id);
        if (current?.delivery !== 'sending' || !this.host.holdOwner()) return;
        if (result === 'delivered') {
          this.confirm(current);
          this.host.notice('info', `${current.name}は届いている。続けるときは「続けて」と送る`);
        } else if (shouldSend || (result === 'missing' && current.giveUp === undefined)) {
          this.deliver(current, current.box.attempts(this.conversationId, id) + 1);
        } else if (result === 'missing') current.giveUp?.();
        else current.show('unknown');
      })
      .catch((error: unknown) =>
        this.host.notice('error', `${letter.name}を送り直せない: ${redact(String(error))}`),
      );
  }

  private confirm(letter: Letter): void {
    letter.box.markSent(this.conversationId, letter.id);
    letter.show('sent');
  }
}
