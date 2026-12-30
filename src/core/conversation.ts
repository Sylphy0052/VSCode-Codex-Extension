/** 1つの会話。CLIからの出来事を画面の項目に変え、承認を1回だけ届け、全部を残す。 */
import { randomUUID } from 'node:crypto';
import {
  CLI_NAMES,
  type Answer,
  type Choice,
  type EndKind,
  type Item,
  type ItemOf,
  type Mode,
  type QueueOp,
  type QueueView,
  type Status,
} from '../shared/model';
import { imageIds } from '../shared/images';
import { isCommand } from './speech';
import type { AgentEvent, AgentProvider, AgentSession, PlanAnswer, ToolLink } from './agent';
import { Asks } from './asks';
import { Courier, isReply, type Letter } from './courier';
import { previewEdits, type Edit } from './edits';
import { near } from './adapters/raw';
import { Inbox } from './inbox';
import { OWNER_STALE_MS } from './marks';
import { Outbox, type Settled } from './outbox';
import { Dispatch, type LetterItem } from './peers/dispatch';
import type { Speaker } from './peers/tools';
import { wrapQuestion } from './peers/words';
import { isResuming, PlanDelivery } from './plan/delivery';
import { forgottenPlan } from './plan/forgotten';
import { PlanFreeze } from './plan/freeze';
import { SendQueue, type Direct, type Incoming } from './queue';
import { mergeProfile } from './profile';
import { redact, redactAndCut } from './redact';
import { keep } from './redactItems';
import type { RequestBody, Undelivered } from './requests';
import {
  isCutOff,
  isPlanWaiting,
  nextMode,
  type ConversationMeta,
  type ConversationStore,
} from './store';
import type { Base } from './snapshot';
import { Talk } from './talk';
import { askTitle, firstTitle } from './title';
import { runningTool, waitingRequests } from './waiting';

const MAX_OUTPUT = 20_000;
/** 中断を頼んでから、CLIが終わりを知らせるのを待つ時間。過ぎたらCLIごと止める。 */
export const INTERRUPT_MS = 10_000;
/** 何も動いていないCLIを止めるまでの時間。次の発言で開き直す。 */
export const REST_MS = 30 * 60_000;
/** 作業が続いている間に、最後に動いた時刻を書き直す間隔。 */
const SAVE_ACTIVE_MS = 30_000;
const NEWER_PLAN = '新しい版が届いている。最新の版に答える';
const ANSWER_FIRST = '先に、許可か質問に答える';
const NEWER_REQUEST = '計画が届いている。読んでから、計画への指摘として送る';
const NO_PLAN_IMAGES = '計画への指摘に画像は付けられない。画像を外して送る';
const NO_PLAN_COMMAND = '計画への返事を待っている間は、`/`コマンドを動かせない。先に計画へ答える';
const OTHER_OWNER = '別のウィンドウがこの会話を動かしている';
const PLAN_MODE = '計画モードの間は使えない。計画モードの出し方で、計画を出す';
const ALREADY_STOPPING =
  '計画への返事を待つため、もう止めている途中。返事の後に始まる作業は、始まってから中断する';
const FORGOTTEN =
  'AIが承認のツールを使わずに、本文で計画の承認を求めた。本文から計画を作り、答えるまで変更を止めておく';

export type NewConversation = Pick<ConversationMeta, 'cli' | 'cwd' | 'choice'>;

export interface ConversationOptions {
  store: ConversationStore;
  provider: AgentProvider | undefined;
  /** このウィンドウの印。 */
  owner: string;
  onChange(changed: Item[]): void;
  /** 新しい計画が届いた。 */
  onPlan(version: number): void;
  /** ほかのウィンドウから、会話のタブを前に出すよう頼まれた。 */
  onReveal?(): void;
  /** ほかのウィンドウへ頼んだことが、できなかった。 */
  onUndelivered?(failure: Undelivered): void;
  /** 会話の始めの、作業場所の控えを取る。取れなくても投げない。無ければ取らない。 */
  takeBase?(cwd: string, id: string, isLate: boolean): Promise<Base>;
  /** 題を自動で付けるか。 */
  canRename?(): boolean;
  /** AIが使う、会話間のツールを作る。無ければ渡さない。 */
  makeTools?(speaker: Speaker): ToolLink;
}

/** できなかった理由。できたときはundefinedを返す。 */
type Refusal = string | undefined;

const NEW_TITLE = '新しい会話';
const isFromUser = (item: Item): item is ItemOf<'user'> =>
  item.kind === 'user' && item.from === undefined;

export class Conversation {
  private readonly talk: Talk;
  private readonly asks: Asks;
  private session: AgentSession | undefined;
  /** 動いているCLIに渡した、会話間のツール。 */
  private tools: ToolLink | undefined;
  /** 今の応答の権限。応答の途中で選び直した物は、次の発言まで効かない。 */
  private turnMode: Mode | undefined;
  /** 別の会話へ送った文の見届け。 */
  private readonly dispatch: Dispatch;
  /** CLIを起動し直すたびに変える。前のCLIから遅れて届いた出来事を捨てるため。 */
  private run = '';
  /** 作業場所の控えを取っていて、発言をまだCLIへ渡していないか。 */
  private isPreparing = false;
  /** CLIが作業の途中か。計画の返事待ちは、CLIによって途中のことも、終わっていることもある。 */
  private isActive = false;
  /** 今の応答を、CLIが発言を受け取らずに自分から始めたか。 */
  private isUnasked = false;
  /** 今の応答を始めた、画面から直に送った発言。伏せる前の文を持つので、記録には残さない。 */
  private direct: Direct | undefined;
  private state: Status = 'idle';
  /** 別のウィンドウが動かしているか。その間は、記録を読むだけにする。 */
  private isRemoteNow = false;
  private readonly courier: Courier;
  private readonly plans: PlanDelivery;
  /** ふつうの会話で出た計画の返事を待つ間、変更を止めておく物。 */
  private readonly freeze: PlanFreeze;
  /** 今の応答が始まった時刻。 */
  private turnAt = Date.now();
  private readonly sendQueue: SendQueue;
  private readonly inbox: Inbox;
  private readonly outbox: Outbox;
  /** このウィンドウでCLIを動かしたか。 */
  private hasWorked = false;
  private savedAt = 0;
  /** 何かが動いているか、返事を待っていた最後の時刻。 */
  private busyAt = 0;
  /** 持ち主だと最後に確かめた時刻。 */
  private heldAt = Date.now();
  private interruptTimer: NodeJS.Timeout | undefined;

