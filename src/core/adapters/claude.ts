/** Claude Code。1つの会話につき1つのプロセスを、1行ずつのJSONで動かす（2.1.358で確かめた形）。 */
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { Choice, Mode } from '../../shared/model';
import type { Totals } from '../../shared/spent';
import type {
  AgentAnswer,
  AgentProvider,
  AgentSession,
  AgentStart,
  BackgroundTask,
} from '../agent';
import { LineProcess, type LineProcessOptions } from '../lineProcess';
import { base64Of, type ImageFile } from '../images';
import { PLAN_GUIDE } from '../plan/guide';
import { COMPACTED } from '../speech';
import { ClaudeAgents } from './claudeAgents';
import { answerIn, ASIDE, ASIDE_MS, ClaudeAsides } from './claudeAside';
import { askClaude, catalogClaude } from './claudeCatalog';
import { findRecord, listClaude, readClaude } from './claudeHistory';
import { ClaudeOutput } from './claudeOutput';
import { ClaudeRequests, GUARD, RAN, peerTool } from './claudeRequests';
import { CLI_MODES, type Input } from './claudeTools';
import { outsideOf, TRUST_OFF, TRUST_ON, whyNoBox, whyNotTrust } from './claudeTrust';
import { countClaude } from './claudeUsage';
import { claudeEnv, findCommand, missingReason } from './command';
import { isRecord, list, record, text, type Raw } from './raw';
import { APPROVE, REPLY_WAIT_MS, STILL_WORKING, STOP_WAIT_MS } from './speaking';
import { usageClaude } from './usage';

type Transport = Pick<LineProcess, 'send' | 'stop'> & Partial<Pick<LineProcess, 'pid'>>;

export interface ClaudeOptions {
  /** 起動するコマンド。設定を変えたら次の起動から効くよう、その都度読む。 */
  command(): string;
  connect?: (options: LineProcessOptions) => Transport;
}

/** 裏の作業を止める指示。 */
const STOP_TASK = 'stop_task';
/** 見張りの返事を待つ秒数。利用者が答えるまで待たせるので、CLIの既定の10分より長くする。 */
const GUARD_WAIT_S = 14 * 24 * 60 * 60;
/** 会話が使っている量を聞く指示。 */
const CONTEXT = 'get_context_usage';
const ENDED_REASON = '利用者が答える前に、本体の応答が終わった。この操作は実行していない。';
const NOT_CHOSEN: Choice = {};
/** CLIが返した権限の名前から。知らない名前でも、計画中でないことだけは分かる。 */
const modeOf = (name: string): Mode =>
  name === 'plan' ? 'plan' : name === 'acceptEdits' ? 'edit' : 'default';
/** 裏の作業が無くなってから、その結果を読む応答が始まるのを待つ長さ。ふつうは約0.1秒で始まる。 */
export const SETTLE_MS = 3_000;
/** 後で動く予約を作る道具。 */
const SCHEDULERS = new Set(['CronCreate', 'ScheduleWakeup']);

export function claudeProvider(options: ClaudeOptions): AgentProvider {
  return {
    id: 'claude',
    // Windowsでは、CLIが起動した子まで止まったかを確かめられない
    canHandOff: process.platform !== 'win32',
    blocked: () => missingReason(options.command()),
    trustBlocked: () => whyNoBox(),
    start: (start) => new ClaudeSession(start, options),
    catalog: (cwd) => catalogClaude(options, cwd),
    usage: (cwd) => usageClaude(options, cwd),
    wasDelivered: ({ ref, marker, requestId }) => wasDelivered(ref, marker, requestId),
    listPast: listClaude,
    readPast: ({ ref }) => readClaude(ref),
    // 使った量は、その会話の次の応答の累計に混ざって届く（2.1.358）ので、onSpentは呼ばない
    ask: async ({ cwd, ref, question, signal }) => {
      const requests = [{ subtype: 'initialize' }, { subtype: ASIDE, question }];
      const resume = { args: ['--resume', ref], limitMs: ASIDE_MS, ...(signal && { signal }) };
      const [, answer] = await askClaude(options, cwd, requests, resume);
      return answerIn(record(answer));
    },
  };
}

