import { beginConversationReport } from '../htmlReport';
import { randomUUID } from 'node:crypto';
import { ConversationTranscript, type SessionEndpoint } from '../view/sessionOpening';
import {
  prepareConversationRequest,
  type ConversationAdapter,
  type ConversationEvent,
  type ConversationRequest,
  type ConversationResult,
  type ConversationState,
} from '../provider/conversation';
import { Acp, executable, shouldResetReportStart, record, rows, str, type Fields } from './acp';

type Emit = (event: ConversationEvent) => void;

// 1会話につき1プロセス。ACPの通知にはBASEのturnIdがないので同時送信しない。
export class AntigravityConversation implements ConversationAdapter {
  readonly provider = 'antigravity';
  readonly capabilities: ConversationAdapter['capabilities'] = {};
  private readonly acp: Acp;
  private subscriptionId = randomUUID();
  private loaded = false;
  private readonly approvals = new Map<string, (reject: boolean) => void>();

  private unfinishedPlan = false;
  private turn:
    | {
        id: string;
        stopping: boolean;
        report: ReturnType<typeof beginConversationReport>;
      }
    | undefined;
  private unread?: { turnId: string; text: string };
  private emit?: Emit;
  private opening = false;
  private closed = false;
  private current: ConversationState;

  readonly ready: Promise<AntigravityConversation>;

  constructor(
    state: ConversationState,
    readonly cwd: string,
    private readonly trusted: () => boolean,
    private readonly onClose: () => void,
    private readonly seenTools = new Set<string>(),
  ) {
    this.current = { target: { ...state.target }, revision: state.revision };
    this.acp = new Acp(executable(), cwd, {
      update: (p) => this.update(p),
      permission: (p) => this.permission(p),
      closed: () => this.dispose(),
    });
    this.ready = this.initialize();
  }

  private transcript = new ConversationTranscript();

  endpoint(): Omit<SessionEndpoint, 'reveal'> | undefined {
    if (!this.loaded) return;
    const threadId = this.current.target.sessionId;
    return {
      provider: this.provider,
      threadId,
      cwd: this.cwd,
      title: 'Antigravity: ' + threadId.slice(0, 8),
      session: this,
      process: !this.closed && this.acp.running ? this.acp : undefined,
      ended: this.closed || !this.acp.running,
      request: this.acp.activeRequests,
      history: this.transcript.read,
    };
  }

  get state() {
    return this.current;
  }

  private async initialize() {
    try {
      const caps = await this.acp.initialize();
      if (this.closed || !this.trusted()) throw new Error('Antigravityの接続が無効です。');
      this.capabilities.start = 'supported';
      this.capabilities.resume = caps.loadSession === true ? 'supported' : 'unsupported';
      this.capabilities.send = 'supported';
      this.capabilities.reject = 'supported';
      this.capabilities.interrupt = 'supported';
      this.capabilities.unsubscribe = 'supported';
      return this;
    } catch (error) {
      this.dispose();
      throw error;
    }
  }

  private active(p: Fields) {
    return (
      !this.closed &&
      this.turn &&
      !this.turn.stopping &&
      p.sessionId === this.current.target.sessionId &&
      this.trusted()
    );
  }

  private nextEvent() {
    this.current = { target: this.current.target, revision: this.current.revision + 1 };
    return { ...this.current, subscriptionId: this.subscriptionId };
  }

