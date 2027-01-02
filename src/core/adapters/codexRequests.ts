/** Codexからの許可と質問の要求を受けて、利用者の答えを返す。 */
import type { Mode } from '../../shared/model';
import type { AgentAnswer, AgentStart } from '../agent';
import { decision, refusal, toPermission, toQuestions } from './codexItems';
import { CodexReview } from './codexReview';
import { list, record, showInput, text, toReason, type Raw } from './raw';
import type { RequestId, Rpc } from './rpc';
import { FROZEN_REASON, toSpeaking } from './speaking';
import { noteWaived } from './trust';

/** 計画中は聞かずに断る要求。作業場所を変えるか、読むだけの範囲を広げる物。 */
const REFUSED_IN_PLAN = new Set([
  'item/fileChange/requestApproval',
  'item/permissions/requestApproval',
]);

const toDenial = (permissionDecisionReason: string): Raw => ({
  hookSpecificOutput: {
    ...{ hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason },
  },
});

export interface RequestsHost {
  /** 今のプロセスとの接続。 */
  rpc(): Rpc;
  /** プロセスを作り直すたびに進む番号。 */
  run(): number;
  mode(): Mode;
  /** 利用者の許可ルールがあり、聞かれずに囲いを抜けるコマンドがあるか。 */
  hasRules(): boolean;
  /** 計画への返事を待つ間、道具を全部断っているか。 */
  isFrozen(): boolean;
  /** 利用者が止めて、CLIが止まるのを待っているか。 */
  isInterrupting(): boolean;
  /** 下位のエージェントの名前。この会話ならundefined。 */
  nameOf(threadId: string): string | undefined;
}

interface Waiting {
  /** 待っている会話。道具を使う前のフックなら空。 */
  threadId: string;
  reply(answer: Exclude<AgentAnswer, { kind: 'plan' }>): boolean;
  refuse(reason: string): void;
  /** 許した範囲の公開かを確かめている途中なら、やめさせる手。 */
  stop?: () => void;
}

export class CodexRequests {
  private readonly pending = new Map<string, Waiting>();
  /** 変更の中身。許可の要求には番号しか無い。 */
  private readonly changes = new Map<string, Raw>();
  private readonly review: CodexReview;

  constructor(
    private readonly start: AgentStart,
    private readonly host: RequestsHost,
  ) {
    this.review = new CodexReview(start, () => host.hasRules());
  }

  /** プロセスを作り直すときに忘れる。待っているフックは、受け口を閉じると自分で断る。 */
  reset(): void {
    this.forgetAll();
    this.changes.clear();
    this.review.reset();
  }

  /** 無ければundefined。 */
  answer(requestId: string, answer: Exclude<AgentAnswer, { kind: 'plan' }>): boolean {
    const waiting = this.pending.get(requestId);
    if (waiting === undefined) return false;
    this.pending.delete(requestId);
    return waiting.reply(answer);
  }

  /** 待っている要求を全部断る。 */
  refuseAll(): void {
    for (const waiting of this.pending.values()) waiting.refuse(FROZEN_REASON);
    this.forgetAll();
  }
  private forgetAll(): void {
    for (const { stop } of this.pending.values()) stop?.();
    this.pending.clear();
  }

  /** 応答が終わった。下位のエージェントの要求とフックは、ここで応えないと待ち続ける。 */
  endTurn(ref: string | undefined): void {
    for (const waiting of this.pending.values()) {
      if (waiting.threadId !== ref) waiting.refuse('応答が終わった。');
    }
    this.forgetAll();
    this.changes.clear();
  }

  /** Codexが要求を取り下げた。 */
  withdraw(id: RequestId): void {
    this.drop(this.keyOf(id));
  }
  private drop(key: string): void {
    this.pending.get(key)?.stop?.();
    if (this.pending.delete(key)) this.start.emit({ type: 'withdrawn', requestId: key });
  }

  /** 始まった道具を見る。「確認を省く」権限で、審査を通らずに動いていればtrue。 */
  watch(item: Raw): boolean {
    // 許可の要求には中身が無い。下位のエージェントの変更も、見せられるように覚える
    if (item['type'] === 'fileChange') this.changes.set(text(item['id']), item);
    return this.host.mode() === 'trust' && this.review.isMissed(item);
  }

  private keyOf(id: RequestId): string {
    return `${this.host.run()}:${JSON.stringify(id)}`;
  }