/** この入出力で話すMCPサーバーの名前。会話間のツールと、都度起動の物。 */
const serverNames = ({ tools, servers }: Pick<AgentStart, 'tools' | 'servers'>): string[] => [
  ...(tools === undefined ? [] : [tools.name]),
  ...(servers?.names ?? []),
];

/** 起動の引数。利用者の設定（許可、hook、CLAUDE.mdなど）は、端末で使うときと同じに読ませる。 */
export function claudeArgs(
  start: Pick<AgentStart, 'mode' | 'resume' | 'tools' | 'servers'>,
): string[] {
  // `sdk`のMCPは、別の接続を作らず、この入出力で話す。利用者の登録に同じ名前があっても、こちらだけが使われる
  const servers = serverNames(start).map((name) => [name, { type: 'sdk', name }]);
  const config = { mcpServers: Object.fromEntries(servers) as Raw };
  return [
    ...(servers.length === 0 ? [] : ['--mcp-config', JSON.stringify(config)]),
    '--print',
    ...['--input-format', 'stream-json'],
    ...['--output-format', 'stream-json'],
    '--verbose',
    '--include-partial-messages',
    // CLIが読み始めた発言を、付けた番号のまま返させる
    '--replay-user-messages',
    ...['--permission-prompt-tool', 'stdio'],
    ...['--append-system-prompt', `計画モードでの決まり:\n${PLAN_GUIDE}`],
    ...(start.resume === undefined ? ['--session-id', randomUUID()] : ['--resume', start.resume]),
    // 再開すると前のモードが戻るので、いつも指定する
    ...['--permission-mode', CLI_MODES[start.mode]],
  ];
}

function toImageBlock({ path, type }: ImageFile): Raw {
  return { type: 'image', source: { type: 'base64', media_type: type, data: base64Of(path) } };
}

class ClaudeSession implements AgentSession {
  private readonly process: Transport;
  private mode: Mode;
  private isInterrupting = false;
  /** 渡したが、CLIがまだ読んでいない発言。残っていると、CLIは応答を終えても、続けて次の応答を始める。 */
  private readonly unread = new Map<string, 'send' | 'tell'>();
  /** 発言を取り消す指示と、その発言の番号。 */
  private readonly cancels = new Map<string, string>();
  /** CLIへ出した指示のうち、結果がまだの物。 */
  private readonly controls = new Map<string, string>();
  /** 裏で動いている作業と、下位のエージェント。 */
  private tasks: BackgroundTask[] = [];
  /** 裏の作業の番号と、実際に動いた文。下位のエージェントの物は入らない。 */
  private readonly commands = new Map<string, string>();
  /** 裏の作業が終わった時刻。その結果を読む応答が始まったら消す。応答の途中なら、応答の終わりから数える。 */
  private clearedAt: number | undefined;
  /** 計画への返事を待つ間、道具を全部断っているか。 */
  private isFrozen = false;
  private freezeTimer: NodeJS.Timeout | undefined;
  /** 計画の承認を求めた、道具の呼び出しの番号。 */
  private approval = '';
  /** 時刻が来たら動く予約を作った道具。予約は、裏の作業の知らせに出てこない。 */
  private readonly schedules = new Set<string>();
  /** 応答の途中か。裏の作業が終わると、発言を送らなくても始まる。 */
  private isResponding = false;
  /** CLIへ頼んだモデルと深さ。 */
  private choice: Choice = NOT_CHOSEN;
  /** 利用者の設定で決まるモデル。選ぶのをやめたときに戻す。CLIの「default」は、設定のモデルではない。 */
  private ownModel: string | undefined;
  /** 起動したときに、設定を聞いた指示。 */
  private readonly firstSettings: string;
  /** 設定を読めなかった理由。 */
  private settingsError: string | undefined;
  /** CLIが今使っている権限の名前。 */
  private cliMode: string;
  /** 囲いが効いたと確かめたか。確かめるまでは、審査で通さずに利用者へ聞く。 */
  private isBoxed = false;
  /** 囲いの外で動かす決まりの、コマンドの始まり。 */
  private outside: readonly string[] = [];
  /** 囲いが効いたかを確かめるために、設定を聞いた指示。 */
  private boxCheck: string | undefined;
  /** 権限・モデル・深さを変える指示のうち、結果がまだの物。 */
  private readonly changes = new Set<string>();
  /** 切替が通るのを待っている発言。 */
  private postponed:
    { id: string; message: string; choice: Choice | undefined; images: ImageFile[] } | undefined;
  /** 最後に届いた、使った量の累計。 */
  private totals: Totals | undefined;
  private readonly output: ClaudeOutput;
  private readonly agents: ClaudeAgents;
  private readonly requests: ClaudeRequests;
  private readonly asides = new ClaudeAsides((request) => this.control(request));

