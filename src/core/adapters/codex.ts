/** Codex。`codex app-server`とJSON-RPCで話す（0.179.0で確かめた形）。 */
import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { env as hostEnv } from 'node:process';
import type { AgentStatus, Choice, Mode, Question } from '../../shared/model';
import type { AgentAnswer, AgentProvider, AgentSession, AgentStart } from '../agent';
import { pathsOf } from '../edits';
import type { ImageFile } from '../images';
import { PLAN_ALTERNATIVE, PLAN_GUIDE, PLAN_ONLY_ELSEWHERE } from '../plan/guide';
import { commandOf } from '../speech';
import { missingReason, findCommand } from './command';
import { answerText } from './answerText';
import { askCodex, serversOff } from './codexAsk';
import { greetCodex, listCodex, readCodex } from './codexHistory';
import { COMPACT, inputOf, toInput, whyNotSay } from './codexInput';
import { catalogCodex, pickModel, readModels, type CodexModels } from './codexModels';
import { describeItem, toAsides, toPermission, toQuestions } from './codexItems';
import { list, record, text, toReason, type Raw } from './raw';
import { Freezer } from './codexFreeze';
import { APPROVE, SEND, toSpeaking } from './speaking';
import { Rpc, type Connect, type RequestId } from './rpc';
import { usageCodex } from './usage';

export interface CodexOptions {
  command(): string;
  connect?: Connect;
  /** 計画への返事を待つ間の印を置く場所。 */
  folder: string;
}

/** 題を付けるのに使う、軽いモデルの名前。一覧は新しい順なので、初めに合った物を使う。 */
const LIGHT_MODEL = /-(?:luna|mini|nano)\b/;
const TITLE_GUIDE =
  '依頼の文に、内容が分かる20字以内の題を、依頼と同じ言葉で付ける。依頼には答えず、道具も使わない。';
const TITLE_SCHEMA = {
  type: 'object',
  properties: { title: { type: 'string' } },
  required: ['title'],
  additionalProperties: false,
};

/** 計画中の権限の組の名前。 */
const PLAN_PROFILE = 'agent-sessions-plan';
/** 計画中は聞かずに断る要求。作業場所を変えるか、読むだけの範囲を広げる物。 */
const REFUSED_IN_PLAN = new Set([
  'item/fileChange/requestApproval',
  'item/permissions/requestApproval',
]);

export function codexProvider(options: CodexOptions): AgentProvider {
  return {
    id: 'codex',
    blocked: () => missingReason(options.command()),
    whyNotSay,
    start: (start) => new CodexSession(start, options),
    catalog: (cwd) => catalogCodex(options, cwd),
    usage: (cwd) => usageCodex(options, cwd),
    wasDelivered: ({ ref, marker }) => wasDelivered(ref, marker),
    listPast: (folders) => listCodex(options, folders),
    readPast: (past) => readCodex(options, past),
    ask: (query) => askCodex(options, query),
  };
}

const codexHome = (): string => hostEnv['CODEX_HOME'] ?? join(homedir(), '.codex');

/**
 * 計画中の設定。読むだけの範囲で動かし、範囲の外へ出る操作は必ず利用者に聞かせる。
 * - 利用者の許可ルール（`.rules`のallow）は、読むだけの指定を黙って抜ける。読めない場所を1つ含む権限の組にすると、
 *   ルールで許したコマンドも範囲の中で動く
 * - MCPの道具は範囲の外で動く。`writes`にすると、読むだけと名乗らない道具を使う前に聞く
 * - 利用者のPermissionRequestフックは、こちらへ聞く前に許可できる。計画中はそのフックだけを止める
 * - プラグインと外部のアプリは、道具ごとの許可をまとめて上書きできないので、計画中は使わない
 */
function planSettings(config: Raw, approvers: string[], hooks: Raw): Raw {
  const strict = (settings: unknown): Raw => ({
    default_tools_approval_mode: 'writes',
    tools: Object.fromEntries(
      Object.keys(record(record(settings)['tools'])).map((tool) => [
        tool,
        { approval_mode: 'writes' },
      ]),
    ),
  });
  const servers = Object.entries(record(config['mcp_servers']));
  return {
    approvalPolicy: 'on-request',
    permissions: PLAN_PROFILE,
    config: {
      permissions: {
        [PLAN_PROFILE]: {
          filesystem: { ':root': 'read', [join(codexHome(), 'auth.json')]: 'deny' },
        },
      },
      mcp_servers: Object.fromEntries(servers.map(([name, own]) => [name, strict(own)])),
      hooks: {
        ...hooks,
        state: {
          ...record(hooks['state']),
          ...Object.fromEntries(approvers.map((key) => [key, { enabled: false }])),
        },
      },
      features: { plugins: false, apps: false },
    },
  };
}

