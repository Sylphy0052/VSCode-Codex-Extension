/** Claude Code。1つの会話につき1つのプロセスを、1行ずつのJSONで動かす（2.1.358で確かめた形）。 */
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { AgentStatus, Choice, Mode, Question } from '../../shared/model';
import type { AgentAnswer, AgentProvider, AgentSession, AgentStart } from '../agent';
import { pathsOf } from '../edits';
import { LineProcess, type LineProcessOptions } from '../lineProcess';
import { base64Of, type ImageFile } from '../images';
import { PLAN_GUIDE } from '../plan/guide';
import { COMPACTED } from '../speech';
import { catalogClaude } from './claudeCatalog';
import { findRecord, listClaude, readClaude } from './claudeHistory';
import { describeTool, guardPlan, isPlanFile, type Input } from './claudeTools';
import { claudeEnv, findCommand, missingReason } from './command';
import { isRecord, list, record, showInput, text, toReason, type Raw } from './raw';
import { usageClaude } from './usage';

type Transport = Pick<LineProcess, 'send' | 'stop'>;

export interface ClaudeOptions {
  /** 起動するコマンド。設定を変えたら次の起動から効くよう、その都度読む。 */
  command(): string;
  connect?: (options: LineProcessOptions) => Transport;
}

const GUARD = 'plan-guard';
/** 会話が使っている量を聞く指示。 */
const CONTEXT = 'get_context_usage';
/** 裏の作業の状態の、CLIの言い方。 */
const AGENT_STATUSES = new Map<string, AgentStatus>([
  ['running', 'running'],
  ['completed', 'done'],
  ['failed', 'failed'],
  ['killed', 'stopped'],
  ['stopped', 'stopped'],
]);
const NOT_CHOSEN: Choice = {};
const CLI_MODES: Record<Mode, string> = { default: 'default', edit: 'acceptEdits', plan: 'plan' };
/** CLIが返した権限の名前から。知らない名前でも、計画中でないことだけは分かる。 */
const modeOf = (name: string): Mode =>
  name === 'plan' ? 'plan' : name === 'acceptEdits' ? 'edit' : 'default';
/** 画面では別の形で見せるか、見せても意味が無い道具。 */
const HIDDEN = new Set(['ExitPlanMode', 'EnterPlanMode', 'AskUserQuestion', 'ToolSearch']);
/** 後で動く予約を作る道具。 */
const SCHEDULERS = new Set(['CronCreate', 'ScheduleWakeup']);

export function claudeProvider(options: ClaudeOptions): AgentProvider {
  return {
    id: 'claude',
    blocked: () => missingReason(options.command()),
    start: (start) => new ClaudeSession(start, options),
    catalog: (cwd) => catalogClaude(options, cwd),
    usage: (cwd) => usageClaude(options, cwd),
    wasDelivered: ({ ref, marker, requestId }) => wasDelivered(ref, marker, requestId),
    listPast: listClaude,
    readPast: ({ ref }) => readClaude(ref),
  };
}

