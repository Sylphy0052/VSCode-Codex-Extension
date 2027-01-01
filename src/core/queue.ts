/**
 * 待ち行列。応答中に送った指示を預かり、応答が終わるたびに先頭から1件ずつ送る。
 * 応答の途中へ伝えた指示も、読まれないまま応答が終わったら、ここへ戻す。
 * 書くのは会話を動かしているウィンドウだけで、ほかのウィンドウは読むだけにする。
 */
import { randomUUID } from 'node:crypto';
import type { HoldReason, ItemOf, Mode, Peer, QueueOp, QueueView } from '../shared/model';
import type { Courier, Letter } from './courier';
import { isResuming } from './plan/delivery';
import { wrapLetter } from './peers/words';
import {
  isOpeningEntry,
  isWords,
  parseSaved,
  type Carried,
  type Entry,
  type Saved,
} from './queueRecord';
import { redact } from './redact';
import type { RequestResult } from './requests';
import { COMMAND_LATER, isCommand, markerFor, withMarker } from './speech';
import type { ConversationMeta, ConversationStore } from './store';

type UserItem = ItemOf<'user'>;

/** 別の会話から届いた文。 */
export interface Incoming {
  requestId: string;
  text: string;
  from: Peer;
  expectReply: boolean;
}
/** 待ち行列を通さずに送った発言。 */
export interface Direct {
  id: string;
  /** 待ち行列での番号。決めておくと、途中で落ちてやり直しても2度は入らない。 */
  entryId?: string;
  text: string;
  mode: Mode;
  createdAt: string;
}
export interface QueueHost {
  readonly store: ConversationStore;
  readonly courier: Courier;
  info(): Readonly<ConversationMeta>;
  find(id: string): UserItem | undefined;
  /** 指示を会話に足すか、届き具合を変える。 */
  put(item: UserItem): void;
  /** 次の指示を送ってよいか。応答も、返事待ちも、届いたかの確認も残っていないときだけ。 */
  canSend(): boolean;
  /** 応答の途中へ伝えられない理由。 */
  whyNotTell(): string | undefined;
  /** isResume: 止まった作業の続きか。 */
  transmit(text: string, mode: Mode, isResume: boolean): void;
  /** 応答の途中へ伝える。今は渡せなければfalse。 */
  tell(id: string, text: string): boolean;
  /** 中身が変わった。 */
  onChange(): void;
  /** 今、次の指示を送れない理由。 */
  busyReason(): string | undefined;
}

const NOT_YOURS = '別の会話から届いた文は直せない。要らなければ消す';
const GONE = 'その指示は、もう待ち行列に無い。先に送ったか、消している';
export class SendQueue {
  private saved: Saved = { entries: [], sending: [] };
  /** 伏せる前の文。このウィンドウで預かった物にだけある。 */
  private readonly raw = new Map<string, string>();
  /** この応答で渡して、届いたとまだ分からない物。 */
  private readonly open = new Set<string>();
  /** 利用者が直している指示と、それを直している画面の数。 */
  private readonly editing = new Map<string, number>();
  /** 記録を読めなかったか。上書きすると、残っていた指示を取り戻せなくなる。 */
  private isUnreadable = false;

  constructor(private readonly host: QueueHost) {}