  constructor(
    private readonly start: AgentStart,
    options: ClaudeOptions,
  ) {
    this.mode = start.mode;
    this.totals = start.totals;
    this.cliMode = CLI_MODES[start.mode];
    this.output = new ClaudeOutput(start, {
      onToolUse: (id, name, input) => this.onToolUse(id, name, input),
      onToolResult: (id, isError) => this.onToolResult(id, isError),
    });
    this.agents = new ClaudeAgents(start, this.output);
    this.requests = new ClaudeRequests(start, this.agents, {
      send: (message) => this.process.send(message),
      onBackground: (taskId, command) => void this.commands.set(taskId, command),
      isFrozen: () => this.isFrozen,
      isInterrupting: () => this.isInterrupting,
      mode: () => this.mode,
      isTrusting: () => this.mode === 'trust' && this.isBoxed,
      outside: () => this.outside,
      approvePlan: (mode, choice) => this.approvePlan(mode, choice),
    });
    const connect = options.connect ?? ((o) => new LineProcess(o));
    this.process = connect({
      command: findCommand(options.command()) ?? options.command(),
      args: claudeArgs(start),
      cwd: start.cwd,
      environment: claudeEnv(start.willHandOff),
      onMessage: (message) => {
        if (isRecord(message)) this.receive(message);
      },
      onExit: ({ reason }) => {
        this.asides.drop(reason);
        start.emit({ type: 'failure', message: reason, fatal: true });
      },
    });
    this.control({
      subtype: 'initialize',
      hooks: {
        PreToolUse: [{ hookCallbackIds: [GUARD], timeout: GUARD_WAIT_S }],
        PostToolUse: [{ matcher: 'Bash', hookCallbackIds: [RAN] }],
      },
      ...(serverNames(start).length === 0 ? {} : { sdkMcpServers: serverNames(start) }),
    });
    this.firstSettings = this.control({ subtype: 'get_settings' });
  }

  send(message: string, mode: Mode, choice?: Choice, images: ImageFile[] = []): void {
    this.isInterrupting = false;
    this.isFrozen = false;
    clearTimeout(this.freezeTimer);
    this.mode = mode;
    if (CLI_MODES[mode] !== this.cliMode) {
      this.cliMode = CLI_MODES[mode];
      this.change({ subtype: 'set_permission_mode', mode: this.cliMode });
    }
    this.box();
    const id = randomUUID();
    this.unread.set(id, 'send');
    this.postponed = { id, message, choice, images };
    this.advance();
  }

  /** 「確認を省く」権限なら囲いを入れ、ほかの権限なら外す。効いたと確かめるまで、発言は渡さない。 */
  private box(): void {
    const isWanted = this.mode === 'trust';
    if (isWanted === (this.isBoxed || this.boxCheck !== undefined)) return;
    this.isBoxed = false;
    // 待つのをやめた確認の返事は、もう拾わない。残すと、次の発言がいつまでも渡らない
    if (this.boxCheck !== undefined) this.changes.delete(this.boxCheck);
    this.boxCheck = undefined;
    this.change({ subtype: 'apply_flag_settings', settings: isWanted ? TRUST_ON : TRUST_OFF });
    if (!isWanted) return;
    this.boxCheck = this.control({ subtype: 'get_settings' });
    this.changes.add(this.boxCheck);
  }

  private onBoxChecked(response: Raw): void {
    this.boxCheck = undefined;
    const effective = record(record(response['response'])['effective']);
    this.outside = outsideOf(effective);
    const reason =
      response['subtype'] === 'error' ? text(response['error']) : whyNotTrust(effective);
    if (reason === undefined) this.isBoxed = true;
    else this.fail(`「確認を省く」権限で動かせないので止めた: ${reason}`);
  }

