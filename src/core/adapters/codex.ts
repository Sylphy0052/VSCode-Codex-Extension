/** Codex。`codex app-server`とJSON-RPCで話す（0.179.0で確かめた形）。 */
import { readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { env as hostEnv } from 'node:process';
import type { Mode, Question } from '../../shared/model';
import type { AgentAnswer, AgentProvider, AgentSession, AgentStart } from '../agent';
import { PLAN_GUIDE } from '../plan/guide';
import { missingReason, findCommand } from './command';
import { answerText, describeItem, toAsides, toPermission, toQuestions } from './codexItems';
import { list, record, text, type Raw } from './raw';
import { Rpc, type Connect, type RequestId } from './rpc';

export interface CodexOptions {
  command(): string;
  connect?: Connect;
}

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
    start: (start) => new CodexSession(start, options),
    wasDelivered: ({ ref, marker }) => wasDelivered(ref, marker),
  };
}

const codexHome = (): string => hostEnv['CODEX_HOME'] ?? join(homedir(), '.codex');

/**
 * 計画中の設定。読むだけの範囲で動かし、範囲の外へ出る操作は必ず利用者に聞かせる。
 * - 利用者の許可ルール（`.rules`のallow）は、読むだけの指定を黙って抜ける。読めない場所を1つ含む権限の組にすると、
 *   ルールで許したコマンドも範囲の中で動く
 * - MCPの道具は範囲の外で動く。`writes`にすると、読むだけと名乗らない道具を使う前に聞く
 * - プラグインのMCPは1つずつ指定できないので、計画中は使わない
 */
function planSettings(config: Raw): Raw {
  const strict = (settings: unknown): Raw => ({
    default_tools_approval_mode: 'writes',
    tools: Object.fromEntries(
      Object.keys(record(record(settings)['tools'])).map((tool) => [
        tool,
        { approval_mode: 'writes' },
      ]),
    ),
  });
  const each = (group: unknown): [string, Raw][] =>
    Object.entries(record(group)).map(([name, settings]) => [name, strict(settings)]);
  const apps = each(config['apps']).filter(([name]) => name !== '_default');
  return {
    approvalPolicy: 'on-request',
    permissions: PLAN_PROFILE,
    config: {
      permissions: {
        [PLAN_PROFILE]: {
          filesystem: { ':root': 'read', [join(codexHome(), 'auth.json')]: 'deny' },
        },
      },
      mcp_servers: Object.fromEntries(each(config['mcp_servers'])),
      apps: {
        ...Object.fromEntries(apps),
        _default: { default_tools_approval_mode: 'writes' },
      },
      features: { plugins: false },
    },
  };
}

interface Waiting {
  id: RequestId;
  method: string;
  params: Raw;
}

class CodexSession implements AgentSession {
  private rpc!: Rpc;
  private mode: Mode;
  private ref: string | undefined;
  /** 会話を開き終えるまで待つための物。モードが変わるたびに作り直す。 */
  private opened: Promise<void>;
  private model: Raw = {};
  /** プロセスを作り直すたびに進める。前のプロセスから遅れて届いた物と、要求の番号の重なりを見分ける。 */
  private run = 0;
  private turnId: string | undefined;
  private plan: string | undefined;
  private isInterrupting = false;
  private readonly pending = new Map<string, Waiting>();
  /** 作業を続けたまま聞いてきた質問。答えは、作業の途中への発言として送る。 */
  private readonly asides = new Map<string, Question[]>();
  /** 変更の中身。許可の要求には番号しか無い。 */
  private readonly changes = new Map<string, Raw>();

  constructor(
    private readonly start: AgentStart,
    private readonly options: CodexOptions,
  ) {
    this.mode = start.mode;
    this.ref = start.resume;
    this.opened = this.open();
  }

  send(message: string, mode: Mode): void {
    this.isInterrupting = false;
    if (mode !== this.mode) {
      // 計画中だけの制限は会話を開くときに決まるので、同じ会話を開き直す
      this.mode = mode;
      this.rpc.stop();
      this.opened = this.open();
    }
    const run = this.run;
    void this.opened.then(() => (run === this.run ? this.startTurn(message) : undefined));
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
    const { id, method, params } = waiting;
    if (answer.kind === 'question') {
      const answers = Object.entries(answer.answers).map(([key, values]) => [
        key,
        { answers: values },
      ]);
      return this.rpc.respond(id, { answers: Object.fromEntries(answers) as Raw });
    }
    return this.rpc.respond(id, decision(method, params, answer.allow));
  }

  private steer(message: string): boolean {
    if (this.turnId === undefined) return false;
    const input = [{ type: 'text', text: message, text_elements: [] }];
    this.rpc
      .call('turn/steer', { threadId: this.ref, expectedTurnId: this.turnId, input })
      .catch((error: unknown) => {
        const reason = error instanceof Error ? error.message : String(error);
        const text = `Codex: 答えが届かなかった。発言として送り直す（${reason}）`;
        this.start.emit({ type: 'failure', message: text, fatal: false });
      });
    return true;
  }