  private constructor(
    private meta: ConversationMeta,
    private readonly options: ConversationOptions,
  ) {
    const { store, provider } = options;
    const info = (): ConversationMeta => this.meta;
    this.talk = new Talk({
      append: (item) => store.appendItem(this.meta.id, item),
      onChange: (changed) => options.onChange(changed),
    });
    this.asks = new Asks(this.talk, (itemId, edits) => this.keepEdits(itemId, edits));
    const findUser = (id: string): ItemOf<'user'> | undefined => {
      const item = this.talk.get(id);
      return item?.kind === 'user' ? item : undefined;
    };
    const transmit = (text: string, mode: Mode, isResume: boolean): void =>
      this.transmit(text, mode, this.plans.resumed(mode, isResume));
    this.dispatch = new Dispatch({
      store,
      letters: () => this.letters,
      put: (item) => this.talk.put(item),
    });
    this.courier = new Courier({
      provider,
      info,
      find: (id) => this.letter(id),
      notice: (level, text) => this.talk.notice(level, text),
      holdOwner: () => this.holdOwner(),
    });
    this.inbox = new Inbox({
      store,
      courier: this.courier,
      info,
      find: findUser,
      put: (item) => this.putUser(item),
      refusal: () => (this.plans.waiting() === undefined ? this.refusal() : NEWER_REQUEST),
      busyReason: () => this.busyReason,
      isQueued: (id) => this.sendQueue.has(id),
      mustQueue: () => this.mustQueue(),
      enqueue: (id, text, mode) => this.sendQueue.add(text, mode, id),
      takeBack: (direct, held) => this.sendQueue.takeBack(direct, held),
      tell: (id, text, mode) => this.sendQueue.tell(text, mode, id),
      receive: (letter) => this.receive(letter),
      ask: (id, question, from) => this.answerPeer(wrapQuestion(id, { from, text: question })),
      editQueue: (op) => this.sendQueue.apply(op),
      choose: (mode, choice) => this.setChosen(mode, choice),
      transmit: (text, mode, isResume) => {
        this.sendQueue.goOn();
        transmit(text, mode, isResume);
      },
      interrupt: () => void this.interrupt(),
      halt: () => void this.halt(),
      reveal: () => options.onReveal?.(),
      redeliver: (itemId, shouldSend) => this.redeliver(itemId, shouldSend),
    });
    this.sendQueue = new SendQueue({
      store,
      courier: this.courier,
      info,
      find: findUser,
      put: (item) => this.putUser(item),
      canSend: () => this.refusal() === undefined && this.busyReason === undefined,
      whyNotTell: () => this.whyNotTell(),
      transmit,
      tell: (id, text) => this.passOn(id, text),
      onChange: () => this.updateMeta({ queued: this.sendQueue.count || undefined }),
      busyReason: () => this.queueReason,
    });
    this.outbox = new Outbox({
      store,
      conversationId: () => this.meta.id,
      onFail: (failure, summary) => {
        const { id, reason } = failure;
        // 先に知らせる。項目が変わると見届けが終わり、知らせる画面が無くなることがある
        options.onUndelivered?.({ ...failure, reason: summary });
        const item = findUser(id);
        if (item !== undefined) this.talk.showOnly({ ...item, delivery: 'lost', reason });
      },
    });
    this.plans = new PlanDelivery({
      store,
      courier: this.courier,
      info,
      plans: () => this.allItems.filter((item) => item.kind === 'plan'),
      put: (item) => this.talk.put(item),
      notice: (level, text) => this.talk.notice(level, text),
      reply: (itemId, answer) => this.replyToPlan(itemId, answer),
      forget: (itemId) => void this.asks.take(itemId),
      endWork: () => this.updateMeta({ planWork: undefined }),
    });
    this.freeze = new PlanFreeze({
      info,
      items: () => this.allItems,
      notice: (level, text) => this.talk.notice(level, text),
      isWorking: () => this.session?.isWorking() === true,
      abort: (message) => this.handle({ type: 'failure', message, fatal: true }),
      holdOwner: () => this.holdOwner(),
      onStopped: () => this.applyPlanDecision(),
    });
  }

  static create(start: NewConversation, options: ConversationOptions): Conversation {
    const createdAt = new Date().toISOString();
    const meta: ConversationMeta = {
      id: randomUUID(),
      cli: start.cli,
      cwd: start.cwd,
      title: NEW_TITLE,
      mode: 'default',
      ...(start.choice === undefined ? {} : { choice: start.choice }),
      createdAt,
      running: false,
      status: 'idle',
      lastActiveAt: createdAt,
      waiting: [],
      closed: false,
    };
    options.store.create(meta);
    const conversation = new Conversation(meta, options);
    options.store.claimOwner(meta.id, options.owner);
    return conversation;
  }

  /** 残してある会話を開く。無ければundefined。 */
  static load(id: string, options: ConversationOptions): Conversation | undefined {
    const meta = options.store.readMeta(id);
    if (meta === undefined) return undefined;
    const conversation = new Conversation(meta, options);
    conversation.talk.load(options.store.readItems(id));
    const lostAt = options.store.abandonedAt(id);
    if (options.store.claimOwner(id, options.owner)) conversation.restore(lostAt);
    else {
      conversation.isRemoteNow = true;
      conversation.readRecord();
    }
    return conversation;
  }