  /** 切替が全部通ってから、発言を渡す。先に渡すと、断られたときに前の権限やモデルで動き始める。 */
  private advance(): void {
    const { postponed } = this;
    if (postponed === undefined) return;
    if (this.needsOwnModel(postponed.choice)) {
      if (this.settingsError !== undefined) {
        this.fail(`Claude Codeの設定のモデルを読めないので止めた: ${this.settingsError}`);
      }
      return;
    }
    this.choose(postponed.choice);
    if (this.changes.size > 0) return;
    this.postponed = undefined;
    this.write(postponed.id, postponed.message, 'send', postponed.images);
  }

  /** 再開した後の初めの1回か。CLIは前に選んだモデルへ戻しているので、選んでいなくても指定する。 */
  private get isRestored(): boolean {
    return this.start.resume !== undefined && this.choice === NOT_CHOSEN;
  }
  /** 設定のモデルへ戻したいが、それが何かをまだ知らないか。 */
  private needsOwnModel(choice: Choice | undefined): boolean {
    if (choice === undefined || choice.model !== undefined) return false;
    return this.ownModel === undefined && (this.isRestored || this.choice.model !== undefined);
  }

  /** 前と違う物だけを変える。CLIは効かない深さにも成功を返すので、変えた後の値を聞き直す。 */
  private choose(choice: Choice | undefined): void {
    if (choice === undefined) return;
    const { model, effort } = choice;
    const isNewModel = this.isRestored || model !== this.choice.model;
    const isNewEffort = effort !== this.choice.effort;
    this.choice = choice;
    if (isNewModel) {
      this.change({ subtype: 'set_model', model: model ?? this.ownModel ?? 'default' });
    }
    if (isNewEffort) {
      this.change({ subtype: 'apply_flag_settings', settings: { effortLevel: effort ?? null } });
    }
    if (isNewModel || isNewEffort) this.control({ subtype: 'get_settings' });
  }

  /** isFirst: 何も変えないうちに聞いた物か。変えた後の値からは、設定のモデルが分からない。 */
  private onSettings(settings: Raw, isFirst: boolean): void {
    const applied = record(settings['applied']);
    const own = text(record(settings['effective'])['model']);
    // 続きから始めたときに効いているのは、前に選んだモデル
    if (isFirst) {
      const now = this.start.resume === undefined ? text(applied['model']) : '';
      this.ownModel = now || own || 'default';
    }
    this.start.emit({ type: 'profile', effort: text(applied['effort']) || undefined });
    this.advance();
  }

  private approvePlan(mode: Mode, choice: Choice | undefined): void {
    this.mode = mode;
    this.cliMode = CLI_MODES[mode];
    this.box();
    // 計画を読んでいる間に選び直していれば、作業はそのモデルで始める
    if (!this.needsOwnModel(choice)) this.choose(choice);
  }

  private onToolUse(id: string, name: string, input: Input): void {
    if (SCHEDULERS.has(name)) this.schedules.add(id);
    if (name === 'Agent') this.agents.expect(id, text(input['name']));
    if (peerTool(this.start.tools, name) === APPROVE) this.approval = id;
  }

  private onToolResult(id: string, isError: boolean): void {
    if (isError) this.schedules.delete(id);
    if (this.isFrozen && id === this.approval) this.halt();
  }

  /** 道具を使っている間なら次の区切りで、本文を書いている間なら次の応答で読まれる。 */
  tell(id: string, message: string, images: ImageFile[] = []): boolean {
    // 前の発言を、まだ渡していない
    if (this.postponed !== undefined) return false;
    return this.write(id, message, 'tell', images);
  }

  private write(id: string, message: string, how: 'send' | 'tell', images: ImageFile[]): boolean {
    this.unread.set(id, how);
    // 文が最後に無いと、CLIは`/`コマンドをそのまま動かさず、モデルに読ませる
    const content = [...images.map(toImageBlock), { type: 'text', text: message }];
    return this.process.send({
      type: 'user',
      uuid: id,
      message: { role: 'user', content },
    });
  }

  answer(id: string, answer: AgentAnswer): boolean {
    return this.requests.answer(id, answer);
  }

