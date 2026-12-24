import { randomUUID } from 'node:crypto';
import { ADVISOR_SERVER, advisorEnabled, type Advisor } from '../advisor/advisor';
import { consultApprovalArgs, openCodexAdvisor } from './advisor';
import { ConversationTranscript, JOINED_SCOPE, type SessionEndpoint } from '../view/sessionOpening';
import {
  defaultDenyResponse,
  describeApproval,
  SERVER_REQUEST_METHODS,
  SERVER_REQUEST_RESOLVED,
} from '../appserver/approvals';
import { beginConversationReport } from '../htmlReport';
import { normalizeItem } from '../appserver/chatState';
import { ChatSession } from '../appserver/chatSession';
import { validPromptAnswer, promptAnswerBlockedReason } from '../view/pendingItem';
import {
  buildAsyncAnswerText,
  describeAsyncQuestion,
  describePrompt,
  type PendingPrompt,
} from '../appserver/prompts';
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
  saveClosingSession?(): void;
}

/** app-serverの通知には環境やウィンドウがない。1接続内では同じthreadIdの所有者を1つに限る。 */
export class CodexConversations {
  private generation = 1;
  private readonly registered = new Map<string, Set<CodexConversationAdapter>>();
  private readonly history = new Map<string, Map<string, { used: number }>>();

  constructor(
    private readonly connection: AppServerConnectionPort,
    private readonly log: Logger,
    private readonly config: () => CodexConfig,
    private readonly panelOpen: (id: string) => boolean,
    /** 今は送らせない理由（担当CLIの交代。Issue #2428）。 */
    private readonly refusal: (id: string) => string | undefined = () => undefined,
    /** 内容を別のモデルへ渡してはならない会話か（Issue #2422）。 */
    private readonly mustStayLocal: (id: string) => boolean = () => false,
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
      const history = this.history.get(cwd) ?? new Map<string, { used: number }>();
      this.history.set(cwd, history);
      const add = (sessionId?: string, budget = { used: 0 }) => {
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
          budget,
          (id) => {
            history.set(id, budget);
            add();
          },
          this.refusal,
          this.mustStayLocal,
        );
        adapter.capabilities[sessionId ? 'start' : 'resume'] = 'unsupported';
        adapter.registration = host.register(state, adapter, adapter.reload);
        entries.add(adapter);
      };
      for (const [id, budget] of history) add(id, budget);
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
  private advisor: Advisor | undefined;
  private model = '';
  private subscriptionId: string | undefined;
  private emit: Emit | undefined;
  private disposed = false;
  private pending = false;
  private readonly started = new Map<string, Record<string, unknown>>();
  private wakeStart: ((id?: string) => void) | undefined;
  private readonly approvals = new Map<
    string,
    | { kind: 'codexPrompt' | 'toolApproval'; id: ServerRequest['id'] }
    // 非同期の質問（Issue #2538）。サーバー要求が無いので、答えは利用者入力で送る。
    | { kind: 'asyncPrompt'; prompt: PendingPrompt }
  >();
  private readonly seenItems = new Set<string>();
  /** 質問として出した非同期の質問の項目id（Issue #2538） */
  private readonly seenAsyncItems = new Set<string>();
  private readonly seen = new Set<ServerRequest['id']>();
  private detached = false;
  private advisorPaused = false;
  private report: ReturnType<typeof beginConversationReport>;
  private unfinishedPlan = false;
  private readonly deferred: (() => void)[] = [];

  constructor(
    state: ConversationState,
    private readonly cwd: string,
    private readonly connection: AppServerConnectionPort,
    private readonly log: Logger,
    private readonly config: () => CodexConfig,
    private readonly connected: () => boolean,
    private readonly occupied: (id: string) => boolean,
    private readonly budget: { used: number },
    private readonly onStarted: (id: string) => void,
    private readonly refusal: (id: string) => string | undefined,
    private readonly mustStayLocal: (id: string) => boolean,
  ) {
    this.target = { ...state.target };
    this.revision = state.revision;
  }

  get threadId(): string | undefined {
    return this.session?.threadId;
  }

  private transcript = new ConversationTranscript();
  /** 既にある会話を再開した。再開する前の発言は`transcript`に無い（Issue #2814）。 */
  private hasEarlierTurns = false;