  get info(): Readonly<ConversationMeta> {
    return this.meta;
  }
  get status(): Status {
    return this.state;
  }
  /** 別のウィンドウが動かしているか。 */
  get isRemote(): boolean {
    return this.isRemoteNow;
  }
  get allItems(): Item[] {
    return this.talk.all;
  }
  /** 待ち行列に残っている指示。無ければundefined。 */
  get queue(): QueueView | undefined {
    return this.sendQueue.view;
  }
  /** 見ている画面が無くても、このウィンドウで続けるか。 */
  get isKept(): boolean {
    // 頼んだことは、結果を見届ける
    if (this.outbox.isWaiting) return true;
    return (this.hasWorked || this.courier.isChecking) && !this.isRemoteNow;
  }
  /** 今閉じると失われる作業。無ければundefined。 */
  get unfinished(): string | undefined {
    return this.isActive ? '作業の途中' : this.leftover;
  }
  /** 応答の外で残っている作業。無ければundefined。 */
  private get leftover(): string | undefined {
    const count = this.session === undefined ? 0 : this.session.backgroundCount();
    if (count === undefined) return '裏の作業が残っているかを確かめられない';
    return count === 0 ? undefined : `裏の作業が${count}件残っている`;
  }

  /**
   * 発言を送る。応答中か、許可や質問の返事待ちなら、待ち行列に入れる。
   * 計画への返事を待っている間は、計画への指摘として届ける。
   * 別のウィンドウが動かしている会話では、そのウィンドウに頼む。
   * isResume: 「いま」から止まった作業の続きを頼むか。もう動いていれば断る。ほかの画面では渡さず、文から決める。
   */
  send(text: string, mode: Mode, isResume?: boolean): Refusal {
    const isHere = this.holdOwner();
    const plan = this.plans.waiting();
    if (plan !== undefined && !this.courier.isChecking) {
      if (imageIds(text).length > 0) return NO_PLAN_IMAGES;
      if (isCommand(text)) return NO_PLAN_COMMAND;
      return this.answer(plan.id, { kind: 'plan', approve: false, comment: text });
    }
    // 計画への指摘は、待ち行列に入れると計画へ届かない
    const refusal = this.refusal() ?? (plan === undefined ? undefined : this.busyReason);
    if (refusal !== undefined) return refusal;
    const lacking = this.claim(text);
    if (lacking !== undefined) return lacking;
    if (!isHere) {
      // 依頼はファイルに残るので、認証情報を伏せてから渡す
      const shown = redact(text);
      const how = isResume === undefined ? {} : { isResume };
      // 発言は後から送り直すことがある。その間に選び直した権限を戻さないよう、選んだことは別に伝える
      if (mode !== this.meta.mode) this.choose(mode);
      this.showPosted({ kind: 'send', text: shown, mode, ...how }, text);
      return undefined;
    }
    if (isResume === true && this.busyReason !== undefined) return this.busyReason;
    if (this.mustQueue()) {
      this.sendQueue.add(text, mode);
      return undefined;
    }
    this.sendQueue.goOn();
    const direct = { id: randomUUID(), text, mode, createdAt: new Date().toISOString() };
    this.putUser({ id: direct.id, kind: 'user', text: redact(text) });
    this.setChosen(mode, undefined);
    this.transmit(text, mode, this.plans.resumed(mode, isResume ?? isResuming(text)), direct);
    return undefined;
  }

  /** 応答の途中へ、作業を止めずに伝える。応答が先に終わっていれば、ふつうの発言として送る。 */
  tell(text: string, mode: Mode): Refusal {
    const lacking = this.claim(text);
    if (lacking !== undefined) return lacking;
    if (this.holdOwner()) {
      return this.isActive || this.isWaiting()
        ? this.sendQueue.tell(text, mode)
        : this.send(text, mode);
    }
    this.showPosted({ kind: 'tell', text: redact(text), mode }, text);
    return undefined;
  }

  /** 待ち行列を操作する。別のウィンドウが動かしている会話では、そのウィンドウに頼む。 */
  editQueue(op: QueueOp): Refusal {
    const lacking = op.op === 'save' ? this.claim(op.text) : undefined;
    if (lacking !== undefined) return lacking;
    if (this.holdOwner()) return this.sendQueue.apply(op);
    if (op.op !== 'save') this.outbox.post({ kind: 'queue', op });
    else this.outbox.post({ kind: 'queue', op: { ...op, text: redact(op.text) } }, op.text);
    return undefined;
  }

  /**
   * 権限と、選んでいればモデルと深さを変える。次に送る発言から効く。
   * 待ち行列に残っている指示には、モデルと深さだけが効く。権限は、指示を入れたときの物を使う。
   */
  choose(mode: Mode, choice?: Choice): void {
    if (this.holdOwner()) this.setChosen(mode, choice);
    else this.outbox.post({ kind: 'choose', mode, ...(choice === undefined ? {} : { choice }) });
  }
  private setChosen(mode: Mode, choice: Choice | undefined): void {
    this.updateMeta({ ...this.modesFor(mode), ...(choice === undefined ? {} : { choice }) });
  }
  /** 計画に入るときは、承認の後に戻る権限を覚えておく。 */
  private modesFor(mode: Mode): Pick<ConversationMeta, 'mode' | 'workMode'> {
    return { mode, workMode: mode === 'plan' ? nextMode(this.meta) : mode };
  }

  /** 渡せる文かを確かめ、付いた画像をこの会話の物にする。別のウィンドウに頼むときも、先に移しておく。 */
  private claim(text: string): Refusal {
    const reason = this.options.provider?.whyNotSay?.(text, imageIds(text).length);
    if (reason !== undefined) return reason;
    try {
      return this.options.store.images.claim(this.meta.id, text);
    } catch (error) {
      return `付けた画像を移せなかった: ${redact(String(error))}`;
    }
  }

