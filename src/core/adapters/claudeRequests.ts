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
const SPEAK_REASON = '別の会話への送信は、利用者が許可する。';

/** 会話間のツールの名前。ほかの道具ならundefined。 */
export function peerTool(tools: AgentStart['tools'], name: string): string | undefined {
  const head = `mcp__${tools?.name ?? ''}__`;
  return tools !== undefined && name.startsWith(head) ? name.slice(head.length) : undefined;
}

export interface RequestsHost {
  send(message: Raw): boolean;
  /** 計画への返事を待つ間、道具を全部断っているか。 */
  isFrozen(): boolean;
  mode(): Mode;
  /** 「確認を省く」権限で動き、囲いが効いているか。 */
  isTrusting(): boolean;
  /** 計画が承認された。権限と、選び直したモデルを切り替える。 */
  approvePlan(mode: Mode, choice: Choice | undefined): void;
}

export class ClaudeRequests {
  /** 答えを待っている要求。番号は道具の呼び出しの番号で、CLIの記録にも残る。 */
  private readonly pending = new Map<
    string,
    { requestId: string; input: Input; isPeer?: boolean }
  >();
  /** 答えている途中の、会話間のツールへの要求。 */
  private readonly calls = new Map<string, AbortController>();

  constructor(
    private readonly start: AgentStart,
    private readonly agents: ClaudeAgents,
    private readonly host: RequestsHost,
  ) {}

  /** 待っている要求を全部断る。 */
  denyAll(): void {
    for (const { requestId } of this.pending.values()) {
      this.respond(requestId, { behavior: 'deny', message: FROZEN_REASON });
    }
    this.pending.clear();
  }

  clear(): void {
    this.pending.clear();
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
    const { requestId, input, isPeer } = waiting;
    if (isPeer === true && answer.kind === 'permission' && answer.allow) {
      this.start.tools?.permit(input);
    }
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

  /** 「確認を省く」権限での審査。ほかの権限ならundefined。 */
  private judge(name: string, input: Input, isBoxed: boolean): Verdict | undefined {
    if (!this.host.isTrusting()) return undefined;
    const isSpeaking = name === OWN_SEND && !this.agents.isHelper(text(input['to']));
    if (isSpeaking && this.start.tools?.canSpeak() === true) return { how: 'allow' };
    const action = isSpeaking ? ({ kind: 'speak' } as const) : toAction(name, input, isBoxed);
    return this.start.review?.(action);
  }

  /** 審査で決まれば答え、trueを返す。 */
  private settle(requestId: string, request: Raw, verdict: Verdict, agent?: string): boolean {
    const [name, input] = [text(request['tool_name']), record(request['input'])];
    if (verdict.how === 'ask') return false;
    if (verdict.how === 'deny') {
      this.respond(requestId, { behavior: 'deny', message: verdict.reason });
      return true;
    }
    if (verdict.waived !== undefined) {
      const { title, detail } = describeTool(name, input, this.start.cwd);
      const by = agent === undefined ? {} : { agent };
      const shown = { title, detail: detail ?? showInput(input), reason: verdict.waived };
      this.start.emit({ type: 'waived', ...shown, ...by });
    }
    this.respond(requestId, { behavior: 'allow', updatedInput: input });
    return true;
  }

  onRequest(requestId: string, request: Raw): void {
    if (request['subtype'] === 'hook_callback') {
      this.respond(requestId, this.guard(record(request['input'])));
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
    const isTalking = name === 'ExitPlanMode' || name === 'AskUserQuestion';
    const verdict = isTalking ? undefined : this.judge(name, input, false);
    // CLIの安全確認が止めた物は、審査で気づかなくても聞く。Autoモードなら聞かない
    const type = text(request['decision_reason_type']);
    const isDoubted =
      type === 'safetyCheck' && this.start.review?.({ kind: 'speak' }).how === 'ask';
    if (verdict !== undefined && !(verdict.how === 'allow' && isDoubted)) {
      if (this.settle(requestId, request, verdict, agent)) return;
    }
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
      this.start.emit({
        type: 'permission',
        requestId: id,
        title,
        detail: name === 'Bash' && why !== '' ? `# ${why}\n${shown}` : shown,
        ...by,
        ...(name === OWN_SEND ? { isSpeaking: true } : {}),
        ...(edits === undefined ? {} : { edits }),
        ...(this.host.mode() === 'plan' ? { isPlanning: true } : {}),
        ...(verdict?.how === 'ask'
          ? { reason: verdict.reason }
          : toReason(text(request['decision_reason']), type)),
      });
    }
  }

  private guard(hook: Raw): Raw {
    const isPlanning = text(hook['permission_mode']) === 'plan' || this.host.mode() === 'plan';
    const [name, input] = [text(hook['tool_name']), record(hook['tool_input'])];
    const answer = (permissionDecision: string, permissionDecisionReason: string): Raw => ({
      hookSpecificOutput: {
        ...{ hookEventName: 'PreToolUse', permissionDecision, permissionDecisionReason },
      },
    });
    if (this.host.isFrozen()) return answer('deny', FROZEN_REASON);
    // 利用者の設定で許してあっても、別の会話への初めの送信は聞かせる
    const { tools } = this.start;
    if (tools !== undefined && peerTool(this.start.tools, name) === SEND) {
      return tools.review(input) === undefined ? {} : answer('ask', SPEAK_REASON);
    }
    if (tools !== undefined && name === OWN_SEND && !this.agents.isHelper(text(input['to']))) {
      if (isPlanning) return answer('deny', '計画が承認されるまで、別の会話へは送れない。');
      return tools.canSpeak() ? {} : answer('ask', SPEAK_REASON);
    }
    const decision = isPlanning ? guardPlan(name, input) : undefined;
    if (decision === undefined) {
      // 囲いの中や、利用者の設定で許してある物でも、聞くべき物はここで聞かせる
      const verdict = this.judge(name, input, true);
      if (verdict?.how === 'deny') return answer('deny', verdict.reason);
      const waived = verdict?.how === 'allow' ? verdict.waived : verdict?.reason;
      return waived === undefined ? {} : answer('ask', waived);
    }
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