/** 許可を代わりに返せるフックの番号。止められない物があれば、計画を始めない。 */
function approversOf(found: Raw | undefined): string[] {
  const errors = found?.['errors'];
  if (!Array.isArray(found?.['hooks']) || (Array.isArray(errors) && errors.length > 0)) {
    throw new Error(
      `Codexのフックの一覧を読めないので、計画中に変更を止められない。${PLAN_ONLY_ELSEWHERE}`,
    );
  }
  const approvers = list(found['hooks']).filter((h) => h['eventName'] === 'permissionRequest');
  if (approvers.some((hook) => hook['isManaged'] === true)) {
    throw new Error(
      `組織が決めた、許可を代わりに返すフックがあるので、計画を始められない。${PLAN_ONLY_ELSEWHERE}`,
    );
  }
  return approvers.map((hook) => text(hook['key']));
}

const SANDBOXES: Record<string, string> = {
  readOnly: 'read-only',
  workspaceWrite: 'workspace-write',
  dangerFullAccess: 'danger-full-access',
};
/** 計画のほかの権限で、聞かずに動ける範囲。範囲の外へ出る操作は、利用者に聞く。 */
const RANGES: Record<Exclude<Mode, 'plan'>, string> = {
  default: 'read-only',
  edit: 'workspace-write',
};
const ASK = 'on-request';
/** 下位のエージェントの知らせの、Codexの言い方。話しかけただけの知らせでは変わらない。 */
const ACTIVITIES = new Map<string, AgentStatus>([
  ['started', 'running'],
  ['completed', 'done'],
  ['interrupted', 'stopped'],
]);
const TURN_ENDS = new Map<string, AgentStatus>([
  ['completed', 'done'],
  ['interrupted', 'stopped'],
  ['failed', 'failed'],
]);

interface Waiting {
  id: RequestId;
  method: string;
  params: Raw;
  /** 別の会話への送信なら、その中身。 */
  speech?: Raw;
}

interface Naming {
  id: string;
  answer: string;
  finish(title: string | undefined): void;
}

