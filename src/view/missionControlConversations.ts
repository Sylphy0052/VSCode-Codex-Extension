import type { SessionEndpoint } from './sessionOpening';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { isSessionProvider } from '../orchestrator/sessionBridge';
import {
  prepareConversationRequest,
  sameConversationTarget,
  type ConversationAdapter,
  type ConversationEvent,
  type ConversationFailure,
  type ConversationRequest,
  type ConversationResult,
  type ConversationState,
  type ConversationTarget,
} from '../provider/conversation';
import {
  describePromptSummary,
  parsePromptSubmission,
  promptDetail,
  validPromptAnswer,
  type PendingItem,
} from './pendingItem';
import { buildAsyncAnswerText, isAsyncPrompt, type PendingPrompt } from '../appserver/prompts';
import type { ConversationIdentity } from '../provider/identity';
import type { McConversationView } from '../webview/missionControl/protocol';
import { hasCitationMarker } from '../provider/sharedReferences';

/** 通常タブを持たず、共通画面だけで開いている接続。 */
export interface RegisteredConversation extends ConversationAdapter {
  endpoint?(target: ConversationTarget): Omit<SessionEndpoint, 'reveal'> | undefined;
}

interface Entry {
  key: string;
  state: ConversationState;
  pending?: { id: string; feature: ConversationRequest['feature']; cancel(): void };
  adapter: RegisteredConversation;
  /** 会話に出し続ける警告。別の会話を選んでも残す（Issue #2856）。 */
  warning?: string;
  reload: (target: ConversationTarget) => number;
}

interface Selection {
  entry: Entry;
  subscription?: string;
  turn?: string;
  interrupted?: Set<string>;
  requests: Map<string, { createdAt: number; prompt?: PendingPrompt }>;
  focused?: string;
  lastEvent?: number;
  output: string;
}

function selection(entry: Entry): Selection {
  return { entry, requests: new Map(), output: '' };
}

/**
 * 非同期の質問（Issue #2538）だけ（`async`が真）か、それ以外だけ（偽）を外す。
 * 非同期の質問はターンの後も答えを待ち、新しい指示を送ったときに外す。
 */
function clearRequests(s: Selection, async: boolean): void {
  for (const [id, { prompt }] of s.requests)
    if ((!!prompt && isAsyncPrompt(prompt)) === async) s.requests.delete(id);
}

function approvalId(s: Selection): string | undefined {
  if (s.focused && s.requests.has(s.focused) && !s.requests.get(s.focused)?.prompt)
    return s.focused;
  for (const [id, request] of s.requests) if (!request.prompt) return id;
  return undefined;
}

const failed = { ok: false, reason: 'failed', recovery: 'reload' } as const;
const stale = { ok: false, reason: 'stale', recovery: 'reload' } as const;
const citationDenied = { ok: false, reason: 'denied', recovery: 'checkPermissions' } as const;

function operation(s: Selection, m: Record<string, unknown>): ConversationRequest | undefined {
  const { target, revision } = s.entry.state;
  const base = { requestId: randomUUID(), target, expectedRevision: revision };
  switch (m.feature) {
    case 'start':
    case 'resume':
      if (!s.subscription) return { ...base, feature: m.feature, payload: null };
      break;
    case 'send':
      if (typeof m.text === 'string' && m.text.trim()) {
        return { ...base, feature: 'send', payload: { text: m.text } };
      }
      break;
    case 'answerPrompt': {
      const id = s.focused;
      const prompt = id && s.requests.get(id)?.prompt;
      const submission = parsePromptSubmission(m.submission);
      if (
        id &&
        id === m.pendingRequestId &&
        prompt &&
        submission &&
        (target.provider !== 'antigravity' || isDeepStrictEqual(m.submission, submission)) &&
        validPromptAnswer(prompt, submission)
      ) {
        // 非同期の質問にターンの外で答えるときは、普通の指示として送る（Issue #2538）。
        // 接続処理のsendでターンを始めると、その後の通知と中断をこの画面で追える。
        if (!s.turn && submission.action === 'submit' && isAsyncPrompt(prompt))
          return {
            ...base,
            feature: 'send',
            payload: { text: buildAsyncAnswerText(prompt, submission) },
          };
        return { ...base, feature: 'answerPrompt', payload: { pendingRequestId: id, submission } };
      }
      break;
    }
    case 'reject': {
      const id = approvalId(s);
      if (id && (target.provider === 'claude' || m.pendingRequestId === id))
        return { ...base, feature: 'reject', payload: { approvalId: id } };
      break;
    }
    case 'interrupt':
      if (s.turn) return { ...base, feature: 'interrupt', payload: { turnId: s.turn } };
      break;
    case 'unsubscribe':
      if (s.subscription)
        return { ...base, feature: 'unsubscribe', payload: { subscriptionId: s.subscription } };
  }
  return undefined;
}

