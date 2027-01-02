/** Codex。`codex app-server`とJSON-RPCで話す（0.179.0で確かめた形）。 */
import { randomUUID } from 'node:crypto';
import type { Choice, Mode, Question } from '../../shared/model';
import type {
  AgentAnswer,
  AgentProvider,
  AgentSession,
  AgentStart,
  BackgroundTask,
  FinishedTask,
} from '../agent';
import { pathsOf } from '../edits';
import type { ImageFile } from '../images';
import { PLAN_GUIDE } from '../plan/guide';
import { commandOf } from '../speech';
import { missingReason, findCommand, tellHandOff } from './command';
import { answerText } from './answerText';
import { askCodex } from './codexAsk';
import { greetCodex, listCodex, readCodex, wasDelivered } from './codexHistory';
import { ReviewDoor } from './codexDoor';
import {
  onDemandServers,
  openedPermission,
  peerServer,
  permissionSettings,
  requireTyping,
  TRUST_ARGS,
} from './codexPermissions';
import { CodexRequests } from './codexRequests';
import { hasRules, ruleFolders } from './codexSight';
import { CodexTitle } from './codexTitle';
import { CodexWork } from './codexWork';
import { COMPACT, inputOf, toInput, whyNotSay } from './codexInput';
import { catalogCodex, pickModel, readModels, type CodexModels } from './codexModels';
import { describeItem, toAsides } from './codexItems';
import { NO_PICTURE, pictureOf } from './codexPicture';
import { list, record, text, type Raw } from './raw';
import { Freezer } from './codexFreeze';
import { APPROVE } from './speaking';
import { CodexUsage } from './codexUsage';
import { Rpc, type Connect, type RequestId } from './rpc';
import { usageCodex } from './usage';

export interface CodexOptions {
  command(): string;
  connect?: Connect;
  /** 計画への返事を待つ間の印を置く場所。 */
  folder: string;
  /** 道具を使う前の審査の、入口のスクリプト。 */
  hook: string;
}

const MISSED =
  '道具を使う前の審査を通らずに動いた操作があるので、止めた。次に送る発言は、ほかの権限を選んで続ける';

/**
 * 自動の要約が始まる量の、知らせてくる窓（modelContextWindow）に対する割合。
 * Codexは窓の90%で要約し、ふつうは窓の95%を知らせてくる（rust-v0.180.0の`ModelInfo`）。
 */
const COMPACT_RATE = 0.9 / 0.95;

/** Windowsの囲いは別の作りで、隠す設定と止め方を確かめていない。 */
const whyNoTrust = (platform: string = process.platform): string | undefined =>
  platform === 'win32' ? 'Windowsでは、囲いの効き方を確かめていない（WSLなら使える）' : undefined;

export function codexProvider(options: CodexOptions): AgentProvider {
  return {
    id: 'codex',
    canHandOff: process.platform !== 'win32',
    hasUsageBeforeEnd: true,
    canMissFinish: true,
    blocked: () => missingReason(options.command()),
    whyNotSay,
    trustBlocked: () => whyNoTrust(),
    start: (start) => new CodexSession(start, options),
    catalog: (cwd) => catalogCodex(options, cwd),
    usage: (cwd) => usageCodex(options, cwd),
    wasDelivered: ({ ref, marker }) => wasDelivered(ref, marker),
    listPast: (folders) => listCodex(options, folders),
    readPast: (past) => readCodex(options, past),
    ask: (query) => askCodex(options, query),
  };
}

