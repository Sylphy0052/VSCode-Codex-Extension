/** 1つの会話。CLIからの出来事を画面の項目に変え、承認を1回だけ届け、全部を残す。 */
import { randomUUID } from 'node:crypto';
import {
  CLI_NAMES,
  type Answer,
  type Item,
  type ItemOf,
  type Mode,
  type Question,
  type SavedStatus,
  type Status,
  type WaitingRequest,
} from '../shared/model';
import type { AgentEvent, AgentProvider, AgentSession, PlanAnswer } from './agent';
import { PlanDelivery } from './plan/delivery';
import { redact, redactAndCut } from './redact';
import { OWNER_STALE_MS, type ConversationMeta, type ConversationStore } from './store';

const MAX_OUTPUT = 20_000;
const MAX_TITLE = 40;
/** 中断を頼んでから、CLIが終わりを知らせるのを待つ時間。過ぎたらCLIごと止める。 */
export const INTERRUPT_MS = 10_000;
/** 何も動いていないCLIを止めるまでの時間。次の発言で開き直す。 */
export const REST_MS = 30 * 60_000;
/** 作業が続いている間に、最後に動いた時刻を書き直す間隔。 */
const SAVE_ACTIVE_MS = 30_000;
const MAX_WAITING_TITLE = 200;
const NEWER_PLAN = '新しい版が届いている。最新の版に答える';
const OTHER_OWNER = '別のウィンドウがこの会話を動かしている';