/** 1枚のMission Controlにつき1個。登録はパネルを閉じても接続の破棄まで残す。 */
export class MissionControlConversations {
  private readonly entries = new Map<string, Entry>();
  private selected: Selection | undefined;
  private version = 0;
  private seq = 0;
  private failure: ConversationFailure | undefined;
  private completed: McConversationView['completed'];

  constructor(
    private readonly post: (view: McConversationView) => void,
    private readonly warn: () => void,
  ) {}

  onSessionEnded?: (endpoint: SessionEndpoint) => void;
  /** 会話の実行先とアカウントの表示を引く（Issue #2403）。無ければ載せない。 */
  identityFor?: (target: ConversationTarget) => ConversationIdentity;

  private endpoint(entry: Entry): SessionEndpoint | undefined {
    const live = entry.adapter.endpoint?.(entry.state.target);
    if (!live) return;
    return {
      ...live,
      reveal: () => {
        // 購読済みなら選び直さない。切替時も開始・再開・送信は実行しない。
        if (this.selected?.entry !== entry) {
          this.leave(entry);
          this.selected = selection(entry);
        }
        // 再読込や購読解除で選択だけ残った場合も、復帰時点の発話を表示する。
        if (!this.selected.subscription) this.selected.output = live.history();
        this.publish(true);
      },
    };
  }

  sessionEndpoints(): SessionEndpoint[] {
    return Array.from(this.entries.values()).flatMap((entry) => this.endpoint(entry) ?? []);
  }

  register(state: ConversationState, adapter: RegisteredConversation, reload: Entry['reload']) {
    if (
      !isSessionProvider(adapter.provider) ||
      adapter.provider !== state.target.provider ||
      this.find(state.target)
    ) {
      throw new Error('会話の接続先が一致しないか、既に登録されています');
    }
    const key = randomUUID();
    // 登録元のセッションオブジェクトをそのままwebviewへ渡さない。
    const { provider, windowId, rootId, environmentId, accountRef, sessionId, generation } =
      state.target;
    const target = { provider, windowId, rootId, environmentId, accountRef, sessionId, generation };
    const entry: Entry = { key, state: { target, revision: state.revision }, adapter, reload };
    this.entries.set(key, entry);
    this.publish();
    return {
      // 開始応答を待つ間に、別行への移動と明示的な取消を接続側でも区別する。
      isPending: (requestId: string) => entry.pending?.id === requestId,
      saveClosingSession: () => this.saveClosingSession(entry),
      dispose: (failure: ConversationFailure = failed) => {
        if (!this.entries.delete(key)) return;
        const endpoint = this.endpoint(entry);
        if (endpoint) this.onSessionEnded?.(endpoint);
        if (this.selected?.entry === entry) {
          this.leave();
          this.failure = failure;
        } else entry.pending?.cancel();
        this.publish();
      },
    };
  }

  private find(target: ConversationTarget) {
    return Array.from(this.entries.values()).find((e) =>
      sameConversationTarget(e.state.target, target),
    );
  }

  /** 開通済みの選択だけを返す。再選択や再読込では同じ登録でも別の選択になる。 */
  gitSelection(
    key: string,
  ): { watch: object; target: ConversationTarget; revision: number; output: string } | undefined {
    const s = this.selected;
    return s?.subscription && !s.entry.pending && s.entry.key === key
      ? { watch: s, output: s.output, ...s.entry.state }
      : undefined;
  }