class CodexSession implements AgentSession {
  private rpc!: Rpc;
  private mode: Mode;
  private ref: string | undefined;
  /** 会話を開き終えるまで待つための物。モードが変わるたびに作り直す。 */
  private opened: Promise<void>;
  /** 次の発言に付けるモデルと深さ。 */
  private model: Raw = {};
  private choice: Choice | undefined;
  /** 選べるモデルと、利用者の設定の値。会話を開くたびに読む。 */
  private models: CodexModels | undefined;
  /** 発言に付けたか、Codexが知らせたモデルと深さ。使えない名前でも知らせてくるので、答え始めるまで画面に出さない。 */
  private unconfirmed: { model: string; effort: string | undefined } | undefined;
  /** プロセスを作り直すたびに進める。前のプロセスから遅れて届いた物と、要求の番号の重なりを見分ける。 */
  private run = 0;
  private turnId: string | undefined;
  private plan: string | undefined;
  private isInterrupting = false;
  /** Codexがまだ受け付けていない発言があるか。 */
  private isUnsent = false;
  /** 作業を続けたまま聞いてきた質問。答えは、作業の途中への発言か、次の発言として送る。 */
  private readonly asides = new Map<string, Question[]>();
  /** 応答の途中へ伝えて、Codexがまだ読んでいない指示。 */
  private readonly told = new Set<string>();
  /** 作業の途中へ送っていて、届いたかがまだ分からない答えの数。 */
  private steering = 0;
  /** 途中へ送れなかった答え。 */
  private lost: string[] = [];
  /** 質問か、送っている答えが残っているので、まだ知らせていない終わり。 */
  private isHeld = false;
  private hasSession = false;
  /** 利用者の設定で、自動の要約が始まる量。 */
  private compactAt: number | undefined;
  /** 利用者の許可ルールを置ける場所。分からなければundefined。 */
  private rules: string[] | undefined;
  /** 計画への返事を待つ間、道具を断り、作業を止める物。 */
  private readonly freezer: Freezer;
  private readonly work: CodexWork;
  private readonly requests: CodexRequests;
  /** 「確認を省く」の、道具を使う前の審査の入口。 */
  private door: ReviewDoor | undefined;
  private readonly naming = new CodexTitle();
  /** 使った量。プロセスを作り直すと、前の累計が届き直す。 */
  private spending = new CodexUsage();

  constructor(
    private readonly start: AgentStart,
    private readonly options: CodexOptions,
  ) {
    this.mode = start.mode;
    this.ref = start.resume;
    this.work = new CodexWork(start, () => this.ref);
    this.requests = new CodexRequests(start, {
      rpc: () => this.rpc,
      run: () => this.run,
      mode: () => this.mode,
      hasRules: () => hasRules(this.rules),
      isFrozen: () => this.freezer.isOn,
      isInterrupting: () => this.isInterrupting,
      nameOf: (threadId) => this.work.nameOf(threadId),
    });
    this.freezer = new Freezer(options.folder, {
      call: (method, params) => this.rpc.call(method, params),
      threads: () => [...(this.ref === undefined ? [] : [this.ref]), ...this.work.threads()],
      isWorking: () => this.isWorking(),
      interrupt: () => {
        if (this.turnId !== undefined || this.isHeld) this.interrupt();
      },
      fail: (reason) => this.fail(new Error(reason)),
    });
    this.opened = this.open();
  }

  hasUnread(): boolean {
    return this.isUnsent;
  }

  send(message: string, mode: Mode, choice?: Choice, images: ImageFile[] = []): void {
    this.isInterrupting = false;
    this.isUnsent = true;
    this.freezer.end();
    this.choice = choice;
    if (mode !== this.mode) {
      // 計画中だけの制限は会話を開くときに決まるので、同じ会話を開き直す
      this.mode = mode;
      if (this.pid !== undefined) this.start.onLeave?.(this.pid);
      this.closeTitle();
      this.rpc.stop();
      this.opened = this.open();
    }
    const run = this.run;
    void this.opened.then(() => (run === this.run ? this.startTurn(message, images) : undefined));
  }

  answer(requestId: string, answer: AgentAnswer): boolean {
    const asides = this.asides.get(requestId);
    if (asides !== undefined && answer.kind === 'question') {
      this.asides.delete(requestId);
      return this.steer(answerText(asides, answer.answers));
    }
    // 計画は作業の終わりに出るので、返事は次の発言として送る
    return answer.kind === 'plan' ? false : this.requests.answer(requestId, answer);
  }