  /** 応答の途中へ伝える。今は渡せなければfalse。 */
  private passOn(id: string, text: string): boolean {
    try {
      const said = this.options.store.images.spoken(this.meta.id, text);
      return this.session?.tell(id, said.text, said.images) === true;
    } catch (error) {
      this.talk.notice('error', redact(String(error)));
      return false;
    }
  }

  /** 別のウィンドウに頼んだ文を、届くまでこの画面に出す。 */
  private showPosted(body: Extract<RequestBody, { kind: 'send' | 'tell' }>, draft: string): void {
    const id = this.outbox.post(body, draft);
    this.talk.showOnly({ id, kind: 'user', text: body.text, delivery: 'sending' });
  }

  /** 許可・質問・計画に答える。先に決まっていれば、何もせず理由を返す。 */
  answer(itemId: string, answer: Answer): Refusal {
    const item = this.talk.get(itemId);
    if (item === undefined || !('state' in item) || item.kind !== answer.kind) {
      return '答える相手が見つからない';
    }
    if (item.state !== 'waiting') return 'この要求には、もう答えている';
    // 別のウィンドウで動いているときは、画面の版が古いことがある
    if (item.kind === 'plan' && !this.plans.isLatest(item)) return NEWER_PLAN;
    const { store } = this.options;
    const { isFirst } = store.decide(this.meta.id, itemId, {
      answer: keep(answer),
      decidedAt: new Date().toISOString(),
    });
    // 動かしているウィンドウが、記録を見つけて送る
    if (this.holdOwner()) this.applyDecision(itemId);
    return isFirst ? undefined : 'ほかの画面で先に決まっていた。その内容に従う';
  }

  /** ほかのウィンドウが残した決定があれば届け、動かしている印を更新する。定期的に呼ぶ。 */
  poll(): void {
    this.outbox.poll();
    if (this.isRemoteNow) {
      this.pollRemote();
      return;
    }
    if (!this.holdOwner()) return;
    for (const item of this.allItems) {
      if (!('state' in item) || item.state !== 'waiting') continue;
      if (this.options.store.readDecision(this.meta.id, item.id)) this.applyDecision(item.id);
    }
    this.inbox.poll();
    this.sendQueue.next();
    this.sendQueue.report();
    this.dispatch.poll();
    this.restIfIdle();
    this.noteBackground();
  }

  /** 届いたか確かめられなかった物を、利用者の判断で送り直すか、届いた物として扱う。 */
  redeliver(itemId: string, shouldSend: boolean): Refusal {
    if (!this.holdOwner()) {
      this.outbox.post({ kind: 'redeliver', itemId, send: shouldSend });
      return undefined;
    }
    const letter = this.letter(itemId);
    if (letter === undefined) return '送り直す相手が見つからない';
    // 作業の途中へ送ると、CLIが2つの作業を同時に受け取る
    const refusal = shouldSend ? (this.refusal() ?? this.busyReason) : undefined;
    if (refusal === undefined) this.courier.redeliver(letter, shouldSend);
    return refusal;
  }

  /** 動かしているウィンドウに、この会話のタブを前に出すよう頼む。 */
  reveal(): void {
    if (this.holdOwner()) this.options.onReveal?.();
    else this.outbox.post({ kind: 'reveal' });
  }

  interrupt(): void {
    if (!this.holdOwner()) {
      this.outbox.post({ kind: 'interrupt' });
      return;
    }
    if (this.isPreparing) {
      this.dropSession();
      this.onEnd(true);
      return;
    }
    if (this.session === undefined || !this.isActive) return;
    if (this.freeze.isStopping) {
      this.talk.notice('info', ALREADY_STOPPING);
      return;
    }
    // 終わりがこの場で届くことがある。後からタイマーを張ると、次の作業を止めてしまう
    this.limitStop();
    this.session.interrupt();
  }
  /**
   * 会話を閉じずに、CLIと裏の作業を止める。承認待ちの計画は残り、後から答えられる。
   * 別のウィンドウが動かしていれば頼む。onHalted: 止まったら呼ぶ。reason: 止められなかった理由。
   */
  halt(onHalted?: Settled): void {
    if (!this.holdOwner()) {
      this.outbox.post({ kind: 'halt' }, undefined, onHalted);
      return;
    }
    this.stopAll();
    this.noteBackground();
    onHalted?.(undefined);
  }
  private stopAll(): void {
    this.freeze.end();
    this.dropSession();
    this.onEnd(true);
    // 許可と質問は、応答が終わった後に下位のエージェントから届くこともある
    this.asks.expire();
    if (this.state === 'waiting') this.settle();
  }
  /** 裏の作業が残っているかを、ほかのウィンドウにも見えるように残す。 */
  private noteBackground(): void {
    const count = this.session === undefined ? 0 : this.session.backgroundCount();
    const background = count === undefined ? 'unsure' : count > 0 ? 'some' : undefined;
    if (background !== this.meta.background) this.updateMeta({ background });
  }
  /** 応答が時間内に終わらなければ、CLIごと止める。 */
  private limitStop(): void {
    clearTimeout(this.interruptTimer);
    this.interruptTimer = setTimeout(() => {
      if (!this.holdOwner()) return;
      this.dropSession();
      this.onEnd(true);
    }, INTERRUPT_MS);
    this.interruptTimer.unref();
  }

  /** 利用者が閉じた。途中の作業を止め、閉じたと残す。承認待ちの計画は、開き直せば答えられる。 */
  close(): Refusal {
    if (!this.holdOwner()) return OTHER_OWNER;
    this.stopAll();
    this.updateMeta({ background: undefined, closed: true, isSpeakAllowed: undefined });
    this.dispose();
    return undefined;
  }

  /** CLIを止めて手放す。残した記録から、また開ける。 */
  dispose(): void {
    this.courier.stopChecking();
    clearTimeout(this.interruptTimer);
    this.freeze.end();
    this.dropSession();
    if (!this.isRemoteNow) {
      const { store, owner } = this.options;
      // 固まっている間に引き取られていたら、線は新しい持ち主の物なので触らない
      if (store.touchOwner(this.meta.id, owner)) this.cutFlow(new Date().toISOString());
      store.releaseOwner(this.meta.id, this.options.owner);
    }
  }

