/** Claude Codeからの許可・質問・計画の要求を受けて、利用者の答えを返す。 */
import type { Choice, Mode, Question } from '../../shared/model';
import type { AgentAnswer, AgentStart } from '../agent';
import type { ClaudeAgents } from './claudeAgents';
import { CLI_MODES, describeTool, guardPlan, type Input } from './claudeTools';
import { toAction } from './claudeTrust';
import { list, record, showInput, text, toReason, type Raw } from './raw';
import type { Pass, Verdict } from '../review/review';
import { FROZEN_REASON, SEND, toSpeaking } from './speaking';
import { noteWaived } from './trust';

export const GUARD = 'plan-guard';
/** シェルの道具が動いた後の知らせ。 */
export const RAN = 'command-ran';
/** Claude Code同士で文を送る、CLIの本体の道具。許可を聞かずに送る。 */
const OWN_SEND = 'SendMessage';
/** 利用者へ聞くこと自体が目的の道具。 */
const TALKING = new Set(['ExitPlanMode', 'AskUserQuestion']);
/** 動く場所を覚えておく、コマンドの数。許可の要求は、見張りのすぐ後に届く。 */
const MAX_PLACES = 50;
const SPEAK_REASON = '別の会話への送信は、利用者が許可する。';

/** 会話間のツールの名前。ほかの道具ならundefined。 */
export function peerTool(tools: AgentStart['tools'], name: string): string | undefined {
  const head = `mcp__${tools?.name ?? ''}__`;
  return tools !== undefined && name.startsWith(head) ? name.slice(head.length) : undefined;
}

/** 答えを待っている要求。 */
interface Waiting {
  requestId: string;
  input: Input;
  isPeer?: boolean;
  /** 道具を使う前の見張りへの返事を、利用者が答えるまで待たせているか。 */
  isHeld?: boolean;
  /** 許すときに、CLIへ返す中身。無ければ、届いた中身のまま動かす。 */
  updated?: Input;
  /** 許した範囲の公開かを確かめている途中なら、やめさせる手。 */
  stop?: () => void;
}

/** 道具を使う前の見張りに届いた、1つの呼び出し。 */
interface Held {
  id: string;
  requestId: string;
  name: string;
  input: Input;
  agent: string | undefined;
}
type Asking = Extract<Verdict, { how: 'ask' }>;

/** 中身が同じかを比べる文。CLIは、並びを変えて返すことがある。 */
const keyOf = (input: Input): string =>
  JSON.stringify(Object.entries(input).sort(([a], [b]) => (a < b ? -1 : 1)));

/** 通した中身。足した指定をCLIが使わなくても、囲いの中で動くだけなので、元の中身も通す。 */
const keysOf = (input: Input, updated: Input | undefined): string[] =>
  [input, updated ?? input].map(keyOf);

/**
 * 確かめて通した公開と、利用者が許した公開だけの操作は、囲いの外で動かす。単独の`git push`のほかは、
 * CLIが囲いの中で動かし、相手に届かずに失敗する（2.1.358で確かめた）。Autoモードで通した物は、外へ出さない。
 */
const toOutside = (name: string, input: Input, verdict: Verdict): Input | undefined =>
  name === 'Bash' &&
  verdict.how !== 'deny' &&
  verdict.canLeave === true &&
  input['dangerouslyDisableSandbox'] !== true
    ? { ...input, dangerouslyDisableSandbox: true }
    : undefined;

const toHookAnswer = (permissionDecision: string, permissionDecisionReason: string): Raw => ({
  hookSpecificOutput: {
    ...{ hookEventName: 'PreToolUse', permissionDecision, permissionDecisionReason },
  },
});
/** 見張りの段で通す返事。続けて許可の要求が届くので、そこで答える。 */
const toHookPass = (updatedInput: Input | undefined): Raw =>
  updatedInput === undefined
    ? {}
    : {
        hookSpecificOutput: {
          ...{ hookEventName: 'PreToolUse', permissionDecision: 'allow', updatedInput },
        },
      };