  /** 応答が始まる前と終わった後は渡せない。 */
  tell(id: string, message: string, images: ImageFile[] = []): boolean {
    const { turnId, run } = this;
    if (turnId === undefined) return false;
    this.told.add(id);
    this.rpc
      .call('turn/steer', {
        threadId: this.ref,
        expectedTurnId: turnId,
        clientUserMessageId: id,
        input: toInput(message, images),
      })
      .catch(() => {
        // 渡す直前に応答が終わると断られる
        if (run === this.run) this.onTold(id, false);
      });
    return true;
  }
  private onTold(id: string, isRead: boolean): void {
    if (this.told.delete(id)) this.start.emit({ type: 'told', id, isRead });
  }

  /** 質問への答えを送る。作業が先に終わっていれば、次の発言にする。 */
  private steer(message: string): boolean {
    const turnId = this.turnId;
    if (turnId === undefined) {
      this.isHeld = false;
      void this.startTurn(message, []);
      return true;
    }
    this.steering += 1;
    const settle = (isLost: boolean): void => {
      this.steering -= 1;
      if (isLost) {
        this.lost.push(message);
        // 動いている作業があれば、その終わりを待って送る。もう終わっていれば、送らずに知らせる
        if (!this.isHeld && this.turnId === undefined) this.reportLost();
      }
      if (this.isHeld) this.release();
    };
    const input = [{ type: 'text', text: message, text_elements: [] }];
    this.rpc.call('turn/steer', { threadId: this.ref, expectedTurnId: turnId, input }).then(
      () => settle(false),
      () => settle(true),
    );
    return true;
  }

  /** 止めてあった終わりを知らせるか、届かなかった答えで続ける。 */
  private release(): void {
    if (this.steering > 0) return;
    if (this.lost.length > 0) {
      this.isHeld = false;
      void this.startTurn(this.lost.splice(0).join('\n\n'), []);
    } else if (this.asides.size === 0) {
      this.isHeld = false;
      this.start.emit({ type: 'end', interrupted: false });
    }
  }

  /** 計画や失敗で終わると、届かなかった答えを送る先が無い。答えたままに見せない。 */
  private reportLost(): void {
    if (this.lost.length === 0) return;
    const note = `質問への答えが届かなかった。要るなら次の発言に書く。\n${this.lost.splice(0).join('\n')}`;
    this.start.emit({ type: 'text', id: `lost:${randomUUID()}`, text: note, part: 'full' });
  }

  private dropAsides(): void {
    this.asides.clear();
    this.lost = [];
    this.isHeld = false;
  }

  interrupt(): void {
    this.isInterrupting = true;
    if (this.isHeld) {
      this.dropAsides();
      this.start.emit({ type: 'end', interrupted: true });
      return;
    }
    if (this.turnId === undefined) return; // 始まったら、すぐ止める
    const params = { threadId: this.ref, turnId: this.turnId };
    // 終わりと重なると断られる。止まらないときは、会話の側が時間で打ち切る
    this.rpc.call('turn/interrupt', params).catch(() => undefined);
  }

  freeze(): void {
    this.requests.refuseAll();
    this.freezer.begin();
  }

  beforeStop(): void {
    this.closeTitle();
  }
  stop(): void {
    this.run += 1;
    this.freezer.stop();
    this.rpc.stop();
    this.requests.reset();
    this.door?.close();
  }

  get pid(): number | undefined {
    return this.rpc.pid;
  }

  isWorking(): boolean {
    return this.turnId !== undefined || this.work.size > 0;
  }
  backgroundCount(): number {
    return this.work.size;
  }
  background(): readonly BackgroundTask[] {
    return this.work.tasks;
  }
  finished(): readonly FinishedTask[] {
    return this.work.finished;
  }

  /** Codexは題を付けないので、残らない会話で軽いモデルに1回だけ頼む。 */
  title(request: string): Promise<string | undefined> {
    return this.naming.ask(this.rpc, this.start.cwd, request);
  }