  get view(): QueueView | undefined {
    const { entries, held } = this.saved;
    if (entries.length === 0) return undefined;
    return {
      entries: entries.map(({ id, text, mode, hasSecret, from, isOpening }) => ({
        ...{ id, text, mode },
        ...(from === undefined ? {} : { from }),
        ...(isOpening === true ? { isOpening } : {}),
        ...(hasSecret === true && !this.raw.has(id) ? { isMasked: true } : {}),
      })),
      ...(held === undefined ? {} : { held }),
    };
  }
  get count(): number {
    return this.saved.entries.length;
  }
  /** 利用者が書いた指示の数。別の会話の文は数えない。 */
  get countOfUser(): number {
    return this.saved.entries.filter(({ from }) => from === undefined).length;
  }
  /** 利用者が、残っている指示を直している途中か。前から止めてあれば、止めた理由には出ない。 */
  get isEditing(): boolean {
    return this.count > 0 && (this.saved.held === 'editing' || this.hasEditing);
  }
  private get hasEditing(): boolean {
    return this.saved.entries.some(({ id }) => this.editing.has(id));
  }
  /** 送るのを止めてある、利用者の指示があるか。直している途中の物は、じきに送るので数えない。 */
  get hasHeldOfUser(): boolean {
    const { held } = this.saved;
    return held !== undefined && held !== 'editing' && this.countOfUser > 0;
  }
  /** 続けて送る次の1件が、利用者の発言か。コマンドは、この会話に効かせる物なので数えない。 */
  get hasNextOfUser(): boolean {
    const [next] = this.saved.entries;
    return next !== undefined && this.isMoving && isWords(next);
  }
  /** 止めていない指示が残っているか。応答が終わると、続けて送る。 */
  get isMoving(): boolean {
    return this.count > 0 && this.saved.held === undefined;
  }

  /** 前の会話から引き継いだ始めの文を、まだ届けていないか。 */
  get hasOpening(): boolean {
    return [...this.saved.entries, ...this.saved.sending].some(isOpeningEntry);
  }
  /** 始めの文より先に、ほかの文を送れない理由。送ると、CLIは前の会話の内容を知らないまま動く。 */
  get openingRefusal(): string | undefined {
    if (this.isOpeningUnsure) return OPENING_UNSURE;
    const isStopped = this.saved.held !== undefined;
    return isStopped && this.saved.entries.some(isOpeningEntry) ? OPENING_HELD : undefined;
  }
  private get isOpeningUnsure(): boolean {
    const opening = this.saved.sending.find(isOpeningEntry);
    return opening !== undefined && this.host.find(opening.id)?.delivery === 'unknown';
  }

  /** 末尾に積む。idを渡すと、同じ物を2度は積まない。 */
  add(text: string, mode: Mode, id: string = randomUUID()): void {
    if (this.has(id)) return;
    const { entries } = this.saved;
    const hold = this.hasOnlyLetters ? { held: undefined } : {};
    this.save({ entries: [...entries, this.entryOf(id, text, mode)], ...hold });
  }

  /** 会話を作った時に止めておいた、前の会話から引き継いだ始めの文を送る。raw: 一緒に移した指示の、伏せる前の文。 */
  begin(id: string, raw: ReadonlyMap<string, string>): void {
    for (const { id: each, text } of this.saved.entries) {
      const written = raw.get(each);
      // 渡し直すまでの間に、ここで直していれば、直した後の文を残す
      if (written === undefined || this.raw.has(each) || redact(written) !== text) continue;
      this.raw.set(each, written);
    }
    if (this.saved.entries.some((entry) => entry.id === id)) this.release();
  }

  /** 引き継ぎ先へ移す指示。無ければundefined。移した先で預かるまで、ここからは消さない。 */
  get carried(): Carried | undefined {
    const { entries, held } = this.saved;
    if (entries.length === 0) return undefined;
    const from = this.conversationId;
    return {
      // 別の会話から届いた文は、送り手が、届いた会話の進み具合を見ている
      entries: entries.map((entry) =>
        entry.requestId === undefined ? entry : { arrivedAt: from, ...entry },
      ),
      isHeld: held !== undefined,
    };
  }
  /** 伏せる前の文。記録には書かずに、引き継ぎ先へ渡す。 */
  get written(): ReadonlyMap<string, string> {
    return this.raw;
  }
  /** 引き継ぎ先が預かった。ここには残さない。 */
  empty(): void {
    if (this.count === 0) return;
    this.saveWhole({ entries: [], held: undefined });
    this.raw.clear();
  }