  /** 動かすウィンドウが無くなった時刻で、続いている時間の線を閉じる。線の記録が壊れていても、会話は使えるようにする。 */
  private cutFlow(at: string): void {
    if (isPlanWaiting(this.meta)) return;
    try {
      this.options.store.flow.cut(this.meta.id, at);
    } catch {
      // 壊れていることは、「全体」が読めない会話の数として出す
    }
  }

  /** 動かしているのがこのウィンドウか。ほかが引き取っていれば手放す。CLIへ送る前に必ず確かめる。 */
  private holdOwner(): boolean {
    if (this.isRemoteNow) return false;
    if (this.options.store.touchOwner(this.meta.id, this.options.owner)) {
      this.heldAt = Date.now();
      return true;
    }
    // 長く止まっている間に引き取られた。記録は新しい持ち主の物なので、ここからは書かない
    this.isRemoteNow = true;
    this.courier.abandon();
    this.isActive = false;
    clearTimeout(this.interruptTimer);
    this.freeze.end();
    this.dropSession();
    this.readRecord();
    this.options.onChange([]);
    return false;
  }

  /** CLIへ1回だけ届ける物。計画への返事、待ち行列の指示、ほかのウィンドウからの発言のどれか。 */
  private letter(id: string): Letter | undefined {
    return this.plans.letter(id) ?? this.sendQueue.letter(id) ?? this.inbox.letter(id);
  }

  /** 発言を受け付けられない理由。計画への返事待ちは、呼ぶ側が先に見る。 */
  private refusal(): Refusal {
    return this.options.provider === undefined
      ? `${CLI_NAMES[this.meta.cli]}は、まだつながっていない`
      : undefined;
  }

  /** 今すぐは発言を送れない理由。待てば送れる。 */
  private get busyReason(): Refusal {
    if (this.courier.isChecking) return '前に送った物が届いたかを確かめている。少し待ってから送る';
    if (this.isWaiting()) return ANSWER_FIRST;
    if (this.isActive) return '作業中。終わるか、中断してから送る';
    return undefined;
  }
  private mustQueue(): boolean {
    return this.busyReason !== undefined || this.sendQueue.isMoving;
  }
  /** 待ち行列の指示を送れない理由。別の会話のAIと利用者が読む。 */
  private get queueReason(): Refusal {
    if (this.isWaiting()) return '相手の会話が、利用者の返事を待っている';
    return this.isActive ? '相手の会話が作業中' : undefined;
  }
  private get letters(): LetterItem[] {
    return this.allItems.filter((item) => item.kind === 'letter');
  }

  /** 別の会話から届いた文を、待ち行列に入れる。前の作業が途中で止まっていれば、利用者が続けるまで送らない。 */
  private receive(letter: Incoming): Refusal {
    const refusal = this.refusal();
    if (refusal !== undefined) return refusal;
    const how = this.isActive ? undefined : this.meta.ended?.how;
    const held = how === 'done' ? undefined : how === 'lost' ? 'reopened' : how;
    this.sendQueue.receive(letter, held);
    return undefined;
  }

  /** 別の会話からの質問に、会話の流れに残さずに答える。 */
  private async answerPeer(question: string): Promise<string> {
    const { cwd, sessionRef: ref } = this.meta;
    if (this.session?.ask !== undefined) return this.session.ask(question);
    const ask = this.options.provider?.ask;
    if (ask === undefined || ref === undefined) throw new Error('この会話には質問できない');
    return ask({ cwd, ref, question });
  }

  /** 会話間のツールから見た、この会話。 */
  private get speaker(): Speaker {
    return {
      info: () => this.meta,
      isCurrent: () => this.holdOwner(),
      isPlanning: () =>
        this.turnMode === 'plan' ||
        this.meta.profile?.permission === 'plan' ||
        this.plans.waiting() !== undefined,
      letters: () => this.letters,
      putLetter: (item) => this.talk.put(item),
      choose: (choice, note) => {
        this.setChosen(this.meta.mode, choice);
        this.talk.notice('info', note);
      },
      requestPlan: (markdown) => this.requestPlan(markdown),
    };
  }

  /** AIが、ふつうの会話で計画の承認を求めた。答えが決まるまで、この会話の変更を止める。 */
  private requestPlan(markdown: string): Refusal {
    const { session } = this;
    if (this.turnMode === 'plan') return PLAN_MODE;
    if (session === undefined || !this.holdOwner()) return OTHER_OWNER;
    // 承認のツールそのものも、動いている物に数えられている
    const running = this.allItems.filter((i) => 'status' in i && i.status === 'running').length;
    const wasWorking = running > 1 || (session.backgroundCount() ?? Infinity) > 1;
    session.freeze();
    this.freeze.begin({ since: Date.now(), isForgotten: false, wasWorking });
    // 待っていた許可と質問は、CLIの側で断った
    this.asks.expire();
    this.onPlan({ type: 'plan', requestId: randomUUID(), markdown });
    if (this.isActive) this.limitStop();
    else void this.freeze.check();
    return undefined;
  }

  /** 承認のツールを呼び忘れて、本文で承認を求めていれば、その本文を計画にする。 */
  private catchForgotten(): void {
    const { session } = this;
    if (session === undefined || this.turnMode === 'plan' || this.isWaiting()) return;
    const markdown = forgottenPlan(this.allItems);
    if (markdown === undefined) return;
    session.freeze();
    this.freeze.begin({ since: this.turnAt, isForgotten: true, wasWorking: true });
    this.talk.notice('info', FORGOTTEN);
    this.onPlan({ type: 'plan', requestId: randomUUID(), markdown });
    void this.freeze.check();
  }

  /** 作業が止まるのを待つ間に決まっていた、計画への返事を送る。 */
  private applyPlanDecision(): void {
    const plan = this.plans.waiting();
    if (plan === undefined) return;
    if (this.options.store.readDecision(this.meta.id, plan.id)) this.applyDecision(plan.id);
  }

