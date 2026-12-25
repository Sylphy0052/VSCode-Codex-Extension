import { randomUUID } from 'node:crypto';
import {
  prepareConversationRequest,
  sameConversationTarget,
  type ConversationAdapter,
  type ConversationEvent,
  type ConversationRequest,
  type ConversationResult,
  type ConversationTarget,
} from '../provider/conversation';
import type { ClaudeConversationNotice, ClaudeStreamSession } from './streamSession';

type Emit = (event: ConversationEvent) => void;
type TurnOrResolved =
  | { kind: 'output'; turnId: string; text: string }
  | { kind: 'turnEnded'; turnId: string }
  | { kind: 'resolved'; pendingRequestId: string };
type Open = (feature: 'start' | 'resume') => Promise<ClaudeStreamSession | undefined>;

/** ホストが解決した1会話・1世代に1個。プロセスの所有者は通常のチャット画面。 */
export class ClaudeConversationAdapter implements ConversationAdapter {
  readonly provider = 'claude';
  private session: ClaudeStreamSession | undefined;
  private subscription: { id: string; emit: Emit } | undefined;
  private detach: (() => void) | undefined;
  private turnId: string | undefined;
  private readonly approvals = new Map<string, string>();
  private connecting = false;
  private disposed = false;
  private unsupported = false;
  private readonly initialTarget: ConversationTarget;
  private version = 0;

  constructor(
    private target: ConversationTarget,
    private readonly source: Open | ClaudeStreamSession,
    private readonly onClose: () => void = () => undefined,
  ) {
    this.initialTarget = target;
    if (typeof source !== 'function') this.bind(source);
  }

  private bind(session: ClaudeStreamSession): void {
    this.session = session;
    this.detach = session.observeConversation((notice) => this.receive(notice));
  }

  get state() {
    return { target: this.target, revision: this.version };
  }

  reload(target: ConversationTarget): number {
    if (sameConversationTarget(target, this.target)) return this.version;
    // 開始を明示的に取り消すと、COREには一時ID、通常タブには確定IDが残る。
    // 元の行の再読込時だけ、次の「開始」で同じタブに接続できるようにする。
    if (
      !sameConversationTarget(target, this.initialTarget) ||
      !target.sessionId.startsWith('new:') ||
      this.session?.threadId !== this.target.sessionId ||
      this.connecting ||
      this.subscription
    ) {
      throw new Error('再読込するClaude Codeの会話が一致しません');
    }
    this.target = this.initialTarget;
    return this.version;
  }

  get capabilities(): ConversationAdapter['capabilities'] {
    if (this.disposed || this.unsupported) return {};
    const starting = this.target.sessionId.startsWith('new:');
    return {
      start: starting ? 'supported' : 'unsupported',
      resume: starting ? 'unsupported' : 'supported',
      ...(this.subscription && {
        send: 'supported',
        reject: 'supported',
        interrupt: 'supported',
        unsubscribe: 'supported',
      }),
    };
  }

  async execute(request: ConversationRequest, emit: Emit): Promise<ConversationResult> {
    const { feature, target, requestId } = request;
    const base = { target, requestId, feature, revision: this.version };
    const stale = { ...base, ok: false, reason: 'stale', recovery: 'reload' } as const;
    const failed = { ...base, ok: false, reason: 'failed', recovery: 'reload' } as const;
    const check = prepareConversationRequest(request, this.state, this);
    if (!check.ok) return { ...base, ...check };
    if (this.connecting) return stale;

    try {
      if (feature === 'start' || feature === 'resume') {
        if (this.subscription) return stale;
        this.connecting = true;
        if (!this.session && typeof this.source === 'function') {
          const opened = await this.source(feature);
          if (!opened || this.disposed) return failed;
          this.bind(opened);
        }
        const session = this.session;
        if (!session || (feature === 'resume' && session.threadId !== target.sessionId))
          return failed;
        const ready = await session.connectConversation();
        const sessionId = session.threadId;
        if (ready === 'timeout') return { ...failed, reason: 'timeout' };
        if (ready === 'unsupported') {
          this.unsupported = true;
          return { ...base, ok: false, reason: 'unsupported', recovery: 'checkCapabilities' };
        }
        if (
          this.disposed ||
          ready !== 'ready' ||
          !session.conversationReady ||
          !sessionId ||
          (feature === 'resume' && sessionId !== target.sessionId)
        )
          return failed;
        this.target = { ...target, sessionId };
        const subscriptionId = randomUUID();
        this.subscription = { id: subscriptionId, emit };
        const revision = ++this.version;
        this.replayPending(session, subscriptionId);
        return feature === 'start'
          ? { ...base, feature, revision, ok: true, data: { sessionId, subscriptionId } }
          : { ...base, feature, revision, ok: true, data: { subscriptionId } };
      }

      const session = this.session;
      if (!session || !this.subscription || session.threadId !== target.sessionId) return stale;
      if (request.feature === 'unsubscribe') {
        if (request.payload.subscriptionId !== this.subscription.id) return stale;
        this.subscription = undefined;
        this.approvals.clear();
        return { ...base, feature: request.feature, ok: true, data: null };
      }
      if (!session.conversationReady) return failed;
      switch (request.feature) {
        case 'send': {
          if (this.turnId || session.getState().busy) return stale;
          if (!request.payload.text.trim()) return failed;
          const turnId = randomUUID();
          session.send(request.payload.text, [], turnId);
          this.turnId = turnId;
          return {
            ...base,
            feature: request.feature,
            revision: ++this.version,
            ok: true,
            data: { turnId },
          };
        }
        case 'reject': {
          const id = this.approvals.get(request.payload.approvalId);
          if (
            id === undefined ||
            !session.getState().approvals.some((a) => String(a.requestId) === id)
          )
            return stale;
          this.approvals.delete(request.payload.approvalId);
          session.decide(id, 'decline');
          break;
        }
        case 'interrupt':
          if (!this.turnId || request.payload.turnId !== this.turnId || !session.getState().busy)
            return stale;
          this.turnId = undefined;
          this.approvals.clear();
          session.interrupt();
          break;
      }
      return { ...base, feature: request.feature, revision: ++this.version, ok: true, data: null };
    } catch {
      return failed;
    } finally {
      this.connecting = false;
    }
  }