  endpoint(target: ConversationTarget): Omit<SessionEndpoint, 'reveal'> | undefined {
    const session = this.session;
    if (
      (!this.subscriptionId && !this.detached) ||
      !session ||
      session.threadId !== target.sessionId ||
      !sameConversationTarget(target, this.target)
    )
      return;
    // 閉じた後の控えが、次の接続の値を見ないように写しておく
    const { hasEarlierTurns } = this;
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
      historyScope: () => (hasEarlierTurns ? JOINED_SCOPE : undefined),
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
      if (this.report && !this.hasTurnApprovals()) {
        // 画面への配信だけ止め、送信中のターンが終わるまで完了通知を受け取る。
        // 再購読しても、このターンの旧要求や受信途中の相談は復活させない。
        this.advisorPaused = true;
        this.advisor?.endTurn();
        this.detached = true;
        this.subscriptionId = undefined;
        this.emit = undefined;
        return { ...base, feature, ok: true, data: null };
      }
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
      if (feature === 'resume' && current && this.detached) {
        const turnId = current.getState().turnId;
        if (!turnId) return fail(stale);
        this.detached = false;
        const subscriptionId = randomUUID();
        this.subscriptionId = subscriptionId;
        this.emit = emit;
        this.revision = success.revision;
        // 再選択後も実行中のターンを中断できるようにする。本文の再記録はしない。
        this.publish({ kind: 'output', turnId, text: '' });
        return { ...success, feature, data: { subscriptionId } };
      }
      if (feature === 'start' || feature === 'resume') {
        if (current || (feature === 'resume' && this.occupied(target.sessionId)))
          return fail(stale);
        const session = new ChatSession(this.connection, this.log, () => {});
        session.sendGuard = () =>
          session.threadId === undefined ? undefined : this.refusal(session.threadId);
        this.session = session;
        const wasCancelled = () => this.registration?.isPending?.(requestId) === false;
        const cancelOpening = () => {
          this.unsubscribeIfConnected(session);
          this.close();
          return fail(cancelled);
        };
        const resumeId = feature === 'resume' ? target.sessionId : undefined;
        // 相談の先は外部のモデルなので、ローカルの会話には渡さない（Issue #2422）
        const isLocal = resumeId !== undefined && this.mustStayLocal(resumeId);
        if (advisorEnabled() && !isLocal) {
          const closed = () =>
            this.disposed ||
            !this.connected() ||
            this.session !== session ||
            wasCancelled() ||
            (resumeId !== undefined && this.occupied(resumeId));
          this.advisor = await openCodexAdvisor({
            connection: this.connection,
            log: this.log,
            cwd: this.cwd,
            resumeId,
            budget: this.budget,
            closed,
            busy: () => session.getState().busy,
            current: () => {
              const { threadId, turnId, busy, restore } = session.getState();
              if (
                this.session !== session ||
                !this.subscriptionId ||
                this.advisorPaused ||
                !this.connected() ||
                !busy ||
                restore ||
                !turnId ||
                !threadId ||
                threadId !== this.target.sessionId ||
                !this.model
              )
                return;
              return { sessionId: threadId, revision: turnId, model: this.model };
            },
          });
          if (closed()) return cancelOpening();
        }
        const threadConfig = this.advisor?.active()
          ? { mcp_servers: this.advisor.codexServers() }
          : undefined;
        if (feature === 'start') {
          const { threadId, paginated } = await session.startWithHistoryMode(
            this.cwd,
            this.config(),
            threadConfig,
          );
          this.model = session.getState().observedModel?.model ?? '';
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
          await session.resume(
            target.sessionId,
            this.cwd,
            threadConfig && {
              threadConfig,
              onResumed: (id, model) => {
                if (id !== target.sessionId) throw new Error('会話IDが一致しません');
                this.model = model ?? '';
              },
            },
          );
          if (this.disposed) return fail(cancelled);
          if (wasCancelled()) return cancelOpening();
          this.hasEarlierTurns = true;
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
          this.advisorPaused = false;
          // 報告の仕上げは記録を外部のモデルへ渡すため、ローカルの会話は記録しない（Issue #2422）
          this.report = this.mustStayLocal(target.sessionId)
            ? undefined
            : beginConversationReport(this.provider, target.sessionId, request.payload.text);
          const config = this.config();
          const id = await current.startConversationTurn(request.payload.text, config);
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
          if (config.model) this.model = config.model;
          current.applyNotification('turn/started', started);
          this.transcript.start(request.payload.text);
          // 新しい指示（非同期の質問への答えを含む）を送ったら、残っていた質問は外す
          this.dropAsyncPrompts();
          if (!this.subscriptionId) return fail(cancelled);
          this.emit = emit;
          this.revision = success.revision;
          return { ...success, feature: 'send', data: { turnId: id } };
        }
        case 'interrupt':
          if (!turnId || request.payload.turnId !== turnId) return fail(stale);
          this.advisor?.interrupt();
          await current.interrupt();
          if (this.session !== current) return fail(cancelled);
          this.report = undefined;
          // 失敗した要求の通知はCOREが捨てるため、成功までは送信時の購読を保つ。
          this.emit = emit;
          this.clearApprovals();
          this.revision = success.revision;
          return { ...success, feature: 'interrupt', data: null };
        case 'answerPrompt': {
          const { pendingRequestId, submission } = request.payload;
          const question = this.approvals.get(pendingRequestId);
          if (question?.kind === 'asyncPrompt') {
            if (!validPromptAnswer(question.prompt, submission)) return fail(stale);
            if (submission.action === 'submit') {
              // ターンの外の答えは、画面側が普通の送信（send）に変えて送る
              if (!turnId) return fail(stale);
              await current.steer(buildAsyncAnswerText(question.prompt, submission));
              if (this.session !== current) return fail(cancelled);
            }
            this.approvals.delete(pendingRequestId);
            this.emit = emit;
            this.revision = success.revision;
            return { ...success, feature: 'answerPrompt', data: null };
          }
          if (question?.kind !== 'codexPrompt' || !turnId) return fail(stale);
          const { id } = question;
          const prompt = current.getState().prompts.find((p) => p.requestId === id);
          if (!prompt || !validPromptAnswer(prompt, submission)) return fail(stale);
          current.answerPrompt(id, submission);
          this.approvals.delete(pendingRequestId);
          this.emit = emit;
          this.revision = success.revision;
          return { ...success, feature: 'answerPrompt', data: null };
        }
        case 'reject': {
          const approval = this.approvals.get(request.payload.approvalId);
          if (approval?.kind !== 'toolApproval' || !turnId) return fail(stale);
          this.approvals.delete(request.payload.approvalId);
          current.decide(approval.id, 'decline');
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
      if (
        request.feature === 'send' &&
        current &&
        this.session === current &&
        !current.getState().turnId
      ) {
        this.report = undefined;
        this.closeDetached(current);
      }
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
        this.advisor?.cancelApproval(params.requestId);
      }
      // 中断待ちの間も、別画面で解決した要求には取消応答を返さない。
      session.applyNotification(method, params);
      for (const [key, approval] of this.approvals) {
        if (approval.kind === 'asyncPrompt' || approval.id !== params.requestId) continue;
        this.approvals.delete(key);
        const resolved = () => this.publish({ kind: 'resolved', pendingRequestId: key });
        if (this.pending) this.deferred.push(resolved);
        else resolved();
        return;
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
      method !== 'model/rerouted' &&
      method !== 'item/agentMessage/delta' &&
      method !== 'item/started' &&
      method !== 'item/updated' &&
      method !== 'item/completed' &&
      method !== 'turn/plan/updated' &&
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
    if (method === 'model/rerouted') {
      if (typeof params.toModel === 'string') this.model = params.toModel;
      return;
    }
    if (method === 'turn/plan/updated') {
      if (Array.isArray(params.plan))
        this.unfinishedPlan = params.plan.some(
          (step: unknown) => (step as { status?: unknown } | null)?.status !== 'completed',
        );
      return;
    }
    if (method === 'item/started' || method === 'item/updated' || method === 'item/completed') {
      const item = normalizeItem(params.item, method === 'item/completed');
      if (method === 'item/completed') this.publishAsyncQuestion(turnId, item, params.item);
      if (!this.report) return;
      if (item?.kind === 'agentMessage') {
        this.report.setMessage(item);
      }
      return;
    }
    if (method === 'item/agentMessage/delta') {
      if (typeof params.delta === 'string') {
        this.transcript.append(params.delta);
        this.report?.append(params.delta, typeof params.itemId === 'string' ? params.itemId : '');
        this.publish({ kind: 'output', turnId, text: params.delta });
      }
      return;
    }
    this.advisor?.endTurn();
    session.applyNotification(method, params);
    const state = session.getState();
    if (
      method === 'turn/completed' &&
      state.successfulTurnSeq === state.turnCompletionSeq &&
      !this.hasTurnApprovals() &&
      !this.unfinishedPlan
    )
      this.report?.complete(turnId);
    this.report = undefined;
    this.clearApprovals();
    this.publish({ kind: 'turnEnded', turnId });
    this.closeDetached(session);
  }

  private closeDetached(session: ChatSession): void {
    if (!this.detached || this.session !== session) return;
    // 切り替え直前の履歴を、バックグラウンドで届いた回答まで含む履歴に更新する。
    this.registration?.saveClosingSession?.();
    this.unsubscribeIfConnected(session);
    this.close();
  }

  async requestApproval(request: ServerRequest): Promise<unknown> {
    const { id, method, params } = request;
    const subscriptionId = this.subscriptionId;
    const session = this.session;
    if (this.pending) {
      await new Promise<void>((resolve) => this.deferred.push(resolve));
    }
    if (this.seen.has(id)) {
      this.advisor?.cancelApproval(id);
      return DUPLICATE_REQUEST;
    }
    const turnId = session?.getState().turnId;
    if (
      method === SERVER_REQUEST_METHODS.elicitation &&
      params.serverName === ADVISOR_SERVER &&
      this.advisor
    ) {
      const advisor = this.advisor;
      this.seen.add(id);
      if (
        session &&
        subscriptionId &&
        this.subscriptionId === subscriptionId &&
        this.session === session &&
        turnId &&
        params.threadId === session.threadId &&
        params.turnId === turnId &&
        (await advisor.confirmConsult(id, consultApprovalArgs(params))) &&
        this.advisor === advisor &&
        this.subscriptionId === subscriptionId &&
        session.getState().turnId === turnId
      ) {
        // persistや会話単位の許可を返さない。
        return { action: 'accept', content: {} };
      }
      return { action: 'decline' };
    }
    const prompt = describePrompt(id, method, params);
    const itemKey =
      prompt?.kind === 'userInput'
        ? JSON.stringify([params.threadId, params.turnId, params.itemId])
        : undefined;
    if (
      !session ||
      !subscriptionId ||
      this.subscriptionId !== subscriptionId ||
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
    this.approvals.set(key, { kind: prompt ? 'codexPrompt' : 'toolApproval', id });
    if (prompt) {
      this.publish({ kind: 'question', turnId, prompt: { ...prompt, requestId: key } });
    } else {
      this.publish({ kind: 'approval', approvalId: key });
    }
    return response;
  }

  /**
   * 非同期の質問（Issue #2538）を問い合わせとして画面へ出す。
   *
   * サーバー要求ではなく`item/completed`の`agentMessage`（`delivery: "async"`）で届く。
   * ターンが終わっても答えを待つので、`clearApprovals`では外さない。
   */
  private publishAsyncQuestion(
    turnId: string,
    item: ReturnType<typeof normalizeItem>,
    raw: unknown,
  ): void {
    if (item?.kind !== 'agentMessage' || item.codexMessageKind !== 'asyncQuestion') return;
    // 同じ項目の完了通知が再び届いても、質問を二重に出さない（答えた後も含む）
    if (this.seenAsyncItems.has(item.id)) return;
    this.seenAsyncItems.add(item.id);
    const prompt = describeAsyncQuestion(
      item.id,
      (raw as { questions?: unknown } | null)?.questions,
    );
    if (!prompt) return;
    const key = randomUUID();
    this.approvals.set(key, { kind: 'asyncPrompt', prompt });
    this.publish({ kind: 'question', turnId, prompt: { ...prompt, requestId: key } });
  }

  /** ターンに結び付いた要求（承認・サーバー要求の質問）があるか。非同期の質問は数えない。 */
  private hasTurnApprovals(): boolean {
    for (const approval of this.approvals.values())
      if (approval.kind !== 'asyncPrompt') return true;
    return false;
  }

  private dropAsyncPrompts(): void {
    for (const [key, approval] of this.approvals)
      if (approval.kind === 'asyncPrompt') this.approvals.delete(key);
  }

  /** ターンに結び付いた要求だけを外す。非同期の質問は答えるまで残す。 */
  private clearApprovals(): void {
    for (const [key, approval] of this.approvals)
      if (approval.kind !== 'asyncPrompt') this.approvals.delete(key);
    this.session?.releasePendingApprovals();
  }

  private close(): void {
    this.advisor?.dispose();
    this.advisor = undefined;
    this.model = '';
    this.wakeStart?.();
    this.detached = false;
    this.report = undefined;
    this.subscriptionId = undefined;
    this.emit = undefined;
    this.approvals.clear();
    this.session?.dispose();
    this.session = undefined;
    this.transcript = new ConversationTranscript();
    this.hasEarlierTurns = false;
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