  hasUnread(): boolean {
    return [...this.unread.values()].includes('send');
  }

  interrupt(): void {
    this.isInterrupting = true;
    if (this.postponed !== undefined) {
      const { id } = this.postponed;
      this.postponed = undefined;
      this.onCancelled(id);
      // 裏の作業の終わりなどで、CLIが自分から始めた応答が動いていれば、それも止める
      if (!this.isResponding && this.unread.size === 0) return;
    }
    // 読んでいない発言が残っていると、CLIは中断した後に、その発言で作業を再開する
    for (const id of this.unread.keys()) {
      this.cancels.set(this.control({ subtype: 'cancel_async_message', message_uuid: id }), id);
    }
    this.control({ subtype: 'interrupt' });
  }

  freeze(): void {
    this.isFrozen = true;
    this.requests.denyAll();
    // ツールの返事の前に中断すると、承認のツールも取り消される
    if (this.isResponding) this.waitFrozen(REPLY_WAIT_MS, () => this.halt());
    else this.halt();
  }
  private waitFrozen(ms: number, run: () => void): void {
    clearTimeout(this.freezeTimer);
    this.freezeTimer = setTimeout(run, ms);
    this.freezeTimer.unref();
  }
  /** 応答と、裏の作業を止める。下位のエージェントは、応答の中断でも止まる。 */
  private halt(): void {
    for (const { id } of this.tasks) this.control({ subtype: STOP_TASK, task_id: id });
    if (this.isResponding) this.interrupt();
    this.waitFrozen(STOP_WAIT_MS, () => {
      if (this.tasks.length > 0) this.fail(STILL_WORKING);
    });
  }

  stop(): void {
    clearTimeout(this.freezeTimer);
    this.asides.drop('Claude Codeを止めた');
    this.process.stop();
  }

  get pid(): number | undefined {
    return this.process.pid;
  }

  isWorking(): boolean {
    return this.isResponding || this.tasks.length > 0;
  }
  backgroundCount(): number | undefined {
    return this.schedules.size > 0 ? undefined : this.tasks.length + (this.isResponding ? 1 : 0);
  }
  background(): readonly BackgroundTask[] {
    return this.tasks.map((task) => {
      const command = this.commands.get(task.id);
      return command === undefined ? task : { ...task, command };
    });
  }
  isSettling(): boolean {
    return this.clearedAt !== undefined && Date.now() - this.clearedAt < SETTLE_MS;
  }

  title(request: string): Promise<string | undefined> {
    return this.asides.title(request);
  }

  /** 通るまで、次の発言を渡さない指示を出す。 */
  private change(request: Raw): void {
    this.changes.add(this.control(request));
  }
  private control(request: Raw): string {
    const id = randomUUID();
    this.controls.set(id, text(request['subtype']));
    this.process.send({ type: 'control_request', request_id: id, request });
    return id;
  }

  private receive(message: Raw): void {
    // 下位のエージェントの細かい経過は出さない。許可の要求は下で扱う
    const isSub = typeof message['parent_tool_use_id'] === 'string';
    switch (message['type']) {
      case 'system':
        this.onSystem(message);
        break;
      case 'stream_event':
        if (!isSub) this.output.onStream(record(message['event']));
        break;
      case 'assistant':
        if (!isSub) this.output.onAssistant(record(message['message']));
        break;
      case 'user':
        if (message['isReplay'] === true) this.onRead(text(message['uuid']));
        if (!isSub) this.output.onToolResults(record(message['message']));
        break;
      case 'command_lifecycle':
        // 起動の途中に中断すると、取り消す指示には「できない」と返り、取り消したことはここにだけ届く
        if (message['state'] === 'cancelled') this.onCancelled(text(message['command_uuid']));
        break;
      case 'control_response':
        this.onControlled(record(message['response']));
        break;
      case 'control_request':
        this.requests.onRequest(text(message['request_id']), record(message['request']));
        break;
      case 'control_cancel_request':
        this.requests.cancel(message['request_id']);
        break;
      case 'result':
        this.onResult(message);
        break;
    }
  }