  /** 登録中の会話の対象。終了・切替で外れた会話の付随情報を消すのに使う（Issue #2410）。 */
  liveTargets(): ConversationTarget[] {
    return Array.from(this.entries.values(), (e) => e.state.target);
  }

  reportTarget(): ConversationTarget | undefined {
    const s = this.selected;
    if (!s || s.entry.pending?.feature === 'start') return undefined;
    return s.subscription || s.entry.adapter.capabilities.resume === 'supported'
      ? s.entry.state.target
      : undefined;
  }

  reset(): void {
    this.leave();
    for (const entry of this.entries.values()) entry.pending?.cancel();
    this.seq = 0;
  }

  /** Claudeは質問もapprovalで通知する。種別が確定したチャット側の一覧だけを使う。 */
  pendingItems(): (PendingItem & { conversationKey: string })[] {
    const s = this.selected;
    if (!s?.subscription) return [];
    const { provider, windowId, sessionId, rootId } = s.entry.state.target;
    if (provider === 'claude') return [];
    return Array.from(s.requests, ([id, { createdAt, prompt }]) => ({
      conversationKey: s.entry.key,
      session: { provider, windowId, threadId: sessionId },
      cwd: rootId,
      id,
      createdAt,
      kind: prompt ? 'codexPrompt' : 'toolApproval',
      title: `${provider === 'codex' ? 'Codex' : 'Antigravity'} · ${sessionId}`,
      payload: {
        requestId: id,
        summary: prompt
          ? describePromptSummary(prompt).slice(0, 200)
          : '会話の接続で操作の承認を待っています',
      },
      answer: prompt ? 'text' : 'decision',
    }));
  }

  publish(reveal = false, focusRequest?: string): void {
    const s = this.selected;
    const approval = s && approvalId(s);
    const prompt = focusRequest && s?.requests.get(focusRequest)?.prompt;
    this.post({
      type: 'conversations',
      ...(reveal ? { reveal } : {}),
      version: ++this.version,
      seq: this.seq,
      entries: Array.from(this.entries.values(), ({ key, state, adapter }) => ({
        key,
        identity: this.identityFor?.(state.target),
        target: state.target,
        revision: state.revision,
        capabilities: adapter.capabilities,
      })),
      selected: s?.entry.key,
      pending: s?.entry.pending?.id,
      failure: this.failure,
      completed: this.completed,
      subscribed: !!s?.subscription,
      running: !!s?.turn,
      approval: !!approval,
      approvalId: s?.entry.state.target.provider === 'claude' ? undefined : approval,
      pendingIds: s && s.entry.state.target.provider !== 'claude' ? [...s.requests.keys()] : [],
      ...(prompt ? { question: promptDetail(prompt) } : {}),
      ...(focusRequest ? { focusRequest } : {}),
      output: s?.output ?? '',
      ...(s?.entry.warning ? { warning: s.entry.warning } : {}),
    });
  }

  receive(m: Record<string, unknown>): void {
    if (typeof m.seq !== 'number' || !Number.isSafeInteger(m.seq) || m.seq <= this.seq) return;
    this.seq = m.seq;
    this.completed = undefined;
    if (m.action === 'inspect') {
      const s = this.selected;
      const id = m.pendingRequestId;
      if (
        s?.subscription &&
        !s.entry.pending &&
        s.entry.key === m.key &&
        typeof id === 'string' &&
        s.requests.has(id) &&
        s.entry.state.target.provider !== 'claude'
      ) {
        s.focused = id;
        this.failure = undefined;
        this.publish(false, id);
        return;
      }
      if (s && s.focused === id) delete s.focused;
    } else if (m.action === 'select' && typeof m.key === 'string') {
      const entry = this.entries.get(m.key);
      this.leave(entry);
      if (entry) this.selected = selection(entry);
      else if (m.key) this.failure = stale;
    } else if (m.action === 'reload') {
      const entry = this.selected?.entry;
      this.leave();
      if (entry) {
        this.selected = selection(entry);
        try {
          const revision = entry.reload(entry.state.target);
          if (Number.isSafeInteger(revision) && revision >= entry.state.revision) {
            entry.state = { target: entry.state.target, revision };
          } else this.failure = stale;
        } catch {
          this.failure = failed;
        }
      }
    } else if (m.action === 'execute' && !this.selected?.entry.pending) {
      const s = this.selected;
      if (!s || s.entry.key !== m.key || s.entry.state.revision !== m.expectedRevision) {
        this.failure = stale;
      } else {
        const request = operation(s, m);
        // 参照資料の引用は共有先・期限をここで照合できないので送らない（Issue #2416）
        if (request?.feature === 'send' && hasCitationMarker(request.payload.text)) {
          this.failure = citationDenied;
        } else if (request) this.run(s, request);
        else this.failure = failed;
      }
    }
    this.publish();
  }

