/** 1つの会話。CLIからの出来事を画面の項目に変え、承認を1回だけ届け、全部を残す。 */
import { randomUUID } from 'node:crypto';
import {
  CLI_NAMES,
  type Answer,
  type Item,
  type Mode,
  type Question,
  type Status,
} from '../shared/model';
import type { AgentAnswer, AgentEvent, AgentProvider, AgentSession } from './agent';
import { renderPlan } from './plan/html';
import { redact, redactAndCut } from './redact';
import type { ConversationMeta, ConversationStore } from './store';

const MAX_OUTPUT = 20_000;
const MAX_TITLE = 40;
/** 中断を頼んでから、CLIが終わりを知らせるのを待つ時間。過ぎたらCLIごと止める。 */
export const INTERRUPT_MS = 10_000;
const NEWER_PLAN = '新しい版が届いている。最新の版に答える';

export type NewConversation = Pick<ConversationMeta, 'cli' | 'cwd'>;
type ItemOf<K extends Item['kind']> = Extract<Item, { kind: K }>;

export interface ConversationOptions {
  store: ConversationStore;
  provider: AgentProvider | undefined;
  /** このウィンドウの印。 */
  owner: string;
  onChange(changed: Item[]): void;
  /** 新しい計画が届いた。 */
  onPlan(version: number): void;
}

/** できなかった理由。できたときはundefinedを返す。 */
type Refusal = string | undefined;

export class Conversation {
  private readonly items = new Map<string, Item>();
  /** 画面の項目の番号 → CLIの側の要求の番号。CLIが動いている間だけ残る。 */
  private readonly requests = new Map<string, string>();
  private session: AgentSession | undefined;
  /** CLIを起動し直すたびに変える。前のCLIから遅れて届いた出来事を捨てるため。 */
  private run = '';
  private turn = 0;
  /** CLIが作業の途中か。計画の返事待ちは、CLIによって途中のことも、終わっていることもある。 */
  private isActive = false;
  /** 伏せる前の質問。答えをCLIへ返すときだけ使い、保存しない。 */
  private readonly questions = new Map<string, { original: Question[]; shown: Question[] }>();
  /** 前の返事が届いたかを、CLIの記録で確かめている途中か。 */
  private isVerifying = false;
  /** 閉じるか、ほかのウィンドウへ渡すたびに変える。その前に始めた確認の結果で送らないため。 */
  private life = 0;
  /** 届いている途中の本文。伏せる前の全文を持たないと、分かれて届いた認証情報を見落とす。 */
  private readonly partial = new Map<string, string>();
  private state: Status = 'idle';
  /** 送ったが、CLIの反応をまだ見ていない決定。 */
  private unconfirmed: string | undefined;
  private interruptTimer: NodeJS.Timeout | undefined;

  private constructor(
    private meta: ConversationMeta,
    private readonly options: ConversationOptions,
  ) {}