  /** 指示が通らないと、見張りの無い計画や、止まらない作業になる。続けずに止める。 */
  private onControlled(response: Raw): void {
    const id = text(response['request_id']);
    const subtype = this.controls.get(id);
    this.controls.delete(id);
    if (this.asides.settle(id, response)) return;
    const cancelled = this.cancels.get(id);
    if (cancelled !== undefined) {
      this.cancels.delete(id);
      // 取り消せなければ、その発言で始まる応答も止める（onSystem）
      if (record(response['response'])['cancelled'] === true) this.onCancelled(cancelled);
      return;
    }
    if (id === this.boxCheck) {
      this.changes.delete(id);
      this.onBoxChecked(response);
      if (!this.isBoxed) return;
    }
    if (subtype === 'get_settings') {
      if (response['subtype'] === 'error') {
        // 設定のモデルへ戻すとき以外は、読めなくても作業には関わらない
        this.settingsError = text(response['error']);
        this.advance();
      } else this.onSettings(record(response['response']), id === this.firstSettings);
      return;
    }
    // もう終わっていた作業は止められない。止まらなかった物は、後で見つける
    if (subtype === STOP_TASK) return;
    if (subtype === CONTEXT) {
      // 読めなくても作業には関わらない。前に読んだ値のままにする
      const found = record(response['response']);
      if (response['subtype'] !== 'error') this.onContext(found);
      return;
    }
    if (subtype !== undefined && response['subtype'] === 'error') {
      this.fail(
        `Claude Codeが指示（${subtype}）を受け付けなかったので止めた: ${text(response['error'])}`,
      );
      return;
    }
    if (this.changes.delete(id)) this.advance();
  }
  private onContext(found: Raw): void {
    const { totalTokens: used, rawMaxTokens: max, autoCompactThreshold: compactAt } = found;
    if (typeof used !== 'number') return;
    this.start.emit({
      type: 'context',
      used,
      ...(found['isAutoCompactEnabled'] === true && typeof compactAt === 'number'
        ? { compactAt }
        : {}),
      ...(typeof max === 'number' ? { max } : {}),
    });
  }
  private fail(message: string): void {
    this.process.stop();
    this.start.emit({ type: 'failure', message, fatal: true });
  }

  private onRead(id: string): void {
    const how = this.unread.get(id);
    this.unread.delete(id);
    if (how === 'tell') this.start.emit({ type: 'told', id, isRead: true });
  }
  /** 取り消したか、利用者のフックが断った。 */
  private onUnread(id: string): void {
    const how = this.unread.get(id);
    this.unread.delete(id);
    if (how === 'tell') this.start.emit({ type: 'told', id, isRead: false });
    else if (how === 'send') this.start.emit({ type: 'unread' });
  }

  private onCancelled(id: string): void {
    if (!this.unread.has(id)) return;
    this.onUnread(id);
    // 応答が始まる前に取り消すと、終わりの知らせは届かない
    if (this.isResponding || this.unread.size > 0) return;
    this.isInterrupting = false;
    this.start.emit({ type: 'end', interrupted: true });
  }

  private onSystem(message: Raw): void {
    if (message['subtype'] === 'init') {
      this.isResponding = true;
      this.clearedAt = undefined;
      // 計画への返事を待つ間に、裏の作業の終わりなどで自分から始めた応答も止める
      if (this.isFrozen) this.isInterrupting = true;
      if (this.isInterrupting) this.control({ subtype: 'interrupt' });
      else this.start.emit({ type: 'begin' });
      const ref = text(message['session_id']);
      if (ref !== '') this.start.onSession(ref);
    }
    if (message['subtype'] === 'compact_boundary') {
      const id = text(message['uuid']) || randomUUID();
      this.start.emit({ type: 'tool', id, title: COMPACTED, status: 'done' });
    }
    // 変わるたびに、今ある分が全部届く
    if (message['subtype'] === 'background_tasks_changed') {
      const tasks = list(message['tasks']).map((task) => ({
        id: text(task['task_id']),
        kind: text(task['task_type']),
        name: text(task['description']) || text(task['subagent_type']) || '名前は無い',
      }));
      if (tasks.length < this.tasks.length) this.clearedAt = Date.now();
      this.tasks = tasks;
    }
    this.agents.onTask(message);
    const mode = message['permissionMode'];
    const model = message['subtype'] === 'init' ? text(message['model']) : '';
    if (typeof mode !== 'string') return;
    // 「確認を省く」は、CLIの言い方では編集を任せるのと同じ名前になる
    const isTrust = this.mode === 'trust' && mode === CLI_MODES.trust;
    this.mode = isTrust ? 'trust' : modeOf(mode);
    this.cliMode = mode;
    this.start.emit({ type: 'profile', permission: isTrust ? `${mode}・sandbox` : mode });
    this.output.onModel(model);
  }

