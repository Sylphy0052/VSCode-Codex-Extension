/** Antigravity。`agy acp`とJSON-RPC（Agent Client Protocol）で話す（1.6.4で確かめた形）。 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Mode, Question } from '../../shared/model';
import type { AgentAnswer, AgentProvider, AgentSession, AgentStart } from '../agent';
import { PLAN_ALTERNATIVE, PLAN_GUIDE } from '../plan/guide';
import { answerText } from './answerText';
import { guardCall, isArtifact, releasedFile, seenFile } from './antigravityGuard';
import { findCommand, missingReason } from './command';
import { list, near, oneLine, record, showInput, text, toReason, type Raw } from './raw';
import { Rpc, type Connect, type RequestId } from './rpc';

/** 計画中の見張り。 */
export interface PlanGuard {
  /** 見張りの設定を置く場所。 */
  folder: string;
  /** 見張りの入口のスクリプト。 */
  script: string;
}
export interface AntigravityOptions {
  command(): string;
  connect?: Connect;
  guard: PlanGuard;
}

const BRAIN = join(homedir(), '.gemini', 'antigravity-cli', 'brain');
/** 見張りが動いた印を待つ長さ。印はモデルを呼ぶ前に置かれる。 */
const GUARD_WAIT_MS = 20_000;
/** CLIが付ける題を待つ長さ。短い応答では、題のほうが後に届く。 */
const TITLE_WAIT_MS = 15_000;
const planRequest = (cwd: string, guardFolder: string): string =>
  `計画モードでの決まり:\n${PLAN_GUIDE}\n\n調べるのにコマンドは要らない。ファイルを読む道具だけで調べ、計画は必ずimplementation_plan.mdに書き、承認を待つ。コマンドを断られても、計画は出す。\n作業場所は ${cwd} だけ。${guardFolder} は計画中の見張りの設定で、作業とは関係ないので見ない。`;
const PLAN_REMINDER =
  '計画がまだ届いていない。コマンドを使わず、分かっている範囲でimplementation_plan.mdに計画を書いて、承認を待って。';

export function antigravityProvider(options: AntigravityOptions): AgentProvider {
  return {
    id: 'antigravity',
    blocked: () => missingReason(options.command()),
    start: (start) => new AntigravitySession(start, options),
    wasDelivered: ({ ref, marker }) => wasDelivered(ref, marker),
  };
}

/** 途中で終わった理由。 */
const STOPS: Record<string, string> = {
  refusal: 'モデルが続けるのを断った',
  max_tokens: '応答が長さの上限に達した',
  max_turn_requests: '1回の発言で動ける回数の上限に達した',
};

interface Call {
  id: string;
  name: string;
  args: Raw;
  status: string;
}