  private open(): Promise<void> {
    this.run += 1;
    const run = this.run;
    const isCurrent = (): boolean => run === this.run;
    this.turnId = undefined;
    this.requests.reset();
    this.work.reset();
    this.spending = new CodexUsage();
    this.dropAsides();
    this.told.clear();
    this.steering = 0;
    this.freezer.reset();
    this.door?.close();
    this.door =
      this.mode === 'trust'
        ? new ReviewDoor(this.options.folder, this.options.hook, (message, signal) =>
            this.requests.onHook(message, signal),
          )
        : undefined;
    this.rpc = new Rpc({
      command: findCommand(this.options.command()) ?? this.options.command(),
      args: [
        'app-server',
        ...(this.door === undefined ? [] : TRUST_ARGS),
        ...this.freezer.args(this.door === undefined ? [] : [this.door.hook]),
      ],
      cwd: this.start.cwd,
      environment: tellHandOff(process.env, this.start.willHandOff),
      ...(this.options.connect === undefined ? {} : { connect: this.options.connect }),
      onNotification: (method, params) => {
        if (isCurrent()) this.onNotification(method, params);
      },
      onRequest: (id, method, params) => {
        if (isCurrent()) this.onRequest(id, method, params);
      },
      onExit: ({ reason }) => {
        if (isCurrent()) this.start.emit({ type: 'failure', message: reason, fatal: true });
      },
    });
    return this.openThread(this.rpc).catch((error: unknown) => {
      if (!isCurrent()) return;
      this.fail(error);
    });
  }

  private async openThread(rpc: Rpc): Promise<void> {
    const { door } = this;
    await door?.open();
    await greetCodex(rpc);
    if (door !== undefined) await requireTyping(rpc);
    const { cwd } = this.start;
    const read = await rpc.call('config/read', { cwd, includeLayers: true });
    const config = record(read['config']);
    this.rules = ruleFolders(read['layers'], cwd);
    const compactAt = config['model_auto_compact_token_limit'];
    this.compactAt = typeof compactAt === 'number' ? compactAt : undefined;
    const own = text(config['developer_instructions']);
    const [found] = list((await rpc.call('hooks/list', { cwds: [cwd] }))['data']);
    const { settings: allowed, guide } = permissionSettings(config, found, {
      ...{ mode: this.mode, freezer: this.freezer, cwd, door, hasRules: hasRules(this.rules) },
    });
    const settings: Raw = {
      cwd,
      // 既定ではAIが代わりに許可することがある。許可はいつも利用者がする
      approvalsReviewer: 'user',
      developerInstructions: `${own === '' ? '' : `${own}\n\n`}計画モードでの決まり:\n${PLAN_GUIDE}${guide === undefined ? '' : `\n\n${guide}`}`,
      ...allowed,
    };
    const { tools, servers: onDemand } = this.start;
    const mine = {
      ...(await peerServer(tools)),
      ...(await onDemandServers(onDemand, { config, found, mode: this.mode })),
    };
    if (Object.keys(mine).length > 0) {
      const base = record(settings['config']);
      const servers = { ...record(base['mcp_servers']), ...mine };
      settings['config'] = { ...base, mcp_servers: servers };
    }
    const opened =
      this.ref === undefined
        ? await rpc.call('thread/start', settings)
        : await rpc.call('thread/resume', { ...settings, threadId: this.ref, excludeTurns: true });
    const permission = openedPermission(opened, this.mode);
    this.models = await readModels(rpc, config);
    this.model = { model: opened['model'], reasoning_effort: opened['reasoningEffort'] ?? null };
    this.ref = text(record(opened['thread'])['id']);
    this.start.emit({ type: 'profile', permission });
  }

  private async startTurn(message: string, images: ImageFile[]): Promise<void> {
    this.plan = undefined;
    try {
      if (commandOf(message)?.name === COMPACT) {
        await this.rpc.call('thread/compact/start', { threadId: this.ref });
        this.isUnsent = false;
        return;
      }
      const input = await inputOf(this.rpc, this.start.cwd, message, images);
      // 1度も選んでいない会話は、Codexが使っている物のまま続ける
      if (this.choice !== undefined && this.models !== undefined) {
        this.model = pickModel(this.models, this.choice);
      }
      this.unconfirmed = {
        model: text(this.model['model']),
        effort: text(this.model['reasoning_effort']) || undefined,
      };
      await this.rpc.call('turn/start', {
        threadId: this.ref,
        input,
        collaborationMode: {
          // 編集を任せるかは、会話を開くときの範囲で決めてある。Codexのモードには無い
          mode: this.mode === 'plan' ? 'plan' : 'default',
          settings: { ...this.model, developer_instructions: null },
        },
      });
      this.isUnsent = false;
    } catch (error) {
      this.fail(error);
    }
  }