  interrupt(): void {
    this.isInterrupting = true;
    if (this.turnId === undefined) return; // 始まったら、すぐ止める
    const params = { threadId: this.ref, turnId: this.turnId };
    this.rpc.call('turn/interrupt', params).catch((error: unknown) => this.fail(error));
  }

  stop(): void {
    this.run += 1;
    this.rpc.stop();
  }

  private open(): Promise<void> {
    this.run += 1;
    const run = this.run;
    const isCurrent = (): boolean => run === this.run;
    this.turnId = undefined;
    this.pending.clear();
    this.asides.clear();
    this.rpc = new Rpc({
      command: findCommand(this.options.command()) ?? this.options.command(),
      args: ['app-server'],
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
    await rpc.call('initialize', {
      clientInfo: { name: 'agent-sessions', title: 'Agent Sessions', version: '2' },
      capabilities: { experimentalApi: true },
    });
    rpc.notify('initialized');
    const { cwd } = this.start;
    const config = record((await rpc.call('config/read', { cwd, includeLayers: false }))['config']);
    const own = text(config['developer_instructions']);
    const settings: Raw = {
      cwd,
      // 既定ではAIが代わりに許可することがある。許可はいつも利用者がする
      approvalsReviewer: 'user',
      developerInstructions: `${own === '' ? '' : `${own}\n\n`}計画モードでの決まり:\n${PLAN_GUIDE}`,
      ...(this.mode === 'plan' ? planSettings(config) : workSettings(config)),
    };
    const opened =
      this.ref === undefined
        ? await rpc.call('thread/start', settings)
        : await rpc.call('thread/resume', { ...settings, threadId: this.ref, excludeTurns: true });
    const active = text(record(opened['activePermissionProfile'])['id']);
    if (this.mode === 'plan' && active !== PLAN_PROFILE) {
      throw new Error('計画中に変更を止める設定が効かなかった');
    }
    this.model = { model: opened['model'], reasoning_effort: opened['reasoningEffort'] ?? null };
    const ref = text(record(opened['thread'])['id']);
    this.ref = ref;
    this.start.onSession(ref);
  }

  private async startTurn(message: string): Promise<void> {
    this.plan = undefined;
    try {
      const { turn } = await this.rpc.call('turn/start', {
        threadId: this.ref,
        input: [{ type: 'text', text: message, text_elements: [] }],
        collaborationMode: {
          mode: this.mode,
          settings: { ...this.model, developer_instructions: null },
        },
      });
      this.onTurn(text(record(turn)['id']));
    } catch (error) {
      this.fail(error);
    }
  }

  private onTurn(id: string): void {
    if (this.turnId === id) return;
    this.turnId = id;
    if (this.isInterrupting) this.interrupt();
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
    // 下位のエージェントは別の会話として届く。細かい経過は出さない
    if (params['threadId'] !== this.ref) return;
    switch (method) {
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
        this.onItem(record(params['item']), false);
        break;
      case 'item/completed':
        this.onItem(record(params['item']), true);
        break;
      case 'turn/completed':
        this.onTurnEnd(record(params['turn']));
        break;
    }
  }

  private onItem(item: Raw, isDone: boolean): void {
    const id = text(item['id']);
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
    if (item['type'] === 'fileChange') this.changes.set(id, item);
    const tool = describeItem(item, this.start.cwd);
    if (tool === undefined) return;
    const { output, isFailed, ...shown } = tool;
    this.start.emit({
      type: 'tool',
      id,
      ...shown,
      ...(isDone && output !== undefined ? { output } : {}),
      status: !isDone ? 'running' : isFailed ? 'failed' : 'done',
    });
  }

  private onTurnEnd(turn: Raw): void {
    const id = text(turn['id']);
    if (this.turnId !== undefined && id !== this.turnId) return;
    this.turnId = undefined;
    this.pending.clear();
    this.asides.clear();
    this.changes.clear();
    const [plan, isInterrupted] = [this.plan, turn['status'] === 'interrupted'];
    this.plan = undefined;
    if (turn['status'] === 'failed') {
      const reason = text(record(turn['error'])['message']) || '理由は不明';
      this.start.emit({ type: 'failure', message: `Codex: ${reason}`, fatal: false });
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
    const change = this.changes.get(text(params['itemId']));
    const shown = toPermission(method, params, change, this.start.cwd);
    if (shown === undefined) {
      this.rpc.refuse(id, 'not supported');
      return;
    }
    this.pending.set(key, { id, method, params });
    this.start.emit({ type: 'permission', requestId: key, ...shown });
  }
}

/** 承認の後の設定。利用者の設定に従う。会話を続けると前の範囲が残るので、はっきり指定する。 */
function workSettings(config: Raw): Raw {
  return {
    approvalPolicy: config['approval_policy'] ?? 'on-request',
    sandbox: text(config['sandbox_mode']) || 'workspace-write',
  };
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