/** 見張りのフックを、作業場所とは別のフォルダーに置く。利用者の設定と作業場所は書き換えない。 */
function writeGuard({ folder, script }: PlanGuard): void {
  const quote = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`;
  const run = [process.execPath, script, folder].map(quote).join(' ');
  const handler = { type: 'command', command: `ELECTRON_RUN_AS_NODE=1 ${run}`, timeout: 25 };
  const hooks = {
    'agent-sessions-plan': {
      PreInvocation: [handler],
      PreToolUse: [{ matcher: '*', hooks: [handler] }],
    },
  };
  mkdirSync(join(folder, '.agents'), { recursive: true });
  writeFileSync(join(folder, '.agents', 'hooks.json'), JSON.stringify(hooks, null, 2));
}

class AntigravitySession implements AgentSession {
  private rpc!: Rpc;
  private mode: Mode;
  private ref: string | undefined;
  private opened: Promise<void>;
  /** プロセスを作り直すたびに進める。前のプロセスから遅れて届いた物を捨てる。 */
  private run = 0;
  /** 発言のたびに進める。CLIの文の番号は、発言が変わると使い回される。 */
  private turn = 0;
  /** 会話を開く間は、過去のやり取りが流れてくる。 */
  private isOpening = true;
  private isInterrupting = false;
  private isGuarded = false;
  /** CLIが計画などの成果物を置く場所。見張りが受け取った物を使う。 */
  private artifacts = '';
  private guardTimer: NodeJS.Timeout | undefined;
  private planPath: string | undefined;
  /** 断った操作があるか。断ると、計画を出さずに終わることがある。 */
  private hasRefused = false;
  /** 計画を出すように促したか。1つの発言につき1回だけにする。 */
  private hasReminded = false;
  /** 利用者が許可した道具の番号。 */
  private readonly allowed = new Set<string>();
  private questions: Question[] | undefined;
  private questionCall = '';
  /** 作業が終わり、質問を画面に出して答えを待っているか。 */
  private isAsking = false;
  /** 届いた道具の番号と、始まった発言。次の発言が始まった後にも、終わったという知らせが届くことがある。 */
  private readonly known = new Map<string, number>();
  /** 終わっていない道具。裏のコマンドは、本文の後も残る。 */
  private readonly working = new Set<string>();
  /** 下位のエージェントか予約を使ったか。どちらも、終わったという知らせが届かない。 */
  private hasUntrackable = false;
  /** CLIが付けた題と、それを待っている相手。 */
  private named = '';
  private onNamed: () => void = () => undefined;
  /** 計画の前の、利用者が選んだモード。 */
  private ownMode: string | undefined;
  private readonly pending = new Map<string, { id: RequestId; params: Raw }>();

  constructor(
    private readonly start: AgentStart,
    private readonly options: AntigravityOptions,
  ) {
    this.mode = start.mode;
    this.ref = start.resume;
    this.opened = this.open();
  }

  send(message: string, mode: Mode): void {
    this.isInterrupting = false;
    if (mode !== this.mode) {
      // 計画中の見張りは起動のときに決まるので、同じ会話を開き直す
      this.mode = mode;
      this.rpc.stop();
      this.opened = this.open();
    }
    const run = this.run;
    void this.opened.then(() => {
      if (run !== this.run) return;
      // 会話を開いている間に中断した
      if (this.isInterrupting) this.start.emit({ type: 'end', interrupted: true });
      else void this.prompt(message, true);
    });
  }

  answer(requestId: string, answer: AgentAnswer): boolean {
    if (answer.kind === 'question') {
      const { questions } = this;
      const isCurrent = this.isAsking && requestId === this.questionId();
      if (questions === undefined || !isCurrent) return false;
      this.clearQuestions();
      void this.prompt(answerText(questions, answer.answers), false);
      return true;
    }
    const waiting = this.pending.get(requestId);
    // 計画は作業の終わりに出るので、返事は次の発言として送る
    if (waiting === undefined || answer.kind === 'plan') return false;
    this.pending.delete(requestId);
    if (answer.allow) this.allowed.add(text(record(waiting.params['toolCall'])['toolCallId']));
    else this.hasRefused = true;
    return this.choose(waiting, answer.allow);
  }

  interrupt(): void {
    this.isInterrupting = true;
    if (this.isAsking) {
      this.clearQuestions();
      this.start.emit({ type: 'end', interrupted: true });
      return;
    }
    // 決まりにより、取り消すときは待っている要求にも応える
    for (const { id } of this.pending.values()) {
      this.rpc.respond(id, { outcome: { outcome: 'cancelled' } });
    }
    this.pending.clear();
    if (this.ref !== undefined) this.rpc.notify('session/cancel', { sessionId: this.ref });
  }

  stop(): void {
    this.run += 1;
    clearTimeout(this.guardTimer);
    this.rpc.stop();
    if (this.ref !== undefined) rmSync(this.seen(), { force: true });
  }

  backgroundCount(): number | undefined {
    return this.hasUntrackable ? undefined : this.working.size;
  }

  /** CLIが自分で付けた題を使う。別に頼むと、その会話がCLIの一覧に残る。 */
  title(): Promise<string | undefined> {
    return new Promise((resolve) => {
      const finish = (): void => {
        clearTimeout(timer);
        resolve(this.named || undefined);
      };
      const timer = setTimeout(finish, TITLE_WAIT_MS);
      timer.unref();
      this.onNamed = finish;
      if (this.named !== '') finish();
    });
  }

  private open(): Promise<void> {
    this.run += 1;
    const run = this.run;
    const isCurrent = (): boolean => run === this.run;
    this.isOpening = true;
    this.pending.clear();
    this.working.clear();
    this.hasUntrackable = false;
    this.clearQuestions();
    this.setGuard();
    this.rpc = new Rpc({
      command: findCommand(this.options.command()) ?? this.options.command(),
      args: ['acp', ...(this.mode === 'plan' ? ['--add-dir', this.options.guard.folder] : [])],
      cwd: this.start.cwd,
      ...(this.options.connect === undefined ? {} : { connect: this.options.connect }),
      onNotification: (method, params) => {
        if (!isCurrent() || this.isOpening || method !== 'session/update') return;
        this.onUpdate(record(params['update']));
      },
      onRequest: (id, method, params) => {
        if (isCurrent()) this.onRequest(id, method, params);
      },
      onExit: ({ reason }) => {
        if (!isCurrent()) return;
        clearTimeout(this.guardTimer);
        this.start.emit({ type: 'failure', message: reason, fatal: true });
      },
    });
    return this.openSession(this.rpc).catch((error: unknown) => {
      if (isCurrent()) this.fail(error);
    });
  }

  /** 計画の間だけ見張りを効かせる。印が無ければ止める側に倒れる。 */
  private setGuard(): void {
    const { guard } = this.options;
    if (this.mode === 'plan') writeGuard(guard);
    if (this.ref === undefined) return;
    const released = releasedFile(guard.folder, this.ref);
    if (this.mode === 'plan') rmSync(released, { force: true });
    else if (existsSync(guard.folder)) writeFileSync(released, '');
  }

  private async openSession(rpc: Rpc): Promise<void> {
    await rpc.call('initialize', {
      protocolVersion: 1,
      clientInfo: { name: 'agent-sessions', title: 'Agent Sessions', version: '2' },
      clientCapabilities: {},
    });
    const place = { cwd: this.start.cwd, mcpServers: [] };
    const opened =
      this.ref === undefined
        ? await rpc.call('session/new', place)
        : await rpc.call('session/load', { ...place, sessionId: this.ref });
    const ref = this.ref ?? text(opened['sessionId']);
    this.ref = ref;
    this.start.onSession(ref);
    // 計画の間だけ切り替え、実行は利用者の設定のモードで進める
    const current = text(record(opened['modes'])['currentModeId']);
    if (current !== '' && current !== 'plan') this.ownMode ??= current;
    const wanted = this.mode === 'plan' ? 'plan' : (this.ownMode ?? 'default');
    if (wanted !== current) {
      await rpc.call('session/set_mode', { sessionId: ref, modeId: wanted });
    }
    this.isOpening = false;
  }

  /** 発言を送り、作業の終わりまで受け持つ。 */
  private async prompt(message: string, isFirst: boolean): Promise<void> {
    const run = this.run;
    this.turn += 1;
    const turn = this.turn;
    const isCurrent = (): boolean => run === this.run && turn === this.turn;
    this.clearQuestions();
    if (isFirst) {
      this.planPath = undefined;
      this.hasRefused = false;
      this.hasReminded = false;
    }
    if (this.mode === 'plan') this.watchGuard();
    const guide = planRequest(this.start.cwd, this.options.guard.folder);
    const parts = this.mode === 'plan' && isFirst ? [guide, message] : [message];
    try {
      const result = await this.rpc.call('session/prompt', {
        sessionId: this.ref,
        prompt: parts.map((part) => ({ type: 'text', text: part })),
      });
      if (isCurrent()) this.onTurnEnd(text(result['stopReason']));
    } catch (error) {
      if (!isCurrent()) return;
      clearTimeout(this.guardTimer);
      this.pending.clear();
      this.clearQuestions();
      const reason = error instanceof Error ? error.message : String(error);
      this.start.emit({ type: 'failure', message: `Antigravity: ${reason}`, fatal: false });
    }
  }

  /** 見張りが動いている印を待つ。フックが読み込まれないと、CLIは黙って道具を通す。 */
  private watchGuard(): void {
    this.isGuarded = false;
    clearTimeout(this.guardTimer);
    rmSync(this.seen(), { force: true });
    this.guardTimer = setTimeout(() => this.requireGuard(), GUARD_WAIT_MS);
  }
  private requireGuard(): boolean {
    if (!this.isGuarded && existsSync(this.seen())) {
      this.artifacts = readFileSync(this.seen(), 'utf8');
      this.isGuarded = this.artifacts !== '';
    }
    if (this.isGuarded) return true;
    this.fail(
      new Error(`計画中に変更を止める見張りが動かなかったので、止めた。${PLAN_ALTERNATIVE}`),
    );
    return false;
  }
  private seen(): string {
    return seenFile(this.options.guard.folder, this.ref ?? '');
  }

  private onTurnEnd(stopReason: string): void {
    clearTimeout(this.guardTimer);
    this.pending.clear();
    const isInterrupted = stopReason === 'cancelled' || this.isInterrupting;
    // 中断すると裏のコマンドも止まるが、終わったという知らせは届かないことがある
    if (isInterrupted) this.working.clear();
    if (this.questions !== undefined && !isInterrupted) {
      // 質問をすると、CLIは作業を終える。答えを送るまで、続いていることにする
      const { questions } = this;
      this.isAsking = true;
      this.start.emit({ type: 'question', requestId: this.questionId(), questions });
      return;
    }
    this.clearQuestions();
    if (!isInterrupted && stopReason !== 'end_turn') {
      const why = STOPS[stopReason] ?? stopReason;
      this.start.emit({ type: 'failure', message: `Antigravity: ${why}`, fatal: false });
      return;
    }
    const plan = isInterrupted ? undefined : this.readPlan();
    const canRemind = this.mode === 'plan' && this.hasRefused && !this.hasReminded;
    if (plan === undefined && canRemind && !isInterrupted) {
      this.hasReminded = true;
      void this.prompt(PLAN_REMINDER, false);
      return;
    }
    if (plan !== undefined) {
      const requestId = `plan:${this.run}:${this.turn}`;
      this.start.emit({ type: 'plan', requestId, markdown: plan });
    }
    this.start.emit({ type: 'end', interrupted: isInterrupted });
  }

  /** 計画は書いた後に直されることがあるので、作業の終わりのファイルを読む。 */
  private readPlan(): string | undefined {
    const path = this.planPath;
    if (this.mode !== 'plan' || path === undefined) return undefined;
    try {
      return readFileSync(path, 'utf8');
    } catch {
      return undefined; // 書き込みが断られたか失敗した
    }
  }

  private clearQuestions(): void {
    this.questions = undefined;
    this.isAsking = false;
  }

  private questionId(): string {
    return `question:${this.run}:${this.turn}`;
  }

  /** 続けられない失敗。見張りの無いまま進めないよう、プロセスごと止める。 */
  private fail(error: unknown): void {
    this.stop();
    const reason = error instanceof Error ? error.message : String(error);
    this.start.emit({ type: 'failure', message: `Antigravity: ${reason}`, fatal: true });
  }

  private onUpdate(update: Raw): void {
    switch (update['sessionUpdate']) {
      case 'agent_message_chunk': {
        // 質問の後の文は、質問の繰り返し
        if (this.questions !== undefined) return;
        const id = `${this.turn}:${text(update['messageId'])}`;
        const part = text(record(update['content'])['text']);
        this.start.emit({ type: 'text', id, text: part, part: 'delta' });
        break;
      }
      case 'tool_call':
      case 'tool_call_update':
        this.onTool(update);
        break;
      case 'session_info_update':
        this.named = text(update['title']) || this.named;
        if (this.named !== '') this.onNamed();
        break;
    }
  }

  private onTool(update: Raw): void {
    const [name, args] = [text(update['name']), record(update['args'])];
    const id = text(update['toolCallId']);
    const status = text(update['status']);
    const isDone = status === 'completed' || status === 'failed';
    const isNew = !this.known.has(id);
    if (isNew) this.known.set(id, this.turn);
    if (isDone) this.working.delete(id);
    else this.working.add(id);
    if (/subagent|schedule/.test(name)) this.hasUntrackable = true;
    if (name === 'ask_question') {
      if (isNew && !isDone) {
        this.questions = toQuestions(list(args['questions']));
        this.questionCall = id;
      } else if (status === 'failed' && id === this.questionCall && !this.isAsking) {
        this.clearQuestions();
      }
      return;
    }
    if (this.mode === 'plan' && this.checkPlanning({ id, name, args, status, isNew })) return;
    const output = isDone ? outputOf(update) : '';
    this.start.emit({
      type: 'tool',
      id,
      ...describeCall(name, args, this.start.cwd),
      ...(output === '' ? {} : { output }),
      status: !isDone ? 'running' : status === 'failed' || hasBadExit(update) ? 'failed' : 'done',
    });
  }

  /** 計画中の道具を確かめる。経過に出さなくてよい物ならtrueを返す。 */
  private checkPlanning(call: Call & { isNew: boolean }): boolean {
    const { id, name, args, status, isNew } = call;
    if (isNew && !this.requireGuard()) return true;
    const { artifacts } = this;
    const isGuarded = guardCall(name, args, artifacts) !== undefined;
    if (isGuarded && status === 'failed') this.hasRefused = true;
    // フックが時間切れや異常で終わると、CLIは道具を通す
    if (isGuarded && status === 'completed' && !this.allowed.has(id)) {
      this.fail(new Error(`計画中に、見張りを通らずに動いた操作があるので止めた: ${name}`));
      return true;
    }
    const path = text(args['Path']);
    if (!/[\\/]implementation_plan\.md$/.test(path) || !isArtifact(path, artifacts)) return false;
    const isWritten = status === 'completed' && !/read|view/.test(name);
    // 前の発言の書き込みが遅れて届いても、新しい版にしない
    if (isWritten && this.known.get(id) === this.turn) this.planPath = path;
    return true;
  }

  private onRequest(id: RequestId, method: string, params: Raw): void {
    if (method !== 'session/request_permission') {
      this.rpc.refuse(id, 'not supported');
      return;
    }
    if (this.isInterrupting) {
      this.rpc.respond(id, { outcome: { outcome: 'cancelled' } });
      return;
    }
    const call = record(params['toolCall']);
    const [name, args] = [text(call['name']), record(call['args'])];
    const { title, detail } = describeCall(name, args, this.start.cwd);
    const key = `${this.run}:${JSON.stringify(id)}`;
    this.pending.set(key, { id, params });
    const shown = detail ?? showInput(args);
    // CLIは理由を送ってこない。計画中は、見張りが聞かせた物だと分かる
    const isGuarded = this.mode === 'plan' && guardCall(name, args, this.artifacts) !== undefined;
    const reason = isGuarded ? toReason('計画を承認する前の操作', 'hook') : {};
    this.start.emit({ type: 'permission', requestId: key, title, detail: shown, ...reason });
  }

  private choose({ id, params }: { id: RequestId; params: Raw }, allow: boolean): boolean {
    const kind = allow ? 'allow_once' : 'reject_once';
    const option = list(params['options']).find((o) => o['kind'] === kind);
    return this.rpc.respond(id, {
      outcome:
        option === undefined
          ? { outcome: 'cancelled' }
          : { outcome: 'selected', optionId: option['optionId'] },
    });
  }
}

const TITLES: Record<string, string> = {
  read_file: 'Read',
  view_file: 'Read',
  write_file: 'Write',
  edit_file: 'Edit',
};
/** コマンドの本文と、結果を変えない指定。 */
const HARMLESS = new Set(['CommandLine', 'WaitMsBeforeAsync', 'toolSummary']);
/** 経過と許可の見せ方。許可を求めるときは、実行する内容を省かずに見せる。 */
function describeCall(name: string, args: Raw, cwd: string): { title: string; detail?: string } {
  const command = text(args['CommandLine']);
  if (command !== '') {
    // 場所や環境など、コマンドの外の指定も結果を変える
    const rest = Object.entries(args).filter(([name]) => !HARMLESS.has(name));
    const more = rest.length === 0 ? '' : `\n${showInput(Object.fromEntries(rest))}`;
    return { title: `Bash: ${oneLine(command)}`, detail: `${command}${more}` };
  }
  if (name === 'call_mcp_tool') {
    const title = `${text(args['ServerName'])}: ${text(args['ToolName'])}`;
    return { title, detail: showInput(args) };
  }
  const path = text(args['Path'] ?? args['TargetFile']);
  const title = `${TITLES[name] ?? name}${path === '' ? '' : `: ${near(path, cwd)}`}`;
  if (TITLES[name] === 'Read') return { title };
  if (name === 'write_file') return { title, detail: text(args['Content']) };
  return { title, detail: showInput(args) };
}

/** コマンドの失敗は、道具としては成功で届く。 */
function hasBadExit(update: Raw): boolean {
  const code = record(update['rawOutput'])['exit_code'];
  return typeof code === 'number' && code !== 0;
}

function outputOf(update: Raw): string {
  if (typeof update['rawOutput'] === 'string') return update['rawOutput'];
  return list(update['content'])
    .map((part) => text(record(part['content'])['text']))
    .filter((part) => part !== '')
    .join('\n');
}

function toQuestions(questions: Raw[]): Question[] {
  return questions.map((q, index) => ({
    id: String(index),
    text: text(q['question']),
    multiple: q['is_multi_select'] === true,
    options: (Array.isArray(q['options']) ? q['options'] : []).map((o) => ({ label: String(o) })),
  }));
}

/** 会話の記録に、送った文の印が残っているか。計画への返事は、いつも発言として送っている。 */
async function wasDelivered(
  ref: string,
  marker: string,
): Promise<'delivered' | 'missing' | 'unknown'> {
  const path = join(BRAIN, ref, '.system_generated', 'logs', 'transcript_full.jsonl');
  let log: string;
  try {
    log = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'unknown';
    throw error;
  }
  return hasUserInput(log, marker) ? 'delivered' : 'missing';
}

export function hasUserInput(log: string, marker: string): boolean {
  return log.split('\n').some((line) => {
    if (!line.includes(marker)) return false;
    try {
      const step = record(JSON.parse(line));
      return step['type'] === 'USER_INPUT' && text(step['content']).includes(marker);
    } catch {
      return false; // 書いている途中の行
    }
  });
}