  /** 別の会話から届いた文を末尾に積む。held: 続けて送らずに止める理由。 */
  receive({ requestId, text, from, expectReply }: Incoming, held?: HoldReason): void {
    const id = `q-${requestId}`;
    const { entries, sending } = this.saved;
    if (this.has(id) || [...entries, ...sending].some((e) => e.requestId === requestId)) {
      // 積んだ直後に落ちて、やり直している。先に進んでいれば、その進み具合を書く
      if (this.host.store.queued.mark(this.conversationId, id) === 'sent')
        this.arrive({ requestId });
      this.report();
      return;
    }
    const { mode } = this.host.info();
    const entry: Entry = {
      ...{ id, mode, text, createdAt: new Date().toISOString() },
      ...{ from, requestId, expectReply },
    };
    const hold = held === undefined || this.count > 0 ? {} : { held };
    // 書けなかったのに持っていると、残っていない文を「受け付けた」と知らせる。次に見たときに入れ直す
    this.saveWhole({ entries: [...entries, entry], ...this.freshHold(), ...hold });
  }

  /** 応答の途中へ、作業を止めずに伝える。できなければ理由を返す。 */
  tell(text: string, mode: Mode, id: string = randomUUID()): string | undefined {
    if (this.has(id)) return undefined;
    const reason = this.whyNotTell(text);
    if (reason === undefined) this.give(this.entryOf(id, text, mode));
    return reason;
  }

  /** 送ってよければ、先頭の1件を送る。応答の終わりと、定期的に呼ぶ。 */
  next(): void {
    const { entries } = this.saved;
    // 並べ替えてあっても、引き継いだ内容を先に送る
    const entry = entries.find(isOpeningEntry) ?? entries[0];
    if (entry === undefined || !this.isMoving || this.isOpeningUnsure) return;
    if (!this.host.canSend()) return;
    this.take(entry);
    this.host.courier.deliver(this.letterOf(entry));
  }

  /** 応答が終わっても、次を送らないようにする。 */
  hold(reason: HoldReason): void {
    if (this.count > 0 || this.open.size > 0) this.save({ held: reason });
  }

  /** 利用者が次の発言をした。別の会話から届いた文しか無ければ、止まった理由はもう無い。 */
  goOn(): void {
    const { entries, held } = this.saved;
    if (held !== undefined && entries.length > 0 && this.hasOnlyLetters) {
      this.save({ held: undefined });
    }
  }

  /** 応答が終わった。届いたと分からないままの物を、CLIの記録で確かめる。 */
  settle(): void {
    const ids = [...this.open];
    this.open.clear();
    for (const id of ids) {
      const letter = this.letter(id);
      if (letter !== undefined) this.host.courier.recover(letter);
    }
  }

  /** CLIが、途中へ伝えた物を読んだか、読まないまま取り消した。 */
  onTold(id: string, isRead: boolean): void {
    if (!this.open.has(id)) return;
    if (!isRead) {
      this.putBack(id);
      return;
    }
    this.host.store.queued.markSent(this.conversationId, id);
    this.letter(id)?.show('sent');
  }

  /** 利用者の操作。できなければ理由を返す。 */
  apply(op: QueueOp): string | undefined {
    if (op.op === 'resume') {
      if (this.isOpeningUnsure) return OPENING_UNSURE;
      this.editing.clear();
      this.release();
      return undefined;
    }
    if (op.op === 'cancel' || op.op === 'leave') {
      // 直しかけのまま送り始めない。印は外すので、引き継ぎは止まらない
      const isLeft = op.op === 'leave' && this.editing.has(op.id);
      if (isLeft && this.saved.held === 'editing') this.save({ held: 'reopened' });
      this.endEdit(op.id);
      return undefined;
    }
    const { entries, held } = this.saved;
    const at = entries.findIndex(({ id }) => id === op.id);
    const entry = entries[at];
    if (entry === undefined) {
      if (op.op === 'save') this.endEdit(op.id);
      return GONE;
    }
    // 無くなると、前の会話の内容を知らないまま続く
    if (isOpeningEntry(entry)) return OPENING_FIXED;
    if (entry.from !== undefined && (op.op === 'edit' || op.op === 'save')) return NOT_YOURS;
    const others = entries.filter((other) => other !== entry);
    switch (op.op) {
      case 'edit':
        this.editing.set(entry.id, (this.editing.get(entry.id) ?? 0) + 1);
        if (held === undefined) this.save({ held: 'editing' });
        return undefined;
      case 'save': {
        const next = { ...entry, ...this.masked(entry.id, op.text) };
        this.save({ entries: entries.map((other) => (other === entry ? next : other)) });
        this.endEdit(entry.id);
        return undefined;
      }
      case 'remove':
        this.raw.delete(entry.id);
        this.refuse(entry);
        this.save({ entries: others, ...(others.length === 0 ? { held: undefined } : {}) });
        // ほかの画面で直していた物を消した。待つ相手は、もういない
        if (this.editing.delete(entry.id)) this.settleEdit();
        return undefined;
      case 'up':
      case 'down': {
        const to = Math.max(0, at + (op.op === 'up' ? -1 : 1));
        this.save({ entries: [...others.slice(0, to), entry, ...others.slice(to)] });
        return undefined;
      }
      case 'tell': {
        const reason = this.whyNotTell(wordsOf(entry));
        if (reason === undefined) this.give(entry);
        return reason;
      }
    }
  }