  private onTurn(id: string): void {
    this.turnId = id;
    this.work.onTurn();
    this.isUnsent = false;
    // 下位のエージェントの結果で、Codexが自分から続けることがある
    this.isHeld = false;
    // 発言が1つも無い会話は記録が残らず、続きから開けない
    if (!this.hasSession && this.ref !== undefined) this.start.onSession(this.ref);
    this.hasSession = true;
    if (this.isInterrupting || this.freezer.isOn) this.interrupt();
    else this.start.emit({ type: 'begin' });
  }

  /** 続けられない失敗。計画中の制限が無いまま進めないよう、プロセスごと止める。 */
  private fail(error: unknown): void {
    this.stop();
    const reason = error instanceof Error ? error.message : String(error);
    this.start.emit({ type: 'failure', message: `Codex: ${reason}`, fatal: true });
  }

  /** 題の応答が終わったか、途中で止める。量が届いていなければ、分からなかったと知らせる。 */
  private closeTitle(): void {
    if (!this.naming.isPending) return;
    this.naming.isPending = false;
    const models = [{ model: this.naming.model, isUnknown: true as const }];
    this.start.emit({ type: 'spent', purpose: 'title', models });
  }

  /** 下位のエージェントの分も、この会話の分にする。 */
  private countTokens(method: string, params: Raw): void {
    const tokens = this.spending.watch(method, params);
    if (tokens === undefined) return;
    const id = text(params['threadId']);
    if (this.naming.owns(id)) {
      this.naming.isPending = false;
      const models = [{ model: this.naming.model, ...tokens }];
      this.start.emit({ type: 'spent', purpose: 'title', models });
      return;
    }
    // この会話のモデルは、答え始めたときに知らせてある
    const model = id === this.ref ? '' : this.spending.modelOf(id);
    this.start.emit({ type: 'spent', models: [{ model, ...tokens }] });
  }

  private onNotification(method: string, params: Raw): void {
    this.countTokens(method, params);
    if (method === 'serverRequest/resolved') {
      this.requests.withdraw(params['requestId'] as RequestId);
      return;
    }
    const item = record(params['item']);
    if (this.naming.owns(params['threadId'])) {
      this.naming.watch(method, item);
      if (method === 'turn/completed') this.closeTitle();
      return;
    }
    if (this.requests.watch(item)) {
      this.fail(new Error(MISSED));
      return;
    }
    this.freezer.watch(method, params);
    this.work.watch(method, params, item, this.turnId === undefined);
    // 下位のエージェントは別の会話として届く。細かい経過は出さない
    if (params['threadId'] !== this.ref) return;
    switch (method) {
      case 'thread/settings/updated': {
        const now = record(params['threadSettings']);
        const effort = text(now['effort']) || undefined;
        this.unconfirmed = { model: text(now['model']), effort };
        break;
      }
      case 'thread/tokenUsage/updated':
        this.onTokens(record(params['tokenUsage']));
        break;
      case 'model/rerouted':
        this.start.emit({ type: 'profile', model: text(params['toModel']) });
        break;
      case 'turn/started':
        this.onTurn(text(record(params['turn'])['id']));
        break;
      case 'item/agentMessage/delta':
        this.start.emit({
          type: 'text',
          id: text(params['itemId']),
          text: text(params['delta']),
          part: 'delta',
        });
        break;
      case 'item/started':
        this.onItem(item, false);
        break;
      case 'item/completed':
        this.onItem(item, true);
        break;
      case 'turn/completed':
        this.onTurnEnd(record(params['turn']));
        break;
    }
  }

