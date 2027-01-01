/** Antigravityからの許可の要求を受けて、利用者の答えを返す。 */
import type { Mode } from '../../shared/model';
import type { AgentStart } from '../agent';
import { guardCall } from './antigravityGuard';
import { describeCall } from './antigravityItems';
import { toAsked } from './antigravityTrust';
import { list, record, showInput, text, toReason, type Raw } from './raw';
import type { Rpc, RequestId } from './rpc';
import { toSpeaking } from './speaking';
import type { Pass, Verdict } from '../review/review';
import { noteWaived, reviewAll, type Shown } from './trust';

export interface RequestsHost {
  /** 今のプロセスとの接続。 */
  rpc(): Rpc;
  /** プロセスを作り直すたびに進む番号。 */
  run(): number;
  mode(): Mode;
  /** 中断中か、計画への返事を待っていて、道具を使わせないか。 */
  isRefusing(): boolean;
  /** 見張りが受け取った、成果物を置く場所。 */
  artifacts(): string;
  /** この会話の番号。 */
  ref(): string | undefined;
  /** 断った操作を、書き直させる。CLIは断ると応答を終え、理由も受け取らない。 */
  rewrite(reason: string): void;
}

/** speech: 別の会話への送信なら、その中身。 */
interface Waiting {
  id: RequestId;
  params: Raw;
  speech?: Raw;
  /** 許した範囲の公開かを確かめている途中なら、やめさせる手。 */
  stop?: () => void;
}

export class AntigravityRequests {
  private readonly pending = new Map<string, Waiting>();
  /** 利用者か審査が許可した道具の番号。 */
  private readonly allowed = new Set<string>();
  /** 道具を使ったことのある、下位のエージェントの会話の番号。 */
  private readonly helpers = new Set<string>();

  constructor(
    private readonly start: AgentStart,
    private readonly host: RequestsHost,
  ) {}

  get size(): number {
    return this.pending.size;
  }

  isAllowed(toolCallId: string): boolean {
    return this.allowed.has(toolCallId);
  }

  /** 待っている要求に答える。無ければundefined。 */
  answer(requestId: string, allow: boolean): boolean | undefined {
    const waiting = this.pending.get(requestId);
    if (waiting === undefined) return undefined;
    this.pending.delete(requestId);
    if (waiting.speech !== undefined && allow) this.start.tools?.permit(waiting.speech);
    if (allow) this.allowed.add(text(record(waiting.params['toolCall'])['toolCallId']));
    return this.choose(waiting, allow);
  }

  /** 待っている要求を、取り消しとして返す。 */
  cancelAll(): void {
    for (const { id } of this.pending.values()) {
      this.host.rpc().respond(id, { outcome: { outcome: 'cancelled' } });
    }
    this.clear();
  }

  /** 待っている要求を全部断る。 */
  rejectAll(): void {
    for (const waiting of this.pending.values()) this.choose(waiting, false);
    this.clear();
  }

  clear(): void {
    for (const { stop } of this.pending.values()) stop?.();
    this.pending.clear();
  }

  /** 応答が終わった。続けて発言を送るときも、答えられない許可を画面に残さない。 */
  withdrawAll(): void {
    for (const requestId of this.pending.keys()) this.start.emit({ type: 'withdrawn', requestId });
    this.clear();
  }