/** 起動の引数。利用者の設定（許可、hook、CLAUDE.mdなど）は、端末で使うときと同じに読ませる。 */
export function claudeArgs(start: Pick<AgentStart, 'mode' | 'resume'>): string[] {
  return [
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
  /** 答えを待っている要求。番号は道具の呼び出しの番号で、CLIの記録にも残る。 */
  private readonly pending = new Map<string, { requestId: string; input: Input }>();
  private readonly tools = new Map<string, { title: string; detail?: string }>();
  /** 今の応答の番号と、その中で届いた塊の数。 */
  private message = { id: '', blocks: 0 };
  private isInterrupting = false;
  /** 渡したが、CLIがまだ読んでいない発言。残っていると、CLIは応答を終えても、続けて次の応答を始める。 */
  private readonly unread = new Map<string, 'send' | 'tell'>();
  /** 発言を取り消す指示と、その発言の番号。 */
  private readonly cancels = new Map<string, string>();
  /** CLIへ出した指示のうち、結果がまだの物。 */
  private readonly controls = new Map<string, string>();
  /** 題を頼んだ指示と、その返事の渡し先。 */
  private readonly titles = new Map<string, (title: string | undefined) => void>();
  /** 裏で動いている作業と、下位のエージェントの数。 */
  private tasks = 0;
  /** 下位のエージェント。鍵はCLIの作業の番号で、idは始めた道具の番号。 */
  private readonly agents = new Map<string, { id: string; name: string }>();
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
  /** 権限・モデル・深さを変える指示のうち、結果がまだの物。 */
  private readonly changes = new Set<string>();
  /** 切替が通るのを待っている発言。 */
  private postponed:
    { id: string; message: string; choice: Choice | undefined; images: ImageFile[] } | undefined;
  /** 最後に知らせた、答えたモデル。 */
  private model = '';

  constructor(
    private readonly start: AgentStart,
    options: ClaudeOptions,
  ) {
    this.mode = start.mode;
    this.cliMode = CLI_MODES[start.mode];
    const connect = options.connect ?? ((o) => new LineProcess(o));
    this.process = connect({
      command: findCommand(options.command()) ?? options.command(),
      args: claudeArgs(start),
      cwd: start.cwd,
      environment: claudeEnv(),
      onMessage: (message) => {
        if (isRecord(message)) this.receive(message);
      },
      onExit: ({ reason }) => start.emit({ type: 'failure', message: reason, fatal: true }),
    });
    this.control({
      subtype: 'initialize',
      hooks: { PreToolUse: [{ hookCallbackIds: [GUARD] }] },
    });
    this.firstSettings = this.control({ subtype: 'get_settings' });
  }

  send(message: string, mode: Mode, choice?: Choice, images: ImageFile[] = []): void {
    this.isInterrupting = false;
    this.mode = mode;
    if (CLI_MODES[mode] !== this.cliMode) {
      this.cliMode = CLI_MODES[mode];
      this.change({ subtype: 'set_permission_mode', mode: this.cliMode });
    }
    const id = randomUUID();
    this.unread.set(id, 'send');
    this.postponed = { id, message, choice, images };
    this.advance();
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
    const waiting = this.pending.get(id);
    if (waiting === undefined) return false;
    this.pending.delete(id);
    const { requestId, input } = waiting;
    const allow = (updatedInput: Input): boolean =>
      this.respond(requestId, { behavior: 'allow', updatedInput });
    const deny = (message: string): boolean =>
      this.respond(requestId, { behavior: 'deny', message });
    switch (answer.kind) {
      case 'permission':
        return answer.allow ? allow(input) : deny('利用者がこの操作を許可しなかった。');
      case 'question': {
        // CLIは、質問の文そのものを鍵にして答えを受け取る
        const answers = list(input['questions']).map((q, i) => [
          text(q['question']),
          (answer.answers[String(i)] ?? []).join(', '),
        ]);
        return allow({ ...input, answers: Object.fromEntries(answers) as Raw });
      }
      case 'plan':
        if (!answer.approve) return deny(answer.text);
        this.mode = answer.mode;
        this.cliMode = CLI_MODES[answer.mode];
        // 計画を読んでいる間に選び直していれば、作業はそのモデルで始める
        if (!this.needsOwnModel(answer.choice)) this.choose(answer.choice);
        return this.respond(requestId, {
          behavior: 'allow',
          updatedInput:
            answer.comment === ''
              ? input
              : {
                  ...input,
                  plan: `${text(input['plan'])}\n\n## 承認に添えられた言葉\n${answer.comment}`,
                },
          // 何も言わないと、CLIは計画に入る前の権限へ戻す
          updatedPermissions: [
            { type: 'setMode', mode: CLI_MODES[answer.mode], destination: 'session' },
          ],
        });
    }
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

  stop(): void {
    this.process.stop();
  }

  backgroundCount(): number | undefined {
    return this.schedules.size > 0 ? undefined : this.tasks + (this.isResponding ? 1 : 0);
  }

  /** CLIが自分の軽いモデルで作る。`persist`を付けないと、CLIの記録には残らない。 */
  title(request: string): Promise<string | undefined> {
    return new Promise((resolve) => {
      const id = this.control({
        subtype: 'generate_session_title',
        description: request,
        persist: false,
      });
      this.titles.set(id, resolve);
    });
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
  private respond(requestId: string, response: Raw): boolean {
    return this.process.send({
      type: 'control_response',
      response: { subtype: 'success', request_id: requestId, response },
    });
  }

  private receive(message: Raw): void {
    // 下位のエージェントの細かい経過は出さない。許可の要求は下で扱う
    const isSub = typeof message['parent_tool_use_id'] === 'string';
    switch (message['type']) {
      case 'system':
        this.onSystem(message);
        break;
      case 'stream_event':
        if (!isSub) this.onStream(record(message['event']));
        break;
      case 'assistant':
        if (!isSub) this.onAssistant(record(message['message']));
        break;
      case 'user':
        if (message['isReplay'] === true) this.onRead(text(message['uuid']));
        if (!isSub) this.onToolResults(record(message['message']));
        break;
      case 'command_lifecycle':
        // 起動の途中に中断すると、取り消す指示には「できない」と返り、取り消したことはここにだけ届く
        if (message['state'] === 'cancelled') this.onCancelled(text(message['command_uuid']));
        break;
      case 'control_response':
        this.onControlled(record(message['response']));
        break;
      case 'control_request':
        this.onRequest(text(message['request_id']), record(message['request']));
        break;
      case 'control_cancel_request':
        for (const [id, { requestId }] of this.pending) {
          if (requestId !== message['request_id']) continue;
          this.pending.delete(id);
          this.start.emit({ type: 'withdrawn', requestId: id });
        }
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
    const named = this.titles.get(id);
    if (named !== undefined) {
      this.titles.delete(id);
      // 題が付かなくても、作業には関わらない
      named(text(record(response['response'])['title']) || undefined);
      return;
    }
    const cancelled = this.cancels.get(id);
    if (cancelled !== undefined) {
      this.cancels.delete(id);
      // 取り消せなければ、その発言で始まる応答も止める（onSystem）
      if (record(response['response'])['cancelled'] === true) this.onCancelled(cancelled);
      return;
    }
    if (subtype === 'get_settings') {
      if (response['subtype'] === 'error') {
        // 設定のモデルへ戻すとき以外は、読めなくても作業には関わらない
        this.settingsError = text(response['error']);
        this.advance();
      } else this.onSettings(record(response['response']), id === this.firstSettings);
      return;
    }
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
      this.tasks = list(message['tasks']).length;
    }
    this.onTask(message);
    const mode = message['permissionMode'];
    const model = message['subtype'] === 'init' ? text(message['model']) : '';
    if (typeof mode !== 'string') return;
    this.mode = modeOf(mode);
    this.cliMode = mode;
    this.start.emit({ type: 'profile', permission: mode });
    this.onModel(model);
  }

  /** 下位のエージェントの始まりと終わり。裏のコマンドも同じ形で届くので、種類で分ける。 */
  private onTask(message: Raw): void {
    const taskId = text(message['task_id']);
    if (message['subtype'] === 'task_started' && message['task_type'] === 'local_agent') {
      const id = text(message['tool_use_id']) || taskId;
      const name = text(message['description']) || text(message['subagent_type']) || '名前は無い';
      this.agents.set(taskId, { id, name });
      // 始めた道具の行を、このエージェントの行に替える
      this.tools.delete(id);
      const task = text(message['prompt']);
      this.start.emit({
        ...{ type: 'agent', id, name, status: 'running' },
        ...(task === '' ? {} : { task }),
      });
      return;
    }
    const agent = this.agents.get(taskId);
    if (agent === undefined) return;
    const told = text(message['status']) || text(record(message['patch'])['status']);
    const status = AGENT_STATUSES.get(told);
    if (status === undefined) return;
    const result = text(message['summary']);
    this.start.emit({
      ...{ type: 'agent', ...agent, status },
      ...(result === '' ? {} : { result }),
    });
  }

  /** 混雑などで、CLIが別のモデルに替えて答えることがある。 */
  private onModel(model: string): void {
    // CLIが自分で作った文には、`<synthetic>`と付く
    if (model === '' || model === this.model || model.startsWith('<')) return;
    this.model = model;
    this.start.emit({ type: 'profile', model });
  }

  private onStream(event: Raw): void {
    if (event['type'] === 'message_start') {
      this.message = { id: text(record(event['message'])['id']), blocks: 0 };
      return;
    }
    const delta = record(event['delta']);
    if (event['type'] !== 'content_block_delta' || delta['type'] !== 'text_delta') return;
    const id = `${this.message.id}:${String(event['index'])}`;
    this.start.emit({ type: 'text', id, text: text(delta['text']), part: 'delta' });
  }

  /** 応答は塊ごとに届く。途中の文と同じ番号を付けて、全文で置き換える。 */
  private onAssistant(message: Raw): void {
    const messageId = text(message['id']);
    this.onModel(text(message['model']));
    if (messageId !== this.message.id) this.message = { id: messageId, blocks: 0 };
    for (const block of list(message['content'])) {
      const id = `${messageId}:${this.message.blocks}`;
      this.message.blocks += 1;
      if (block['type'] === 'text') {
        this.start.emit({ type: 'text', id, text: text(block['text']), part: 'full' });
      } else if (block['type'] === 'tool_use') this.onTool(block);
    }
  }

  private onTool(block: Raw): void {
    const [id, name, input] = [text(block['id']), text(block['name']), record(block['input'])];
    if (SCHEDULERS.has(name)) this.schedules.add(id);
    if (HIDDEN.has(name) || isPlanFile(text(input['file_path']))) return;
    const { edits, ...shown } = describeTool(name, input, this.start.cwd);
    const tool = { ...shown, ...pathsOf(edits) };
    this.tools.set(id, tool);
    this.start.emit({ type: 'tool', id, ...tool, status: 'running' });
  }

  private onToolResults(message: Raw): void {
    for (const block of list(message['content'])) {
      if (block['type'] !== 'tool_result') continue;
      const id = text(block['tool_use_id']);
      if (block['is_error'] === true) this.schedules.delete(id);
      const tool = this.tools.get(id);
      if (tool === undefined) continue;
      this.tools.delete(id);
      const output =
        typeof block['content'] === 'string'
          ? block['content']
          : list(block['content'])
              .map((part) => text(part['text']))
              .join('\n');
      const status = block['is_error'] === true ? 'failed' : 'done';
      this.start.emit({ type: 'tool', id, ...tool, output, status });
    }
  }

  private onRequest(requestId: string, request: Raw): void {
    if (request['subtype'] === 'hook_callback') {
      this.respond(requestId, this.guard(record(request['input'])));
      return;
    }
    if (request['subtype'] !== 'can_use_tool') {
      // 応えないとCLIが待ち続ける
      this.process.send({
        type: 'control_response',
        response: { subtype: 'error', request_id: requestId, error: 'not supported' },
      });
      return;
    }
    const name = text(request['tool_name']);
    const input = record(request['input']);
    const id = text(request['tool_use_id']) || requestId;
    this.pending.set(id, { requestId, input });
    if (name === 'ExitPlanMode') {
      this.start.emit({ type: 'plan', requestId: id, markdown: text(input['plan']) });
    } else if (name === 'AskUserQuestion') {
      const questions = list(input['questions']).map(toQuestion);
      this.start.emit({ type: 'question', requestId: id, questions });
    } else {
      const { title, detail, edits } = describeTool(name, input, this.start.cwd);
      const why = text(request['description']) || text(input['description']);
      const shown = detail ?? showInput(input);
      const agent = this.agents.get(text(request['agent_id']))?.name;
      this.start.emit({
        type: 'permission',
        requestId: id,
        title,
        detail: name === 'Bash' && why !== '' ? `# ${why}\n${shown}` : shown,
        ...(agent === undefined ? {} : { agent }),
        ...(edits === undefined ? {} : { edits }),
        ...(this.mode === 'plan' ? { isPlanning: true } : {}),
        ...toReason(text(request['decision_reason']), text(request['decision_reason_type'])),
      });
    }
  }

  private guard(hook: Raw): Raw {
    const isPlanning = text(hook['permission_mode']) === 'plan' || this.mode === 'plan';
    const decision = isPlanning
      ? guardPlan(text(hook['tool_name']), record(hook['tool_input']))
      : undefined;
    if (decision === undefined) return {};
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: decision,
        permissionDecisionReason:
          '計画が承認されるまで、変更はできない。ExitPlanModeで計画を出して承認を待つ。',
      },
    };
  }

  private onResult(message: Raw): void {
    this.isResponding = false;
    this.pending.clear();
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

function toQuestion(raw: Raw, index: number): Question {
  return {
    id: String(index),
    text: text(raw['question']),
    multiple: raw['multiSelect'] === true,
    options: list(raw['options']).map((option) => ({
      label: text(option['label']),
      ...(text(option['description']) === '' ? {} : { description: text(option['description']) }),
    })),
  };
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
