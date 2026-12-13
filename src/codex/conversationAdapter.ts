import { randomUUID } from 'node:crypto';
import { ConversationTranscript, type SessionEndpoint } from '../view/sessionOpening';
import {
  defaultDenyResponse,
  describeApproval,
  SERVER_REQUEST_RESOLVED,
} from '../appserver/approvals';
import { ChatSession } from '../appserver/chatSession';
import { validPromptAnswer, promptAnswerBlockedReason } from '../view/pendingItem';
import { describePrompt } from '../appserver/prompts';
import {
  DUPLICATE_REQUEST,
  type AppServerConnectionPort,
  type ServerRequest,
} from '../appserver/connection';
import type { Logger } from '../log';
import {
  prepareConversationRequest,
  sameConversationTarget,
  type ConversationAdapter,
  type ConversationEvent,
  type ConversationEventBody,
  type ConversationFailure,
  type ConversationRequest,
  type ConversationResult,
  type ConversationState,
  type ConversationTarget,
} from '../provider/conversation';
import { readThreadResponseId } from './jsonRpc';
import type { CodexConfig } from './types';

const stale = { ok: false, reason: 'stale', recovery: 'reload' } as const;
const cancelled = { ok: false, reason: 'cancelled', recovery: 'reload' } as const;
const unsupported = { ok: false, reason: 'unsupported', recovery: 'checkCapabilities' } as const;

type Emit = (event: ConversationEvent) => void;

interface Registration {
  dispose(): void;
  isPending?(requestId: string): boolean;
}

/** app-serverの通知には環境やウィンドウがない。1接続内では同じthreadIdの所有者を1つに限る。 */
export class CodexConversations {
  private generation = 1;
  private readonly registered = new Map<string, Set<CodexConversationAdapter>>();
  private readonly history = new Map<string, Set<string>>();

  constructor(
    private readonly connection: AppServerConnectionPort,
    private readonly log: Logger,
    private readonly config: () => CodexConfig,
    private readonly panelOpen: (id: string) => boolean,
  ) {}

  /** COREがあるときだけ、信頼済みワークスペースの各ルートに開始用の会話を用意する。 */
  async registerRoots(
    host: {
      register(
        state: ConversationState,
        adapter: ConversationAdapter,
        reload: (target: ConversationTarget) => number,
      ): Registration;
    },
    roots: () => readonly string[],
    windowId: string,
    environmentId: string,
  ): Promise<void> {
    const generation = this.generation;
    if (!roots().length) return;
    await this.connection.ensureStarted();
    if (generation !== this.generation) return;
    for (const cwd of roots()) {
      if (this.registered.has(cwd)) continue;
      const entries = new Set<CodexConversationAdapter>();
      this.registered.set(cwd, entries);
      const history = this.history.get(cwd) ?? new Set<string>();
      this.history.set(cwd, history);
      const add = (sessionId?: string) => {
        const state: ConversationState = {
          target: {
            provider: 'codex',
            environmentId,
            windowId,
            generation,
            rootId: cwd,
            accountRef: 'codex-current',
            sessionId: sessionId ?? `new-${entries.size + 1}`,
          },
          revision: 0,
        };
        const adapter = new CodexConversationAdapter(
          state,
          cwd,
          this.connection,
          this.log,
          this.config,
          () => generation === this.generation,
          (id) => this.panelOpen(id) || this.owner(id) !== undefined,
          (id) => {
            history.add(id);
            add();
          },
        );
        adapter.capabilities[sessionId ? 'start' : 'resume'] = 'unsupported';
        adapter.registration = host.register(state, adapter, adapter.reload);
        entries.add(adapter);
      };
      for (const id of history) add(id);
      add();
    }
  }

  removeRoot(cwd: string): void {
    for (const entry of this.registered.get(cwd) ?? []) entry.dispose();
    this.registered.delete(cwd);
    this.history.delete(cwd);
  }

  owner(id: unknown): CodexConversationAdapter | undefined {
    if (typeof id !== 'string') return undefined;
    for (const entries of this.registered.values()) {
      for (const entry of entries) if (entry.threadId === id) return entry;
    }
    return undefined;
  }

  disconnect(): void {
    this.generation++;
    for (const entries of this.registered.values()) {
      for (const entry of entries) entry.dispose();
    }
    this.registered.clear();
  }
}