  /** 合計は、送るたびに積み上がる課金の量。会話の長さは、最後の1回の量で分かる。 */
  private onTokens(usage: Raw): void {
    const used = record(usage['last'])['totalTokens'];
    const max = usage['modelContextWindow'];
    if (typeof used !== 'number') return;
    // 利用者の設定は、Codexの決めた量より大きくはできない
    const limits = [this.compactAt, typeof max === 'number' ? max * COMPACT_RATE : undefined];
    const known = limits.filter((limit): limit is number => limit !== undefined && limit > 0);
    this.start.emit({
      ...{ type: 'context', used },
      ...(known.length === 0 ? {} : { compactAt: Math.floor(Math.min(...known)) }),
      ...(typeof max === 'number' ? { max } : {}),
    });
  }

  /** モデルが答え始めた。 */
  private confirmModel(): void {
    const { unconfirmed } = this;
    this.unconfirmed = undefined;
    if (unconfirmed !== undefined) this.start.emit({ type: 'profile', ...unconfirmed });
  }

  private onItem(item: Raw, isDone: boolean): void {
    const id = text(item['id']);
    if (item['type'] === 'userMessage') {
      this.onTold(text(item['clientId']), true);
      return;
    }
    this.confirmModel();
    if (item['type'] === 'agentMessage') {
      const questions = toAsides(item);
      if (questions.length > 0) {
        if (!isDone) return;
        const requestId = `${this.run}:${id}`;
        this.asides.set(requestId, questions);
        this.start.emit({ type: 'question', requestId, questions });
        return;
      }
      if (isDone) this.start.emit({ type: 'text', id, text: text(item['text']), part: 'full' });
      return;
    }
    if (item['type'] === 'plan') {
      if (isDone) this.plan = text(item['text']);
      return;
    }
    const isApproval = item['server'] === this.start.tools?.name && item['tool'] === APPROVE;
    if (item['type'] === 'mcpToolCall' && isApproval && isDone) this.freezer.halt();
    const tool = describeItem(item, this.start.cwd);
    if (tool === undefined) return;
    const { edits, output: said, isFailed: hasFailed, ...shown } = tool;
    const isPicture = item['type'] === 'imageGeneration' && isDone && hasFailed !== true;
    const source = isPicture ? pictureOf(item) : undefined;
    const isLost = isPicture && source === undefined;
    const [output, isFailed] = isLost ? [NO_PICTURE, true] : [said, hasFailed];
    this.start.emit({
      type: 'tool',
      id,
      ...shown,
      ...pathsOf(edits),
      ...(isApproval ? { isApproval } : {}),
      ...(isDone && output !== undefined ? { output } : {}),
      status: !isDone ? 'running' : isFailed ? 'failed' : 'done',
    });
    if (source === undefined) return;
    const title = text(item['revisedPrompt']);
    this.start.emit({ type: 'image', id: `${id}:image`, source, title });
  }

  private onTurnEnd(turn: Raw): void {
    const id = text(turn['id']);
    if (id !== this.turnId) return;
    this.turnId = undefined;
    this.requests.endTurn(this.ref);
    const [plan, isInterrupted] = [this.plan, turn['status'] === 'interrupted'];
    this.plan = undefined;
    if (turn['status'] === 'failed') {
      this.reportLost();
      this.dropAsides();
      const reason = text(record(turn['error'])['message']) || '理由は不明';
      this.start.emit({ type: 'failure', message: `Codex: ${reason}`, fatal: false });
      return;
    }
    if (isInterrupted || plan !== undefined) {
      this.reportLost();
      this.dropAsides();
    } else {
      this.isHeld = true;
      this.release();
      return;
    }
    if (plan !== undefined && !isInterrupted) {
      this.start.emit({ type: 'plan', requestId: `plan:${id}`, markdown: plan });
    }
    this.start.emit({ type: 'end', interrupted: isInterrupted });
  }

  private onRequest(id: RequestId, method: string, params: Raw): void {
    if (this.naming.owns(params['threadId'])) {
      this.rpc.refuse(id, 'not supported');
      return;
    }
    this.requests.onRequest(id, method, params);
  }
}