export type NewConversation = Pick<ConversationMeta, 'cli' | 'cwd'>;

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
  /** 届いている途中の本文。伏せる前の全文を持たないと、分かれて届いた認証情報を見落とす。 */
  private readonly partial = new Map<string, string>();
  private state: Status = 'idle';
  private readonly plans: PlanDelivery;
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
    this.plans = new PlanDelivery({
      store: options.store,
      provider: options.provider,
      info: () => this.meta,
      plans: () => this.allItems.filter((item) => item.kind === 'plan'),
      put: (item) => this.put(item),
      notice: (level, text) => this.notice(level, text),
      holdOwner: () => this.holdOwner(),
      reply: (itemId, answer) => this.replyToPlan(itemId, answer),
      forget: (itemId) => void this.requests.delete(itemId),
    });
  }

  static create(start: NewConversation, options: ConversationOptions): Conversation {
    const createdAt = new Date().toISOString();
    const meta: ConversationMeta = {
      id: randomUUID(),
      cli: start.cli,
      cwd: start.cwd,
      title: '新しい会話',
      mode: 'default',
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
  /** 見ている画面が無くても、このウィンドウで続けるか。 */
  get isKept(): boolean {
    return (this.hasWorked || this.plans.isChecking) && this.state !== 'remote';
  }
  /** 今閉じると失われる作業。無ければundefined。 */
  get unfinished(): string | undefined {
    if (this.isActive) return '作業の途中';
    const count = this.session === undefined ? 0 : this.session.backgroundCount();
    if (count === undefined) return '裏の作業が残っているかを確かめられない';
    return count === 0 ? undefined : `裏の作業が${count}件残っている`;
  }

  /** 発言を送る。計画への返事を待っている間は、計画への指摘として届ける。 */
  send(text: string, mode: Mode): Refusal {
    if (!this.holdOwner()) return OTHER_OWNER;
    if (this.plans.isChecking) return '前の返事が届いたかを確かめている。少し待ってから送る';
    if (this.options.provider === undefined) {
      return `${CLI_NAMES[this.meta.cli]}は、まだつながっていない`;
    }
    const plan = this.plans.waiting();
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
    if (this.state === 'remote') {
      this.pollRemote();
      return;
    }
    if (!this.holdOwner()) return;
    for (const item of this.items.values()) {
      if (!('state' in item) || item.state !== 'waiting') continue;
      if (this.options.store.readDecision(this.meta.id, item.id)) this.applyDecision(item.id);
    }
    this.restIfIdle();
  }

  /** 届いたか確かめられなかった決定を、利用者の判断で送り直すか、届いた物として扱う。 */
  redeliver(itemId: string, shouldSend: boolean): void {
    const item = this.items.get(itemId);
    if (item?.kind === 'plan') this.plans.redeliver(item, shouldSend);
  }

  interrupt(): void {
    if (this.session === undefined || !this.isActive) return;
    clearTimeout(this.interruptTimer);
    this.interruptTimer = setTimeout(() => {
      if (!this.holdOwner()) return;
      this.dropSession();
      this.onEnd(true);
    }, INTERRUPT_MS);
    this.interruptTimer.unref();
    // 終わりがこの場で届くことがある。後からタイマーを張ると、次の作業を止めてしまう
    this.session.interrupt();
  }

  /** 利用者が閉じた。途中の作業を止め、閉じたと残す。承認待ちの計画は、開き直せば答えられる。 */
  close(): Refusal {
    if (!this.holdOwner()) return OTHER_OWNER;
    this.dropSession();
    this.onEnd(true);
    // 許可と質問は、応答が終わった後に下位のエージェントから届くこともある
    this.expireRequests();
    if (this.state === 'waiting') this.settle();
    this.updateMeta({ closed: true });
    this.dispose();
    return undefined;
  }

  /** CLIを止めて手放す。残した記録から、また開ける。 */
  dispose(): void {
    this.plans.stopChecking();
    clearTimeout(this.interruptTimer);
    this.dropSession();
    if (this.state !== 'remote') {
      this.options.store.releaseOwner(this.meta.id, this.options.owner);
    }
  }

  /** 動かしているのがこのウィンドウか。ほかが引き取っていれば手放す。CLIへ送る前に必ず確かめる。 */
  private holdOwner(): boolean {
    if (this.state === 'remote') return false;
    if (this.options.store.touchOwner(this.meta.id, this.options.owner)) {
      this.heldAt = Date.now();
      return true;
    }
    // 長く止まっている間に引き取られた。記録は新しい持ち主の物なので、ここからは書かない
    this.state = 'remote';
    this.plans.abandon();
    this.isActive = false;
    clearTimeout(this.interruptTimer);
    this.dropSession();
    this.options.onChange([]);
    return false;
  }

  /** 応答も返事待ちも裏の作業も無いまま時間がたったら、CLIだけを止める。 */
  private restIfIdle(): void {
    if (this.session === undefined) return;
    const now = Date.now();
    if (this.isActive || this.isWaiting() || this.session.backgroundCount() !== 0)
      this.busyAt = now;
    const last = Math.max(this.busyAt, Date.parse(this.meta.lastActiveAt));
    if (now - last >= REST_MS) this.dropSession();
  }

  private restore(): void {
    const wasStopped = this.meta.running || this.meta.status === 'failed';
    this.expireRequests();
    this.plans.repair();
    for (const item of this.items.values()) {
      if (item.kind === 'text' && !item.done) this.put({ ...item, done: true });
      if (item.kind === 'tool' && item.status === 'running')
        this.put({ ...item, status: 'failed' });
    }
    if (this.meta.running) {
      this.notice('info', '前回は作業の途中で閉じた。続けるときは「続けて」と送る');
    }
    this.settle();
    // 止まったままなのに、開いただけで済んだ物に見せない
    if (wasStopped && this.state === 'idle') this.setStatus('failed');
    this.plans.recover();
  }

  /** 記録した決定を画面へ映し、CLIへ届ける。 */
  private applyDecision(itemId: string): void {
    const item = this.items.get(itemId);
    const decision = this.options.store.readDecision(this.meta.id, itemId);
    if (item === undefined || decision === undefined) return;
    this.touch();
    if (item.kind === 'plan') {
      this.plans.apply(item);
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

  private replyToPlan(itemId: string, answer: PlanAnswer): void {
    const requestId = this.requests.get(itemId);
    this.requests.delete(itemId);
    const mode = answer.approve ? 'default' : 'plan';
    this.updateMeta({ mode });
    if (requestId !== undefined && this.session?.answer(requestId, answer) === true) {
      this.isActive = true;
      this.settle();
    } else this.transmit(answer.text, mode);
  }

  private transmit(text: string, mode: Mode): void {
    this.turn += 1;
    this.isActive = true;
    this.touch();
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
    this.hasWorked = true;
    const isCurrent = (): boolean => this.run === run;
    this.session = provider.start({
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

  private dropSession(): void {
    this.run = '';
    this.session?.stop();
    this.session = undefined;
    this.requests.clear();
    this.questions.clear();
    this.partial.clear();
    this.plans.lose();
  }

  private handle(event: AgentEvent): void {
    // これより長く確かめていないと、ほかのウィンドウが引き取っていることがある
    if (Date.now() - this.heldAt > OWNER_STALE_MS && !this.holdOwner()) return;
    this.touch();
    if (event.type !== 'failure' && event.type !== 'withdrawn') this.plans.onReply();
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
    const item = this.plans.receive(event);
    this.ask(event.requestId, item);
    this.options.onPlan(item.version);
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
    this.plans.lose();
    this.setStatus(this.plans.waiting() === undefined ? 'failed' : 'waiting');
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

  private setStatus(status: SavedStatus): void {
    this.state = status;
    this.updateMeta({ running: this.isActive, status, waiting: this.waitingRequests() });
  }

  private waitingRequests(): WaitingRequest[] {
    const since = new Date().toISOString();
    return this.allItems.flatMap((item) => {
      if (!('state' in item) || item.state !== 'waiting') return [];
      const known = this.meta.waiting.find(({ itemId }) => itemId === item.id);
      const title = item.kind === 'question' ? (item.questions[0]?.text ?? '') : item.title;
      // 項目の文は、伏せてから残してある
      const shown = title.slice(0, MAX_WAITING_TITLE);
      return [known ?? { itemId: item.id, kind: item.kind, title: shown, since }];
    });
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