  private whyNotTell(): Refusal {
    if (this.isWaiting()) return ANSWER_FIRST;
    return this.isActive ? undefined : '作業中ではないので、途中へは伝えられない';
  }

  /** 応答も返事待ちも裏の作業も無いまま時間がたったら、CLIだけを止める。 */
  private restIfIdle(): void {
    if (this.session === undefined) return;
    const now = Date.now();
    const isBusy =
      this.isActive || this.isWaiting() || this.sendQueue.count > 0 || this.inbox.isAnswering;
    if (isBusy || this.session.backgroundCount() !== 0) this.busyAt = now;
    const last = Math.max(this.busyAt, Date.parse(this.meta.lastActiveAt));
    if (now - last >= REST_MS) this.dropSession();
  }

  /** lostAt: 前に動かしていたウィンドウが落ちた時刻。引き取ると印が替わるので、その前に見ておく。 */
  private restore(lostAt: string | undefined): void {
    this.cutFlow(lostAt ?? this.meta.lastActiveAt);
    const wasCutOff = isCutOff(this.meta);
    const wasFailed = this.meta.status === 'failed';
    this.asks.expire();
    this.plans.repair();
    this.talk.finish('failed');
    this.talk.stopAgents();
    if (wasCutOff && !wasFailed) {
      this.talk.notice('info', '前回は作業の途中で閉じた。続けるときは「続けて」と送る');
    }
    this.settle();
    if (wasCutOff) this.plans.finish('stopped');
    // 落ちた時刻で残す。引き取る前に知らせた物と、同じ1件とみなすため
    if (wasCutOff && lostAt !== undefined && this.meta.ended === undefined) {
      this.meta = { ...this.meta, ended: { at: this.meta.lastActiveAt, how: 'lost' } };
      this.updateMeta({});
    }
    // 止まったままなのに、開いただけで済んだ物に見せない
    if (wasCutOff && this.state === 'idle') this.setStatus('failed');
    this.plans.recover();
    this.reloadQueue();
    this.sendQueue.recover();
    this.inbox.recover();
  }

  private reloadQueue(): void {
    try {
      this.sendQueue.reload();
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      // 記録は動かしているウィンドウの物なので、読むだけの画面からは書かない
      const text = `待ち行列を読めないので、残っていた指示は送らない。記録は残してある: ${reason}`;
      const item = { id: 'queue-unreadable', kind: 'notice', level: 'error', text } as const;
      if (!this.isRemoteNow) this.talk.put(item);
      else if (this.talk.get(item.id) === undefined) this.talk.showOnly(item);
    }
  }

  /** 記録した決定を画面へ映し、CLIへ届ける。 */
  private applyDecision(itemId: string): void {
    const item = this.talk.get(itemId);
    const decision = this.options.store.readDecision(this.meta.id, itemId);
    if (item === undefined || decision === undefined) return;
    this.touch();
    if (item.kind === 'plan') {
      // 止めている途中に送ると、前の作業と混ざる。止まったら送る
      if (!this.freeze.isStopping && !(this.freeze.isOn && this.isActive)) this.plans.apply(item);
      return;
    }
    const { answer } = decision;
    const requestId = this.asks.take(itemId);
    const isSent =
      answer.kind !== 'plan' &&
      requestId !== undefined &&
      this.options.store.decisions.claimSending(this.meta.id, itemId, 1) &&
      this.session?.answer(requestId, this.asks.toOriginal(itemId, answer)) === true;
    if (item.kind === 'permission' && answer.kind === 'permission') {
      const state = !isSent ? 'expired' : answer.allow ? 'allowed' : 'denied';
      const isForAll = answer.isForAll === true && item.isSpeaking === true;
      if (state === 'allowed' && isForAll) this.updateMeta({ isSpeakAllowed: true });
      this.talk.put({ ...item, state });
    }
    if (item.kind === 'question' && answer.kind === 'question') {
      const state = isSent ? 'answered' : 'expired';
      this.talk.put({ ...item, state, answers: answer.answers });
    }
    if (isSent) this.options.store.decisions.markSent(this.meta.id, itemId);
    this.settle();
  }

  private replyToPlan(itemId: string, answer: Omit<PlanAnswer, 'mode' | 'choice'>): void {
    const requestId = this.asks.take(itemId);
    const mode = answer.approve ? nextMode(this.meta) : 'plan';
    const item = this.talk.get(itemId);
    const planWork = answer.approve && item?.kind === 'plan' ? item.version : undefined;
    this.updateMeta({ mode, planWork, ended: undefined });
    const full = { ...answer, mode, choice: this.meta.choice };
    if (requestId !== undefined && this.session?.answer(requestId, full) === true) {
      this.turnMode = mode;
      this.isActive = true;
      this.settle();
    } else this.transmit(answer.text, mode, planWork);
  }

  /**
   * modeは、この発言だけの物。待ち行列の指示を送っても、その後に選んだ権限は変えない。
   * planWork: 承認した計画の作業を始めるか続けるなら、その版。
   */
  private transmit(text: string, mode: Mode, planWork: number | undefined, direct?: Direct): void {
    this.direct = direct;
    this.turnMode = mode;
    this.freeze.end();
    this.startTurn();
    this.isActive = true;
    this.isUnasked = false;
    this.touch();
    this.updateMeta({
      ...{ planWork, ended: undefined, copiedAt: undefined },
    });
    this.settle();
    this.afterBase(() => {
      try {
        const said = this.options.store.images.spoken(this.meta.id, text);
        this.startSession(mode).send(said.text, mode, this.meta.choice, said.images);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.handle({ type: 'failure', message, fatal: true });
      }
    });
  }

  private startTurn(): void {
    this.talk.startTurn();
    this.freeze.startTurn();
    this.turnAt = Date.now();
  }