  /** 開通応答を受けたCOREが不要な購読を同じ版で解除できるよう、初回通知はその後に送る。 */
  private replayPending(session: ClaudeStreamSession, subscriptionId: string): void {
    const { busy, approvals } = session.getState();
    if (!busy && !approvals.length) return;
    if (busy) this.turnId ??= randomUUID();
    const turnId = this.turnId;
    setImmediate(() => {
      const sub = this.subscription;
      if (sub?.id !== subscriptionId || this.turnId !== turnId) return;
      try {
        // 出力が届く前でも中断できるよう、実行中のターンIDを通知する。
        if (turnId) {
          sub.emit({
            target: this.target,
            subscriptionId,
            revision: ++this.version,
            kind: 'output',
            turnId,
            text: '',
          });
        }
        for (const approval of approvals) {
          if (this.subscription !== sub || this.turnId !== turnId) return;
          if (session.getState().approvals.includes(approval)) {
            this.receive({ kind: 'approval', requestId: String(approval.requestId) });
          }
        }
      } catch (error) {
        session.reportConversationError(error);
      }
    });
  }

  private receive(notice: ClaudeConversationNotice): void {
    const sub = this.subscription;
    const target = this.target;
    if (notice.kind === 'approval') {
      if (!sub || this.session?.threadId !== target.sessionId) return;
      const approvalId = randomUUID();
      this.approvals.set(approvalId, notice.requestId);
      sub.emit({
        target,
        subscriptionId: sub.id,
        revision: ++this.version,
        kind: 'approval',
        approvalId,
      });
      return;
    }
    const live = sub && this.session?.threadId === target.sessionId;
    const notify = (event: TurnOrResolved) => {
      if (!live || this.subscription !== sub) return;
      try {
        sub.emit({ target, subscriptionId: sub.id, revision: ++this.version, ...event });
      } catch (error) {
        // 1件の通知の失敗で、残りの通知と、プロセス終了の後始末を止めない
        this.session?.reportConversationError(error);
      }
    };
    const emitResolved = (approvalId: string) =>
      notify({ kind: 'resolved', pendingRequestId: approvalId });
    if (notice.kind === 'resolved') {
      // 共通画面から拒否した分は、応答を送る前に`approvals`から外してあるので、ここでは
      // 一致しない。一致するのは、通常タブなど共通画面の外で決着した分
      for (const [approvalId, requestId] of this.approvals) {
        if (requestId !== notice.requestId) continue;
        this.approvals.delete(approvalId);
        emitResolved(approvalId);
        return;
      }
      return;
    }
    const turnId = this.turnId;
    this.turnId = undefined;
    const dropped = [...this.approvals.keys()];
    this.approvals.clear();
    if (turnId) {
      if (notice.kind === 'ended' && notice.text) {
        notify({ kind: 'output', turnId, text: notice.text });
      }
      notify({ kind: 'turnEnded', turnId });
    } else {
      // 通常タブから始めたターンにはターンIDが無く、終了を通知できない。残っていた承認を
      // 1件ずつ外さないと、共通画面に答えられない承認が残る
      dropped.forEach(emitResolved);
    }
    if (notice.kind === 'closed') {
      this.onClose();
      this.dispose();
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.detach?.();
    this.subscription = undefined;
    this.approvals.clear();
    this.session = undefined;
  }
}