/** ホストで解決した1会話・1起動世代に固定する。再接続時は新しい世代で登録し直す。 */
class CodexConversationAdapter implements ConversationAdapter {
  registration?: Registration;
  readonly provider = 'codex';
  readonly capabilities: ConversationAdapter['capabilities'] = {
    start: 'supported',
    resume: 'supported',
    send: 'supported',
    reject: 'supported',
    answerPrompt: 'supported',
    interrupt: 'supported',
    unsubscribe: 'supported',
  };
  private target: ConversationTarget;
  private revision: number;
  private session: ChatSession | undefined;
  private subscriptionId: string | undefined;
  private emit: Emit | undefined;
  private disposed = false;
  private pending = false;
  private readonly started = new Map<string, Record<string, unknown>>();
  private wakeStart: ((id?: string) => void) | undefined;
  private readonly approvals = new Map<string, ServerRequest['id']>();
  private readonly questions = new Map<string, ServerRequest['id']>();
  private readonly seenItems = new Set<string>();
  private readonly seen = new Set<ServerRequest['id']>();
  private readonly deferred: (() => void)[] = [];

  constructor(
    state: ConversationState,
    private readonly cwd: string,
    private readonly connection: AppServerConnectionPort,
    private readonly log: Logger,
    private readonly config: () => CodexConfig,
    private readonly connected: () => boolean,
    private readonly occupied: (id: string) => boolean,
    private readonly onStarted: (id: string) => void,
  ) {
    this.target = { ...state.target };
    this.revision = state.revision;
  }

  get threadId(): string | undefined {
    return this.session?.threadId;
  }

  private transcript = new ConversationTranscript();

  endpoint(target: ConversationTarget): Omit<SessionEndpoint, 'reveal'> | undefined {
    const session = this.session;
    if (
      !this.subscriptionId ||
      !session ||
      session.threadId !== target.sessionId ||
      !sameConversationTarget(target, this.target)
    )
      return;
    return {
      provider: this.provider,
      threadId: target.sessionId,
      cwd: this.cwd,
      title: 'Codex: ' + target.sessionId.slice(0, 8),
      session,
      process: session.processIdentity,
      ended: session.processEnded,
      request: session.getState().turnId,
      history: this.transcript.read,
    };
  }

  readonly reload = (target: ConversationTarget): number => {
    if (this.disposed || !sameConversationTarget(this.target, target))
      throw new Error('接続が無効です');
    return this.revision;
  };