  ask(question: string): Promise<string> {
    return this.asides.ask(question);
  }

  private onSpent(message: Raw): void {
    const isResumed = this.start.resume !== undefined;
    const counted = countClaude(message, { before: this.totals, isResumed });
    if (counted === undefined) return;
    const { totals, spent } = counted;
    if (totals !== undefined) {
      this.totals = totals;
      this.start.onTotals?.(totals);
    }
    // 書き始める前に中断すると、累計は増えず、後の累計にも入らない。使っていないのではなく、分からない
    if (this.isInterrupting && spent.length === 0) return;
    this.start.emit({ type: 'spent', models: spent });
  }

  private onResult(message: Raw): void {
    this.onSpent(message);
    this.isResponding = false;
    if (this.clearedAt !== undefined) this.clearedAt = Date.now();
    // 裏の下位のエージェントが、答えを待っていることがある。画面からは答えられなくなるので、断って先へ進ませる
    this.requests.denyAll(ENDED_REASON);
    this.control({ subtype: CONTEXT });
    // 利用者のフックが断った発言は、読んだという知らせが無いまま、成功として終わる
    const isBlocked = record(message['prompt_ending'])['kind'] === 'blocked_by_hook';
    const ids = message['user_message_uuids'];
    for (const id of Array.isArray(ids) ? ids.map(String) : []) {
      if (isBlocked) this.onUnread(id);
      else this.onRead(id);
    }
    const isError = isBlocked || message['is_error'] === true || message['subtype'] !== 'success';
    const errors = Array.isArray(message['errors']) ? message['errors'].map(String) : [];
    const reason = text(message['result']) || errors.join('\n') || text(message['subtype']);
    if (this.unread.size > 0) {
      // まだ終わりではない。CLIは、続けて次の応答を始める
      if (!isError || this.isInterrupting) return;
      const note = `Claude Code: ${reason}`;
      this.start.emit({ type: 'text', id: `failed:${randomUUID()}`, text: note, part: 'full' });
      return;
    }
    if (!isError || this.isInterrupting) {
      this.start.emit({ type: 'end', interrupted: this.isInterrupting });
    } else this.start.emit({ type: 'failure', message: `Claude Code: ${reason}`, fatal: false });
    this.isInterrupting = false;
  }
}

/** CLIの会話の記録に、送った文の印か、要求への結果が残っているか。 */
async function wasDelivered(
  ref: string,
  marker: string,
  requestId: string | undefined,
): Promise<'delivered' | 'missing' | 'unknown'> {
  const path = await findRecord(ref);
  if (path === undefined) return 'unknown';
  return isRecorded(await readFile(path, 'utf8'), marker, requestId) ? 'delivered' : 'missing';
}

export function isRecorded(log: string, marker: string, requestId: string | undefined): boolean {
  return log.split('\n').some((line) => {
    if (!line.includes(marker) && (requestId === undefined || !line.includes(requestId)))
      return false;
    let entry: Raw;
    try {
      entry = record(JSON.parse(line));
    } catch {
      return false; // 書いている途中の行
    }
    // 応答の途中で読まれた発言は、添え書きとして残る
    const added = record(entry['attachment']);
    if (entry['type'] === 'attachment' && added['type'] === 'queued_command') {
      return JSON.stringify(added['prompt'] ?? '').includes(marker);
    }
    if (entry['type'] !== 'user') return false;
    const { content } = record(entry['message']);
    if (JSON.stringify(content ?? '').includes(marker)) return true;
    // 返事を待つ間に閉じた要求にも、CLIは失敗の結果を残す。差し戻しは、文に入れた印で見分ける
    return list(content).some(
      (c) =>
        c['type'] === 'tool_result' && c['tool_use_id'] === requestId && c['is_error'] !== true,
    );
  });
}
