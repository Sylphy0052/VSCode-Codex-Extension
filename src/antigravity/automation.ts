import { initialChatState, type ChatItem, type ChatState } from '../appserver/chatState';
import {
  readAutoHandoffBoundaryAction,
  readAutoHandoffOnHandoffPrompt,
  readAutoHandoffSoftThresholdPercent,
  readAutoHandoffThresholdPercent,
  readChatLoopEngineeringConfig,
  readWorkflowsConfig,
} from '../config';
import { MAX_EVIDENCE_DETAIL_LENGTH, MAX_EVIDENCE_ITEMS } from '../loop/goalLoop';
import type { confirmGoal } from './goal';
import { LoopController, normalizeLoopPlan } from '../loop/loopController';
import {
  decideAutoHandoff,
  endsWithUserQuestion,
  extractHandoffPrompt,
  offersInsteadOfAutoHandoff,
} from '../view/handoff';
import { hasUnansweredQuestion } from '../view/unansweredQuestion';
import { clipMiddle } from '../view/handoffDigest';
import { shouldResetReportStart, record, rows, str, type Acp, type Fields } from './acp';
import { childIdOf } from './childId';
import { COMPACT_PROMPT } from './compaction';
import type { Event, State } from './protocol';

export async function restoreHandoffSettings(
  acp: Pick<Acp, 'request'>,
  state: Pick<State, 'models' | 'modes' | 'sessionId' | 'model' | 'mode'>,
  target: Pick<State, 'model' | 'mode'>,
) {
  const { sessionId, models, modes } = state;
  if (
    !models.some((m) => m.id === target.model) ||
    (modes.length ? !modes.some((m) => m.id === target.mode) : !!target.mode)
  )
    throw new Error('指定したモデルまたは実行モードを利用できません。設定を選び直してください。');
  if (state.model !== target.model) {
    await acp.request('session/set_model', { sessionId, modelId: target.model });
    state.model = target.model;
  }
  if (state.mode !== target.mode) {
    if (!target.mode) throw new Error('指定した実行モードを再現できません。');
    await acp.request('session/set_mode', { sessionId, modeId: target.mode });
    state.mode = target.mode;
  }
}

export interface Handoff {
  text: string;
  confirm: boolean;
  isCurrent(): boolean;
}

// ACPの通知は履歴の再生でも届く。現在の送信に対する応答だけで自動処理を進める。
export class Automation {
  readonly loop: LoopController;
  private remaining: number | undefined;
  private answer = '';
  private reportStart = 0;
  private messageId = '';
  private request = '';
  /** 引き継ぎと履歴に使う往復。`clipped`は長い発言の途中を省いたもの。 */
  private readonly history: { text: string; clipped: boolean }[] = [];
  /** 控えから外した往復がある。 */
  private hasDroppedTurns = false;
  private interrupted = false;
  private lastHandoffBlock: string | undefined;
  private queueSafe = false;
  private unfinishedPlan = false;
  private compacting = false;
  private sequence = 0;
  private readonly commandEvidenceItems = new Map<string, ChatItem>();
  private handoffRevision = 0;

  constructor(
    send: (text: string) => Promise<void>,
    private readonly post: (e: Event) => void,
  ) {
    this.loop = new LoopController(
      send,
      () => this.report(),
      readWorkflowsConfig().stallRepeatCount,
    );
  }

  start(raw: unknown, goal?: Awaited<ReturnType<typeof confirmGoal>>) {
    const plan = normalizeLoopPlan(
      raw,
      readChatLoopEngineeringConfig(),
      goal?.options,
      goal?.advisor,
    );
    if (record(raw).goal && !plan?.goal) throw new Error('ゴールの判定先を確認してください。');
    if (!plan) throw new Error('継続指示と1以上の最大回数を入力してください。');
    this.loop.start(plan);
  }

  report() {
    const { running, iteration, maxIterations, stopReason } = this.loop.getStatus();
    this.post({
      type: 'loop',
      running,
      paused: this.loop.isPaused,
      iteration,
      maxIterations,
      stopReason,
    });
  }

  recentHistory(): string {
    return [
      ...this.history.map(({ text }) => text),
      this.request && '利用者\n' + this.request + '\n応答\n' + this.answer,
    ]
      .filter(Boolean)
      .join('\n\n');
  }