  async execute(request: ConversationRequest, emit: Emit): Promise<ConversationResult> {
    const { feature, target, requestId } = request;
    const base = { target, requestId, revision: this.revision };
    const fail = (failure: ConversationFailure): ConversationResult => ({
      ...base,
      feature,
      ...failure,
    });
    if (this.disposed) return fail(cancelled);
    if (feature === 'unsubscribe') {
      // 画面切替は送信待ちでも可能。版が進んでいても同じ購読だけを閉じる。
      if (
        !sameConversationTarget(target, this.target) ||
        request.payload.subscriptionId !== this.subscriptionId ||
        !this.session ||
        !this.subscriptionId
      )
        return fail(stale);
      const session = this.session;
      // 開始中に画面を切り替えたCOREは、開始要求を再照合してから購読を閉じる。
      // それまではstartの対応状況を保持し、二重開始は下のcurrentで防ぐ。
      this.capabilities.start = 'unsupported';
      this.close();
      try {
        // 登録の破棄でCOREが購読解除を呼び返す。切断済みの世代には送らない。
        if (this.connected()) await session.unsubscribe();
        return { ...base, feature, ok: true, data: null };
      } catch (error) {
        return fail(this.failure(feature, error));
      }
    }
    const check = prepareConversationRequest(
      request,
      { target: this.target, revision: this.revision },
      this,
    );
    if (!check.ok) return fail(check);
    if (this.pending) return fail(stale);
    this.pending = true;
    const success = { ...base, ok: true, revision: this.revision + 1 } as const;
    const current = this.session;
    try {
      if (feature === 'start' || feature === 'resume') {
        if (current || (feature === 'resume' && this.occupied(target.sessionId)))
          return fail(stale);
        const session = new ChatSession(this.connection, this.log, () => {});
        this.session = session;
        const wasCancelled = () => this.registration?.isPending?.(requestId) === false;
        const cancelOpening = () => {
          this.unsubscribeIfConnected(session);
          this.close();
          return fail(cancelled);
        };
        if (feature === 'start') {
          const { threadId, paginated } = await session.startWithHistoryMode(
            this.cwd,
            this.config(),
          );
          // 取消時にはまだ解除先のIDがなかった。元の新規行はそのまま使える。
          if (this.disposed || wasCancelled()) return cancelOpening();
          if (paginated) {
            // Codex 0.177.3は初回送信まで履歴を保存しない。空の履歴を読み出して
            // 保存を確定し、直後に購読を解除しても同じIDで再開できるようにする。
            const { result } = await this.connection.request('thread/read', {
              threadId,
              includeTurns: true,
            });
            if (this.disposed) return fail(cancelled);
            if (wasCancelled()) return cancelOpening();
            if (readThreadResponseId(result) !== threadId) throw new Error('会話IDが一致しません');
          }
          this.target = { ...target, sessionId: threadId };
          this.capabilities.resume = 'supported';
          this.onStarted(threadId);
        } else {
          await session.resume(target.sessionId, this.cwd);
          if (this.disposed) return fail(cancelled);
          if (wasCancelled()) return cancelOpening();
        }
        this.emit = emit;
        this.revision = success.revision;
        const subscriptionId = randomUUID();
        this.subscriptionId = subscriptionId;
        return feature === 'start'
          ? { ...success, feature, data: { sessionId: this.target.sessionId, subscriptionId } }
          : { ...success, feature, data: { subscriptionId } };
      }
      if (!current || !this.subscriptionId) return fail(stale);
      const turnId = current.getState().turnId;
      switch (request.feature) {
        case 'send': {
          if (turnId || !request.payload.text.trim()) return fail(stale);
          const id = await current.startConversationTurn(request.payload.text, this.config());
          // turn/startの応答直後はまだ中断できない。応答より先に届く開始通知も照合する。
          if (this.session === current && !this.started.has(id)) {
            await new Promise<void>((resolve) => {
              const timer = setTimeout(resolve, 30_000);
              this.wakeStart = (received) => {
                if (received !== undefined && received !== id) return;
                clearTimeout(timer);
                resolve();
              };
            });
          }
          if (this.session !== current) return fail(cancelled);
          const started = this.started.get(id);
          if (!started) return fail({ ok: false, reason: 'timeout', recovery: 'reload' });
          current.applyNotification('turn/started', started);
          this.transcript.start(request.payload.text);
          this.emit = emit;
          this.revision = success.revision;
          return { ...success, feature: 'send', data: { turnId: id } };
        }
        case 'interrupt':
          if (!turnId || request.payload.turnId !== turnId) return fail(stale);
          await current.interrupt();
          if (this.session !== current) return fail(cancelled);
          // 失敗した要求の通知はCOREが捨てるため、成功までは送信時の購読を保つ。
          this.emit = emit;
          this.clearRequests();
          this.revision = success.revision;
          return { ...success, feature: 'interrupt', data: null };
        case 'answerPrompt': {
          const { pendingRequestId, submission } = request.payload;
          const id = this.questions.get(pendingRequestId);
          const prompt = current.getState().prompts.find((p) => p.requestId === id);
          if (id === undefined || !turnId || !prompt || !validPromptAnswer(prompt, submission))
            return fail(stale);
          current.answerPrompt(id, submission);
          this.questions.delete(pendingRequestId);
          this.emit = emit;
          this.revision = success.revision;
          return { ...success, feature: 'answerPrompt', data: null };
        }
        case 'reject': {
          const id = this.approvals.get(request.payload.approvalId);
          if (id === undefined || !turnId) return fail(stale);
          this.approvals.delete(request.payload.approvalId);
          current.decide(id, 'decline');
          this.emit = emit;
          this.revision = success.revision;
          return { ...success, feature: 'reject', data: null };
        }
        default:
          return fail(unsupported);
      }
    } catch (error) {
      if (!current) {
        if (feature === 'start' && this.session?.threadId)
          this.unsubscribeIfConnected(this.session);
        this.close();
      }
      return fail(this.disposed ? cancelled : this.failure(feature, error));
    } finally {
      this.pending = false;
      this.started.clear();
      this.wakeStart = undefined;
      for (const deliver of this.deferred.splice(0)) deliver();
    }
  }

  private failure(feature: ConversationRequest['feature'], error: unknown): ConversationFailure {
    if (error instanceof Error && 'code' in error && error.code === -32601) {
      this.capabilities[feature] = 'unsupported';
      return unsupported;
    }
    const timeout = error instanceof Error && error.message.startsWith('app-serverが応答しません');
    return { ok: false, reason: timeout ? 'timeout' : 'failed', recovery: 'reload' };
  }