  /** 直に送った発言を、CLIが読まないまま返した。先頭に入れ、会話には出さない。held: 続けて送らずに止める理由。 */
  takeBack(direct: Direct, held?: HoldReason): void {
    const { id, entryId = randomUUID(), text, mode, createdAt } = direct;
    const entry = { ...this.entryOf(entryId, text, mode), createdAt, isBack: true };
    // 途中で落ちても消えないよう、預かってから会話の側を隠す。落ちてやり直したときは、もう預かっている
    if (!this.has(entryId)) {
      this.save({ entries: this.withBack(entry), ...(held === undefined ? {} : { held }) });
    }
    this.host.put({ id, kind: 'user', text: entry.text, delivery: 'queued' });
  }

  /** 記録から読み直す。読めなければ投げる。ほかのウィンドウが直していることがあるので、前に預かった文は使わない。 */
  reload(): void {
    this.open.clear();
    this.raw.clear();
    this.saved = { entries: [], sending: [] };
    this.isUnreadable = true;
    this.saved = parseSaved(this.host.store.readQueue(this.conversationId));
    this.isUnreadable = false;
  }

  /** 会話を開き直した。忘れた頃に作業が始まらないよう、残っている指示は利用者が続けるまで送らない。 */
  recover(): void {
    const { entries, sending, held } = this.saved;
    if (entries.length + sending.length === 0) return;
    // 始めの文を送った直後に落ちていれば、残りだけを止めてある。始めの文が戻っても、続けるまで送らない
    const isOnlyRest = held === 'carried' && sending.some(isOpeningEntry);
    if (held === undefined || held === 'editing' || isOnlyRest) this.save({ held: 'reopened' });
    for (const { id } of sending) {
      const letter = this.letter(id);
      const mark = this.host.store.queued.mark(this.conversationId, id);
      // 渡す前に落ちた
      if (mark === 'none') this.putBack(id);
      // 届いた印を残した後に落ちた
      else if (mark === 'sent') letter?.show('sent');
      else if (letter !== undefined) this.host.courier.recover(letter);
    }
  }

  /** この番号の指示を、CLIへ届ける形にする。渡していないか、届いた物ならundefined。 */
  letter(id: string): Letter | undefined {
    const entry = this.saved.sending.find((other) => other.id === id);
    return entry === undefined ? undefined : this.letterOf(entry);
  }

  private get conversationId(): string {
    return this.host.info().id;
  }

  /** この番号の指示を預かっているか、もう送ったか。 */
  has(id: string): boolean {
    const { entries, sending } = this.saved;
    return (
      [...entries, ...sending].some((entry) => entry.id === id) ||
      this.host.store.queued.mark(this.conversationId, id) !== 'none'
    );
  }

  private whyNotTell(text: string): string | undefined {
    return this.host.whyNotTell() ?? (isCommand(text) ? COMMAND_LATER : undefined);
  }

  private entryOf(id: string, text: string, mode: Mode): Entry {
    return { id, mode, createdAt: new Date().toISOString(), ...this.masked(id, text) };
  }
  private masked(id: string, text: string): Pick<Entry, 'text' | 'hasSecret'> {
    const safe = redact(text);
    this.raw.set(id, text);
    return { text: safe, hasSecret: safe !== text };
  }