export interface RequestsHost {
  send(message: Raw): boolean;
  /** この会話のAIが動かした文が、裏の作業になった。 */
  onBackground(taskId: string, command: string): void;
  /** 計画への返事を待つ間、道具を全部断っているか。 */
  isFrozen(): boolean;
  /** 利用者が止めて、CLIが止まるのを待っているか。 */
  isInterrupting(): boolean;
  mode(): Mode;
  /** 「確認を省く」権限で動き、囲いが効いているか。 */
  isTrusting(): boolean;
  /** 囲いの外で動かす決まりの、コマンドの始まり。 */
  outside(): readonly string[];
  /** 計画が承認された。権限と、選び直したモデルを切り替える。 */
  approvePlan(mode: Mode, choice: Choice | undefined): void;
}

export class ClaudeRequests {
  /** 答えを待っている要求。番号は道具の呼び出しの番号で、CLIの記録にも残る。 */
  private readonly pending = new Map<string, Waiting>();
  /**
   * 見張りの段で通すと決まった呼び出しと、その中身。続けて届く許可の要求では、もう聞かない。
   * isCheckedなら、許した範囲の公開と確かめて通した物で、CLIの安全確認が止めれば聞く。
   */
  private readonly passed = new Map<string, { keys: string[]; isChecked: boolean }>();
  /** コマンドが動く場所。許可の要求には書いていない。 */
  private readonly places = new Map<string, string>();
  /** 答えている途中の、MCPの要求。 */
  private readonly calls = new Map<string, AbortController>();

  constructor(
    private readonly start: AgentStart,
    private readonly agents: ClaudeAgents,
    private readonly host: RequestsHost,
  ) {}

  /** 待っている要求を全部断る。 */
  denyAll(reason: string = FROZEN_REASON): void {
    for (const waiting of this.pending.values()) this.refuse(waiting, reason);
    this.clear();
  }

  clear(): void {
    for (const { stop } of this.pending.values()) stop?.();
    this.pending.clear();
    this.passed.clear();
    this.places.clear();
  }

  private refuse({ requestId, isHeld }: Waiting, message: string): boolean {
    return this.respond(
      requestId,
      isHeld === true ? toHookAnswer('deny', message) : { behavior: 'deny', message },
    );
  }

  /** CLIが要求を取り下げた。 */
  cancel(cancelled: unknown): void {
    this.calls.get(text(cancelled))?.abort();
    for (const [id, { requestId, stop }] of this.pending) {
      if (requestId !== cancelled) continue;
      stop?.();
      this.pending.delete(id);
      this.start.emit({ type: 'withdrawn', requestId: id });
    }
  }

  private respond(requestId: string, response: Raw): boolean {
    return this.host.send({
      type: 'control_response',
      response: { subtype: 'success', request_id: requestId, response },
    });
  }

