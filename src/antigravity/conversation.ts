import { randomUUID } from 'node:crypto';
import { openAntigravityAdvisor, type Advisor } from '../advisor/advisor';
import {
  prepareConversationRequest,
  type ConversationAdapter,
  type ConversationEvent,
  type ConversationRequest,
  type ConversationResult,
  type ConversationState,
} from '../provider/conversation';
import { Acp, executable, record, rows, str, type Fields } from './acp';

type Emit = (event: ConversationEvent) => void;

// 1会話につき1プロセス。ACPの通知にはBASEのturnIdがないので同時送信しない。
export class AntigravityConversation implements ConversationAdapter {
  readonly provider = 'antigravity';
  readonly capabilities: ConversationAdapter['capabilities'] = {};
  private readonly acp: Acp;
  private subscriptionId = '';
  private loaded = false;
  private httpMcp = false;
  private model = '';
  private advisor: Advisor | undefined;
  private refreshMcp = false;
  private readonly approvals = new Map<string, (reject: boolean) => void>();

  private turn: { id: string; stopping: boolean } | undefined;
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
    private readonly budget = { used: 0 },
    private readonly pending: (id: string) => boolean = () => true,
  ) {
    this.current = { target: { ...state.target }, revision: state.revision };
    this.acp = new Acp(executable(), cwd, {
      update: (p) => this.update(p),
      permission: (p) => this.permission(p),
      closed: () => this.dispose(),
    });
    this.ready = this.initialize();
  }

  get state() {
    return this.current;
  }

  private async initialize() {
    try {
      const caps = await this.acp.initialize();
      if (this.closed || !this.trusted()) throw new Error('Antigravityの接続が無効です。');
      this.httpMcp = record(caps.mcpCapabilities).http === true;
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
    const content = record(update.content);
    if (update.sessionUpdate !== 'agent_message_chunk' || content.type !== 'text') return;
    const text = str(content.text);
    if (!text) return;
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

  private endTurn(turnId: string) {
    if (this.closed || this.turn?.id !== turnId) return;
    this.advisor?.endTurn();
    this.turn = undefined;
    this.cancelApprovals();
    this.emit?.({
      ...this.nextEvent(),
      kind: 'turnEnded',
      turnId,
    });
  }

  private advisorTurn() {
    if (
      !this.emit ||
      !this.turn ||
      this.turn.stopping ||
      this.closed ||
      this.refreshMcp ||
      !this.trusted() ||
      !this.model
    )
      return;
    return {
      sessionId: this.current.target.sessionId,
      revision: this.turn.id,
      model: this.model,
    };
  }

  private async loadSession(start: boolean) {
    const { sessionId } = this.current.target;
    this.refreshMcp = false;
    const result = await this.acp.request(start ? 'session/new' : 'session/load', {
      cwd: this.cwd,
      mcpServers: this.advisor?.acpServers() ?? [],
      ...(start ? {} : { sessionId }),
    });
    const id = start ? str(result.sessionId) : sessionId;
    if (!id.trim() || (result.sessionId !== undefined && result.sessionId !== id))
      throw new Error('会話IDが一致しません。');
    this.model = str(record(result.models).currentModelId);
    return id;
  }

  private loadFailure(error: unknown) {
    this.dispose();
    const message = error instanceof Error ? error.message : '';
    if (message.includes('agy login'))
      return { ok: false, reason: 'denied', recovery: 'checkPermissions' } as const;
    const reason = message.includes('タイムアウト') ? 'timeout' : 'failed';
    return { ok: false, reason, recovery: 'reload' } as const;
  }

  async execute(request: ConversationRequest, emit: Emit): Promise<ConversationResult> {
    const { feature, requestId, target, expectedRevision } = request;
    const base = { feature, requestId, target, revision: this.current.revision };
    const stale = { ...base, ok: false, reason: 'stale', recovery: 'reload' } as const;
    if (this.closed || (this.opening && feature !== 'unsubscribe')) return stale;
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
        const start = request.feature === 'start';
        if (this.loaded && start) return stale;
        this.opening = true;
        try {
          const closed = () => this.closed || !this.trusted() || !this.pending(requestId);
          this.advisor = await openAntigravityAdvisor(
            this.httpMcp,
            this.cwd,
            () => this.advisorTurn(),
            closed,
            this.budget,
          );
          if (closed()) {
            this.advisor?.dispose();
            this.advisor = undefined;
            if (!this.trusted()) this.dispose();
            return { ...base, ok: false, reason: 'cancelled', recovery: 'reload' };
          }
          // 実行中のターンに別の相談先を渡さない。再購読中の設定変更は次の送信前に反映する。
          if (this.advisor) this.refreshMcp = true;
          const id =
            !this.loaded || (this.refreshMcp && !this.turn)
              ? await this.loadSession(start)
              : sessionId;
          if (closed()) {
            this.dispose();
            return { ...base, ok: false, reason: 'cancelled', recovery: 'reload' };
          }
          this.current = { target: { ...target, sessionId: id }, revision };
          this.emit = emit;
          this.loaded = true;
          this.capabilities.start = 'unsupported';
          const subscriptionId = randomUUID();
          this.subscriptionId = subscriptionId;
          if (start)
            return { ...success, feature: 'start', data: { sessionId: id, subscriptionId } };
          // COREは本文通知でターンIDを受け取る。最初の本文を待つ間も中断できるようにする。
          const turnId = this.turn?.stopping ? undefined : (this.turn?.id ?? this.unread?.turnId);
          if (turnId) {
            const text = this.unread?.text ?? '';
            delete this.unread;
            emit({ ...this.nextEvent(), kind: 'output', turnId, text });
            if (!this.turn) emit({ ...this.nextEvent(), kind: 'turnEnded', turnId });
          }
          return { ...success, feature: 'resume', data: { subscriptionId } };
        } catch (error) {
          return { ...base, ...this.loadFailure(error) };
        } finally {
          this.opening = false;
        }
      }
      case 'send': {
        if (!this.emit || this.turn || !str(request.payload.text).trim()) return stale;
        if (this.refreshMcp) {
          const subscription = this.subscriptionId;
          this.opening = true;
          try {
            await this.loadSession(false);
            if (
              this.closed ||
              !this.trusted() ||
              !this.pending(requestId) ||
              !this.emit ||
              this.subscriptionId !== subscription
            )
              return stale;
          } catch (error) {
            return { ...base, ...this.loadFailure(error) };
          } finally {
            this.opening = false;
          }
        }
        const turnId = randomUUID();
        this.turn = { id: turnId, stopping: false };
        this.emit = emit;
        this.current = { target: this.current.target, revision };
        // 送信受付時にturnIdを返し、応答を待っている間も中断を受け付ける。
        void this.acp
          .request('session/prompt', {
            sessionId,
            prompt: [{ type: 'text', text: request.payload.text }],
          })
          .then(
            () => this.endTurn(turnId),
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
        this.advisor?.interrupt();
        this.turn.stopping = true;
        this.cancelApprovals();
        this.acp.cancel(sessionId);
        break;
      case 'unsubscribe':
        if (!this.emit || this.subscriptionId !== request.payload.subscriptionId) return stale;
        if (this.advisor) this.refreshMcp = true;
        this.advisor?.dispose();
        this.advisor = undefined;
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
    this.advisor?.dispose();
    this.cancelApprovals();
    try {
      this.onClose();
    } finally {
      this.acp.dispose();
    }
  }
}