/** 形を決めて頼んだ返事から、題を取り出す。 */
function titleIn(answer: string): string | undefined {
  try {
    return text(record(JSON.parse(answer))['title']) || undefined;
  } catch {
    return undefined; // 途中で終わった
  }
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
  /** 題を付けるための、残らない会話。 */
  private naming: Naming | undefined;
  /** プロセスを作り直すたびに進める。前のプロセスから遅れて届いた物と、要求の番号の重なりを見分ける。 */
  private run = 0;
  private turnId: string | undefined;
  private plan: string | undefined;
  private isInterrupting = false;
  /** Codexがまだ受け付けていない発言があるか。 */
  private isUnsent = false;
  private readonly pending = new Map<string, Waiting>();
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
  /** 動いているコマンドと、下位のエージェントの会話。応答が終わっても残ることがある。 */
  private readonly working = new Set<string>();
  /** 下位のエージェント。鍵は、そのエージェントの会話の番号。 */
  private readonly agents = new Map<string, { name: string; status: AgentStatus }>();
  /** 利用者の設定で、自動の要約が始まる量。 */
  private compactAt: number | undefined;
  /** 変更の中身。許可の要求には番号しか無い。 */
  private readonly changes = new Map<string, Raw>();
  /** 計画への返事を待つ間、道具を断り、作業を止める物。 */
  private readonly freezer: Freezer;

  constructor(
    private readonly start: AgentStart,
    private readonly options: CodexOptions,
  ) {
    this.mode = start.mode;
    this.ref = start.resume;
    this.freezer = new Freezer(options.folder, {
      call: (method, params) => this.rpc.call(method, params),
      threads: () => [...(this.ref === undefined ? [] : [this.ref]), ...this.agents.keys()],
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
    const waiting = this.pending.get(requestId);
    // 計画は作業の終わりに出るので、返事は次の発言として送る
    if (waiting === undefined || answer.kind === 'plan') return false;
    this.pending.delete(requestId);
    const { id, method, params, speech } = waiting;
    if (speech !== undefined && answer.kind === 'permission' && answer.allow) {
      this.start.tools?.permit(speech);
    }
    if (answer.kind === 'question') {
      const answers = Object.entries(answer.answers).map(([key, values]) => [
        key,
        { answers: values },
      ]);
      return this.rpc.respond(id, { answers: Object.fromEntries(answers) as Raw });
    }
    return this.rpc.respond(id, decision(method, params, answer.allow));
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
    for (const { id, method, params } of this.pending.values()) {
      this.rpc.respond(id, refusal(method, params));
    }
    this.pending.clear();
    this.freezer.begin();
  }

  stop(): void {
    this.run += 1;
    this.freezer.stop();
    this.rpc.stop();
  }

  isWorking(): boolean {
    return this.turnId !== undefined || this.working.size > 0;
  }
  backgroundCount(): number {
    return this.working.size;
  }

  /** Codexは題を付けないので、残らない会話で軽いモデルに1回だけ頼む。 */
  async title(request: string): Promise<string | undefined> {
    const { rpc } = this;
    const models = list((await rpc.call('model/list', {}))['data']);
    const model = models.map(({ id }) => text(id)).find((id) => LIGHT_MODEL.test(id));
    if (model === undefined) return undefined;
    const { cwd } = this.start;
    const { config } = await rpc.call('config/read', { cwd, includeLayers: false });
    const opened = await rpc.call('thread/start', {
      cwd,
      ephemeral: true,
      model,
      // 依頼の文に何が書いてあっても、コマンドを動かさせない
      approvalPolicy: 'never',
      sandbox: 'read-only',
      baseInstructions: TITLE_GUIDE,
      config: {
        model_reasoning_effort: 'low',
        web_search: 'disabled',
        mcp_servers: serversOff(record(config)),
        agents: { enabled: false },
        tools: { view_image: false },
        features: { plugins: false, apps: false, hooks: false, shell_tool: false },
      },
    });
    const id = text(record(opened['thread'])['id']);
    const input = [{ type: 'text', text: `<request>\n${request}\n</request>`, text_elements: [] }];
    return new Promise((resolve, reject) => {
      this.naming = { id, answer: '', finish: resolve };
      rpc.call('turn/start', { threadId: id, input, outputSchema: TITLE_SCHEMA }).catch(reject);
    });
  }

  private onNaming(naming: Naming, method: string, item: Raw): void {
    if (method === 'item/completed' && item['type'] === 'agentMessage') {
      naming.answer = text(item['text']);
    }
    if (method === 'turn/completed') naming.finish(titleIn(naming.answer));
  }

  private open(): Promise<void> {
    this.run += 1;
    const run = this.run;
    const isCurrent = (): boolean => run === this.run;
    this.turnId = undefined;
    this.pending.clear();
    this.working.clear();
    // 前のプロセスと一緒に止まった
    for (const [id, { status }] of this.agents)
      if (status === 'running') this.onAgent(id, 'stopped');
    this.agents.clear();
    this.dropAsides();
    this.told.clear();
    this.steering = 0;
    this.freezer.reset();
    this.rpc = new Rpc({
      command: findCommand(this.options.command()) ?? this.options.command(),
      args: ['app-server', ...this.freezer.args],
      cwd: this.start.cwd,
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
    await greetCodex(rpc);
    const { cwd } = this.start;
    const config = record((await rpc.call('config/read', { cwd, includeLayers: false }))['config']);
    const compactAt = config['model_auto_compact_token_limit'];
    this.compactAt = typeof compactAt === 'number' ? compactAt : undefined;
    const own = text(config['developer_instructions']);
    const settings: Raw = {
      cwd,
      // 既定ではAIが代わりに許可することがある。許可はいつも利用者がする
      approvalsReviewer: 'user',
      developerInstructions: `${own === '' ? '' : `${own}\n\n`}計画モードでの決まり:\n${PLAN_GUIDE}`,
      ...(await this.permissions(rpc, config)),
    };
    const peers = await this.peerServer();
    if (peers !== undefined) {
      const base = record(settings['config']);
      const servers = { ...record(base['mcp_servers']), ...peers };
      settings['config'] = { ...base, mcp_servers: servers };
    }
    const opened =
      this.ref === undefined
        ? await rpc.call('thread/start', settings)
        : await rpc.call('thread/resume', { ...settings, threadId: this.ref, excludeTurns: true });
    const active = text(record(opened['activePermissionProfile'])['id']);
    if (this.mode === 'plan' && active !== PLAN_PROFILE) {
      throw new Error(`計画中に変更を止める設定が効かなかった。${PLAN_ALTERNATIVE}`);
    }
    const range = active || SANDBOXES[text(record(opened['sandbox'])['type'])];
    const policy = opened['approvalPolicy'];
    const permission = [range, typeof policy === 'string' ? policy : ''].filter(Boolean).join('・');
    if (this.mode !== 'plan' && permission !== `${RANGES[this.mode]}・${ASK}`) {
      throw new Error(`選んだ権限にならなかった（今は${permission}）。ほかの権限を選ぶ`);
    }
    this.models = await readModels(rpc, config);
    this.model = { model: opened['model'], reasoning_effort: opened['reasoningEffort'] ?? null };
    this.ref = text(record(opened['thread'])['id']);
    this.start.emit({ type: 'profile', permission });
  }

  /** 会話間のツールの受け口。設定ファイルには書かず、この会話を開くときだけ渡す。 */
  private async peerServer(): Promise<Raw | undefined> {
    const { tools } = this.start;
    if (tools === undefined) return undefined;
    const { url, token } = await tools.endpoint();
    return {
      [tools.name]: {
        url,
        http_headers: { Authorization: `Bearer ${token}` },
        // 送信だけは、いつもこちらへ聞かせる。ほかは相手の会話を変えない
        default_tools_approval_mode: 'approve',
        tools: { [SEND]: { approval_mode: 'prompt' } },
      },
    };
  }

  private async permissions(rpc: Rpc, config: Raw): Promise<Raw> {
    const [found] = list((await rpc.call('hooks/list', { cwds: [this.start.cwd] }))['data']);
    const hooks = this.freezer.hooks(list(found?.['hooks']));
    if (this.mode === 'plan') return planSettings(config, approversOf(found), hooks);
    return { approvalPolicy: ASK, sandbox: RANGES[this.mode], config: { hooks } };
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

  private onNotification(method: string, params: Raw): void {
    if (method === 'serverRequest/resolved') {
      const key = this.keyOf(params['requestId'] as RequestId);
      if (this.pending.delete(key)) this.start.emit({ type: 'withdrawn', requestId: key });
      return;
    }
    const item = record(params['item']);
    if (this.naming !== undefined && params['threadId'] === this.naming.id) {
      this.onNaming(this.naming, method, item);
      return;
    }
    // 許可の要求には中身が無い。下位のエージェントの変更も、見せられるように覚える
    if (item['type'] === 'fileChange') this.changes.set(text(item['id']), item);
    this.freezer.watch(method, params);
    this.watchWork(method, params, item);
    this.watchAgents(method, params, item);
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

  private watchWork(method: string, params: Raw, item: Raw): void {
    const mark = (id: string, isWorking: boolean): void => {
      if (isWorking) this.working.add(id);
      else this.working.delete(id);
    };
    if (item['type'] === 'commandExecution') mark(text(item['id']), method === 'item/started');
    if (method === 'thread/status/changed' && params['threadId'] !== this.ref) {
      mark(text(params['threadId']), record(params['status'])['type'] === 'active');
    }
  }

  /** 始まりは親の会話に、その後の細かい状態はエージェントの会話に届く。さらに下位の物も同じ形で届く。 */
  private watchAgents(method: string, params: Raw, item: Raw): void {
    const id = text(params['threadId']);
    if (item['type'] === 'subAgentActivity') {
      if (method !== 'item/started') return; // 同じ知らせが、すぐ後にもう1度届く
      const status = ACTIVITIES.get(text(item['kind']));
      if (status !== undefined) this.onAgent(text(item['agentThreadId']), status, item);
    } else if (method === 'turn/started') this.onAgent(id, 'running');
    else if (method === 'turn/completed') {
      this.onAgent(id, TURN_ENDS.get(text(record(params['turn'])['status'])) ?? 'unknown');
    }
  }
  private onAgent(id: string, status: AgentStatus, activity?: Raw): void {
    const known = this.agents.get(id);
    // 親から話しかけた知らせなどで、この会話そのものが相手として届くことがある
    if (id === this.ref || (known === undefined && activity === undefined)) return;
    const name = known?.name ?? (text(activity?.['agentPath']).replace(/^\/root\//, '') || id);
    if (known?.status === status) return;
    this.agents.set(id, { name, status });
    this.start.emit({ type: 'agent', id, name, status });
  }

  /** 合計は、送るたびに積み上がる課金の量。会話の長さは、最後の1回の量で分かる。 */
  private onTokens(usage: Raw): void {
    const used = record(usage['last'])['totalTokens'];
    const max = usage['modelContextWindow'];
    if (typeof used !== 'number') return;
    this.start.emit({
      ...{ type: 'context', used },
      ...(this.compactAt === undefined ? {} : { compactAt: this.compactAt }),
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
    const { output, isFailed, edits, ...shown } = tool;
    this.start.emit({
      type: 'tool',
      id,
      ...shown,
      ...pathsOf(edits),
      ...(isApproval ? { isApproval } : {}),
      ...(isDone && output !== undefined ? { output } : {}),
      status: !isDone ? 'running' : isFailed ? 'failed' : 'done',
    });
  }

  private onTurnEnd(turn: Raw): void {
    const id = text(turn['id']);
    if (id !== this.turnId) return;
    this.turnId = undefined;
    // 下位のエージェントの要求は、ここで応えないと待ち続ける
    for (const { id: asked, method, params } of this.pending.values()) {
      if (params['threadId'] !== this.ref) this.rpc.respond(asked, decision(method, params, false));
    }
    this.pending.clear();
    this.changes.clear();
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

  private keyOf(id: RequestId): string {
    return `${this.run}:${JSON.stringify(id)}`;
  }

  private onRequest(id: RequestId, method: string, params: Raw): void {
    if (this.naming !== undefined && params['threadId'] === this.naming.id) {
      this.rpc.refuse(id, 'not supported');
      return;
    }
    if (this.freezer.isOn) {
      this.rpc.respond(id, refusal(method, params));
      return;
    }
    if (this.mode === 'plan' && REFUSED_IN_PLAN.has(method)) {
      this.rpc.respond(id, decision(method, params, false));
      return;
    }
    const key = this.keyOf(id);
    if (method === 'item/tool/requestUserInput') {
      const questions = list(params['questions']);
      // 答えは会話の記録に残るので、秘密の入力は受けない
      if (questions.some((q) => q['isSecret'] === true)) {
        this.rpc.refuse(id, 'secret input is not supported');
        return;
      }
      this.pending.set(key, { id, method, params });
      this.start.emit({ type: 'question', requestId: key, questions: toQuestions(questions) });
      return;
    }
    const name = this.agents.get(text(params['threadId']))?.name;
    const agent = name === undefined ? {} : { agent: name };
    const { tools } = this.start;
    const meta = record(params['_meta']);
    if (
      tools !== undefined &&
      method === 'mcpServer/elicitation/request' &&
      params['serverName'] === tools.name &&
      meta['codex_approval_kind'] === 'mcp_tool_call'
    ) {
      const speech = record(meta['tool_params']);
      const speaking = toSpeaking(tools, text(meta['tool_name']), speech);
      if (speaking === undefined) {
        this.rpc.respond(id, decision(method, params, true));
        return;
      }
      this.pending.set(key, { id, method, params, speech });
      this.start.emit({ ...{ type: 'permission', requestId: key }, ...speaking, ...agent });
      return;
    }
    const change = this.changes.get(text(params['itemId']));
    const shown = toPermission(method, params, change, this.start.cwd);
    if (shown === undefined) {
      this.rpc.refuse(id, 'not supported');
      return;
    }
    this.pending.set(key, { id, method, params });
    const reason = toReason(text(params['reason']));
    const planning = this.mode === 'plan' ? { isPlanning: true } : {};
    this.start.emit({
      ...{ type: 'permission', requestId: key, ...shown },
      ...{ ...agent, ...reason, ...planning },
    });
  }
}

function decision(method: string, params: Raw, allow: boolean): Raw {
  switch (method) {
    case 'item/permissions/requestApproval':
      return { permissions: allow ? record(params['permissions']) : {}, scope: 'turn' };
    case 'mcpServer/elicitation/request':
      return { action: allow ? 'accept' : 'decline', content: allow ? {} : null, _meta: null };
    default:
      return { decision: allow ? 'accept' : 'decline' };
  }
}

/** 計画への返事を待つ間の断り方。質問には、答えが無いと返す。 */
const refusal = (method: string, params: Raw): Raw =>
  method === 'item/tool/requestUserInput' ? { answers: {} } : decision(method, params, false);

/** Codexの会話の記録に、送った文の印が残っているか。計画への返事は、いつも発言として送っている。 */
async function wasDelivered(
  ref: string,
  marker: string,
): Promise<'delivered' | 'missing' | 'unknown'> {
  const root = join(codexHome(), 'sessions');
  const name = (await readdir(root, { recursive: true })).find((f) => f.endsWith(`${ref}.jsonl`));
  if (name === undefined) return 'unknown';
  const log = await readFile(join(root, name), 'utf8');
  return hasUserText(log, marker) ? 'delivered' : 'missing';
}

export function hasUserText(log: string, marker: string): boolean {
  return log.split('\n').some((line) => {
    if (!line.includes(marker)) return false;
    try {
      const payload = record(record(JSON.parse(line))['payload']);
      return payload['type'] === 'message' && payload['role'] === 'user';
    } catch {
      return false; // 書いている途中の行
    }
  });
}