  answer(id: string, answer: AgentAnswer): boolean {
    const waiting = this.pending.get(id);
    if (waiting === undefined) return false;
    this.pending.delete(id);
    const { requestId, input, isPeer, isHeld, updated } = waiting;
    if (isHeld === true && answer.kind === 'permission' && answer.allow) {
      this.passed.set(id, { keys: keysOf(input, updated), isChecked: false });
      return this.respond(requestId, toHookPass(updated));
    }
    if (isPeer === true && answer.kind === 'permission' && answer.allow) {
      this.start.tools?.permit(input);
    }
    const allow = (updatedInput: Input): boolean =>
      this.respond(requestId, { behavior: 'allow', updatedInput });
    const deny = (message: string): boolean => this.refuse(waiting, message);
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
        this.host.approvePlan(answer.mode, answer.choice);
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

  /** 「確認を省く」権限での審査。atは動く場所、doubtは、CLIの安全確認が止めた理由。 */
  private judge(
    name: string,
    input: Input,
    isBoxed: boolean,
    { at, doubt }: { at?: string | undefined; doubt?: string | undefined },
  ): Verdict | undefined {
    const isSpeaking = name === OWN_SEND && !this.agents.isHelper(text(input['to']));
    if (isSpeaking) {
      if (this.start.tools?.canSpeak() === true) return { how: 'allow' };
      return this.start.review?.({ kind: 'speak' }, doubt);
    }
    const action = toAction(name, input, isBoxed, this.host.outside());
    if (action.kind !== 'command') return this.start.review?.(action, doubt);
    const placed = at === undefined ? action : { ...action, at };
    const verdict = this.start.review?.(placed, doubt);
    // 確かめた後に囲いの外で動かしうるなら、外で動く物として見直す
    const mayLeave = verdict?.how === 'ask' && verdict.confirm !== undefined;
    return placed.isContained && mayLeave
      ? this.start.review?.({ ...placed, isContained: false }, doubt)
      : verdict;
  }

  /** 審査で決まれば答え、trueを返す。 */
  private settle(requestId: string, request: Raw, verdict: Verdict, agent?: string): boolean {
    const [name, input] = [text(request['tool_name']), record(request['input'])];
    if (verdict.how === 'ask') return false;
    if (verdict.how === 'deny') {
      this.respond(requestId, { behavior: 'deny', message: verdict.reason });
      return true;
    }
    this.noteWaived(name, input, verdict, agent);
    this.respond(requestId, { behavior: 'allow', updatedInput: input });
    return true;
  }

  private noteWaived(name: string, input: Input, verdict: Pass, agent?: string): void {
    noteWaived(this.start, describeTool(name, input, this.start.cwd), input, verdict, agent);
  }

  /**
   * 「確認を省く」権限で、道具を使う前に審査する。利用者の答えが要る物は、返事を待たせたまま聞く。
   *
   * `ask`と返して後から聞く形にはしない。利用者やpluginのPermissionRequestフックが、先に許してしまう。
   */
  private hold(requestId: string, hook: Raw): void {
    const [name, input] = [text(hook['tool_name']), record(hook['tool_input'])];
    const id = text(hook['tool_use_id']) || requestId;
    const at = text(hook['cwd']) || undefined;
    if (at !== undefined && typeof input['command'] === 'string') this.remember(id, at);
    const verdict = TALKING.has(name)
      ? undefined
      : this.judge(name, input, this.host.isTrusting(), { at });
    const agent = this.agents.nameOf(text(hook['agent_id']));
    const call: Held = { id, requestId, name, input, agent };
    if (verdict?.how === 'ask' && verdict.confirm !== undefined) {
      void this.confirm(call, verdict, verdict.confirm);
    } else this.conclude(call, verdict);
  }

  private remember(id: string, at: string): void {
    this.places.set(id, at);
    const [oldest] = this.places.keys();
    if (this.places.size > MAX_PLACES && oldest !== undefined) this.places.delete(oldest);
  }

  /** 許した範囲の公開かを確かめてから答える。その間も、ほかの操作と同じに取り下げと拒否を受ける。 */
  private async confirm(call: Held, asking: Asking, confirm: NonNullable<Asking['confirm']>) {
    const gone = new AbortController();
    const stop = (): void => gone.abort();
    const { requestId, input } = call;
    const waiting: Waiting = { requestId, input, isHeld: true, stop };
    this.pending.set(call.id, waiting);
    const verdict = await confirm(gone.signal);
    if (this.pending.get(call.id) !== waiting) return;
    this.pending.delete(call.id);
    // 待つ間に権限を変えるか止めるかしたら、確かめた結果では通さない
    const isStopping = this.host.isFrozen() || this.host.isInterrupting();
    const isStill = this.host.isTrusting() && !isStopping;
    this.conclude(call, verdict.how === 'allow' && !isStill ? asking : verdict);
  }

  private conclude({ id, requestId, name, input, agent }: Held, verdict?: Verdict): void {
    if (verdict === undefined) {
      this.respond(requestId, {});
      return;
    }
    if (verdict.how === 'deny') {
      this.respond(requestId, toHookAnswer('deny', verdict.reason));
      return;
    }
    const updated = toOutside(name, input, verdict);
    if (verdict.how === 'ask') {
      const more = updated === undefined ? {} : { updated };
      this.pending.set(id, { requestId, input, isHeld: true, ...more });
      const isLeaving = updated !== undefined && this.isContained(name, input);
      const reason = `${verdict.reason}${isLeaving ? '（許すと、全体を囲いの外で動かす）' : ''}`;
      this.emitPermission(id, name, input, { reason }, agent);
      return;
    }
    if (verdict.waived !== undefined) {
      this.noteWaived(name, input, verdict, agent);
      const isChecked = verdict.to !== undefined;
      this.passed.set(id, { keys: keysOf(input, updated), isChecked });
    }
    this.respond(requestId, toHookPass(updated));
  }

  private isContained(name: string, input: Input): boolean {
    const action = toAction(name, input, this.host.isTrusting(), this.host.outside());
    return action.kind === 'command' && action.isContained;
  }

  private emitPermission(
    id: string,
    name: string,
    input: Input,
    why: ReturnType<typeof toReason>,
    agent: string | undefined,
    about = text(input['description']),
  ): void {
    const { title, detail, edits } = describeTool(name, input, this.start.cwd);
    const shown = detail ?? showInput(input);
    this.start.emit({
      type: 'permission',
      requestId: id,
      title,
      detail: name === 'Bash' && about !== '' ? `# ${about}\n${shown}` : shown,
      ...(agent === undefined ? {} : { agent }),
      ...(name === OWN_SEND ? { isSpeaking: true } : {}),
      ...(edits === undefined ? {} : { edits }),
      ...(this.host.mode() === 'plan' ? { isPlanning: true } : {}),
      ...why,
    });
  }

  onRequest(requestId: string, request: Raw): void {
    if (request['subtype'] === 'hook_callback') {
      const hook = record(request['input']);
      if (request['callback_id'] === RAN) {
        this.respond(requestId, {});
        // 利用者のフックが書き換えた後の、実際に動いた文が入っている。下位のエージェントの物は数えない
        const taskId = text(record(hook['tool_response'])['backgroundTaskId']);
        const command = text(record(hook['tool_input'])['command']);
        if (taskId !== '' && text(hook['agent_id']) === '') this.host.onBackground(taskId, command);
        return;
      }
      const answer = this.guard(hook);
      if (answer !== undefined) this.respond(requestId, answer);
      else this.hold(requestId, hook);
      return;
    }
    if (request['subtype'] === 'mcp_message') {
      void this.onMcpMessage(requestId, request);
      return;
    }
    if (request['subtype'] !== 'can_use_tool') {
      // 応えないとCLIが待ち続ける
      this.host.send({
        type: 'control_response',
        response: { subtype: 'error', request_id: requestId, error: 'not supported' },
      });
      return;
    }
    if (this.host.isFrozen()) {
      this.respond(requestId, { behavior: 'deny', message: FROZEN_REASON });
      return;
    }
    const name = text(request['tool_name']);
    const input = record(request['input']);
    const id = text(request['tool_use_id']) || requestId;
    const agent = this.agents.nameOf(text(request['agent_id']));
    const by = agent === undefined ? {} : { agent };
    const { tools } = this.start;
    // 利用者の設定に同じ名前のMCPがあっても、それとは取り違えない
    const isOwn = record(request['mcp_server'])['source'] === 'sdk';
    const tool = isOwn ? peerTool(this.start.tools, name) : undefined;
    if (tools !== undefined && tool !== undefined) {
      const speaking = toSpeaking(tools, tool, input);
      if (speaking === undefined) {
        this.respond(requestId, { behavior: 'allow', updatedInput: input });
        return;
      }
      const spoken = this.host.isTrusting() ? this.start.review?.({ kind: 'speak' }) : undefined;
      if (spoken?.how === 'allow') tools.permit(input);
      if (spoken !== undefined && this.settle(requestId, request, spoken, agent)) return;
      this.pending.set(id, { requestId, input, isPeer: true });
      this.start.emit({ ...{ type: 'permission', requestId: id }, ...speaking, ...by });
      return;
    }
    // 見張りの後で中身が変わっていれば、もう一度審査する
    const passed = this.passed.get(id);
    const at = this.places.get(id);
    this.passed.delete(id);
    this.places.delete(id);
    const type = text(request['decision_reason_type']);
    const reason = text(request['decision_reason']);
    const doubt = type === 'safetyCheck' ? reason || 'Claude Codeの安全確認が止めた' : undefined;
    const isStopped = passed?.isChecked === true && doubt !== undefined;
    if (passed?.keys.includes(keyOf(input)) === true && !isStopped) {
      this.respond(requestId, { behavior: 'allow', updatedInput: input });
      return;
    }
    const verdict =
      this.host.isTrusting() && !TALKING.has(name)
        ? this.judge(name, input, false, { at, doubt })
        : undefined;
    if (verdict !== undefined && this.settle(requestId, request, verdict, agent)) return;
    this.pending.set(id, { requestId, input });
    if (name === 'ExitPlanMode') {
      this.start.emit({ type: 'plan', requestId: id, markdown: text(input['plan']) });
    } else if (name === 'AskUserQuestion') {
      const questions = list(input['questions']).map(toQuestion);
      this.start.emit({ type: 'question', requestId: id, questions, ...by });
    } else {
      const why = verdict?.how === 'ask' ? { reason: verdict.reason } : toReason(reason, type);
      const about = text(request['description']) || undefined;
      this.emitPermission(id, name, input, why, agent, about);
    }
  }

  /** 道具を使う前の見張りの答え。「確認を省く」権限の審査に掛ける物ならundefined。 */
  private guard(hook: Raw): Raw | undefined {
    const isPlanning = text(hook['permission_mode']) === 'plan' || this.host.mode() === 'plan';
    const [name, input] = [text(hook['tool_name']), record(hook['tool_input'])];
    const answer = toHookAnswer;
    const isTrust = !isPlanning && this.host.mode() === 'trust';
    if (this.host.isFrozen()) return answer('deny', FROZEN_REASON);
    // 利用者の設定で許してあっても、別の会話への初めの送信は聞かせる
    const { tools } = this.start;
    if (tools !== undefined && peerTool(this.start.tools, name) === SEND) {
      return tools.review(input) === undefined ? {} : answer('ask', SPEAK_REASON);
    }
    if (tools !== undefined && name === OWN_SEND && !this.agents.isHelper(text(input['to']))) {
      if (isPlanning) return answer('deny', '計画が承認されるまで、別の会話へは送れない。');
      if (!isTrust) return tools.canSpeak() ? {} : answer('ask', SPEAK_REASON);
    }
    if (isTrust) {
      // 会話間のツールは、許可の要求が届いてから、本物かを確かめて答える
      return peerTool(tools, name) === undefined
        ? undefined
        : answer('ask', '会話間のツールを使う');
    }
    const decision = isPlanning ? guardPlan(name, input) : undefined;
    if (decision === undefined) return {};
    return answer(
      decision,
      '計画が承認されるまで、変更はできない。ExitPlanModeで計画を出して承認を待つ。',
    );
  }

  /** この入出力で話すMCPサーバーへの1通を、名前で振り分ける。通知にも返事を返さないと、CLIが待ち続ける。 */
  private async onMcpMessage(requestId: string, request: Raw): Promise<void> {
    const { tools, servers } = this.start;
    const [name, message] = [text(request['server_name']), request['message']];
    const gone = new AbortController();
    this.calls.set(requestId, gone);
    const unknown = { code: -32601, message: 'unknown server' };
    const answer = await (tools?.name === name
      ? tools.handle(message, gone.signal)
      : servers?.names.includes(name) === true
        ? servers.handle(name, message, gone.signal)
        : { jsonrpc: '2.0', id: record(message)['id'] ?? null, error: unknown });
    this.calls.delete(requestId);
    this.respond(requestId, { mcp_response: answer ?? { jsonrpc: '2.0', id: 0, result: {} } });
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