  onRequest(id: RequestId, method: string, params: Raw): void {
    if (method !== 'session/request_permission') {
      this.host.rpc().refuse(id, 'not supported');
      return;
    }
    if (this.host.isRefusing()) {
      this.host.rpc().respond(id, { outcome: { outcome: 'cancelled' } });
      return;
    }
    const call = record(params['toolCall']);
    const [name, args] = [text(call['name']), record(call['args'])];
    const key = `${this.host.run()}:${JSON.stringify(id)}`;
    // 下位のエージェントの道具の番号は「<会話の番号>:<道具の番号>」。どれのことかは、CLIが知らせない
    const [helper = '', own] = text(call['toolCallId']).split(':');
    const agent = own === undefined ? {} : { agent: '名前は不明' };
    if (own !== undefined) this.helpers.add(helper);
    const isTrusting = this.host.mode() === 'trust';
    const { tools } = this.start;
    if (tools !== undefined && name === 'call_mcp_tool' && args['ServerName'] === tools.name) {
      const speech = record(args['Arguments']);
      const speaking = toSpeaking(tools, text(args['ToolName']), speech);
      if (speaking === undefined) {
        // 計画中の見張りは、許可した番号の道具だけを通す
        this.allowed.add(text(call['toolCallId']));
        this.choose({ id, params }, true);
        return;
      }
      const spoken = isTrusting ? this.start.review?.({ kind: 'speak' }) : undefined;
      if (spoken?.how === 'allow') {
        tools.permit(speech);
        this.allow({ id, params }, speaking, spoken, agent.agent);
        return;
      }
      this.pending.set(key, { id, params, speech });
      this.start.emit({ ...{ type: 'permission', requestId: key }, ...speaking, ...agent });
      return;
    }
    const helpers = new Set([...this.helpers, this.host.ref() ?? '']);
    const verdict = isTrusting ? reviewAll(this.start, toAsked(name, args, helpers)) : undefined;
    const gone = new AbortController();
    const asked: Waiting = { id, params, stop: () => gone.abort() };
    if (verdict?.how !== 'ask' || verdict.confirm === undefined) {
      this.conclude(key, asked, verdict, agent.agent);
      return;
    }
    // 許した範囲の公開かを確かめる間も、ほかの操作と同じに取り消しと拒否を受ける
    this.pending.set(key, asked);
    void verdict.confirm(gone.signal).then((found) => {
      if (this.pending.get(key) !== asked) return;
      this.pending.delete(key);
      // 待つ間に権限を変えたら、確かめた結果では通さない
      const isStill = this.host.mode() === 'trust' && !this.host.isRefusing();
      this.conclude(key, asked, found.how === 'allow' && !isStill ? verdict : found, agent.agent);
    });
  }

  /** 審査の答えを返すか、利用者に聞く。審査に掛けていなければ、verdictは無い。 */
  private conclude(
    key: string,
    asked: Waiting,
    verdict: Verdict | undefined,
    agent: string | undefined,
  ): void {
    const call = record(asked.params['toolCall']);
    const [name, args] = [text(call['name']), record(call['args'])];
    const { title, detail, edits } = describeCall(name, args, this.start.cwd);
    const shown = detail ?? showInput(args);
    if (verdict?.how === 'allow') {
      this.allow(asked, { title, detail: shown }, verdict, agent);
      return;
    }
    if (verdict?.how === 'deny') {
      this.choose(asked, false);
      this.host.rewrite(verdict.reason);
      return;
    }
    this.pending.set(key, asked);
    const isPlanning = this.host.mode() === 'plan';
    // CLIは理由を送ってこない。計画中は、見張りが聞かせた物だと分かる
    const isGuarded = isPlanning && guardCall(name, args, this.host.artifacts()) !== undefined;
    const reason = isGuarded
      ? toReason('計画を承認する前の操作', 'hook')
      : toReason(verdict?.reason ?? '');
    const planning = isPlanning ? { isPlanning: true } : {};
    this.start.emit({
      type: 'permission',
      requestId: key,
      title,
      detail: shown,
      ...(agent === undefined ? {} : { agent }),
      ...reason,
      ...planning,
      ...(edits === undefined ? {} : { edits }),
    });
  }

  /** 審査を通った。 */
  private allow(asked: Waiting, shown: Shown, verdict: Pass, agent?: string): void {
    const call = record(asked.params['toolCall']);
    noteWaived(this.start, shown, record(call['args']), verdict, agent);
    this.allowed.add(text(call['toolCallId']));
    this.choose(asked, true);
  }

  private choose({ id, params }: Waiting, allow: boolean): boolean {
    const kind = allow ? 'allow_once' : 'reject_once';
    const option = list(params['options']).find((o) => o['kind'] === kind);
    return this.host.rpc().respond(id, {
      outcome:
        option === undefined
          ? { outcome: 'cancelled' }
          : { outcome: 'selected', optionId: option['optionId'] },
    });
  }
}