  /** 最初の発言の前に、作業場所の控えを取る。CLIがファイルを変え始めると、もう取れない。 */
  private afterBase(send: () => void): void {
    const { takeBase } = this.options;
    if (this.meta.base !== undefined || takeBase === undefined) {
      send();
      return;
    }
    const run = randomUUID();
    this.run = run;
    this.isPreparing = true;
    const { cwd, id, sessionRef } = this.meta;
    void takeBase(cwd, id, sessionRef !== undefined).then((base) => {
      // 待つ間に、中断したか閉じた
      if (this.run !== run || !this.holdOwner()) return;
      this.isPreparing = false;
      this.updateMeta({ base });
      send();
    });
  }

  /** 許可の前に、変更前と後を残す。許可した後では、変更前がもう読めない。 */
  private keepEdits(itemId: string, edits: readonly Edit[]): ItemOf<'permission'>['files'] {
    const { cwd, id } = this.meta;
    const files = previewEdits(edits, cwd);
    let failure: string | undefined;
    try {
      this.options.store.edits.write(id, itemId, files);
    } catch (error) {
      failure = `残せなかった: ${error instanceof Error ? error.message : String(error)}`;
    }
    return files.map(({ path, problem = failure }) => ({
      name: redact(near(path, cwd)),
      ...(problem === undefined ? {} : { problem }),
    }));
  }

  private startSession(mode: Mode): AgentSession {
    if (this.session !== undefined) return this.session;
    const { provider } = this.options;
    if (provider === undefined) throw new Error(`${CLI_NAMES[this.meta.cli]}は使えない`);
    const run = randomUUID();
    this.run = run;
    this.talk.startRun(run);
    this.hasWorked = true;
    this.updateMeta({ profile: undefined });
    const isCurrent = (): boolean => this.run === run;
    this.tools = this.options.makeTools?.(this.speaker);
    this.session = provider.start({
      ...(this.tools === undefined ? {} : { tools: this.tools }),
      cwd: this.meta.cwd,
      mode,
      ...(this.meta.sessionRef === undefined ? {} : { resume: this.meta.sessionRef }),
      onSession: (ref) => {
        if (!isCurrent() || ref === this.meta.sessionRef || !this.holdOwner()) return;
        this.updateMeta({ sessionRef: ref });
      },
      emit: (event) => {
        if (isCurrent()) this.handle(event);
      },
    });
    return this.session;
  }

  /** 読まれなかった、画面から直に送った発言を待ち行列に戻す。 */
  private takeBackDirect(): void {
    if (this.direct !== undefined) this.sendQueue.takeBack(this.direct);
    this.direct = undefined;
  }

  private dropSession(): void {
    const isUnread = this.isPreparing || this.session?.hasUnread?.() === true;
    if (isUnread && this.holdOwner()) this.takeBackDirect();
    this.isPreparing = false;
    if (this.session !== undefined && this.holdOwner()) this.talk.stopAgents();
    this.run = '';
    this.session?.stop();
    this.session = undefined;
    this.tools?.close();
    this.tools = undefined;
    this.asks.clear();
    this.talk.dropPartial();
    this.courier.lose();
  }

  private handle(event: AgentEvent): void {
    // これより長く確かめていないと、ほかのウィンドウが引き取っていることがある
    if (Date.now() - this.heldAt > OWNER_STALE_MS && !this.holdOwner()) return;
    this.touch();
    if (isReply(event) && this.session?.hasUnread?.() !== true) this.courier.onReply();
    switch (event.type) {
      case 'begin':
        this.onBegin();
        break;
      case 'told':
        this.sendQueue.onTold(event.id, event.isRead);
        break;
      case 'unread':
        if (!this.courier.onUnread()) this.takeBackDirect();
        break;
      case 'text':
        this.talk.addText(event);
        break;
      case 'tool': {
        this.talk.addTool(event);
        const runningTool = this.runningTool();
        if (runningTool !== this.meta.runningTool) this.updateMeta({ runningTool });
        if (this.freeze.isLeak(event)) {
          const message = `計画への返事を待つ間に動いた操作があるので、CLIを止めた: ${event.title}`;
          this.handle({ type: 'failure', message, fatal: true });
        }
        break;
      }
      case 'agent':
        this.talk.addAgent(event);
        this.updateMeta({ runningTool: this.runningTool() });
        break;
      case 'context': {
        const { used, compactAt, max } = event;
        const limits = {
          ...(compactAt === undefined ? {} : { compactAt }),
          ...(max === undefined ? {} : { max }),
        };
        this.updateMeta({ context: { used, ...limits } });
        break;
      }
      case 'permission':
        this.asks.addPermission(event);
        this.settle();
        break;
      case 'question':
        this.asks.addQuestion(event);
        this.settle();
        break;
      case 'plan':
        this.onPlan(event);
        break;
      case 'profile':
        this.updateMeta({ profile: mergeProfile(this.meta.profile, event) });
        break;
      case 'withdrawn':
        this.asks.expire(event.requestId);
        this.settle();
        break;
      case 'end':
        this.onEnd(event.interrupted);
        break;
      case 'failure':
        this.onFailure(event);
        break;
    }
  }

  private onPlan(event: Extract<AgentEvent, { type: 'plan' }>): void {
    const item = this.plans.receive(event);
    // 作業の途中で計画を作り直した。前の版の作業が終わったかは、もう分からない
    this.updateMeta({ planWork: undefined });
    this.asks.add(event.requestId, item);
    this.settle();
    this.options.onPlan(item.version);
    this.startRename();
  }