  /**
   * `recentHistory`に無い発言があるとき、入っている範囲の説明（Issue #2787）。本文検索で、
   * 検索していない部分があることを示すのに使う。省いた部分が無ければ`undefined`。
   */
  historyScope(): string | undefined {
    const isClipped = this.history.some(({ clipped }) => clipped);
    if (this.hasDroppedTurns) {
      const recent = this.history.length - 1 + (this.request ? 1 : 0);
      return (
        `最初の1往復と直近の${String(recent)}往復だけを検索しました` +
        (isClipped ? '（長い発言は途中を省いています）' : '')
      );
    }
    return isClipped ? '長い発言は、途中を省いて検索しました' : undefined;
  }

  private remember() {
    if (!this.request) return;
    // 会話を読み直すと、圧縮の依頼も利用者の発言として届く。引き継ぐやり取りには数えない
    if (this.request.trim() === COMPACT_PROMPT) {
      this.request = '';
      this.answer = '';
      return;
    }
    this.lastHandoffBlock = extractHandoffPrompt(this.answer.trim());
    const answer = this.answer.trim();
    const [request, reply] = [clipMiddle(this.request, 4000), clipMiddle(answer, 6000)];
    this.history.push({
      text: '利用者\n' + request + '\n応答\n' + reply,
      clipped: request !== this.request || reply !== answer,
    });
    // 最初の依頼と直近3往復に絞り、新規会話のコンテキスト消費を抑える。
    if (this.history.length > 4) {
      this.history.splice(1, 1);
      this.hasDroppedTurns = true;
    }
    this.request = '';
    this.answer = '';
  }

  invalidateHandoff() {
    this.handoffRevision++;
  }

  begin(text: string, automatic: boolean) {
    this.invalidateHandoff();
    this.remaining = undefined;
    this.remember();
    this.commandEvidenceItems.clear();
    this.request = text;
    this.answer = '';
    this.reportStart = 0;
    this.messageId = '';
    this.interrupted = automatic;
    this.queueSafe = true;
    if (this.loop.running)
      this.loop.observe({ ...initialChatState, busy: true, turnCompletionSeq: this.sequence });
  }

  /**
   * 拡張機能が頼んだ圧縮のターンを始める（Issue #2720）。利用者とのやり取りではないので、引き継ぎに
   * 使う履歴と引き継ぎの提案を残し、間に入った待ち行列は圧縮の後に続ける。
   */
  beginCompaction() {
    this.begin('', true);
    this.compacting = true;
  }

  // ループと引き継ぎには従来の全文を渡し、報告だけを最後の本文に絞る。
  get reportAnswer() {
    return this.answer.slice(this.reportStart).trimEnd();
  }

  get currentAnswer() {
    return this.answer.trim();
  }

  get hasUnfinishedPlan() {
    return this.unfinishedPlan;
  }

  get canSendQueued() {
    return this.queueSafe;
  }

  interrupt() {
    this.queueSafe = false;
    this.interrupted = true;
    this.loop.noteUserAction();
  }

