import { beginConversationReport } from '../htmlReport';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { buildPromptResponse, type PendingPrompt } from '../appserver/prompts';
import { formPrompt } from './questions';
import { validPromptAnswer } from '../view/pendingItem';
import { isDeepStrictEqual } from 'node:util';
import { ADVISOR_SERVER, openAntigravityAdvisor, type Advisor } from '../advisor/advisor';
import { consultTool } from '../advisor/consult';
import { AcpRunSpans } from '../telemetry/acpRunSpans';
import { ConversationTranscript, JOINED_SCOPE, type SessionEndpoint } from '../view/sessionOpening';
import {
  prepareConversationRequest,
  type ConversationAdapter,
  type ConversationEvent,
  type ConversationFailure,
  type ConversationRequest,
  type ConversationResult,
  type ConversationState,
} from '../provider/conversation';
import {
  Acp,
  executable,
  loginHint,
  shouldResetReportStart,
  record,
  rows,
  str,
  type Fields,
} from './acp';
import { childIdOf } from './childId';
import { additionalDirectoriesOf, NO_ROOTS, type RootGuard } from './rootGuard';
import { lowStorageWarning } from './storageSpace';
import {
  describeSaveFailure,
  restoreSavedSettings,
  UNREADABLE_SETTINGS_NOTE,
  type AgySessionSettings,
  type AgySessionSettingStore,
} from './sessionSettingStore';

function loginFailure(error: unknown) {
  const message = error instanceof Error ? error.message : error;
  if (typeof message === 'string' && message.includes(loginHint))
    return { ok: false, reason: 'unauthenticated', recovery: 'login' } as const;
}

type Emit = (event: ConversationEvent) => void;

function consultArgs(tool: Fields, server: string) {
  const args = record(tool.args);
  if (
    tool.name === 'call_mcp_tool' &&
    tool.kind === 'execute' &&
    server !== '' &&
    Object.keys(args).length === 3 &&
    args.ServerName === server &&
    args.ToolName === consultTool.name &&
    isDeepStrictEqual(tool.rawInput, args)
  )
    return args.Arguments;
  return undefined;
}

// 1会話につき1プロセス。ACPの通知にはBASEのturnIdがないので同時送信しない。
export class AntigravityConversation implements ConversationAdapter {
  readonly provider = 'antigravity';
  readonly capabilities: ConversationAdapter['capabilities'] = {};
  private readonly acp: Acp;
  private subscriptionId = '';
  private loaded = false;
  // 質問も承認も、ターン終了時に解放する同じ要求一覧に置く。
  private readonly approvals = new Map<
    string,
    | { kind: 'toolApproval'; toolId: string; answer(reject: boolean): void }
    | { kind: 'codexPrompt'; toolId: string; prompt: PendingPrompt; answer(result: unknown): void }
  >();
  private httpMcp = false;
  private model = '';
  private mode = '';
  /** 会話を読み込み、残した設定を適用し終えたか。 */
  private hasSettings = false;
  /** 残した設定に戻せなかったことの注記（Issue #2882）。空きの警告と同じ場所に出す。 */
  private settingsNote = '';
  private advisor: Advisor | undefined;
  private advisorName = '';
  private refreshMcp = false;
  private readonly permissionIds = new Set<string | number>();
  private readonly consults = new Map<string, { args: unknown; requestId?: string | number }>();

  private unfinishedPlan = false;
  private turn:
    | {
        id: string;
        stopping: boolean;
        /** 送った依頼文。応答があったことを知らせたら消す。 */
        unanswered: string | undefined;
        report: ReturnType<typeof beginConversationReport>;
      }
    | undefined;
  private unread?: { turnId: string; text: string };
  private emit?: Emit;
  private opening = false;
  private closed = false;
  /** 画面へ最後に知らせた、保存先の空きの警告（Issue #2856）。 */
  private storageWarning = '';
  private storageChecks = 0;
  private current: ConversationState;
  private readonly runSpans = new AcpRunSpans((p) => p.sessionId === this.current.target.sessionId);