  private onEnd(isInterrupted: boolean): void {
    // 中断の後に、CLIの終わりと時間切れの両方が届くことがある
    if (!this.isActive) return;
    this.isActive = false;
    clearTimeout(this.interruptTimer);
    this.asks.expire();
    this.talk.finish(isInterrupted ? 'failed' : 'done');
    // 計画への返事を待つために止めた物は、利用者の中断とは分ける
    const isCut = isInterrupted && !this.freeze.isOn;
    if (isCut) {
      const { leftover } = this;
      const rest = leftover === undefined ? '' : `。${leftover}。止めるには、会話を閉じる`;
      this.talk.notice('info', `中断した${rest}`);
      this.sendQueue.hold('interrupted');
    }
    this.sendQueue.settle();
    // 自分から始めた応答は、承認した作業の続きとは限らない
    if (!this.isUnasked) this.plans.finish(isInterrupted ? 'stopped' : 'done');
    const hadSession = this.session !== undefined;
    if (this.freeze.isStopping) void this.freeze.check();
    else if (!isInterrupted) this.catchForgotten();
    // 見張りが無くてCLIごと止めたら、失敗の記録を残す
    const isLost = hadSession && this.session === undefined;
    // 次の指示を続けて送るなら、まだ終わりとして知らせない
    if (!this.sendQueue.isMoving && !isLost) this.markEnd(isCut ? 'interrupted' : 'done');
    this.settle();
    if (!isCut) this.startRename();
    this.sendQueue.next();
  }

  /** 発言を送った後の始まりなら、もう作業中にしてある。 */
  private onBegin(): void {
    if (this.isActive) return;
    this.startTurn();
    this.isActive = true;
    this.isUnasked = true;
    this.updateMeta({ ended: undefined });
    this.settle();
  }

  private onFailure(event: Extract<AgentEvent, { type: 'failure' }>): void {
    clearTimeout(this.interruptTimer);
    this.isActive = false;
    this.talk.notice('error', redactAndCut(event.message, MAX_OUTPUT));
    if (event.fatal) this.dropSession();
    this.asks.expire();
    this.talk.finish('failed');
    this.courier.lose();
    this.sendQueue.hold('failed');
    this.sendQueue.settle();
    this.plans.finish('stopped');
    this.markEnd('failed');
    this.setStatus(this.plans.waiting() === undefined ? 'failed' : 'waiting');
    if (this.freeze.isOn) void this.freeze.check();
  }

  /** 記録には、この後の状態と一緒に書く。先に書くと、終わったのに作業中の記録が残る。 */
  private markEnd(how: EndKind): void {
    this.meta = { ...this.meta, ended: { at: new Date().toISOString(), how } };
  }

  private startRename(): void {
    this.rename().catch((error: unknown) => {
      const reason = error instanceof Error ? error.message : String(error);
      // 記録に書けないので、画面にだけ出す
      const text = `会話の題を替えられなかった: ${reason}`;
      this.talk.showOnly({ id: randomUUID(), kind: 'notice', level: 'error', text });
    });
  }

  /** 最初の応答の後に1回だけ、短い題に替える。失敗したら、依頼の1行目のままにする。 */
  private async rename(): Promise<void> {
    const { session } = this;
    const request = this.allItems.find(isFromUser)?.text;
    const canRename = this.meta.isFirstTitle === true && this.options.canRename?.() !== false;
    if (!canRename || request === undefined || session?.title === undefined) return;
    this.updateMeta({ isFirstTitle: undefined });
    const title = await askTitle((source) => session.title?.(source), request);
    if (title !== undefined && this.holdOwner()) this.updateMeta({ title });
  }

  private pollRemote(): void {
    const { store, owner } = this.options;
    const seen = (): string => JSON.stringify([this.meta, this.queue]);
    const before = seen();
    this.readRecord();
    const changed = store
      .readItems(this.meta.id)
      .filter((item) => JSON.stringify(item) !== JSON.stringify(this.talk.get(item.id)));
    this.talk.load(changed);
    const lostAt = store.abandonedAt(this.meta.id);
    if (store.claimOwner(this.meta.id, owner)) {
      this.isRemoteNow = false;
      this.state = 'idle';
      this.restore(lostAt);
      this.options.onChange(this.allItems);
    } else if (changed.length > 0 || seen() !== before) {
      this.options.onChange(changed);
    }
  }

  /** 動かしているウィンドウが残した状態に合わせる。 */
  private readRecord(): void {
    this.meta = this.options.store.readMeta(this.meta.id) ?? this.meta;
    this.state = this.meta.status;
    this.reloadQueue();
  }

  private settle(): void {
    this.setStatus(this.isWaiting() ? 'waiting' : this.isActive ? 'running' : 'idle');
  }
  private isWaiting(): boolean {
    return this.talk.isWaiting;
  }

  /** 利用者の発言を足す。初めの発言は、会話の題にもなる。別の会話から届いた文は、題にしない。 */
  private putUser(item: ItemOf<'user'>): void {
    const others = this.allItems.filter(({ id }) => id !== item.id);
    const isFirst =
      others.length === 0 || (this.meta.title === NEW_TITLE && !others.some(isFromUser));
    if (isFromUser(item) && isFirst) {
      this.updateMeta({ title: firstTitle(item.text), isFirstTitle: true });
    }
    this.talk.put(item);
  }

  private setStatus(status: Status): void {
    this.state = status;
    const how = this.isActive ? undefined : this.meta.ended?.how;
    const mark = { at: new Date().toISOString(), state: status, how };
    this.options.store.flow.turn(this.meta.id, this.meta.status, mark);
    this.updateMeta({
      running: this.isActive,
      status,
      waiting: waitingRequests(this.allItems, this.meta.waiting),
      runningTool: this.runningTool(),
    });
  }

  private runningTool(): string | undefined {
    return this.isActive ? runningTool(this.allItems) : undefined;
  }

  /** 利用者かCLIが動いた。記録へは、ほかの変化と一緒か、間をあけて書く。 */
  private touch(): void {
    this.meta = { ...this.meta, lastActiveAt: new Date().toISOString(), closed: false };
    if (Date.now() - this.savedAt >= SAVE_ACTIVE_MS) this.updateMeta({});
  }

  private updateMeta(change: Partial<ConversationMeta>): void {
    this.meta = { ...this.meta, ...change };
    this.savedAt = Date.now();
    this.options.store.writeMeta(this.meta);
    this.options.onChange([]);
  }
}
