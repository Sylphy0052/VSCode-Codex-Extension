/** 1つの会話。CLIからの出来事を画面の項目に変え、承認を1回だけ届け、全部を残す。 */
import { randomUUID } from 'node:crypto';
import type {
  Answer,
  Choice,
  Item,
  ItemOf,
  Mode,
  QueueOp,
  QueueView,
  Status,
} from '../shared/model';
import { imageIds } from '../shared/images';
import { COMPACTED, isCommand } from './speech';
import type { AgentEvent, AgentSession, PlanAnswer } from './agent';
import { AskDelivery } from './askDelivery';
import { Asks } from './asks';
import { Courier, isReply, type Letter } from './courier';
import { Inbox } from './inbox';
import { Naming } from './naming';
import type { ConversationOptions, NewConversation } from './options';
import { Outbox, type Settled } from './outbox';
import { OTHER_OWNER, Owner } from './owner';
import { AutoHandoff } from './handoff/auto';
import { Handoff } from './handoff/handoff';
import { lastWordOf } from './lineage/word';
import { Dispatch, type LetterItem } from './peers/dispatch';
import type { Speaker } from './peers/tools';
import { wrapQuestion } from './peers/words';
import { isResuming, PlanDelivery } from './plan/delivery';
import { PlanFreeze } from './plan/freeze';
import { PlanRequest } from './plan/request';
import { SendQueue, type Direct, type Incoming } from './queue';
import { mergeProfile } from './profile';
import { ConversationRecord, newMeta } from './record';
import { redact, redactAndCut } from './redact';
import { keep } from './redactItems';
import * as refusals from './refusals';
import type { Refusal } from './refusals';
import type { RequestBody } from './requests';
import { Runner } from './runner';
import { isCutOff, nextMode, type ConversationMeta } from './store';
import { Talk } from './talk';
import { Turn } from './turn';
import { WorkNotes } from './workNotes';
import { WorkUsage } from './workUsage';

export type { ConversationOptions, NewConversation } from './options';
export { REST_MS } from './runner';
export { INTERRUPT_MS } from './turn';

const MAX_OUTPUT = 20_000;

export class Conversation {
  private readonly talk: Talk;
  private readonly asks: Asks;
  private readonly askDelivery: AskDelivery;
  /** 見出しと、今の状態。 */
  private readonly record: ConversationRecord;
  private readonly owner: Owner;
  private readonly runner: Runner;
  private readonly turn: Turn;
  private readonly naming: Naming;
  /** 別の会話へ送った文の見届け。 */
  private readonly dispatch: Dispatch;
  private readonly courier: Courier;
  private readonly plans: PlanDelivery;
  /** ふつうの会話で出た計画の返事を待つ間、変更を止めておく物。 */
  private readonly freeze: PlanFreeze;
  private readonly planRequest: PlanRequest;
  private readonly sendQueue: SendQueue;
  private readonly inbox: Inbox;
  private readonly outbox: Outbox;
  /** 日報の記録。 */
  private readonly notes: WorkNotes;
  /** 今の作業に使った量が分かったか。 */
  private readonly usage = new WorkUsage(() =>
    this.onSpent({ type: 'spent', models: [{ model: '', isUnknown: true }] }),
  );
  readonly handoff: Handoff;
  private readonly autoHandoff: AutoHandoff;