  /** 空のときに止めた理由は、新しく預かる物には関わらない。確かめている途中の物は、戻ってくることがある。 */
  private freshHold(): Partial<Saved> {
    return this.count === 0 && !this.isChecking ? { held: undefined } : {};
  }
  /** 利用者の指示が、待っている物にも、確かめている途中の物にも無いか。空のときも含む。 */
  private get hasOnlyLetters(): boolean {
    return !this.isChecking && this.saved.entries.every(({ from }) => from !== undefined);
  }
  private get isChecking(): boolean {
    return this.saved.sending.some(({ id }) => this.host.courier.isWaitingFor(id));
  }

  private save(change: Partial<Saved>): void {
    if (this.isUnreadable) this.host.store.setQueueAside(this.conversationId);
    this.isUnreadable = false;
    this.saved = { ...this.saved, ...change };
    this.host.store.writeQueue(this.conversationId, this.saved);
    this.report();
    this.host.onChange();
  }

  /** 記録へ書けなければ、預かっている物も変えない。呼ぶ側が、後でやり直す。 */
  private saveWhole(change: Partial<Saved>): void {
    const before = this.saved;
    try {
      this.save(change);
    } catch (error) {
      this.saved = before;
      throw error;
    }
  }

  /** 別の会話から届いた文の進み具合を、送り手が読める所に書く。変わった物だけを書く。定期的にも呼ぶ。 */
  report(): void {
    // 引き継ぎ先が預かった後に落ちていれば、ここに残った物は古い。進み具合は、引き継ぎ先が書く
    if (this.host.info().handoff?.step === 'moved') return;
    const { entries, sending, held } = this.saved;
    const { requests } = this.host.store;
    const tell = ({ requestId, arrivedAt = this.conversationId }: Entry, next: RequestResult) => {
      if (requestId === undefined) return;
      const now = requests.state(arrivedAt, requestId);
      const isSame = now.state === next.state && 'reason' in now && now.reason === next.reason;
      if (!isSame) requests.setResult(arrivedAt, requestId, next);
    };
    const stopped = held === undefined ? undefined : '相手の待ち行列が止まっている';
    const reason = stopped ?? this.host.busyReason() ?? '';
    for (const entry of entries) tell(entry, { state: 'queued', reason });
    for (const entry of sending) {
      const isUnknown = this.host.find(entry.id)?.delivery === 'unknown';
      if (isUnknown) tell(entry, { state: 'unknown', reason: UNSURE });
      else tell(entry, { state: 'sending', reason: '' });
    }
  }
  private arrive({ requestId, arrivedAt = this.conversationId }: Partial<Entry>): void {
    if (requestId !== undefined) this.host.store.requests.markSent(arrivedAt, requestId);
  }
  private refuse({ requestId, arrivedAt = this.conversationId }: Entry): void {
    if (requestId === undefined) return;
    const result = { state: 'refused', reason: '相手の利用者が、読ませる前に消した' } as const;
    this.host.store.requests.setResult(arrivedAt, requestId, result);
  }

  private release(): void {
    this.save({ held: undefined });
    this.next();
  }
  private endEdit(id: string): void {
    const rest = (this.editing.get(id) ?? 0) - 1;
    if (rest > 0) this.editing.set(id, rest);
    else this.editing.delete(id);
    this.settleEdit();
  }
  /** 直している画面がもう無ければ、続けて送る。 */
  private settleEdit(): void {
    if (this.saved.held === 'editing' && !this.hasEditing) this.release();
  }

  /** 待ち行列から外し、渡している物に入れる。途中で落ちても消えないよう、1回で書く。 */
  private take(entry: Entry): void {
    const { entries, sending } = this.saved;
    this.open.add(entry.id);
    const isRestHeld = isOpeningEntry(entry) && this.saved.isRestHeld === true;
    this.save({
      entries: entries.filter((other) => other !== entry),
      sending: [...sending, entry],
      ...(isRestHeld ? { held: 'carried' } : {}),
    });
  }