  private leave(next?: Entry): void {
    const s = this.selected;
    const pending = s?.entry.pending;
    // 別行への切替では開通待ちだけを元の登録に残す。戻ったときの二重開始も防ぐ。
    const opening = pending?.feature === 'start' || pending?.feature === 'resume';
    if (!next || next === s?.entry || !opening) pending?.cancel();
    this.failure = undefined;
    this.completed = undefined;
    this.selected = undefined;
    if (pending?.feature !== 'unsubscribe' && s?.subscription) {
      this.saveClosingSession(s.entry);
      this.unsubscribe(s.entry.adapter, s.entry.state, s.subscription);
    }
  }

  // Codexの報告待ちでは、購読解除時の控えをターン終了時に更新する。ACPは接続を保つ。
  private saveClosingSession(entry: Entry): void {
    if (entry.adapter.provider !== 'codex' || !this.entries.has(entry.key)) return;
    const endpoint = this.endpoint(entry);
    if (endpoint) this.onSessionEnded?.(endpoint);
  }

  private unsubscribe(
    adapter: ConversationAdapter,
    state: ConversationState,
    subscriptionId: string,
  ): void {
    const request: ConversationRequest = {
      feature: 'unsubscribe',
      target: state.target,
      expectedRevision: state.revision,
      payload: { subscriptionId },
      requestId: randomUUID(),
    };
    const pending = prepareConversationRequest(request, state, adapter);
    if (!pending.ok) return;
    // 元の購読の終了は新しい選択の状態に反映しない。
    try {
      void adapter
        .execute(request, () => {})
        .then(
          (result) => {
            if (!pending.accept(result, state)?.result.ok) this.warn();
          },
          () => this.warn(),
        );
    } catch {
      this.warn();
    }
  }