  private constructor(
    meta: ConversationMeta,
    private readonly options: ConversationOptions,
  ) {
    const { store, provider } = options;
    const info = (): Readonly<ConversationMeta> => this.info;
    const session = (): AgentSession | undefined => this.runner.session;
    const holdOwner = (): boolean => this.owner.hold();
    const onChange = (changed: Item[]): void => options.onChange(changed);
    this.record = new ConversationRecord(meta, {
      store,
      items: () => this.allItems,
      isActive: () => this.turn.isActive,
      onChange: () => {
        onChange([]);
        this.notes.flush();
      },
    });
    const { record } = this;
    this.talk = new Talk({
      append: (item) => store.appendItem(this.info.id, item),
      onChange,
    });
    const { talk } = this;
    this.notes = new WorkNotes({ talk, info, write: (line) => options.log?.(line) });
    this.asks = new Asks(talk, (itemId, edits) => this.askDelivery.keepEdits(itemId, edits));
    const { asks } = this;
    this.askDelivery = new AskDelivery({ store, record, talk, asks, session });
    this.naming = new Naming({
      ...{ record, talk, session, holdOwner },
      canRename: () => options.canRename?.() !== false,
    });
    this.owner = new Owner({
      ...{ store, record, talk, onChange },
      owner: options.owner,
      queue: () => this.queue,
      reloadQueue: () => this.reloadQueue(),
      onLost: () => this.letGo(),
      onTaken: (lostAt) => this.restore(lostAt),
    });
    this.runner = new Runner({
      ...{ provider, store, record, talk, holdOwner },
      isAuto: () => options.isAuto?.() === true,
      allowedPublishing: () => options.allowedPublishing?.() ?? [],
      isAutoHandoff: () => options.isAutoHandoff?.() === true,
      takeBase: options.takeBase,
      closing: options.closing,
      makeTools: () => options.makeTools?.(this.speaker),
      makeServers: (place) => options.makeServers?.(place),
      handle: (event) => this.handle(event),
      onUnread: () => this.turn.takeBackDirect(),
      onStopping: (isUnread) => this.usage.close(isUnread),
      onDropped: () => {
        asks.clear();
        talk.dropPartial();
        this.courier.lose();
      },
    });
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
      holdOwner,
    });
    this.turn = new Turn({
      talk,
      courier: this.courier,
      takeBack: (direct) => this.sendQueue.takeBack(direct),
      onTimeout: () => {
        if (!this.owner.hold()) return;
        this.runner.drop();
        this.onEnd(true);
      },
    });
    this.inbox = new Inbox({
      store,
      courier: this.courier,
      info,
      find: findUser,
      put: (item) => this.putUser(item),
      refusal: () =>
        this.plans.waiting() === undefined ? this.sendRefusal : refusals.NEWER_REQUEST,
      busyReason: () => this.turn.busyReason,
      isQueued: (id) => this.sendQueue.has(id),
      mustQueue: () => this.mustQueue(),
      enqueue: (id, text, mode) => this.sendQueue.add(text, mode, id),
      takeBack: (direct, held) => this.sendQueue.takeBack(direct, held),
      tell: (id, text, mode) => this.sendQueue.tell(text, mode, id),
      receive: (letter) => this.receive(letter),
      ask: (id, question, from) => this.runner.ask(wrapQuestion(id, { from, text: question })),
      editQueue: (op) => this.applyToQueue(op),
      choose: (mode, choice) => this.record.choose(mode, choice),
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
      canSend: () =>
        this.refusal === undefined &&
        this.turn.busyReason === undefined &&
        !this.handoff.isStarting,
      whyNotTell: () => this.turn.whyNotTell,
      transmit,
      tell: (id, text) => this.runner.tell(id, text),
      onChange: () => this.record.update({ queued: this.sendQueue.count || undefined }),
      busyReason: () => this.turn.queueReason,
    });
    this.outbox = new Outbox({
      store,
      conversationId: () => this.info.id,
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
      put: (item) => {
        this.notes.onPlan(item);
        this.talk.put(item);
      },
      notice: (level, text) => this.talk.notice(level, text),
      reply: (itemId, answer) => this.replyToPlan(itemId, answer),
      forget: (itemId) => void this.asks.take(itemId),
      endWork: () => this.record.update({ planWork: undefined }),
    });
    this.freeze = new PlanFreeze({
      info,
      items: () => this.allItems,
      notice: (level, text) => this.talk.notice(level, text),
      isWorking: () => this.runner.session?.isWorking() === true,
      abort: (message) => this.handle({ type: 'failure', message, fatal: true }),
      holdOwner,
      onStopped: () => this.applyPlanDecision(),
    });
    this.planRequest = new PlanRequest({
      ...{ talk, asks, session, holdOwner },
      turn: this.turn,
      freeze: this.freeze,
      onPlan: (event) => this.onPlan(event),
    });
    // ほかのウィンドウからの発言を読む前に移すと、その発言を断ることになる
    const isAtBreak = (): boolean =>
      !this.isWorking &&
      !this.sendQueue.isEditing &&
      !this.sendQueue.hasOpening &&
      !this.runner.isSettling &&
      !this.inbox.hasPending;
    this.handoff = new Handoff({
      ...{ store, record, talk, provider, holdOwner, isAtBreak },
      backgroundCount: () => this.runner.backgroundCount,
      background: () => this.runner.background,
      finished: () => this.runner.finished,
      queue: () => this.sendQueue.carried,
      emptyQueue: () => this.sendQueue.empty(),
      stopCli: () => this.runner.stop(),
      passOn: (heir, isLate) => options.passOn?.(heir, isLate, this.sendQueue.written) ?? false,
      show: (heirId, isAuto) => options.onPassed?.(heirId, isAuto),
    });
    this.autoHandoff = new AutoHandoff({
      ...{ store, record, talk, provider, holdOwner, isAtBreak },
      ...{ handoff: this.handoff, turn: this.turn, runner: this.runner },
      isOn: () => options.isAutoHandoff?.() === true,
      queuedByUser: () => this.sendQueue.countOfUser + this.inbox.countOfUser,
      hasNextOfUser: () => this.sendQueue.hasNextOfUser,
      hasHeldOfUser: () => this.sendQueue.hasHeldOfUser,
      settings: () => [options.isAuto?.() === true, options.allowedPublishing?.() ?? []],
    });
  }

  static create(start: NewConversation, options: ConversationOptions): Conversation {
    const meta = newMeta(start);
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
    conversation.owner.open();
    return conversation;
  }

  /** 前の会話から引き継いだ始めの文を、1回だけ送る。written: 一緒に移した指示の、伏せる前の文。 */
  takeOver(openingId: string, written: ReadonlyMap<string, string>): void {
    this.sendQueue.begin(openingId, written);
  }

  get info(): Readonly<ConversationMeta> {
    return this.record.info;
  }
  get status(): Status {
    return this.record.status;
  }
  /** 別のウィンドウが動かしているか。 */
  get isRemote(): boolean {
    return this.owner.isRemote;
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
    if (this.isRemote || this.handoff.isOver) return false;
    const { hasWorked, isPreparing } = this.runner;
    return hasWorked || isPreparing || this.courier.isChecking || this.handoff.isPending;
  }
  /** 今閉じると失われる作業。無ければundefined。 */
  get unfinished(): string | undefined {
    return this.turn.isActive ? '作業の途中' : this.runner.leftover;
  }

  /**
   * 発言を送る。応答中か、許可や質問の返事待ちなら、待ち行列に入れる。
   * 計画への返事を待っている間は、計画への指摘として届ける。
   * 別のウィンドウが動かしている会話では、そのウィンドウに頼む。
   * isResume: 「いま」から止まった作業の続きを頼むか。もう動いていれば断る。ほかの画面では渡さず、文から決める。
   */
  send(text: string, mode: Mode, isResume?: boolean): Refusal {
    const isHere = this.owner.hold();
    const plan = this.plans.waiting();
    if (plan !== undefined && !this.courier.isChecking) {
      if (imageIds(text).length > 0) return refusals.NO_PLAN_IMAGES;
      if (isCommand(text)) return refusals.NO_PLAN_COMMAND;
      return this.answer(plan.id, { kind: 'plan', approve: false, comment: text });
    }
    // 計画への指摘は、待ち行列に入れると計画へ届かない
    const refusal = this.sendRefusal ?? (plan === undefined ? undefined : this.turn.busyReason);
    if (refusal !== undefined) return refusal;
    const lacking = this.runner.claim(text);
    if (lacking !== undefined) return lacking;
    if (!isHere) {
      // 依頼はファイルに残るので、認証情報を伏せてから渡す
      const shown = redact(text);
      const how = isResume === undefined ? {} : { isResume };
      // 発言は後から送り直すことがある。その間に選び直した権限を戻さないよう、選んだことは別に伝える
      if (mode !== this.info.mode) this.choose(mode);
      this.showPosted({ kind: 'send', text: shown, mode, ...how }, text);
      return undefined;
    }
    if (isResume === true && this.turn.busyReason !== undefined) return this.turn.busyReason;
    if (this.mustQueue()) {
      this.sendQueue.add(text, mode);
      return undefined;
    }
    this.sendQueue.goOn();
    const direct = { id: randomUUID(), text, mode, createdAt: new Date().toISOString() };
    this.putUser({ id: direct.id, kind: 'user', text: redact(text) });
    this.record.choose(mode, undefined);
    this.transmit(text, mode, this.plans.resumed(mode, isResume ?? isResuming(text)), direct);
    return undefined;
  }

  /** 応答の途中へ、作業を止めずに伝える。応答が先に終わっていれば、ふつうの発言として送る。 */
  tell(text: string, mode: Mode): Refusal {
    const lacking = this.runner.claim(text);
    if (lacking !== undefined) return lacking;
    if (this.owner.hold()) {
      return this.turn.isActive || this.talk.isWaiting
        ? this.sendQueue.tell(text, mode)
        : this.send(text, mode);
    }
    this.showPosted({ kind: 'tell', text: redact(text), mode }, text);
    return undefined;
  }

  /** 待ち行列を操作する。別のウィンドウが動かしている会話では、そのウィンドウに頼む。 */
  editQueue(op: QueueOp): Refusal {
    const lacking = op.op === 'save' ? this.runner.claim(op.text) : undefined;
    if (op.op === 'save' && lacking !== undefined) {
      // 直した文は、書いた画面へ戻る。直す前の文を、続けて送らない
      const { id, by } = op;
      this.editQueue({ op: 'leave', id, ...(by === undefined ? {} : { by }) });
      return lacking;
    }
    if (this.owner.hold()) return this.applyToQueue(op);
    if (op.op !== 'save') this.outbox.post({ kind: 'queue', op });
    else this.outbox.post({ kind: 'queue', op: { ...op, text: redact(op.text) } }, op.text);
    return undefined;
  }

  /** 引き継ぎ先へ渡し始めた指示は、ここでは変えない。変えても、引き継ぎ先には届かない。 */
  private applyToQueue(op: QueueOp): Refusal {
    return this.handoff.refusal ?? this.sendQueue.apply(op);
  }

  /**
   * 権限と、選んでいればモデルと深さを変える。次に送る発言から効く。
   * 待ち行列に残っている指示には、モデルと深さだけが効く。権限は、指示を入れたときの物を使う。
   */
  choose(mode: Mode, choice?: Choice): void {
    if (this.owner.hold()) this.record.choose(mode, choice);
    else this.outbox.post({ kind: 'choose', mode, ...(choice === undefined ? {} : { choice }) });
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
    if (item.kind === 'plan' && !this.plans.isLatest(item)) return refusals.NEWER_PLAN;
    const { store } = this.options;
    const { isFirst } = store.decide(this.info.id, itemId, {
      answer: keep(answer),
      decidedAt: new Date().toISOString(),
    });
    // 動かしているウィンドウが、記録を見つけて送る
    if (this.owner.hold()) this.applyDecision(itemId);
    return isFirst ? undefined : 'ほかの画面で先に決まっていた。その内容に従う';
  }

  /** ほかのウィンドウが残した決定があれば届け、動かしている印を更新する。定期的に呼ぶ。 */
  poll(): void {
    this.outbox.poll();
    if (this.isRemote) {
      this.owner.follow();
      return;
    }
    if (!this.owner.hold()) return;
    for (const item of this.allItems) {
      if (!('state' in item) || item.state !== 'waiting') continue;
      if (this.options.store.readDecision(this.info.id, item.id)) this.applyDecision(item.id);
    }
    this.inbox.poll();
    this.sendQueue.next();
    this.sendQueue.report();
    this.dispatch.poll();
    this.runner.restIfIdle(this.isBusy);
    this.noteBackground();
    this.handoff.advance();
    this.autoHandoff.check();
  }

  /** 届いたか確かめられなかった物を、利用者の判断で送り直すか、届いた物として扱う。 */
  redeliver(itemId: string, shouldSend: boolean): Refusal {
    if (!this.owner.hold()) {
      this.outbox.post({ kind: 'redeliver', itemId, send: shouldSend });
      return undefined;
    }
    const letter = this.letter(itemId);
    if (letter === undefined) return '送り直す相手が見つからない';
    const item = this.talk.get(itemId);
    const isOpening = item?.kind === 'user' && item.isOpening === true;
    if (!shouldSend && isOpening && this.info.sessionRef === undefined) return refusals.NO_SESSION;
    // 作業の途中へ送ると、CLIが2つの作業を同時に受け取る
    const refusal = shouldSend ? (this.refusal ?? this.turn.busyReason) : undefined;
    if (refusal === undefined) this.courier.redeliver(letter, shouldSend);
    return refusal;
  }

  /** 動かしているウィンドウに、この会話のタブを前に出すよう頼む。 */
  reveal(): void {
    if (this.owner.hold()) this.options.onReveal?.();
    else this.outbox.post({ kind: 'reveal' });
  }

  interrupt(): void {
    if (!this.owner.hold()) {
      this.outbox.post({ kind: 'interrupt' });
      return;
    }
    if (this.runner.isPreparing) {
      this.runner.drop();
      this.onEnd(true);
      return;
    }
    // 始める前の通知などを、CLIの返事を待たずにやめる
    this.runner.cancelTools();
    // 応答の後に引き継ぎを始めるかを調べていれば、それもやめる
    this.autoHandoff.clear();
    if (this.runner.session === undefined || !this.turn.isActive) return;
    if (this.freeze.isStopping) {
      this.talk.notice('info', refusals.ALREADY_STOPPING);
      return;
    }
    // 終わりがこの場で届くことがある。後からタイマーを張ると、次の作業を止めてしまう
    this.turn.limitStop();
    this.runner.session.interrupt();
  }
  /**
   * 会話を閉じずに、CLIと裏の作業を止める。承認待ちの計画は残り、後から答えられる。
   * 別のウィンドウが動かしていれば頼む。onHalted: 止まったら呼ぶ。reason: 止められなかった理由。
   */
  halt(onHalted?: Settled): void {
    if (!this.owner.hold()) {
      this.outbox.post({ kind: 'halt' }, undefined, onHalted);
      return;
    }
    this.stopAll();
    this.noteBackground();
    onHalted?.(undefined);
  }
  private stopAll(): void {
    this.autoHandoff.clear();
    this.handoff.cancel('作業を止めたので、引き継ぎをやめた');
    this.freeze.end();
    this.runner.drop();
    this.onEnd(true);
    // 引き継ぎのために止めている間は、応答が無い。引き継ぎをやめた後に、残りの指示を送らない
    if (this.sendQueue.isMoving) this.sendQueue.hold('interrupted');
    // 許可と質問は、応答が終わった後に下位のエージェントから届くこともある
    this.asks.expire();
    if (this.status === 'waiting') this.settle();
  }
  /** 裏の作業が残っているかを、ほかのウィンドウにも見えるように残す。 */
  private noteBackground(): void {
    const count = this.runner.backgroundCount;
    const background = count === undefined ? 'unsure' : count > 0 ? 'some' : undefined;
    if (background !== this.info.background) this.record.update({ background });
  }

  /** 利用者が閉じた。途中の作業を止め、閉じたと残す。承認待ちの計画は、開き直せば答えられる。 */
  close(): Refusal {
    if (!this.owner.hold()) return OTHER_OWNER;
    this.stopAll();
    this.record.update({ background: undefined, closed: true, isSpeakAllowed: undefined });
    this.dispose();
    return undefined;
  }

  /** CLIを止めて手放す。残した記録から、また開ける。 */
  dispose(): void {
    this.autoHandoff.clear();
    this.handoff.dispose();
    this.courier.stopChecking();
    this.turn.clearLimit();
    this.freeze.end();
    this.runner.drop();
    this.owner.release();
  }

  /** ほかのウィンドウに引き取られた。記録には書かずに、動かしている物を手放す。 */
  private letGo(): void {
    this.autoHandoff.clear();
    this.courier.abandon();
    this.notes.letGo();
    this.turn.stop();
    this.freeze.end();
    this.runner.drop();
  }

  /** CLIへ1回だけ届ける物。計画への返事、待ち行列の指示、ほかのウィンドウからの発言のどれか。 */
  private letter(id: string): Letter | undefined {
    return this.plans.letter(id) ?? this.sendQueue.letter(id) ?? this.inbox.letter(id);
  }

  /** 今、この会話へ発言を送れない理由。 */
  private get refusal(): Refusal {
    return this.handoff.refusal ?? this.runner.refusal;
  }
  /** 今、この会話へ、利用者の新しい発言を送れない理由。 */
  private get sendRefusal(): Refusal {
    return this.refusal ?? this.sendQueue.openingRefusal;
  }
  /** 応答か、返事待ちか、渡していない物が残っているか。 */
  private get isBusy(): boolean {
    return this.isWorking || this.sendQueue.count > 0;
  }
  /** 応答か、返事待ちか、確かめている途中の物があるか。待ち行列は見ない。 */
  private get isWorking(): boolean {
    return (
      this.turn.isActive ||
      this.talk.isWaiting ||
      this.inbox.isAnswering ||
      this.courier.isChecking ||
      this.runner.isPreparing
    );
  }
  private mustQueue(): boolean {
    return this.turn.busyReason !== undefined || this.sendQueue.isMoving;
  }
  private get letters(): LetterItem[] {
    return this.allItems.filter((item) => item.kind === 'letter');
  }

  /** 別の会話から届いた文を、待ち行列に入れる。前の作業が途中で止まっていれば、利用者が続けるまで送らない。 */
  private receive(letter: Incoming): Refusal {
    const { refusal } = this;
    if (refusal !== undefined) return refusal;
    const how = this.turn.isActive ? undefined : this.info.ended?.how;
    const held = how === 'done' ? undefined : how === 'lost' ? 'reopened' : how;
    this.sendQueue.receive(letter, held);
    return undefined;
  }

  /** 会話間のツールから見た、この会話。 */
  private get speaker(): Speaker {
    return {
      info: () => this.info,
      isCurrent: () => this.owner.hold(),
      isPlanning: () =>
        this.turn.mode === 'plan' ||
        this.info.profile?.permission === 'plan' ||
        this.plans.waiting() !== undefined,
      lastWord: () => lastWordOf(this.options.store, this.info, this.talk.all),
      letters: () => this.letters,
      putLetter: (item) => this.talk.put(item),
      putPicture: (path, title) => this.talk.addPicture(randomUUID(), path, title),
      choose: (choice, note) => {
        this.record.choose(this.info.mode, choice);
        this.talk.notice('info', note);
      },
      requestPlan: (markdown) => this.planRequest.request(markdown),
    };
  }

  /** 作業が止まるのを待つ間に決まっていた、計画への返事を送る。 */
  private applyPlanDecision(): void {
    const plan = this.plans.waiting();
    if (plan === undefined) return;
    if (this.options.store.readDecision(this.info.id, plan.id)) this.applyDecision(plan.id);
  }

  /** lostAt: 前に動かしていたウィンドウが落ちた時刻。引き取ると印が替わるので、その前に見ておく。 */
  private restore(lostAt: string | undefined): void {
    this.record.cutFlow(lostAt ?? this.info.lastActiveAt);
    const wasCutOff = isCutOff(this.info);
    const wasFailed = this.info.status === 'failed';
    this.asks.expire();
    this.plans.repair();
    this.talk.finish('failed');
    this.talk.stopAgents();
    // 引き継いだ始めの文が届いていなければ、「続けて」とは送れない。その文の表示か待ち行列が、次にすることを示す
    const isCarried = this.info.origin === undefined || this.talk.isOpened;
    if (wasCutOff && !wasFailed && isCarried) this.talk.notice('info', refusals.CUT_OFF);
    this.settle();
    if (wasCutOff) this.plans.finish('stopped');
    // 落ちた時刻で残す。引き取る前に知らせた物と、同じ1件とみなすため
    if (wasCutOff && lostAt !== undefined && this.info.ended === undefined) {
      this.record.markEnd('lost', this.info.lastActiveAt);
      this.record.update({});
    }
    // 止まったままなのに、開いただけで済んだ物に見せない
    if (wasCutOff && this.status === 'idle') this.record.setStatus('failed');
    this.plans.recover();
    this.reloadQueue();
    this.sendQueue.recover();
    this.inbox.recover();
    this.handoff.recover();
  }

  private reloadQueue(): void {
    try {
      this.sendQueue.reload();
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      // 記録は動かしているウィンドウの物なので、読むだけの画面からは書かない
      const text = `待ち行列を読めないので、残っていた指示は送らない。記録は残してある: ${reason}`;
      const item = { id: 'queue-unreadable', kind: 'notice', level: 'error', text } as const;
      if (!this.isRemote) this.talk.put(item);
      else if (this.talk.get(item.id) === undefined) this.talk.showOnly(item);
    }
  }

  /** 記録した決定を画面へ映し、CLIへ届ける。 */
  private applyDecision(itemId: string): void {
    const item = this.talk.get(itemId);
    const decision = this.options.store.readDecision(this.info.id, itemId);
    if (item === undefined || decision === undefined) return;
    this.record.touch();
    if (item.kind === 'plan') {
      // 止めている途中に送ると、前の作業と混ざる。止まったら送る
      if (!this.freeze.isStopping && !(this.freeze.isOn && this.turn.isActive)) {
        this.plans.apply(item);
      }
      return;
    }
    this.askDelivery.apply(item, decision.answer);
    this.settle();
  }

  private replyToPlan(itemId: string, answer: Omit<PlanAnswer, 'mode' | 'choice'>): void {
    const requestId = this.asks.take(itemId);
    const mode = answer.approve ? nextMode(this.info) : 'plan';
    const item = this.talk.get(itemId);
    const planWork = answer.approve && item?.kind === 'plan' ? item.version : undefined;
    this.record.update({ mode, planWork, ended: undefined });
    const full = { ...answer, mode, choice: this.info.choice };
    if (requestId !== undefined && this.runner.session?.answer(requestId, full) === true) {
      this.turn.goOn(mode);
      this.settle();
    } else this.transmit(answer.text, mode, planWork);
  }

  /**
   * modeは、この発言だけの物。待ち行列の指示を送っても、その後に選んだ権限は変えない。
   * planWork: 承認した計画の作業を始めるか続けるなら、その版。
   */
  private transmit(text: string, mode: Mode, planWork: number | undefined, direct?: Direct): void {
    this.freeze.end();
    this.turn.start(mode, direct);
    this.freeze.startTurn();
    this.usage.begin();
    this.record.touch();
    this.record.update({ planWork, ended: undefined, copiedAt: undefined });
    this.settle();
    this.runner.send(text, mode);
  }

  /** 渡した発言を、CLIがまだ読んでいないか。 */
  private get hasUnread(): boolean {
    return this.runner.session?.hasUnread?.() === true;
  }

  /** 使った量は、ほかのウィンドウが引き取った後に届いても数える。会話が動いた印にはしない。 */
  private onSpent({ purpose, models }: Extract<AgentEvent, { type: 'spent' }>): void {
    const { id, cli, profile } = this.info;
    const named = models.map((each) => ({ ...each, model: each.model || (profile?.model ?? '') }));
    this.options.spend?.({ at: new Date(), cli, conversation: id, purpose, models: named });
  }

  private handle(event: AgentEvent): void {
    if (event.type === 'spent') {
      // 発言を読む前に届いた物は、前の応答の分
      if (event.purpose === undefined && !this.hasUnread) this.usage.settle();
      this.onSpent(event);
      return;
    }
    // これより長く確かめていないと、ほかのウィンドウが引き取っていることがある
    if (!this.owner.holdIfStale()) return;
    this.record.touch();
    if (isReply(event) && !this.hasUnread) {
      this.courier.onReply();
      this.usage.onReply();
      this.notes.onReply();
    }
    switch (event.type) {
      case 'begin':
        this.onBegin();
        break;
      case 'told':
        this.sendQueue.onTold(event.id, event.isRead);
        break;
      case 'unread':
        this.usage.settle();
        if (!this.courier.onUnread()) this.turn.takeBackDirect();
        break;
      case 'text':
        this.talk.addText(event);
        break;
      case 'tool': {
        this.talk.addTool(event);
        if (event.title === COMPACTED) this.autoHandoff.onCompact();
        const { runningTool } = this.record;
        if (runningTool !== this.info.runningTool) this.record.update({ runningTool });
        if (this.freeze.isLeak(event)) {
          const message = `計画への返事を待つ間に動いた操作があるので、CLIを止めた: ${event.title}`;
          this.handle({ type: 'failure', message, fatal: true });
        }
        break;
      }
      case 'image':
        this.addImage(event);
        break;
      case 'imageLost':
        this.loseImage(event.reason);
        break;
      case 'agent':
        this.talk.addAgent(event);
        this.record.update({ runningTool: this.record.runningTool });
        break;
      case 'context':
        this.record.setContext(event);
        this.autoHandoff.onContext();
        break;
      case 'permission':
        this.asks.addPermission(event);
        this.settle();
        break;
      case 'waived':
        this.asks.addWaived(event);
        break;
      case 'question':
        this.asks.addQuestion(event);
        this.settle();
        break;
      case 'plan':
        this.onPlan(event);
        break;
      case 'profile':
        this.record.update({ profile: mergeProfile(this.info.profile, event) });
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

  /** AIが作った画像を写して出す。元のファイルは、後で消えることがある。 */
  private addImage(event: Extract<AgentEvent, { type: 'image' }>): void {
    let path: string;
    try {
      path = this.options.store.pictures.add(this.info.id, event.source);
    } catch (error) {
      this.loseImage(error instanceof Error ? error.message : String(error));
      return;
    }
    this.talk.addImage(event, path);
  }
  private loseImage(reason: string): void {
    this.talk.notice('error', `AIが作った画像を出せない: ${redact(reason)}`);
  }

  private onPlan(event: Extract<AgentEvent, { type: 'plan' }>): void {
    const item = this.plans.receive(event);
    // 作業の途中で計画を作り直した。前の版の作業が終わったかは、もう分からない
    this.record.update({ planWork: undefined });
    this.asks.add(event.requestId, item);
    this.settle();
    this.options.onPlan(item.version);
    this.naming.start();
  }

  private onEnd(isInterrupted: boolean): void {
    // 中断と行き違いに始まった呼び出しも残さない
    if (isInterrupted) this.runner.cancelTools();
    // 中断の後に、CLIの終わりと時間切れの両方が届くことがある
    if (!this.turn.isActive) return;
    this.usage.close(this.hasUnread);
    this.turn.stop();
    this.asks.expire();
    this.talk.finish(isInterrupted ? 'failed' : 'done');
    this.notes.onEnd(this.hasUnread);
    // 計画への返事を待つために止めた物は、利用者の中断とは分ける
    const isCut = isInterrupted && !this.freeze.isOn;
    if (isCut) {
      const { leftover } = this.runner;
      const rest = leftover === undefined ? '' : `。${leftover}。止めるには、会話を閉じる`;
      this.talk.notice('info', `中断した${rest}`);
      this.sendQueue.hold('interrupted');
    }
    this.sendQueue.settle();
    // 自分から始めた応答は、承認した作業の続きとは限らない
    if (!this.turn.isUnasked) this.plans.finish(isInterrupted ? 'stopped' : 'done');
    const hadSession = this.runner.session !== undefined;
    if (this.freeze.isStopping) void this.freeze.check();
    else if (!isInterrupted) this.planRequest.catchForgotten();
    // 見張りが無くてCLIごと止めたら、失敗の記録を残す
    const isLost = hadSession && this.runner.session === undefined;
    // 次の指示を続けて送るか、続きを引き継ぐなら、まだ終わりとして知らせない
    const goesOn = this.sendQueue.isMoving || (this.handoff.isReserved && !isCut);
    if (!goesOn && !isLost) this.record.markEnd(isCut ? 'interrupted' : 'done');
    this.settle();
    // 止めたのは、向きを変えるため。続きを始めない
    if (isCut) this.handoff.cancel('作業を中断したので、引き継ぎをやめた');
    if (!isCut) this.naming.start();
    if (!isInterrupted) {
      this.autoHandoff.readWords();
      this.autoHandoff.passNext();
    }
    this.sendQueue.next();
    this.handoff.advance();
    if (!isInterrupted) this.autoHandoff.onEnd();
  }

  /** 発言を送った後の始まりなら、もう作業中にしてある。 */
  private onBegin(): void {
    if (this.turn.isActive) return;
    this.turn.startUnasked();
    this.freeze.startTurn();
    this.record.update({ ended: undefined });
    this.settle();
  }

  private onFailure(event: Extract<AgentEvent, { type: 'failure' }>): void {
    this.notes.onFailure(this.turn.isActive);
    this.turn.stop();
    this.autoHandoff.clear();
    this.talk.notice('error', redactAndCut(event.message, MAX_OUTPUT));
    if (event.fatal) this.runner.drop();
    else this.usage.fail();
    this.asks.expire();
    this.talk.finish('failed');
    this.courier.lose();
    this.sendQueue.hold('failed');
    this.sendQueue.settle();
    this.plans.finish('stopped');
    this.record.markEnd('failed');
    this.record.setStatus(this.plans.waiting() === undefined ? 'failed' : 'waiting');
    this.handoff.cancel('作業が失敗したので、引き継ぎをやめた');
    if (this.freeze.isOn) void this.freeze.check();
  }

  private settle(): void {
    this.record.setStatus(
      this.talk.isWaiting ? 'waiting' : this.turn.isActive ? 'running' : 'idle',
    );
  }

  /** 利用者の発言を足す。初めの発言は、会話の題にもなる。別の会話から届いた文は、題にしない。 */
  private putUser(item: ItemOf<'user'>): void {
    this.naming.onUser(item);
    this.notes.onUser(item);
    this.talk.put(item);
  }
}