  private update(p: Fields) {
    if (!this.active(p) || !this.turn) return;
    const update = record(p.update);
    if (update.sessionUpdate === 'plan') {
      this.unfinishedPlan = rows(update.entries).some((entry) => entry.status !== 'completed');
    }
    if (
      (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') &&
      update.status === 'failed'
    )
      this.turn.report = undefined;
    if (shouldResetReportStart(update)) this.turn.report?.discardProgress();
    const content = record(update.content);
    if (update.sessionUpdate !== 'agent_message_chunk' || content.type !== 'text') return;
    const text = str(content.text);
    if (!text) return;
    this.transcript.append(text);
    this.turn.report?.append(text, str(update.messageId));
    const turnId = this.turn.id;
    if (this.emit) {
      this.emit({ ...this.nextEvent(), kind: 'output', turnId, text });
    } else {
      // 購読解除中は版を進めず、COREの表示上限まで未配信の本文だけを残す。
      this.unread = { turnId, text: ((this.unread?.text ?? '') + text).slice(-32000) };
    }
  }

  private async permission(p: Fields) {
    const toolId = str(record(p.toolCall).toolCallId);
    if (!this.active(p) || !toolId || this.seenTools.has(toolId)) return undefined;
    this.seenTools.add(toolId);
    const rejectId = str(rows(p.options).find((o) => o.kind === 'reject_once')?.optionId);
    // COREは一度に1件だけ表示する。並行要求で表示中の承認を上書きしない。
    if (!this.emit || !rejectId || this.approvals.size) return undefined;
    const approvalId = randomUUID();
    return new Promise<string | undefined>((resolve) => {
      this.approvals.set(approvalId, (reject) => resolve(reject ? rejectId : undefined));
      this.emit?.({
        ...this.nextEvent(),
        kind: 'approval',
        approvalId,
      });
    });
  }

  private cancelApprovals() {
    for (const answer of this.approvals.values()) answer(false);
    this.approvals.clear();
  }

  private endTurn(turnId: string, success = false) {
    if (this.closed || this.turn?.id !== turnId) return;
    const report =
      success &&
      !this.turn.stopping &&
      !this.unfinishedPlan &&
      !this.approvals.size &&
      this.trusted()
        ? this.turn.report
        : undefined;
    this.turn = undefined;
    this.cancelApprovals();
    report?.complete(turnId);
    this.emit?.({
      ...this.nextEvent(),
      kind: 'turnEnded',
      turnId,
    });
  }

  async execute(request: ConversationRequest, emit: Emit): Promise<ConversationResult> {
    const { feature, requestId, target, expectedRevision } = request;
    const base = { feature, requestId, target, revision: this.current.revision };
    const stale = { ...base, ok: false, reason: 'stale', recovery: 'reload' } as const;
    if (this.closed || this.opening) return stale;
    const check = prepareConversationRequest(request, this.current, this);
    if (!check.ok) return { ...base, ...check };
    if (!this.trusted()) {
      this.dispose();
      return { ...base, ok: false, reason: 'denied', recovery: 'checkPermissions' };
    }
    // COREは画面切替時の解除結果を次の選択へ反映しない。
    const revision = feature === 'unsubscribe' ? expectedRevision : expectedRevision + 1;
    if (!Number.isSafeInteger(revision)) return stale;
    const success = { requestId, target, revision, ok: true } as const;
    const { sessionId } = target;
    switch (request.feature) {
      case 'start':
      case 'resume': {
        if (this.emit) return stale;
        if (this.loaded) {
          if (request.feature !== 'resume') return stale;
          this.subscriptionId = randomUUID();
          this.emit = emit;
          this.current = { target: this.current.target, revision };
          // COREは本文通知でターンIDを受け取る。最初の本文を待つ間も中断できるようにする。
          const turnId = this.turn?.stopping ? undefined : (this.turn?.id ?? this.unread?.turnId);
          if (turnId) {
            const text = this.unread?.text ?? '';
            delete this.unread;
            emit({ ...this.nextEvent(), kind: 'output', turnId, text });
            if (!this.turn) emit({ ...this.nextEvent(), kind: 'turnEnded', turnId });
          }
          return { ...success, feature: 'resume', data: { subscriptionId: this.subscriptionId } };
        }
        this.opening = true;
        try {
          const start = request.feature === 'start';
          const result = await this.acp.request(start ? 'session/new' : 'session/load', {
            cwd: this.cwd,
            mcpServers: [],
            ...(start ? {} : { sessionId }),
          });
          if (this.closed || !this.trusted()) {
            this.dispose();
            return { ...base, ok: false, reason: 'cancelled', recovery: 'reload' };
          }
          const id = start ? str(result.sessionId) : sessionId;
          if (!id.trim() || (result.sessionId !== undefined && result.sessionId !== id))
            throw new Error('会話IDが一致しません。');
          this.current = { target: { ...target, sessionId: id }, revision };
          this.emit = emit;
          this.loaded = true;
          // 確定済みの行では再開を使う。新規開始は別の一時IDの行で受け付ける。
          this.capabilities.start = 'unsupported';
          const subscriptionId = this.subscriptionId;
          return start
            ? { ...success, feature: 'start', data: { sessionId: id, subscriptionId } }
            : { ...success, feature: 'resume', data: { subscriptionId } };
        } catch (error) {
          this.dispose();
          const message = error instanceof Error ? error.message : '';
          if (message.includes('agy login'))
            return { ...base, ok: false, reason: 'denied', recovery: 'checkPermissions' };
          const reason = message.includes('タイムアウト') ? 'timeout' : 'failed';
          return { ...base, ok: false, reason, recovery: 'reload' };
        } finally {
          this.opening = false;
        }
      }
      case 'send': {
        if (!this.emit || this.turn || !str(request.payload.text).trim()) return stale;
        const turnId = randomUUID();
        this.transcript.start(request.payload.text);
        this.turn = {
          id: turnId,
          stopping: false,
          report: beginConversationReport(this.provider, sessionId, request.payload.text),
        };
        this.emit = emit;
        this.current = { target: this.current.target, revision };
        // 送信受付時にturnIdを返し、応答を待っている間も中断を受け付ける。
        void this.acp
          .request('session/prompt', {
            sessionId,
            prompt: [{ type: 'text', text: request.payload.text }],
          })
          .then(
            (result) => this.endTurn(turnId, result.stopReason === 'end_turn'),
            () => {
              this.endTurn(turnId);
              this.dispose();
            },
          );
        return { ...success, feature: 'send', data: { turnId } };
      }
      case 'reject': {
        const answer = this.approvals.get(request.payload.approvalId);
        if (!answer) return stale;
        this.approvals.delete(request.payload.approvalId);
        answer(true);
        break;
      }
      case 'interrupt':
        if (!this.turn || this.turn.stopping || this.turn.id !== request.payload.turnId)
          return stale;
        this.turn.stopping = true;
        this.cancelApprovals();
        this.acp.cancel(sessionId);
        break;
      case 'unsubscribe':
        if (!this.emit || this.subscriptionId !== request.payload.subscriptionId) return stale;
        delete this.emit;
        this.cancelApprovals();
        break;
    }
    this.current = { target: this.current.target, revision };
    return { ...success, feature: request.feature, data: null };
  }

  dispose() {
    if (this.closed) return;
    this.closed = true;
    this.cancelApprovals();
    try {
      this.onClose();
    } finally {
      this.acp.dispose();
    }
  }
}