  private run(s: Selection, request: ConversationRequest): void {
    const { entry } = s;
    const { adapter, state } = entry;
    const waiting = prepareConversationRequest(request, state, adapter);
    if (!waiting.ok) {
      this.failure = waiting;
      return;
    }
    this.failure = undefined;
    const pending = () => entry.pending?.id === request.requestId;
    const active = () => pending() && this.selected === s;
    if (request.feature === 'unsubscribe') this.saveClosingSession(entry);
    const stopWaiting = () => {
      clearTimeout(timer);
      delete entry.pending;
      // 取消後に開通した購読も、送信時の要求と照合してから閉じる。
      if (request.feature !== 'start' && request.feature !== 'resume') waiting.cancel();
    };
    const finish = (failure?: ConversationFailure) => {
      if (!pending()) return;
      stopWaiting();
      if (this.selected?.entry !== entry) return;
      this.failure = failure;
      this.publish();
    };
    const timer = setTimeout(
      () => finish({ ok: false, reason: 'timeout', recovery: 'reload' }),
      60_000,
    );
    entry.pending = {
      id: request.requestId,
      feature: request.feature,
      cancel: stopWaiting,
    };
    const events: ConversationEvent[] = [];
    let buffering = true;
    let sentTurn: string | undefined;
    const emit = (event: ConversationEvent) => {
      if (this.selected !== s) return;
      if (!buffering) this.event(s, event, sentTurn);
      else if (active()) events.push(event);
    };
    const apply = (result: ConversationResult) => {
      // 取消後に開通した購読の解除には、送信時の対象と版を使う。
      const accepted = waiting.accept(result, pending() ? entry.state : state);
      if (!accepted) return finish(stale);
      const next = { target: accepted.nextTarget, revision: result.revision };
      if (!active() && result.ok && (result.feature === 'start' || result.feature === 'resume')) {
        this.unsubscribe(adapter, next, result.data.subscriptionId);
      }
      const owner = this.find(next.target);
      if (!pending() || (owner && owner !== entry)) return finish(stale);
      entry.state = next;
      if (!result.ok)
        return finish({
          ok: false,
          reason: result.reason,
          recovery: result.recovery,
        } as ConversationFailure);
      // 切替後は登録だけ確定し、以前の画面の購読や通知を引き継がない。
      if (!active()) return finish();
      this.completed = result.feature;
      switch (result.feature) {
        case 'start':
        case 'resume':
          s.subscription = result.data.subscriptionId;
          break;
        case 'send':
          sentTurn = result.data.turnId;
          s.turn = sentTurn;
          // 送った指示（答えを含む）で、残っていた非同期の質問は済んだものとする
          clearRequests(s, true);
          break;
        case 'answerPrompt':
          if (request.feature === 'answerPrompt')
            s.requests.delete(request.payload.pendingRequestId);
          break;
        case 'reject':
          if (request.feature === 'reject') s.requests.delete(request.payload.approvalId);
          break;
        case 'interrupt':
          if (s.turn) (s.interrupted ??= new Set()).add(s.turn);
          delete s.turn;
          clearRequests(s, false);
          break;
        case 'unsubscribe':
          this.selected = selection(entry);
          break;
      }
      buffering = false;
      finish();
      for (const event of events.splice(0)) this.event(s, event, sentTurn);
    };
    try {
      void adapter
        .execute(request, emit)
        .then(apply)
        .catch(() => {
          finish(failed);
        });
    } catch {
      finish(failed);
    }
  }

  private event(s: Selection, event: ConversationEvent, sentTurn: string | undefined): void {
    const { state } = s.entry;
    if (
      s !== this.selected ||
      !s.subscription ||
      event.subscriptionId !== s.subscription ||
      !sameConversationTarget(state.target, event.target) ||
      // 中断後も終了通知で版を同期する。遅れて届いた本文でターンを復活させない。
      (event.kind === 'output' && s.interrupted?.has(event.turnId)) ||
      (event.kind === 'question' && event.turnId !== s.turn) ||
      // 承認通知にはturnIdがないので、送信時に渡したコールバックのターンで照合する。
      // Claude Codeは通常タブから始めたターンの承認も届くので、ターンが無いことを、中断した
      // ターンの遅れた承認の印にしない。中断したターンの`result`までに届いた承認は、
      // セッションが接続処理へ通知しない
      (event.kind === 'approval' &&
        (sentTurn
          ? sentTurn !== s.turn
          : !s.turn && s.interrupted && state.target.provider !== 'claude')) ||
      !Number.isSafeInteger(event.revision) ||
      event.revision < state.revision ||
      event.revision <= (s.lastEvent ?? -1)
    )
      return;
    s.lastEvent = event.revision;
    s.entry.state = { target: state.target, revision: event.revision };
    switch (event.kind) {
      case 'output':
        s.output = (s.output + event.text).slice(-32000);
        s.turn = event.turnId;
        break;
      case 'turnEnded':
        if (s.turn === event.turnId) {
          delete s.turn;
          clearRequests(s, false);
        }
        break;
      case 'approval':
        if (!s.requests.has(event.approvalId))
          s.requests.set(event.approvalId, { createdAt: Date.now() });
        break;
      case 'question': {
        const id = String(event.prompt.requestId);
        if (!s.requests.has(id))
          s.requests.set(id, { createdAt: Date.now(), prompt: event.prompt });
        break;
      }
      case 'resolved':
        s.requests.delete(event.pendingRequestId);
        break;
      case 'warning':
        s.entry.warning = event.text;
        break;
    }
    this.publish();
  }
}
