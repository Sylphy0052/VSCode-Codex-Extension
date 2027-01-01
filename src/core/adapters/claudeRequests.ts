/** Claude Codeからの許可・質問・計画の要求を受けて、利用者の答えを返す。 */
import type { Choice, Mode, Question } from '../../shared/model';
import type { AgentAnswer, AgentStart } from '../agent';
import type { ClaudeAgents } from './claudeAgents';
import { CLI_MODES, describeTool, guardPlan, type Input } from './claudeTools';
import { toAction } from './claudeTrust';
import { list, record, showInput, text, toReason, type Raw } from './raw';
import type { Verdict } from '../review/review';
import { FROZEN_REASON, SEND, toSpeaking } from './speaking';

export const GUARD = 'plan-guard';
/** Claude Code同士で文を送る、CLIの本体の道具。許可を聞かずに送る。 */
const OWN_SEND = 'SendMessage';
/** 利用者へ聞くこと自体が目的の道具。 */
const TALKING = new Set(['ExitPlanMode', 'AskUserQuestion']);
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
}

const toHookAnswer = (permissionDecision: string, permissionDecisionReason: string): Raw => ({
  hookSpecificOutput: {
    ...{ hookEventName: 'PreToolUse', permissionDecision, permissionDecisionReason },
  },
});

export interface RequestsHost {
  send(message: Raw): boolean;
  /** 計画への返事を待つ間、道具を全部断っているか。 */
  isFrozen(): boolean;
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
  /** 見張りの段で通すと決まった呼び出しと、その中身。続けて届く許可の要求では、もう聞かない。 */
  private readonly passed = new Map<string, string>();
  /** 答えている途中の、会話間のツールへの要求。 */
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
    this.pending.clear();
    this.passed.clear();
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
    for (const [id, { requestId }] of this.pending) {
      if (requestId !== cancelled) continue;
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
    const { requestId, input, isPeer, isHeld } = waiting;
    if (isHeld === true && answer.kind === 'permission' && answer.allow) {
      this.passed.set(id, JSON.stringify(input));
      return this.respond(requestId, {});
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

  /** 「確認を省く」権限での審査。doubtは、CLIの安全確認が止めた理由。 */
  private judge(name: string, input: Input, isBoxed: boolean, doubt?: string): Verdict | undefined {
    const isSpeaking = name === OWN_SEND && !this.agents.isHelper(text(input['to']));
    if (isSpeaking && this.start.tools?.canSpeak() === true) return { how: 'allow' };
    const action = isSpeaking
      ? ({ kind: 'speak' } as const)
      : toAction(name, input, isBoxed, this.host.outside());
    return this.start.review?.(action, doubt);
  }

  /** 審査で決まれば答え、trueを返す。 */
  private settle(requestId: string, request: Raw, verdict: Verdict, agent?: string): boolean {
    const [name, input] = [text(request['tool_name']), record(request['input'])];
    if (verdict.how === 'ask') return false;
    if (verdict.how === 'deny') {
      this.respond(requestId, { behavior: 'deny', message: verdict.reason });
      return true;
    }
    if (verdict.waived !== undefined) this.noteWaived(name, input, verdict.waived, agent);
    this.respond(requestId, { behavior: 'allow', updatedInput: input });
    return true;
  }

  private noteWaived(name: string, input: Input, reason: string, agent?: string): void {
    const { title, detail } = describeTool(name, input, this.start.cwd);
    const by = agent === undefined ? {} : { agent };
    this.start.emit({ type: 'waived', title, detail: detail ?? showInput(input), reason, ...by });
  }

  /**
   * 「確認を省く」権限で、道具を使う前に審査する。利用者の答えが要る物は、返事を待たせたまま聞く。
   *
   * `ask`と返して後から聞く形にはしない。利用者やpluginのPermissionRequestフックが、先に許してしまう。
   */
  private hold(requestId: string, hook: Raw): void {
    const [name, input] = [text(hook['tool_name']), record(hook['tool_input'])];
    const verdict = TALKING.has(name) ? undefined : this.judge(name, input, this.host.isTrusting());
    const id = text(hook['tool_use_id']) || requestId;
    const agent = this.agents.nameOf(text(hook['agent_id']));
    if (verdict?.how === 'deny') {
      this.respond(requestId, toHookAnswer('deny', verdict.reason));
      return;
    }
    if (verdict?.how === 'ask') {
      this.pending.set(id, { requestId, input, isHeld: true });
      this.emitPermission(id, name, input, { reason: verdict.reason }, agent);
      return;
    }
    if (verdict?.waived !== undefined) {
      this.noteWaived(name, input, verdict.waived, agent);
      this.passed.set(id, JSON.stringify(input));
    }
    this.respond(requestId, {});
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
      const answer = this.guard(hook);
      if (answer !== undefined) this.respond(requestId, answer);
      else this.hold(requestId, hook);
      return;
    }
    if (request['subtype'] === 'mcp_message') {
      void this.onPeerCall(requestId, request);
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
    this.passed.delete(id);
    if (passed !== undefined && passed === JSON.stringify(input)) {
      this.respond(requestId, { behavior: 'allow', updatedInput: input });
      return;
    }
    const type = text(request['decision_reason_type']);
    const reason = text(request['decision_reason']);
    const doubt = type === 'safetyCheck' ? reason || 'Claude Codeの安全確認が止めた' : undefined;
    const verdict =
      this.host.isTrusting() && !TALKING.has(name)
        ? this.judge(name, input, false, doubt)
        : undefined;
    if (verdict !== undefined && this.settle(requestId, request, verdict, agent)) return;
    this.pending.set(id, { requestId, input });
    if (name === 'ExitPlanMode') {
      this.start.emit({ type: 'plan', requestId: id, markdown: text(input['plan']) });
    } else if (name === 'AskUserQuestion') {
      const questions = list(input['questions']).map(toQuestion);
      this.start.emit({ type: 'question', requestId: id, questions });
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

  /** 会話間のツールへの、MCPの1通。通知にも返事を返さないと、CLIが待ち続ける。 */
  private async onPeerCall(requestId: string, request: Raw): Promise<void> {
    const { tools } = this.start;
    const gone = new AbortController();
    this.calls.set(requestId, gone);
    const answer =
      tools !== undefined
        ? await tools.handle(request['message'], gone.signal)
        : { jsonrpc: '2.0', id: null, error: { code: -32601, message: 'unknown server' } };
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