  private publish(body: ConversationEventBody): void {
    if (this.subscriptionId)
      this.emit?.({
        ...body,
        target: this.target,
        subscriptionId: this.subscriptionId,
        revision: ++this.revision,
      });
  }

  notify(method: string, params: Record<string, unknown>): void {
    const session = this.session;
    if (!session || params.threadId !== session.threadId) return;
    if (method === SERVER_REQUEST_RESOLVED) {
      if (typeof params.requestId === 'string' || typeof params.requestId === 'number') {
        this.seen.add(params.requestId);
      }
      // 中断待ちの間も、別画面で解決した要求には取消応答を返さない。
      session.applyNotification(method, params);
      for (const requests of [this.approvals, this.questions]) {
        for (const [key, id] of requests) {
          if (id !== params.requestId) continue;
          requests.delete(key);
          const resolved = () => this.publish({ kind: 'resolved', pendingRequestId: key });
          if (this.pending) this.deferred.push(resolved);
          else resolved();
          return;
        }
      }
      return;
    }
    const id = (params.turn as { id?: unknown } | undefined)?.id ?? params.turnId;
    if (method === 'turn/started' && this.pending && typeof id === 'string') {
      this.started.set(id, params);
      this.wakeStart?.(id);
      return;
    }
    if (
      method !== 'item/agentMessage/delta' &&
      method !== 'turn/completed' &&
      method !== 'turn/failed'
    )
      return;
    if (this.pending) {
      this.deferred.push(() => this.notify(method, params));
      return;
    }
    const turnId = session.getState().turnId;
    if (!turnId || id !== turnId) return;
    if (method === 'item/agentMessage/delta') {
      if (typeof params.delta === 'string') {
        this.transcript.append(params.delta);
        this.publish({ kind: 'output', turnId, text: params.delta });
      }
      return;
    }
    session.applyNotification(method, params);
    this.clearRequests();
    this.publish({ kind: 'turnEnded', turnId });
  }

  async requestApproval(request: ServerRequest): Promise<unknown> {
    const { id, method, params } = request;
    const session = this.session;
    if (this.pending) {
      await new Promise<void>((resolve) => this.deferred.push(resolve));
    }
    if (this.seen.has(id)) return DUPLICATE_REQUEST;
    const turnId = session?.getState().turnId;
    const prompt = describePrompt(id, method, params);
    const itemKey =
      prompt?.kind === 'userInput'
        ? JSON.stringify([params.threadId, params.turnId, params.itemId])
        : undefined;
    if (
      !session ||
      this.session !== session ||
      !turnId ||
      params.threadId !== session.threadId ||
      params.turnId !== turnId ||
      (itemKey &&
        (typeof params.itemId !== 'string' || !params.itemId || this.seenItems.has(itemKey))) ||
      (prompt && (!prompt.fields.length || promptAnswerBlockedReason(prompt))) ||
      (!prompt && !describeApproval(id, method, params))
    ) {
      const denial = defaultDenyResponse(method, params);
      if (denial === undefined) throw new Error('対応していない要求です');
      return denial;
    }
    this.seen.add(id);
    if (itemKey) this.seenItems.add(itemKey);
    const response = session.requestApproval(request);
    // JSON-RPCのidは再接続で再利用される。画面には購読をまたいで使えないIDだけを出す。
    const key = randomUUID();
    if (prompt) {
      this.questions.set(key, id);
      this.publish({ kind: 'question', turnId, prompt: { ...prompt, requestId: key } });
    } else {
      this.approvals.set(key, id);
      this.publish({ kind: 'approval', approvalId: key });
    }
    return response;
  }

  private clearRequests(): void {
    this.approvals.clear();
    this.questions.clear();
    this.session?.releasePendingApprovals();
  }

  private close(): void {
    this.wakeStart?.();
    this.subscriptionId = undefined;
    this.emit = undefined;
    this.approvals.clear();
    this.questions.clear();
    this.session?.dispose();
    this.session = undefined;
    this.transcript = new ConversationTranscript();
  }

  private unsubscribeIfConnected(session: ChatSession): void {
    if (this.connected()) {
      void session.unsubscribe().catch(() => this.log.warn('Codexの購読解除に失敗しました'));
    }
  }

  dispose(): void {
    this.registration?.dispose();
    this.disposed = true;
    if (this.session?.threadId) this.unsubscribeIfConnected(this.session);
    this.close();
  }
}