  private give(entry: Entry): void {
    this.save(this.freshHold());
    this.take(entry);
    const { id } = entry;
    this.host.store.queued.claimSending(this.conversationId, id, 1);
    this.letterOf(entry).show('sending');
    if (!this.host.tell(id, this.textOf(entry))) this.putBack(id);
  }

  /** 届いていない物を先頭に戻す。先に戻った物があれば、書いた順に並べる。 */
  private putBack(id: string): void {
    const { sending } = this.saved;
    const entry = sending.find((other) => other.id === id);
    if (entry === undefined) return;
    this.open.delete(id);
    // 次に送るときは、会話の新しい所に出し、届いたかも別に確かめる
    const back: Entry = { ...entry, id: randomUUID(), isBack: true };
    const written = this.raw.get(id);
    if (written !== undefined) this.raw.set(back.id, written);
    this.raw.delete(id);
    this.host.put({ ...shownOf(entry), delivery: 'queued' });
    // 残りだけを止めてあった。始めの文は、止めずにもう一度送る
    const isOnlyRest = isOpeningEntry(entry) && this.saved.held === 'carried';
    this.save({
      entries: this.withBack(back),
      sending: sending.filter((other) => other !== entry),
      ...(isOnlyRest ? { held: undefined } : {}),
    });
  }
  private withBack(back: Entry): Entry[] {
    const { entries } = this.saved;
    const after = entries.findIndex((e) => e.isBack !== true || e.createdAt > back.createdAt);
    const at = after < 0 ? entries.length : after;
    return [...entries.slice(0, at), back, ...entries.slice(at)];
  }

  private textOf(entry: Entry): string {
    return withMarker(this.raw.get(entry.id) ?? wordsOf(entry), entry.id);
  }

  private letterOf(entry: Entry): Letter {
    const { id, text, from } = entry;
    const delivery = this.host.find(id)?.delivery;
    return {
      id,
      box: this.host.store.queued,
      name: '待ち行列から送った指示',
      delivery: delivery === 'lost' || delivery === 'queued' ? undefined : delivery,
      marker: markerFor(wordsOf(entry), id),
      giveUp: () => this.putBack(id),
      takeBack: () => this.putBack(id),
      show: (next) => {
        this.host.put({ ...shownOf(entry), delivery: next });
        if (next !== 'sent') {
          this.report();
          return;
        }
        this.arrive(entry);
        this.open.delete(id);
        this.raw.delete(id);
        this.save({
          sending: this.saved.sending.filter((other) => other.id !== id),
          ...(isOpeningEntry(entry) ? { isRestHeld: undefined } : {}),
        });
      },
      send: () => {
        // 利用者がここで書いた文のほかは、今の権限で動く。別の会話の文では、止まった作業を続けたことにもしない
        const isOwn = from === undefined && !isOpeningEntry(entry);
        const mode = isOwn ? entry.mode : this.host.info().mode;
        this.host.transmit(this.textOf(entry), mode, from === undefined && isResuming(text));
      },
    };
  }
}

const UNSURE = 'CLIに届いたかを確かめられなかった';
const OPENING_UNSURE =
  '前の会話から引き継いだ内容が、届いたか分からない。先に、会話の中の「確かめて送り直す」を押す';
const OPENING_HELD =
  '前の会話から引き継いだ内容を、まだ送っていない。先に、待ち行列の「続けて送る」を押す';
const OPENING_FIXED =
  '前の会話から引き継いだ内容は、消したり直したりできない。続けないなら、この会話を閉じる';
/** CLIへ渡す文。別の会話から届いた文は、利用者の発言と見分けられる囲いに入れる。 */
function wordsOf({ id, text, from, expectReply = false }: Entry): string {
  return from === undefined ? text : wrapLetter(id, { from, text, expectReply });
}
function shownOf({ id, text, from, isOpening }: Entry): UserItem {
  return {
    ...{ id, kind: 'user', text },
    ...(from === undefined ? {} : { from }),
    ...(isOpening === true ? { isOpening } : {}),
  };
}