  static create(start: NewConversation, options: ConversationOptions): Conversation {
    const meta: ConversationMeta = {
      id: randomUUID(),
      cli: start.cli,
      cwd: start.cwd,
      title: '新しい会話',
      mode: 'default',
      createdAt: new Date().toISOString(),
      running: false,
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
    for (const item of options.store.readItems(id)) conversation.items.set(item.id, item);
    if (options.store.claimOwner(id, options.owner)) conversation.restore();
    else conversation.state = 'remote';
    return conversation;
  }

  get info(): Readonly<ConversationMeta> {
    return this.meta;
  }
  get status(): Status {
    return this.state;
  }
  get allItems(): Item[] {
    return [...this.items.values()];
  }

  /** 発言を送る。計画への返事を待っている間は、計画への指摘として届ける。 */
  send(text: string, mode: Mode): Refusal {
    if (!this.holdOwner()) return '別のウィンドウがこの会話を動かしている';
    if (this.isVerifying) return '前の返事が届いたかを確かめている。少し待ってから送る';
    if (this.options.provider === undefined) {
      return `${CLI_NAMES[this.meta.cli]}は、まだつながっていない`;
    }
    const plan = this.waitingPlan();
    if (plan !== undefined) {
      return this.answer(plan.id, { kind: 'plan', approve: false, comment: text });
    }
    if (this.state === 'running') return '作業中。終わるか、中断してから送る';
    if (this.state === 'waiting') return '先に、許可か質問に答える';
    if (this.items.size === 0) {
      const firstLine = redact(text).trim().split('\n')[0] ?? '';
      this.updateMeta({
        title: firstLine.length > MAX_TITLE ? `${firstLine.slice(0, MAX_TITLE)}…` : firstLine,
      });
    }
    this.put({ id: randomUUID(), kind: 'user', text: redact(text) });
    this.transmit(text, mode);
    return undefined;
  }

  /** 許可・質問・計画に答える。先に決まっていれば、何もせず理由を返す。 */
  answer(itemId: string, answer: Answer): Refusal {
    const item = this.items.get(itemId);
    if (item === undefined || !('state' in item) || item.kind !== answer.kind) {
      return '答える相手が見つからない';
    }
    if (item.state !== 'waiting') return 'この要求には、もう答えている';
    // 別のウィンドウで動いているときは、画面の版が古いことがある
    if (item.kind === 'plan' && !this.isLatest(item)) return NEWER_PLAN;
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
    if (this.state === 'remote') {
      this.pollRemote();
      return;
    }
    if (!this.holdOwner()) return;
    for (const item of this.items.values()) {
      if (!('state' in item) || item.state !== 'waiting') continue;
      if (this.options.store.readDecision(this.meta.id, item.id)) this.applyDecision(item.id);
    }
  }

  /** 届いたか確かめられなかった決定を、利用者の判断で送り直すか、届いた物として扱う。 */
  redeliver(itemId: string, shouldSend: boolean): void {
    const item = this.items.get(itemId);
    if (item?.kind !== 'plan' || item.delivery !== 'unknown' || !this.holdOwner()) return;
    if (shouldSend) this.verify(this.applyDecisionState(item, 'sending'), true);
    else this.confirm(item.id);
  }

  interrupt(): void {
    if (this.session === undefined || !this.isActive) return;
    clearTimeout(this.interruptTimer);
    this.interruptTimer = setTimeout(() => {
      this.dropSession();
      this.onEnd(true);
    }, INTERRUPT_MS);
    this.interruptTimer.unref();
    // 終わりがこの場で届くことがある。後からタイマーを張ると、次の作業を止めてしまう
    this.session.interrupt();
  }

  /** CLIを止めて手放す。残した記録から、また開ける。 */
  dispose(): void {
    this.life += 1;
    clearTimeout(this.interruptTimer);
    this.dropSession();
    if (this.state !== 'remote') {
      this.options.store.releaseOwner(this.meta.id, this.options.owner);
    }
  }

  /** 動かしているのがこのウィンドウか。ほかが引き取っていれば手放す。CLIへ送る前に必ず確かめる。 */
  private holdOwner(): boolean {
    if (this.state === 'remote') return false;
    if (this.options.store.touchOwner(this.meta.id, this.options.owner)) return true;
    // 長く止まっている間に引き取られた。記録は新しい持ち主の物なので、ここからは書かない
    this.state = 'remote';
    this.life += 1;
    this.isVerifying = false;
    this.isActive = false;
    this.unconfirmed = undefined;
    clearTimeout(this.interruptTimer);
    this.dropSession();
    this.options.onChange([]);
    return false;
  }

  private restore(): void {
    this.expireRequests();
    this.repairPlans();
    for (const item of this.items.values()) {
      if (item.kind === 'text' && !item.done) this.put({ ...item, done: true });
      if (item.kind === 'tool' && item.status === 'running')
        this.put({ ...item, status: 'failed' });
    }
    if (this.meta.running) {
      this.notice('info', '前回は作業の途中で閉じた。続けるときは「続けて」と送る');
      this.updateMeta({ running: false });
    }
    this.settle();
    for (const item of this.items.values()) if (item.kind === 'plan') this.recover(item);
  }

  /** 計画のファイルを書いた後、会話へ足す前に落ちた分を合わせる。 */
  private repairPlans(): void {
    const { store } = this.options;
    const latest = store.planVersions(this.meta.id).at(-1);
    const plan = latest === undefined ? undefined : store.readPlan(this.meta.id, latest);
    if (plan === undefined) return;
    for (const item of this.items.values()) {
      if (item.kind === 'plan' && item.state === 'waiting' && item.version !== latest) {
        this.put({ ...item, state: 'superseded' });
      }
    }
    if (this.items.has(plan.itemId)) return;
    const { itemId: id, version, title, summary, changed } = plan;
    this.put({
      ...{ id, kind: 'plan', version, title, summary, changed },
      state: 'waiting',
      delivery: 'none',
    });
  }

  /** 途中で落ちた送信を、記録から続ける。 */
  private recover(item: ItemOf<'plan'>): void {
    const { store } = this.options;
    const mark = store.deliveryMark(this.meta.id, item.id);
    // 新しい版が届いた後に古い版への返事を送ると、見ていない版の作業が始まる
    if (mark !== 'sent' && !this.isLatest(item)) {
      if (item.delivery !== 'none') this.put({ ...item, delivery: 'none' });
      return;
    }
    if (mark === 'decided') {
      this.applyDecision(item.id);
      return;
    }
    if (mark === 'sent' && item.delivery !== 'sent') this.applyDecisionState(item, 'sent');
    if (mark !== 'sending') return;

    this.verify(this.applyDecisionState(item, 'sending'), false);
  }

  /** CLIの記録を見て、届いていなければ送り直す。 */
  private verify(item: ItemOf<'plan'>, shouldSendUnknown: boolean): void {
    const { store, provider } = this.options;
    const ref = this.meta.sessionRef;
    const requestId = store.readPlan(this.meta.id, item.version)?.requestId;
    const check =
      provider === undefined || ref === undefined || requestId === undefined
        ? Promise.resolve('unknown' as const)
        : provider
            .wasDelivered({ cwd: this.meta.cwd, ref, marker: markerOf(item.id), requestId })
            .catch(() => 'unknown' as const);
    this.isVerifying = true;
    const { life } = this;
    check
      .then((result) => {
        if (life !== this.life) return;
        this.isVerifying = false;
        const current = this.items.get(item.id);
        if (current?.kind !== 'plan' || current.delivery !== 'sending' || !this.holdOwner()) return;
        if (result === 'delivered') {
          this.confirm(item.id);
          this.notice('info', '計画への返事は届いている。続けるときは「続けて」と送る');
        } else if (result === 'missing' || shouldSendUnknown) {
          this.deliverPlan(current, store.sendingAttempts(this.meta.id, item.id) + 1);
        } else this.put({ ...current, delivery: 'unknown' });
      })
      .catch((error: unknown) => this.notice('error', `返事を送り直せない: ${String(error)}`));
  }

  /** 記録した決定を画面へ映し、CLIへ届ける。 */
  private applyDecision(itemId: string): void {
    const item = this.items.get(itemId);
    const decision = this.options.store.readDecision(this.meta.id, itemId);
    if (item === undefined || decision === undefined) return;
    if (item.kind === 'plan') {
      this.deliverPlan(this.applyDecisionState(item, 'none'), 1);
      return;
    }
    const { answer } = decision;
    const requestId = this.requests.get(itemId);
    this.requests.delete(itemId);
    const isSent =
      answer.kind !== 'plan' &&
      requestId !== undefined &&
      this.options.store.claimSending(this.meta.id, itemId, 1) &&
      this.session?.answer(requestId, this.toOriginal(itemId, answer)) === true;
    this.questions.delete(itemId);
    if (item.kind === 'permission' && answer.kind === 'permission') {
      const state = !isSent ? 'expired' : answer.allow ? 'allowed' : 'denied';
      this.put({ ...item, state });
    }
    if (item.kind === 'question' && answer.kind === 'question') {
      this.put({ ...item, state: isSent ? 'answered' : 'expired', answers: answer.answers });
    }
    if (isSent) this.options.store.markSent(this.meta.id, itemId);
    this.settle();
  }

  private applyDecisionState(
    item: ItemOf<'plan'>,
    delivery: ItemOf<'plan'>['delivery'],
  ): ItemOf<'plan'> {
    const answer = this.options.store.readDecision(this.meta.id, item.id)?.answer;
    if (answer?.kind !== 'plan') return item;
    const next: ItemOf<'plan'> = {
      ...item,
      state: answer.approve ? 'approved' : 'revised',
      delivery,
      ...(answer.comment === '' ? {} : { comment: answer.comment }),
    };
    this.put(next);
    return next;
  }

  /** 計画への返事を届ける。要求が残っていれば答え、無ければ次の発言として送る。 */
  private deliverPlan(item: ItemOf<'plan'>, attempt: number): void {
    const { store } = this.options;
    const answer = store.readDecision(this.meta.id, item.id)?.answer;
    if (answer?.kind !== 'plan' || !this.isLatest(item)) return;
    if (!store.claimSending(this.meta.id, item.id, attempt)) return;

    const requestId = this.requests.get(item.id);
    this.requests.delete(item.id);
    const reply: AgentAnswer = { ...answer, text: replyText(item, answer) };
    this.put({ ...item, delivery: 'sending' });
    this.unconfirmed = item.id;
    this.updateMeta({ mode: answer.approve ? 'default' : 'plan' });
    if (requestId !== undefined && this.session?.answer(requestId, reply) === true) {
      this.isActive = true;
      this.settle();
    } else {
      this.transmit(reply.text, this.meta.mode);
    }
  }

  private transmit(text: string, mode: Mode): void {
    this.turn += 1;
    this.isActive = true;
    this.updateMeta({ mode });
    this.settle();
    try {
      this.startSession(mode).send(text, mode);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.handle({ type: 'failure', message, fatal: true });
    }
  }

  private startSession(mode: Mode): AgentSession {
    if (this.session !== undefined) return this.session;
    const { provider } = this.options;
    if (provider === undefined) throw new Error(`${CLI_NAMES[this.meta.cli]}は使えない`);
    const run = randomUUID();
    this.run = run;
    const isCurrent = (): boolean => this.run === run;
    this.session = provider.start({
      cwd: this.meta.cwd,
      mode,
      ...(this.meta.sessionRef === undefined ? {} : { resume: this.meta.sessionRef }),
      onSession: (ref) => {
        if (isCurrent() && ref !== this.meta.sessionRef) this.updateMeta({ sessionRef: ref });
      },
      emit: (event) => {
        if (isCurrent()) this.handle(event);
      },
    });
    return this.session;
  }

  private dropSession(): void {
    this.run = '';
    this.session?.stop();
    this.session = undefined;
    this.requests.clear();
    this.questions.clear();
    this.partial.clear();
    this.loseDelivery();
  }

  private handle(event: AgentEvent): void {
    const isReply = event.type !== 'failure' && event.type !== 'withdrawn';
    if (isReply && this.unconfirmed !== undefined) this.confirm(this.unconfirmed);
    switch (event.type) {
      case 'text':
        this.onText(event);
        break;
      case 'tool':
        this.onTool(event);
        break;
      case 'permission':
        this.ask(event.requestId, {
          id: randomUUID(),
          kind: 'permission',
          title: redact(event.title),
          detail: redactAndCut(event.detail, MAX_OUTPUT),
          ...(event.reason === undefined ? {} : { reason: redactAndCut(event.reason, MAX_OUTPUT) }),
          ...(event.reasonType === undefined ? {} : { reasonType: event.reasonType }),
          state: 'waiting',
        });
        break;
      case 'question': {
        const id = randomUUID();
        const questions = event.questions.map(redactQuestion);
        this.questions.set(id, { original: event.questions, shown: questions });
        this.ask(event.requestId, { id, kind: 'question', questions, state: 'waiting' });
        break;
      }
      case 'plan':
        this.onPlan(event);
        break;
      case 'withdrawn':
        this.expireRequests(event.requestId);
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

  private onText(event: Extract<AgentEvent, { type: 'text' }>): void {
    const id = this.itemId(event.id);
    const before = this.items.get(id);
    const text = event.part === 'full' ? event.text : (this.partial.get(id) ?? '') + event.text;
    if (event.part === 'full') this.partial.delete(id);
    else this.partial.set(id, text);
    if (text === '' && before === undefined) return;
    this.put({ id, kind: 'text', text: redact(text), done: event.part === 'full' });
  }

  private onTool(event: Extract<AgentEvent, { type: 'tool' }>): void {
    const id = this.itemId(event.id);
    const before = this.items.get(id);
    const old = before?.kind === 'tool' ? before : undefined;
    const detail =
      event.detail === undefined ? old?.detail : redactAndCut(event.detail, MAX_OUTPUT);
    const output =
      event.output === undefined ? old?.output : redactAndCut(event.output, MAX_OUTPUT);
    this.put({
      id,
      kind: 'tool',
      title: redact(event.title),
      status: event.status,
      ...(detail === undefined ? {} : { detail }),
      ...(output === undefined ? {} : { output }),
    });
  }

  private onPlan(event: Extract<AgentEvent, { type: 'plan' }>): void {
    const { store } = this.options;
    const markdown = redact(event.markdown);
    const last = store.planVersions(this.meta.id).at(-1);
    const previous = last === undefined ? undefined : store.readPlan(this.meta.id, last)?.markdown;
    const createdAt = new Date();
    const draw = (version: number): ReturnType<typeof renderPlan> =>
      renderPlan({
        markdown,
        version,
        cliName: CLI_NAMES[this.meta.cli],
        conversation: this.meta.title,
        createdAt: createdAt.toLocaleString('ja-JP'),
        ...(previous === undefined ? {} : { previous }),
      });
    const { title, summary, changed } = draw(1);
    const id = randomUUID();
    const version = store.savePlan(
      this.meta.id,
      {
        itemId: id,
        requestId: event.requestId,
        createdAt: createdAt.toISOString(),
        title,
        summary,
        changed,
        markdown,
      },
      (n) => draw(n).html,
    );
    for (const item of this.items.values()) {
      if (item.kind !== 'plan') continue;
      this.requests.delete(item.id);
      if (item.delivery === 'unknown') this.put({ ...item, delivery: 'none' });
      if (item.state !== 'waiting') continue;
      this.put({ ...item, state: 'superseded' });
      if (store.readDecision(this.meta.id, item.id) !== undefined) {
        this.notice(
          'info',
          `第${item.version}版への返事は、新しい版と入れ違いになったので送っていない`,
        );
      }
    }
    this.ask(event.requestId, {
      id,
      kind: 'plan',
      version,
      title,
      summary,
      changed,
      state: 'waiting',
      delivery: 'none',
    });
    this.options.onPlan(version);
  }

  private onEnd(isInterrupted: boolean): void {
    // 中断の後に、CLIの終わりと時間切れの両方が届くことがある
    if (!this.isActive) return;
    this.isActive = false;
    clearTimeout(this.interruptTimer);
    this.expireRequests();
    this.finishItems(isInterrupted ? 'failed' : 'done');
    if (isInterrupted) this.notice('info', '中断した');
    this.settle();
  }

  private onFailure(event: Extract<AgentEvent, { type: 'failure' }>): void {
    clearTimeout(this.interruptTimer);
    this.isActive = false;
    this.notice('error', redactAndCut(event.message, MAX_OUTPUT));
    if (event.fatal) this.dropSession();
    this.expireRequests();
    this.finishItems('failed');
    this.loseDelivery();
    this.setStatus(this.waitingPlan() === undefined ? 'failed' : 'waiting');
  }

  /** 送った返事への反応を見る前に、CLIが止まった。 */
  private loseDelivery(): void {
    const item = this.unconfirmed === undefined ? undefined : this.items.get(this.unconfirmed);
    this.unconfirmed = undefined;
    if (item?.kind === 'plan') this.put({ ...item, delivery: 'unknown' });
  }

  private confirm(itemId: string): void {
    this.unconfirmed = undefined;
    this.options.store.markSent(this.meta.id, itemId);
    const item = this.items.get(itemId);
    if (item?.kind === 'plan') this.put({ ...item, delivery: 'sent' });
  }

  private ask(requestId: string, item: ItemOf<'permission' | 'question' | 'plan'>): void {
    this.requests.set(item.id, requestId);
    this.put(item);
    this.settle();
  }

  /** CLIが待つのをやめた要求を閉じる。計画だけは、後からでも次の発言で返事を送れる。 */
  private expireRequests(only?: string): void {
    for (const item of this.items.values()) {
      if (item.kind !== 'permission' && item.kind !== 'question') continue;
      if (item.state !== 'waiting') continue;
      if (only !== undefined && this.requests.get(item.id) !== only) continue;
      this.requests.delete(item.id);
      this.questions.delete(item.id);
      this.put({ ...item, state: 'expired' });
    }
  }

  private finishItems(status: 'done' | 'failed'): void {
    for (const item of this.items.values()) {
      if (item.kind === 'text' && !item.done) this.put({ ...item, done: true });
      if (item.kind === 'tool' && item.status === 'running') this.put({ ...item, status });
    }
  }

  private pollRemote(): void {
    const { store, owner } = this.options;
    const meta = store.readMeta(this.meta.id);
    if (meta !== undefined) this.meta = meta;
    const changed = store
      .readItems(this.meta.id)
      .filter((item) => JSON.stringify(item) !== JSON.stringify(this.items.get(item.id)));
    for (const item of changed) this.items.set(item.id, item);
    if (store.claimOwner(this.meta.id, owner)) {
      this.state = 'idle';
      this.restore();
      this.options.onChange(this.allItems);
    } else if (changed.length > 0) this.options.onChange(changed);
  }

  private settle(): void {
    this.setStatus(this.isWaiting() ? 'waiting' : this.isActive ? 'running' : 'idle');
  }
  private isWaiting(): boolean {
    return this.allItems.some((item) => 'state' in item && item.state === 'waiting');
  }
  private isLatest(item: ItemOf<'plan'>): boolean {
    return item.version === this.options.store.planVersions(this.meta.id).at(-1);
  }
  /** 伏せて見せた選択肢を、CLIが知っている元の文へ戻す。 */
  private toOriginal<T extends Exclude<Answer, { kind: 'plan' }>>(itemId: string, answer: T): T {
    const questions = this.questions.get(itemId);
    if (answer.kind !== 'question' || questions === undefined) return answer;
    const answers = Object.entries(answer.answers).map(([id, values]) => {
      const at = questions.shown.findIndex((q) => q.id === id);
      const restore = (value: string): string => {
        const picked = questions.shown[at]?.options.findIndex((o) => o.label === value) ?? -1;
        return questions.original[at]?.options[picked]?.label ?? value;
      };
      return [id, values.map(restore)];
    });
    return { ...answer, answers: Object.fromEntries(answers) as Record<string, string[]> };
  }
  private latestPlan(): ItemOf<'plan'> | undefined {
    return this.allItems.filter((item) => item.kind === 'plan').at(-1);
  }
  private waitingPlan(): ItemOf<'plan'> | undefined {
    const plan = this.latestPlan();
    return plan?.state === 'waiting' ? plan : undefined;
  }
  /** CLIは、起動し直した後や次の発言で、同じ番号を使い回すことがある。 */
  private itemId(id: string): string {
    return `${this.run}:${this.turn}:${id}`;
  }

  private notice(level: 'info' | 'error', text: string): void {
    this.put({ id: randomUUID(), kind: 'notice', level, text });
  }

  private put(item: Item): void {
    this.items.set(item.id, item);
    // 書きかけの本文は、終わったときに1回だけ残す
    if (item.kind !== 'text' || item.done) this.options.store.appendItem(this.meta.id, item);
    this.options.onChange([item]);
  }

  private setStatus(state: Status): void {
    this.state = state;
    this.updateMeta({ running: this.isActive });
  }

  private updateMeta(change: Partial<ConversationMeta>): void {
    this.meta = { ...this.meta, ...change };
    this.options.store.writeMeta(this.meta);
    this.options.onChange([]);
  }
}

/** CLIの記録から、この返事を探すための印。 */
export function markerOf(itemId: string): string {
  return `［返事の番号 ${itemId}］`;
}

function replyText(item: ItemOf<'plan'>, answer: Extract<Answer, { kind: 'plan' }>): string {
  const head = answer.approve
    ? `計画の第${item.version}版を承認する。計画のとおりに進める。`
    : `計画の第${item.version}版を差し戻す。まだ変更はせず、指摘を反映した計画を出し直す。`;
  return [head, answer.comment, markerOf(item.id)].filter((line) => line !== '').join('\n\n');
}

/** 残す形の答え。書かれた認証情報は伏せる。CLIへも伏せた形で届く。 */
function keep(answer: Answer): Answer {
  if (answer.kind === 'plan') return { ...answer, comment: redact(answer.comment) };
  if (answer.kind === 'permission') return answer;
  const answers = Object.entries(answer.answers).map(([id, values]) => [id, values.map(redact)]);
  return { kind: 'question', answers: Object.fromEntries(answers) as Record<string, string[]> };
}

function redactQuestion(question: Question): Question {
  const labels = question.options.map((o) => redact(o.label));
  return {
    ...question,
    text: redact(question.text),
    options: question.options.map(({ description }, i) => {
      const label = labels[i] ?? '';
      // 伏せたら同じ文になった選択肢を、選び分けられるようにする
      const isUnique = labels.indexOf(label) === labels.lastIndexOf(label);
      return {
        label: isUnique ? label : `${label}（${i + 1}）`,
        ...(description === undefined ? {} : { description: redact(description) }),
      };
    }),
  };
}