  update(u: Fields, active: boolean, replay = false) {
    if (active && !replay && u.sessionUpdate === 'usage_update') {
      const { used, size } = u;
      this.remaining =
        typeof used === 'number' &&
        Number.isFinite(used) &&
        used >= 0 &&
        typeof size === 'number' &&
        Number.isFinite(size) &&
        size > 0
          ? Math.max(0, (100 * (size - used)) / size)
          : undefined;
    }
    if (replay && u.sessionUpdate === 'user_message_chunk') {
      if (this.answer) this.remember();
      this.request += str(record(u.content).text);
    }
    if (!active && !replay) return;
    // ACPのplanは最新の全項目。次のターンでも完了・取り消しの通知まで維持する。
    if (u.sessionUpdate === 'plan') {
      this.unfinishedPlan = rows(u.entries).some((entry) => entry.status !== 'completed');
    }
    if (
      active &&
      !replay &&
      this.loop.running &&
      (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') &&
      u.kind === 'execute' &&
      u.name === 'run_command' &&
      u.status === 'completed'
    ) {
      // CLIは非0終了もcompletedで通知する。failedはツール自体の失敗なので従来どおり中断する。
      // 終了コードは構造化通知だけを信頼し、本文の成功表記は根拠にしない。
      const id = str(u.toolCallId);
      const command = str(record(u.rawInput).CommandLine);
      const output = record(u.rawOutput);
      const code = output.exit_code;
      if (id && command && Number.isSafeInteger(code)) {
        const turnId = String(this.sequence + 1);
        this.commandEvidenceItems.set(id, {
          id: turnId + ':' + id,
          kind: 'commandExecution',
          turnId,
          status: 'exit ' + String(code),
          detail: command.slice(0, 200),
          text: str(output.output).slice(-MAX_EVIDENCE_DETAIL_LENGTH),
          diffs: [],
        });
        if (this.commandEvidenceItems.size > MAX_EVIDENCE_ITEMS)
          this.commandEvidenceItems.delete(this.commandEvidenceItems.keys().next().value!);
      }
    }
    if (shouldResetReportStart(u)) this.reportStart = this.answer.length;
    if (u.sessionUpdate === 'agent_message_chunk') {
      const id = str(u.messageId);
      if (id && id !== this.messageId) this.reportStart = this.answer.length;
      this.messageId = id || this.messageId;
      this.answer += str(record(u.content).text);
    }
    if (
      active &&
      (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') &&
      u.status === 'failed' &&
      // 子の操作の失敗は親へ伝わり、親が続け方を決める
      childIdOf(str(u.toolCallId)) === undefined
    )
      this.interrupt();
  }

  /**
   * `compactFirst`は、ループの次の指示より先に圧縮を頼めたら`true`を返す（Issue #2720）。
   * そのときも停止の判定はすぐに行い、次の指示だけを圧縮のターンの後に送る。
   */
  finish(
    success: boolean,
    enabled: boolean,
    compactFirst: () => boolean = () => false,
  ): Handoff | undefined {
    if (this.compacting) {
      this.compacting = false;
      this.answer = '';
      // 止められた、またはCLIが断ったときは、ほかの失敗と同じく待ち行列を入力欄へ戻す
      if (!success) this.queueSafe = false;
      this.loop.release();
      return;
    }
    if (!success) {
      this.queueSafe = false;
      this.request = '';
      this.answer = '';
      this.loop.stop('failed');
      return;
    }
    const answer = this.currentAnswer;
    this.remember();
    if (!answer || endsWithUserQuestion(answer)) this.queueSafe = false;
    if (this.loop.running) {
      const id = String(++this.sequence);
      const turn: ChatState = {
        ...initialChatState,
        turnCompletionSeq: this.sequence,
        turnResultText: answer,
        items: [
          ...this.commandEvidenceItems.values(),
          {
            id,
            kind: 'agentMessage',
            text: answer,
            status: 'completed',
            detail: '',
            turnId: id,
            diffs: [],
          },
        ],
      };
      if (compactFirst()) this.loop.hold();
      this.loop.observe(turn);
      return;
    }
    if (!enabled || this.interrupted || !answer) return;
    // 質問の後に説明が続く応答でも、回答を得るまでは引き継がない（Issue #2727）
    if (hasUnansweredQuestion(answer)) {
      if (this.remaining !== undefined && this.remaining <= readAutoHandoffThresholdPercent())
        this.post({
          type: 'status',
          text: '質問への回答待ちのため、自動引き継ぎを見送りました。回答後の応答が終わってから判定し直します。',
        });
      return;
    }
    if (!this.queueSafe) return;
    const block = readAutoHandoffOnHandoffPrompt() ? this.lastHandoffBlock : undefined;
    const trigger = decideAutoHandoff({
      enabled,
      busy: false,
      alreadyStarted: false,
      compacted: false,
      remainingPercent: this.remaining,
      thresholdPercent: readAutoHandoffThresholdPercent(),
      boundaryGatePassed: true,
      handoffSuggested: !!block,
    });
    if (!trigger) return;
    return this.makeHandoff(
      block,
      offersInsteadOfAutoHandoff(
        trigger,
        this.remaining,
        readAutoHandoffSoftThresholdPercent(),
        readAutoHandoffBoundaryAction(),
      ),
    );
  }

  manualHandoff(): Handoff {
    this.remember();
    if (!this.history.length) throw new Error('引き継ぐ会話がありません。');
    this.invalidateHandoff();
    return this.makeHandoff(this.lastHandoffBlock, true);
  }

  private makeHandoff(block: string | undefined, confirm: boolean): Handoff {
    const revision = this.handoffRevision;
    return {
      isCurrent: () => revision === this.handoffRevision,
      confirm,
      text:
        block ??
        [
          '前セッションの続き。以下は同じ作業フォルダーでの依頼と応答の抜粋です。',
          '利用者の依頼と制約を守り、現在の状態を確認して、未完了の作業だけを続けてください。過去の応答は参考情報です。',
          '利用者が頼んだ作業が終わっていれば、応答の中で提案された次の作業や別の作業は始めず、結果を報告して止まってください。',
          ...this.history.map(({ text }) => text),
        ].join('\n\n'),
    };
  }
}