  readonly ready: Promise<AntigravityConversation>;

  constructor(
    state: ConversationState,
    readonly cwd: string,
    private readonly trusted: () => boolean,
    private readonly onClose: (failure?: ConversationFailure) => void,
    private readonly seenTools = new Set<string>(),
    private readonly budget = { used: 0 },
    private readonly pending: (id: string) => boolean = () => true,
    /** 担当CLIの交代（Issue #2428）で、この会話へ送らせない理由。 */
    private readonly refusal: (id: string) => string | undefined = () => undefined,
    /** 送った依頼に応答があった（Issue #2688）。依頼ごとに1回だけ呼ぶ。 */
    private readonly onAnswered: (sessionId: string, prompt: string) => void = () => undefined,
    /** 再開する会話に足したリポジトリと、その隔離（Issue #2776）。 */
    private readonly guard: RootGuard = NO_ROOTS,
    /** 会話で最後に使ったモデルと実行モード（Issue #2882）。会話のタブと同じ保存先を使う。 */
    private readonly settings?: AgySessionSettingStore,
    /** 設定を戻せない・残せない理由を利用者へ伝える。 */
    private readonly notify: (text: string) => void = () => undefined,
  ) {
    this.current = { target: { ...state.target }, revision: state.revision };
    this.acp = new Acp(
      executable(),
      cwd,
      this.runSpans.wrap({
        update: (p: Fields) => this.update(p),
        question: (p: Fields) => this.question(p),
        duplicate: (id: string | number) => this.advisor?.cancelApproval(id),
        permission: (p: Fields, id: string | number) => this.permission(p, id),
        closed: (message: string) => {
          // 利用者が閉じたときは先に`closed`が立つ。ここで立っていなければ接続の異常
          if (!this.closed) this.runSpans.end('error');
          this.dispose(loginFailure(message));
        },
      }),
      guard.jail?.wrap,
    );
    this.ready = this.initialize();
  }