  /** 「確認を省く」権限で、道具を使う前のフックに答える。利用者の答えが要る物は、返事を待たせたまま聞く。 */
  onHook(message: unknown, signal: AbortSignal): Promise<Raw> {
    const hook = record(message);
    const id = text(hook['tool_use_id']);
    const input = record(hook['tool_input']);
    const cwd = text(hook['cwd']) || this.start.cwd;
    const call = { name: text(hook['tool_name']), input, cwd };
    if (this.host.isFrozen()) return Promise.resolve(toDenial(FROZEN_REASON));
    if (this.review.isPeer(call.name)) {
      this.review.pass(id, call);
      return Promise.resolve({});
    }
    const agent = this.host.nameOf(text(hook['agent_id']));
    const verdict = this.review.judge(id, call, agent);
    if (verdict.how === 'allow') return Promise.resolve({});
    if (verdict.how === 'deny') return Promise.resolve(toDenial(verdict.reason));
    return new Promise((resolve) => {
      const key = `${this.host.run()}:hook:${id}`;
      const refuse = (reason: string): void => resolve(toDenial(reason));
      signal.addEventListener('abort', () => this.drop(key));
      const ask = (reason: string): void => {
        this.pending.set(key, {
          threadId: '',
          refuse,
          reply: (answer) => {
            if (answer.kind !== 'permission' || !answer.allow) {
              refuse('利用者がこの操作を許可しなかった。');
              return true;
            }
            // 後から届く要求は、確かめる前の理由と比べる
            this.review.pass(id, call, verdict.reason);
            resolve({});
            return true;
          },
        });
        const { title, detail, edits } = this.review.shown(call);
        this.start.emit({
          ...{ type: 'permission', requestId: key, title, detail: detail ?? showInput(input) },
          ...(agent === undefined ? {} : { agent }),
          ...(edits === undefined ? {} : { edits }),
          ...toReason(reason),
        });
      };
      if (verdict.confirm === undefined) {
        ask(verdict.reason);
        return;
      }
      // 確かめる間も、ほかの操作と同じに取り下げと拒否を受ける
      const gone = new AbortController();
      const stop = (): void => gone.abort();
      const checking: Waiting = { threadId: '', refuse, reply: () => false, stop };
      this.pending.set(key, checking);
      void verdict.confirm(gone.signal).then((found) => {
        if (this.pending.get(key) !== checking) return;
        this.pending.delete(key);
        // 待つ間に権限を変えるか止めるかしたら、確かめた結果では通さない
        const isStopping = this.host.isFrozen() || this.host.isInterrupting();
        const isStill = this.host.mode() === 'trust' && !isStopping;
        if (found.how === 'deny') refuse(found.reason);
        else if (found.how === 'ask') ask(found.reason);
        else if (!isStill) ask(verdict.reason);
        else {
          this.review.accept(id, call, found, agent);
          resolve({});
        }
      });
    });
  }

  onRequest(id: RequestId, method: string, params: Raw): void {
    const rpc = this.host.rpc();
    const isPlanning = this.host.mode() === 'plan';
    if (this.host.isFrozen()) {
      rpc.respond(id, refusal(method, params));
      return;
    }
    if (isPlanning && REFUSED_IN_PLAN.has(method)) {
      rpc.respond(id, decision(method, params, false));
      return;
    }
    if (method === 'item/tool/requestUserInput') {
      this.onQuestions(id, method, params);
      return;
    }
    const agent = this.host.nameOf(text(params['threadId']));
    if (this.onPeerCall(id, method, params, agent)) return;
    const change = this.changes.get(text(params['itemId']));
    const shown = toPermission(method, params, change, this.start.cwd);
    if (shown === undefined) {
      rpc.refuse(id, 'not supported');
      return;
    }
    const verdict =
      this.host.mode() === 'trust'
        ? this.review.request(method, params, { change, shown, agent })
        : undefined;
    if (verdict !== undefined && verdict.how !== 'ask') {
      if (verdict.how === 'allow') this.review.onAllowed(method, params);
      rpc.respond(id, decision(method, params, verdict.how === 'allow'));
      return;
    }
    const key = this.wait(id, method, params);
    this.start.emit({
      ...{ type: 'permission', requestId: key, ...shown },
      ...(agent === undefined ? {} : { agent }),
      ...toReason(verdict?.reason ?? text(params['reason'])),
      ...(isPlanning ? { isPlanning: true } : {}),
    });
  }

  private onQuestions(id: RequestId, method: string, params: Raw): void {
    const questions = list(params['questions']);
    // 答えは会話の記録に残るので、秘密の入力は受けない
    if (questions.some((q) => q['isSecret'] === true)) {
      this.host.rpc().refuse(id, 'secret input is not supported');
      return;
    }
    const requestId = this.wait(id, method, params);
    const agent = this.host.nameOf(text(params['threadId']));
    this.start.emit({
      ...{ type: 'question', requestId, questions: toQuestions(questions) },
      ...(agent === undefined ? {} : { agent }),
    });
  }

  /** 会話間のツールの要求なら、応えるか聞いて、trueを返す。 */
  private onPeerCall(id: RequestId, method: string, params: Raw, agent?: string): boolean {
    const { tools } = this.start;
    const meta = record(params['_meta']);
    const isPeer =
      method === 'mcpServer/elicitation/request' &&
      params['serverName'] === tools?.name &&
      meta['codex_approval_kind'] === 'mcp_tool_call';
    if (tools === undefined || !isPeer) return false;
    const speech = record(meta['tool_params']);
    const speaking = toSpeaking(tools, text(meta['tool_name']), speech);
    const accept = (): void => void this.host.rpc().respond(id, decision(method, params, true));
    if (speaking === undefined) {
      accept();
      return true;
    }
    const verdict =
      this.host.mode() === 'trust' ? this.start.review?.({ kind: 'speak' }) : undefined;
    if (verdict?.how === 'allow') {
      noteWaived(this.start, speaking, speech, verdict, agent);
      tools.permit(speech);
      accept();
      return true;
    }
    const requestId = this.wait(id, method, params, speech);
    const by = agent === undefined ? {} : { agent };
    this.start.emit({ ...{ type: 'permission', requestId }, ...speaking, ...by });
    return true;
  }

  /** speech: 別の会話への送信なら、その中身。 */
  private wait(id: RequestId, method: string, params: Raw, speech?: Raw): string {
    const key = this.keyOf(id);
    const rpc = this.host.rpc();
    this.pending.set(key, {
      threadId: text(params['threadId']),
      refuse: () => void rpc.respond(id, refusal(method, params)),
      reply: (answer) => {
        if (answer.kind === 'question') {
          const answers = Object.entries(answer.answers).map(([each, values]) => [
            each,
            { answers: values },
          ]);
          return rpc.respond(id, { answers: Object.fromEntries(answers) as Raw });
        }
        if (speech !== undefined && answer.allow) this.start.tools?.permit(speech);
        if (answer.allow) this.review.onAllowed(method, params);
        return rpc.respond(id, decision(method, params, answer.allow));
      },
    });
    return key;
  }
}