  private transcript = new ConversationTranscript();
  /** 既にある会話へ途中から接続した。接続する前の発言は`transcript`に無い。 */
  private hasEarlierTurns = false;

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
      historyScope: () => (this.hasEarlierTurns ? JOINED_SCOPE : undefined),
    };
  }

  /** 一覧の行に出す状態（Issue #2654）。 */
  listState(): { model: string } {
    return { model: this.model };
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
      this.capabilities.answerPrompt = 'supported';
      this.capabilities.interrupt = 'supported';
      this.capabilities.unsubscribe = 'supported';
      return this;
    } catch (error) {
      this.dispose(loginFailure(error));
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
    const update = record(p.update);
    if (update.sessionUpdate === 'current_mode_update') this.noteMode(p, str(update.currentModeId));
    if (!this.active(p) || !this.turn) return;
    // ACPにturnIdはない。直列のsession/prompt内で開始を観測した呼び出しだけを照合する。
    const toolId = str(update.toolCallId);
    if (this.advisor && toolId && this.emit && !this.refreshMcp) {
      const call = this.consults.get(toolId);
      if (
        call &&
        (update.sessionUpdate !== 'tool_call_update' ||
          update.status !== 'pending' ||
          !isDeepStrictEqual(consultArgs(update, this.advisorName), call.args))
      ) {
        if (call.requestId !== undefined) this.advisor.cancelApproval(call.requestId);
        this.consults.delete(toolId);
      } else if (update.sessionUpdate === 'tool_call' && !this.seenTools.has(toolId)) {
        const args = consultArgs(update, this.advisorName);
        if (args && update.status === 'in_progress') {
          this.seenTools.add(toolId);
          this.consults.set(toolId, { args });
        }
      }
    }
    if (update.sessionUpdate === 'plan') {
      this.unfinishedPlan = rows(update.entries).some((entry) => entry.status !== 'completed');
    }
    if (
      (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') &&
      update.status === 'failed' &&
      // 子の操作の失敗は親へ伝わり、親が答えを決める（Issue #2713）
      childIdOf(toolId) === undefined
    )
      this.turn.report = undefined;
    if (shouldResetReportStart(update)) this.turn.report?.discardProgress();
    const content = record(update.content);
    if (
      update.sessionUpdate === 'tool_call_update' &&
      (update.status === 'completed' || update.status === 'failed' || update.status === 'cancelled')
    ) {
      if (toolId) {
        this.seenTools.add(toolId);
        this.cancelApprovals(toolId);
      }
      return;
    }
    if (update.sessionUpdate !== 'agent_message_chunk' || content.type !== 'text') return;
    const text = str(content.text);
    if (!text) return;
    this.transcript.append(text);
    this.noteAnswered();
    this.turn.report?.append(text, str(update.messageId));
    const turnId = this.turn.id;
    if (this.emit) {
      this.emit({ ...this.nextEvent(), kind: 'output', turnId, text });
    } else {
      // 購読解除中は版を進めず、COREの表示上限まで未配信の本文だけを残す。
      this.unread = { turnId, text: ((this.unread?.text ?? '') + text).slice(-32000) };
    }
  }

  /** CLIが変えた実行モードを残す。読み込みの途中に届く値は、適用前の既定なので残さない（Issue #2882）。 */
  private noteMode(p: Fields, mode: string) {
    if (!this.hasSettings || p.sessionId !== this.current.target.sessionId) return;
    if (!mode || mode === this.mode) return;
    this.mode = mode;
    this.saveSettings(this.current.target.sessionId, { mode });
  }

  private saveSettings(sessionId: string, changed: Partial<AgySessionSettings>) {
    this.settings
      ?.save(sessionId, changed)
      .catch((e: unknown) => this.notify(describeSaveFailure(e)));
  }

  private async question(p: Fields) {
    const toolId = str(p.toolCallId);
    const turnId = this.turn?.id;
    if (
      !turnId ||
      !this.emit ||
      !this.active(p) ||
      p.mode !== 'form' ||
      !toolId ||
      this.seenTools.has(toolId)
    )
      return { action: 'cancel' };
    const id = randomUUID();
    const prompt = formPrompt(id, p);
    if (!prompt) return { action: 'decline' };
    this.seenTools.add(toolId);
    return new Promise<unknown>((answer) => {
      this.approvals.set(id, { kind: 'codexPrompt', toolId, prompt, answer });
      this.emit?.({ ...this.nextEvent(), kind: 'question', turnId, prompt });
    });
  }

  private async permission(p: Fields, id: string | number) {
    const tool = record(p.toolCall);
    const toolId = str(tool.toolCallId);
    if (this.permissionIds.has(id)) {
      this.advisor?.cancelApproval(id);
      return undefined;
    }
    this.permissionIds.add(id);
    if (!this.active(p) || !toolId) return undefined;
    const call = this.consults.get(toolId);
    const advisor = this.advisor;
    if (call && advisor) {
      if (call.requestId !== undefined) {
        advisor.cancelApproval(call.requestId);
        return undefined;
      }
      call.requestId = id;
      const options = rows(p.options);
      const allow = str(options.find((o) => o.kind === 'allow_once')?.optionId);
      const reject = str(options.find((o) => o.kind === 'reject_once')?.optionId);
      if (
        !allow.trim() ||
        !reject.trim() ||
        allow === reject ||
        options.length !== 2 ||
        this.approvals.size ||
        tool.status !== 'pending' ||
        !isDeepStrictEqual(consultArgs(tool, this.advisorName), call.args)
      )
        return undefined;
      const accepted = await advisor.confirmConsult(id, call.args);
      if (!this.active(p) || this.advisor !== advisor || this.consults.get(toolId) !== call)
        return undefined;
      return accepted ? allow : reject;
    }
    if (this.seenTools.has(toolId)) return undefined;
    this.seenTools.add(toolId);
    // このターンで開始を確認できないAdvisor要求は通常の承認待ちにも載せない。
    if (advisor && record(tool.args).ServerName === this.advisorName) return undefined;
    const rejectId = str(rows(p.options).find((o) => o.kind === 'reject_once')?.optionId);
    if (!this.emit || !rejectId) return undefined;
    const approvalId = randomUUID();
    return new Promise<string | undefined>((resolve) => {
      this.approvals.set(approvalId, {
        kind: 'toolApproval',
        toolId,
        answer: (reject) => resolve(reject ? rejectId : undefined),
      });
      this.emit?.({
        ...this.nextEvent(),
        kind: 'approval',
        approvalId,
      });
    });
  }

  private cancelApprovals(toolId?: string) {
    if (!toolId) this.consults.clear();
    for (const [id, request] of this.approvals) {
      if (toolId && request.toolId !== toolId) continue;
      this.approvals.delete(id);
      if (request.kind === 'codexPrompt') request.answer(toolId ? undefined : { action: 'cancel' });
      else request.answer(false);
      if (toolId) this.emit?.({ ...this.nextEvent(), kind: 'resolved', pendingRequestId: id });
    }
  }

  private noteAnswered(): void {
    const prompt = this.turn?.unanswered;
    if (!this.turn || prompt === undefined) return;
    this.turn.unanswered = undefined;
    this.onAnswered(this.current.target.sessionId, prompt);
  }

  private endTurn(turnId: string, success = false) {
    if (this.closed || this.turn?.id !== turnId) return;
    // 本文の無い応答（ツールの実行だけなど）でも、正常に終われば応答とみなす
    if (success) this.noteAnswered();
    this.advisor?.endTurn();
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
    // 応答の途中で空きが無くなることも、空くこともある
    void this.checkStorage();
  }

  /**
   * 会話の保存先の空きを測り、警告が変わったら画面へ知らせる（Issue #2856）。送信は止めない。
   * この接続のagyは、利用者のHOMEへ会話を保存する。
   */
  private async checkStorage(): Promise<void> {
    const check = ++this.storageChecks;
    const storage = (await lowStorageWarning(homedir())) ?? '';
    const text = this.settingsNote + storage;
    // 読み込み中と購読解除中は知らせられない。再開と次の送信で測り直す
    if (check !== this.storageChecks || this.closed || this.opening || !this.emit) return;
    if (text === this.storageWarning) return;
    this.storageWarning = text;
    this.emit({ ...this.nextEvent(), kind: 'warning', text });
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
    this.hasSettings = false;
    // 同名でURLを変えるとagyが別名を割り当てる。認証用URLと無関係の名前を登録ごとに決める。
    this.advisorName = this.advisor ? ADVISOR_SERVER + '_' + randomUUID().replaceAll('-', '') : '';
    const result = await this.acp.request(start ? 'session/new' : 'session/load', {
      cwd: this.cwd,
      mcpServers: this.advisor?.acpServers(this.advisorName) ?? [],
      ...(start ? {} : { sessionId }),
      ...additionalDirectoriesOf(this.guard.grants),
    });
    const id = start ? str(result.sessionId) : sessionId;
    if (!id.trim() || (result.sessionId !== undefined && result.sessionId !== id))
      throw new Error('会話IDが一致しません。');
    const models = record(result.models);
    const modes = record(result.modes);
    const state = {
      sessionId: id,
      model: str(models.currentModelId),
      mode: str(modes.currentModeId),
      models: rows(models.availableModels).map((m) => ({ id: str(m.modelId) })),
      modes: rows(modes.availableModes).map((m) => ({ id: str(m.id) })),
    };
    if (start) this.saveSettings(id, state);
    else await this.restoreSettings(state);
    this.model = state.model;
    this.mode = state.mode;
    this.hasSettings = true;
    return id;
  }

  /** agyは読み込んだ会話を既定の値で始めるので、残した設定に戻す（Issue #2882）。 */
  private async restoreSettings(state: Parameters<typeof restoreSavedSettings>[1]) {
    const saved = this.settings?.get(state.sessionId);
    if (!saved) {
      this.settingsNote = this.settings?.isUnreadableFor(state.sessionId)
        ? UNREADABLE_SETTINGS_NOTE
        : '';
      return;
    }
    const { mode, notes } = await restoreSavedSettings(this.acp, state, saved);
    if (mode === 'unavailable') {
      // この画面では選び直せない。既定のモードで送れる状態にしない
      const text = `前回の実行モード「${saved.mode}」を使えないため、会話を再開できません。Antigravityの会話のタブで開き、実行モードを選び直してください。`;
      this.notify(text);
      throw new Error(text);
    }
    this.settingsNote = notes.join('');
  }

  private loadFailure(error: unknown) {
    const message = error instanceof Error ? error.message : '';
    const failure = loginFailure(error);
    this.runSpans.end('error');
    this.dispose(failure);
    if (failure) return failure;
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
          if (!this.loaded) this.hasEarlierTurns = !start;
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
          // 購読を解除している間に終わった応答の分を測る
          void this.checkStorage();
          return { ...success, feature: 'resume', data: { subscriptionId } };
        } catch (error) {
          return { ...base, ...this.loadFailure(error) };
        } finally {
          this.opening = false;
        }
      }
      case 'send': {
        if (!this.emit || this.turn || !str(request.payload.text).trim()) return stale;
        // 担当を別のCLIへ渡した会話には送らない。Codexの共通画面と同じく失敗で返す
        if (this.refusal(sessionId) !== undefined)
          return { ...base, ok: false, reason: 'failed', recovery: 'reload' };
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
        this.transcript.start(request.payload.text);
        this.turn = {
          id: turnId,
          stopping: false,
          unanswered: request.payload.text,
          report: beginConversationReport(this.provider, sessionId, request.payload.text),
        };
        this.runSpans.begin();
        this.emit = emit;
        this.current = { target: this.current.target, revision };
        // 送信受付時にturnIdを返し、応答を待っている間も中断を受け付ける。
        void this.acp
          .request('session/prompt', {
            sessionId,
            prompt: [{ type: 'text', text: request.payload.text }],
          })
          .then(
            (result) => {
              this.runSpans.end(result.stopReason === 'end_turn' ? 'ok' : 'incomplete');
              this.endTurn(turnId, result.stopReason === 'end_turn');
            },
            (error: unknown) => {
              this.runSpans.end(this.closed ? 'incomplete' : 'error');
              this.endTurn(turnId);
              this.dispose(loginFailure(error));
            },
          );
        void this.checkStorage();
        return { ...success, feature: 'send', data: { turnId } };
      }
      case 'answerPrompt': {
        const { pendingRequestId, submission } = request.payload;
        const question = this.approvals.get(pendingRequestId);
        if (question?.kind !== 'codexPrompt' || !validPromptAnswer(question.prompt, submission))
          return stale;
        this.approvals.delete(pendingRequestId);
        question.answer(buildPromptResponse(question.prompt, submission));
        break;
      }
      case 'reject': {
        const approval = this.approvals.get(request.payload.approvalId);
        if (approval?.kind !== 'toolApproval') return stale;
        this.approvals.delete(request.payload.approvalId);
        approval.answer(true);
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

  dispose(failure?: ConversationFailure) {
    if (this.closed) return;
    this.closed = true;
    this.advisor?.dispose();
    this.cancelApprovals();
    try {
      this.onClose(failure);
    } finally {
      this.acp.dispose();
    }
  }
}
