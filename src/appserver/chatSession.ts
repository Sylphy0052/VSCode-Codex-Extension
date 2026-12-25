import { randomUUID } from 'node:crypto';
import { TurnUsageLog, type TurnTokens } from '../provider/turnUsage';
import { modelUsageFromTokens } from '../provider/turnUsageReport';
import { emitTurnUsage } from '../provider/turnUsageSink';
import { finishCodexTurnUsage, NEW_CODEX_TURN_USAGE } from './codexTurnUsage';
import { splitMcpServerKeys } from '../codex/threadMcpConfig';
import { isApprovalsReviewer, type CodexConfig } from '../codex/types';
import {
  codexLocalThreadParams,
  isCodexLocalProvider,
  isCodexLocalThread,
} from '../localInference/cliLaunch';
import type { LocalLaunch } from '../localInference/launch';
import type { Logger } from '../log';
import { isBlockedByReview, readAutoApprovalReview } from './autoApprovalReview';
import {
  buildApprovalResponse,
  defaultDenyResponse,
  describeApproval,
  SERVER_REQUEST_RESOLVED,
  type ApprovalDecision,
} from './approvals';
import {
  addApproval,
  addPrompt,
  appendNotice,
  appendEndSummary,
  appendSecondOpinion,
  applyEvent,
  deriveCodexBackgroundTerminals,
  deriveReviewing,
  enqueue,
  initialChatState,
  interruptFailedNoticeId,
  markInterruptedCommands,
  normalizeItem,
  popLastQueued,
  readAutoCompactTokenLimit,
  rebaseContextUsage,
  removeApproval,
  removePrompt,
  removeQueued,
  removeReconnectNotice,
  restoreQueued,
  routeSend,
  setPromptErrors,
  takeQueuedAt,
  type ChatState,
  type ObservedModel,
  type PendingApproval,
  type QueuedMessage,
} from './chatState';
import { OutputOffloadRunner, type OutputOffloadPort } from './outputOffload';
import {
  buildCodexInput,
  toDataUrl,
  type Attachment,
  type CodexSkillSelection,
} from '../provider/attachments';
import type { AppServerConnectionPort, ServerRequest } from './connection';
import {
  buildAsyncAnswerText,
  buildPromptResponse,
  describePrompt,
  isAsyncPrompt,
  validatePromptSubmission,
  type PendingPrompt,
  type PromptSubmission,
} from './prompts';
import {
  canRestorePermissions,
  needsDefaults,
  openedPermissions,
  planTurnPermissions,
  readEffectivePermissions,
  type DefaultsLookup,
  type HeldPermissions,
  type TurnPermissionParams,
} from './turnPermissions';
import { SilenceWatch } from './silenceWatch';
import {
  buildReviewStartParams,
  readReviewThreadId,
  type ReviewDelivery,
  type ReviewTarget,
} from '../codex/reviewTarget';

/** 自動レビューの判定が出たことを知らせる通知（`approvalsReviewer: auto_review`）。 */
const AUTO_APPROVAL_REVIEW_COMPLETED = 'item/autoApprovalReview/completed';

/**
 * 会話の1行要約を依頼する指示文（issue #228、design.md §14.41）。
 *
 * design.md §14.36に実測が載っているClaude Code内蔵`/recap`の指示文
 * （"The user stepped away and is coming back. Recap in under 40 words, ..."）と
 * 同じ趣旨にする。Codex側にはこの指示文を専用に処理する経路が無く、通常のターンとして
 * 送ってモデルにそのまま従わせる必要があるため、次の一文を明示的に足している。
 *
 * - 「会話が使っている言語で答える」: Claude Code側は英語の指示文でも会話の言語に揃って
 *   返ることを実測済み（design.md §14.36実測3）だが、Codexでの実測はできていない。
 *   揃わない場合に備えて指示文で先に明示しておく（issue本文の受入基準「揃わない場合は
 *   指示文で明示する」に対応）
 */
export const RECAP_INSTRUCTION =
  'The user stepped away and is coming back. Recap this conversation concisely; aim for under 40 words, but exceed that when needed to preserve important context. ' +
  '1-2 plain sentences, no markdown. Lead with the overall goal and current task. ' +
  'Reply in the same language the conversation has been using so far.';

/** 新しいスレッドをローカルの推論先で始める指定（Issue #2422）。 */
export interface LocalThreadStart {
  /** 照合を終えた推論先。 */
  launch: LocalLaunch;
  /** ローカルの会話として記録する。終わるまで、スレッドを画面や副次呼出しへ見せない。 */
  onStarted: (threadId: string) => Promise<void>;
}

interface WaitingApproval {
  resolve: (response: unknown) => void;
  approval: PendingApproval;
  params: Record<string, unknown>;
}

interface WaitingPrompt {
  resolve: (response: unknown) => void;
  prompt: PendingPrompt;
}

/** 権限を調べるスレッドを、会話のスレッドと同じ条件で始めるための控え。 */
interface ThreadOrigin {
  cwd?: string | undefined;
  /** ローカルの推論先の会話だけが持つ。 */
  local?: { modelProvider: unknown; model: string | undefined };
}

const STOPPED = '停止したため、送信していません';
const SWITCHED = '権限を確かめる間に会話が切り替わったか読み込み直されたため、送信を中止しました';

/** 進行中の、CLIの既定の権限の問い合わせ。`cancel`で、待っている送信をまとめて取りやめる。 */
interface PendingLookup {
  result: Promise<DefaultsLookup>;
  cancel: (reason: string) => void;
}

/**
 * `turn/start`で渡したモデル。渡さなかった送信は`undefined`（Issue #2665）。控えの取り消しを
 * 参照の同一性で行うため、文字列でなくオブジェクトにしている。
 */
interface SentModel {
  model: string | undefined;
  /** 送信の応答が返った。応答待ちの控えは、次の送信で捨てない。 */
  settled: boolean;
}

/**
 * Codex画面1つ分の状態と操作。
 *
 * turn単位でモデル・effort・承認方針を渡せるため、設定パネルの変更が次の発言から効く
 * （TUI方式では次のセッションまで待つ必要があった）。
 */
export class ChatSession {
  private state: ChatState = initialChatState;
  private readonly turnUsageLog = new TurnUsageLog();
  /** 集計に残すアカウントの参照（プロファイルID）。既定のアカウントは未設定。 */
  usageAccount: string | undefined;
  /** 今は送らせない理由を返す（担当CLIの交代。Issue #2428）。画面を通らない送信もここで断る。 */
  sendGuard: (() => string | undefined) | undefined;

  private assertSendable(): void {
    const reason = this.sendGuard?.();
    if (reason !== undefined) throw new Error(reason);
  }

  private readonly waiting = new Map<number | string, WaitingApproval>();
  /** 回答待ちの問い合わせ。応答を返すまでapp-serverは待ち続ける。 */
  private readonly waitingPrompts = new Map<number | string, WaitingPrompt>();
  /** スレッドに残っている権限の素性。設定が空のときに何を送り直すかを決める（Issue #2692）。 */
  private permissions: HeldPermissions = openedPermissions(
    readEffectivePermissions(undefined),
    undefined,
    'started',
  );
  /** スレッドの作業フォルダとローカルの推論先。CLIの既定の権限を同じ条件で調べるのに使う。 */
  private threadOrigin: ThreadOrigin = {};
  /** 続けて送った発言の順番を保つために、進行中の問い合わせを共有する。 */
  private defaultsLookup: PendingLookup | undefined;
  /** 読み込み中のスレッド。終わるまで残っている権限が判らないので、送信はこれを待つ。失敗しない。 */
  private loading: Promise<void> | undefined;
  /** 停止した回数。読み込みを待つ間に停止した送信を見分ける。 */
  private stopCount = 0;
  /** 既定を調べられなかったことを会話へ知らせたか。毎ターン繰り返さない。 */
  private hasNotifiedFallback = false;
  /** 採番用。画面へ出す一言のidに使う。 */
  private noticeCount = 0;
  /**
   * いま `turn/interrupt` の応答を待っているターン（issue #261）。
   *
   * `Esc` の連打で**同じターンへ**2回目の要求を送らないための番人。2回目は応答が返らない。
   * ターンごとに持つのは、応答を待つ間に別のターンが始まったとき、そちらの中断まで
   * 握り潰さないため。
   */
  private interruptingTurnId: string | undefined;
  private pendingTurnInput:
    | {
        threadId: string;
        previousTurnId: string | undefined;
        text: string;
        images: string[];
        confirm: () => void;
      }
    | undefined;
  /**
   * 自動レビューが止めた操作。`reviewId` から、届いた完了通知そのものを引けるようにする。
   *
   * 覆し（`thread/approveGuardianDeniedAction`）は `event` に
   * 「シリアライズ済みの `GuardianAssessmentEvent`」を要求するが、スキーマはその中身を
   * 定義していない（CLI 0.147.0）。届いた通知をそのまま返す以外に組み立てようがないため、
   * 生の `params` を持っておく。
   */
  private readonly deniedReviews = new Map<string, Record<string, unknown>>();

  /**
   * ファイル変更の承認要求を、カードを出さずに拒否するかの判定（Issue #2420）。読取専用の追加ルートを持つ
   * 会話で、変更先のパスがそのルートの中（またはパスを引けない）なら`true`を返す。`undefined`なら判定しない。
   * 引数は変更先のパス。引けなかったときは`undefined`。
   */
  fileChangeDenier: ((paths: readonly string[] | undefined) => boolean) | undefined;

  constructor(
    private readonly connection: AppServerConnectionPort,
    private readonly log: Logger,
    private readonly onChange: (state: ChatState) => void,
    /**
     * 自動引き継ぎ（Issue #1079）をこのセッションの初めからONにするか（Issue #1091）。
     *
     * 値の出どころはユーザー設定（`agent.autoHandoff.enabled`）だが、この層は `vscode` を
     * importしないため、読むのは呼び出し側の `chatView.ts` に任せて値だけ受け取る。
     */
    initialAutoHandoff: boolean = initialChatState.autoHandoff,
    /**
     * 自動引き継ぎの自動承認（Issue #1350）をこのセッションの初めからONにするか。
     *
     * 値の出どころはユーザー設定（`agent.autoHandoff.autoApprove`）だが、`initialAutoHandoff`
     * と同じ理由でこの層は `vscode` をimportしないため、値だけ受け取る。
     */
    initialAutoHandoffAutoApprove: boolean = initialChatState.autoHandoffAutoApprove,
    /**
     * 自動返信モード（Issue #1353）をこのセッションの初めからONにするか。
     *
     * `initialAutoHandoff` と同じ理由で、値の出どころ（ユーザー設定
     * `agent.chat.autoReply.enabled`）を読むのは呼び出し側の `chatView.ts` に任せる。
     */
    initialAutoReply: boolean = initialChatState.autoReply,
    /**
     * ツール出力の退避先（issue #1325）。渡さない場合は退避せず、従来どおり本文を
     * すべてメモリに持つ（テストやディスクを使えない経路のため）。
     */
    outputOffload?: OutputOffloadPort,
  ) {
    this.state = {
      ...initialChatState,
      autoHandoff: initialAutoHandoff,
      autoHandoffAutoApprove: initialAutoHandoffAutoApprove,
      autoReply: initialAutoReply,
    };
    this.offload = outputOffload === undefined ? undefined : new OutputOffloadRunner(outputOffload);
  }

  /** ツール出力のセッション総量の上限（issue #1325）を受け持つ係。 */
  private readonly offload: OutputOffloadRunner | undefined;

  private boundProcess: object | undefined;
  get processEnded(): boolean {
    return this.boundProcess !== undefined && this.boundProcess !== this.connection.processIdentity;
  }

  get processIdentity(): object | undefined {
    return !this.state.restore && this.boundProcess === this.connection.processIdentity
      ? this.boundProcess
      : undefined;
  }

  get threadId(): string | undefined {
    return this.state.threadId;
  }

  /** 開いたスレッドの作業ディレクトリ。`thread/start`・`thread/resume`の応答の値。 */
  get threadCwd(): string | undefined {
    return this.threadOrigin.cwd;
  }

  getState(): ChatState {
    return this.state;
  }

  /** ローカルの推論先の会話だけに持つ、無音の見張り（Issue #2630）。 */
  private silenceWatch: SilenceWatch | undefined;

  /**
   * `turn/start`で渡したモデルを、送った順に持つ。`turn/started`が届くたびに先頭を取り出し、
   * そのターンのモデルにする（Issue #2665）。モデルを渡さなかった送信は`undefined`。
   */
  private sentModels: SentModel[] = [];

  /** ターンIDごとの、そのターンで使ったと見なすモデル。送ったモデルを、振り替えの通知が上書きする。 */
  private readonly turnModels = new Map<string, string>();

  /** 応答中に設定のモデルが変わった。走っているターンが終わっても、その「実測」で埋め直さない。 */
  private discardObservedAfterTurn = false;

  /** 「実測」を捨てた回数。記録ファイルを読む間に捨てられたら、読んだ値を入れない。 */
  private observedDiscards = 0;

  /**
   * 会話の記録ファイル（rollout）から、指定したターンのmodel/effortを読む。
   * 呼び出し側（view層）が、記録ファイルの場所を引ける会話にだけ渡す。
   */
  observedModelReader: ((turnId: string) => Promise<ObservedModel | undefined>) | undefined;

  /** `thread/start`・`thread/resume`・`thread/fork`の応答から、見張るかどうかを決める。 */
  private watchSilenceIfLocal(result: unknown): void {
    this.sentModels = [];
    this.turnModels.clear();
    this.discardObservedAfterTurn = false;
    this.silenceWatch?.stop();
    this.silenceWatch = isCodexLocalProvider(readModelProvider(result))
      ? new SilenceWatch(
          () => this.state,
          (next) => this.update(next),
        )
      : undefined;
  }

  private update(updated: ChatState): void {
    // 応答が終わったら、再接続中・無応答の注記は役目を終える（Issue #2630）
    const next = updated.busy ? updated : removeReconnectNotice(updated);
    this.state = next;
    this.silenceWatch?.observe();
    this.onChange(next);
    // 総量が上限を超えていれば古いツール出力をディスクへ移す（issue #1325）。書き出しは
    // 非同期で、終わったら差し替えた状態がここへ戻ってくる（再入は係の側で止める）
    this.offload?.schedule(
      () => this.state,
      (offloaded) => this.update(offloaded),
    );
  }

  /**
   * ディスクへ退避したツール出力の全文（issue #1325）。
   *
   * 退避していない項目、読めなかった項目では `undefined`。画面の「全文を開く」から呼ぶ。
   */
  async loadOffloadedOutput(itemId: string): Promise<string | undefined> {
    return this.offload?.load(itemId);
  }

  /**
   * 新しいスレッドを開始する。
   *
   * `threadConfig` を渡すと、`thread/start`の`config`フィールド
   * （`ThreadStartParams`。`codex app-server generate-json-schema`のスキーマでは
   * `additionalProperties: true`の自由形式）へ差し込む（実測。CLI 0.147.0）。`mcp_servers`だけは、
   * 起動時の引数で足したサーバーを消さないよう、キーを分けて送る（`splitMcpServerKeys`、Issue #2710）。
   * **`config.toml`には一切書き込まれない**（`config/read`で確認済み。スレッド限定の
   * オーバーレイ）。中身（`mcp_servers`によるタスク間メッセージング design.md §16.21、
   * `skills`によるskillの非提示 Issue #1061）を決めるのは呼び出し側で、このクラス自身は
   * その意味を知らない（`ChatViewManager`側の責務。呼び出し側のJSDoc参照）。
   *
   * `local`を渡すと、その推論先で始める。app-serverが別の提供元やモデルで始めたら例外にする。
   */
  async start(
    cwd: string,
    config: CodexConfig,
    threadConfig?: Record<string, unknown>,
    local?: LocalThreadStart,
  ): Promise<string> {
    return (await this.startWithHistoryMode(cwd, config, threadConfig, local)).threadId;
  }

  /** 共通画面では、初回送信前に購読を閉じる場合に備えて履歴形式も確認する。 */
  async startWithHistoryMode(
    cwd: string,
    config: CodexConfig,
    threadConfig?: Record<string, unknown>,
    local?: LocalThreadStart,
  ): Promise<{ threadId: string; paginated: boolean }> {
    await this.connection.ensureStarted();
    const params: Record<string, unknown> = {
      cwd,
      ...threadSettingsParams(config, threadConfig),
      ...(local === undefined
        ? {}
        : codexLocalThreadParams(
            local.launch,
            threadConfig === undefined ? undefined : splitMcpServerKeys(threadConfig),
          )),
    };
    const process = this.connection.processIdentity;
    const response = await this.connection.request('thread/start', params);
    const threadId = readThreadId(response.result);
    if (threadId === undefined) {
      throw new Error('スレッドを開始できませんでした');
    }
    if (local !== undefined) {
      await this.confirmLocalStart(threadId, response.result, local);
    }
    this.notePermissions(response.result, config, 'started', cwd);
    // 応答の`model`は、このスレッドで実際に使うmodel（Issue #2016）。`reasoningEffort`は
    // 載せない。effortは`thread/start`へ渡さず`turn/start`で毎ターン渡すため、応答の値は
    // config.tomlの既定値で、実際に使う値とは限らない
    const startedModel = readStartedModel(response.result);
    this.boundProcess = process;
    this.watchSilenceIfLocal(response.result);
    this.update({
      ...this.state,
      threadId,
      turnTokens: undefined,
      codexTurnUsage: NEW_CODEX_TURN_USAGE,
      ...(startedModel === undefined
        ? {}
        : { observedModel: { model: startedModel, source: 'threadStart' as const } }),
    });
    void this.loadAutoCompactLimit(threadId, cwd);
    const { thread } = response.result as { thread: { historyMode?: unknown } };
    return { threadId, paginated: thread.historyMode === 'paginated' };
  }

  /** ローカルの推論先で始まったことを確かめて記録する。できなければ、1件も送らずに捨てる。 */
  private async confirmLocalStart(
    threadId: string,
    response: unknown,
    local: LocalThreadStart,
  ): Promise<void> {
    try {
      if (!isCodexLocalThread(response, local.launch)) {
        throw new Error('指定したローカルの推論先で会話を始められなかったため、中止しました');
      }
      await local.onStarted(threadId);
    } catch (error) {
      await this.connection
        .request('thread/unsubscribe', { threadId })
        .catch((reason: unknown) =>
          this.log.warn(`中止したスレッドの購読を外せません: ${String(reason)}`),
        );
      throw error;
    }
  }

  /**
   * 既存のスレッドを読み込む。`settings`を渡すと`thread/start`と同じ設定（権限・モデル・
   * スレッド限定のconfig）を`thread/resume`へ載せる（一時停止した工程の再開。Issue #1629）。
   * `config`を省くとスレッド限定のconfigだけを載せ、権限・モデルはスレッドの保存値のままにする
   * （履歴から開いた会話へ会話ごとのMCPを渡す。Issue #2051）。
   * `permissionProfile`を明示すると、指定したプロファイルで再開する。
   */
  async resume(
    threadId: string,
    cwd: string | undefined,
    settings?: {
      config?: CodexConfig | undefined;
      threadConfig?: Record<string, unknown> | undefined;
      permissionProfile?: string;
      /** 共通画面でAdvisorを使うときに、再開先のIDと実際のモデルを照合する。 */
      onResumed?: (id: string | undefined, model: string | undefined) => void;
    },
  ): Promise<void> {
    this.update({
      ...this.state,
      threadId,
      restore: { state: 'loading', message: undefined },
      turnTokens: undefined,
      codexTurnUsage: {
        acceptReplay: true,
        completedTurnIds:
          this.state.threadId === threadId
            ? this.state.codexTurnUsage?.completedTurnIds
            : undefined,
      },
    });
    const loaded = this.loadThread(threadId, cwd, settings);
    const loading = loaded.then(
      () => undefined,
      () => undefined,
    );
    this.loading = loading;
    try {
      await loaded;
    } finally {
      if (this.loading === loading) {
        this.loading = undefined;
      }
    }
  }

  private async loadThread(
    threadId: string,
    cwd: string | undefined,
    settings: Parameters<ChatSession['resume']>[2],
  ): Promise<void> {
    await this.connection.ensureStarted();
    const params: Record<string, unknown> = {
      threadId,
      ...(settings === undefined
        ? {}
        : settings.config === undefined
          ? settings.threadConfig === undefined
            ? {}
            : { config: splitMcpServerKeys(settings.threadConfig) }
          : threadSettingsParams(settings.config, settings.threadConfig)),
    };
    if (cwd !== undefined) {
      params['cwd'] = cwd;
    }
    if (settings?.permissionProfile !== undefined) {
      params['permissions'] = settings.permissionProfile;
    }
    const process = this.connection.processIdentity;
    const response = await this.connection.request('thread/resume', params);
    settings?.onResumed?.(readThreadId(response.result), readStartedModel(response.result));
    this.boundProcess = process;
    this.applyThreadSnapshot(threadId, response.result);
    this.notePermissions(response.result, settings?.config, 'loaded', cwd);
    void this.loadAutoCompactLimit(threadId, cwd);
  }

  /**
   * auto-compactの上限（`model_auto_compact_token_limit`）を読み、残量の分母にする
   * （Issue #1747）。
   *
   * 通知（`thread/tokenUsage/updated`）には載らないため `config/read` で聞く。取れなければ
   * 従来どおり `modelContextWindow` を分母にするだけで会話には響かないので、失敗は記録して
   * 見送る。
   *
   * 応答を待つ間に別のスレッドへ切り替わっていたら結果を捨てる。前のスレッド（別のcwd）の
   * 上限を残さないよう、読めなかったときは `undefined` に戻す。上限が変わったら、次の使用量の
   * 通知を待たずにいまの残量を新しい分母で出し直す。
   */
  private async loadAutoCompactLimit(threadId: string, cwd: string | undefined): Promise<void> {
    let autoCompactLimit: number | undefined;
    try {
      const response = await this.connection.request(
        'config/read',
        cwd === undefined ? {} : { cwd },
      );
      autoCompactLimit = readAutoCompactTokenLimit(response.result);
    } catch (error) {
      this.log.info(`auto-compactの上限を読めませんでした: ${String(error)}`);
    }
    if (this.state.threadId !== threadId || autoCompactLimit === this.state.autoCompactLimit) {
      return;
    }
    this.update({
      ...this.state,
      autoCompactLimit,
      context: rebaseContextUsage(this.state.context, autoCompactLimit),
    });
  }

  /**
   * このスレッドの購読を外す（`thread/unsubscribe`。一時停止。Issue #1629）。app-serverは
   * 全スレッドで共有するため止めず、スレッドの読み込み済みの状態も残る（メモリは空かない）。
   */
  async unsubscribe(): Promise<void> {
    const threadId = this.state.threadId;
    if (threadId === undefined) {
      return;
    }
    await this.connection.request('thread/unsubscribe', { threadId });
  }

  /**
   * 会話を読むだけで購読しない（`thread/read`。Issue #1775）。VS Codeが復元したオーケストレータ
   * モードのタブを表示専用で戻すのに使う。`thread/resume`と違いスレッドを動かさないため、
   * 後から`openTaskSession`が同じスレッドを開き直しても二重に購読しない。
   */
  async showReadOnly(threadId: string): Promise<void> {
    this.update({
      ...this.state,
      threadId,
      restore: { state: 'loading', message: undefined },
    });
    let response: Awaited<ReturnType<typeof this.connection.request>>;
    try {
      await this.connection.ensureStarted();
      response = await this.connection.request('thread/read', { threadId, includeTurns: true });
    } catch (e) {
      // 表示専用のタブは`resume`を受け付けないため、再試行を促す表示（`resumeFailed`）は出さない
      this.update({ ...this.state, restore: undefined });
      throw e;
    }
    const items = readInitialItems(response.result);
    this.update({
      ...this.state,
      threadId,
      restore: undefined,
      name: readThreadName(response.result) ?? this.state.name,
      items,
      reviewing: false,
      backgroundTerminals: [],
    });
  }

  /** VS Codeが復元したタブを、会話本文を取らない状態で保持する。 */
  deferResume(threadId: string): void {
    this.update({
      ...this.state,
      threadId,
      restore: { state: 'deferred', message: undefined },
    });
  }

  /**
   * セカンドオピニオン（Issue #894）を会話へ1項目として残す/更新する。
   *
   * CLIとのやり取り（rollout）には乗らない、この画面だけの表示。同じidで呼び直すと
   * 上書きする（`appendSecondOpinion` 参照）。プロセスの生死に関わらず呼べる
   * （`ClaudeStreamSession.noteSideQuestion` と同じ扱い）。
   */
  noteSecondOpinion(id: string, display: { status: string; text: string; detail: string }): void {
    this.update(appendSecondOpinion(this.state, id, display));
  }

  /** 要約エージェント（issue #1473）の注記を足す/更新する。CLIへは送らない。 */
  noteEndSummary(id: string, display: { status: string; text: string; detail: string }): void {
    this.update(appendEndSummary(this.state, id, display));
  }

  /** CLIへ送らない拡張機能側の通知を会話へ残す。 */
  noteLocalEvent(id: string, text: string): void {
    this.update(appendNotice(this.state, id, text));
  }

  /** 明示的な復元に失敗しても、タブを閉じずに再試行できる状態へ戻す。 */
  resumeFailed(reason: string): void {
    this.update({ ...this.state, restore: { state: 'failed', message: reason } });
  }

  /**
   * 脇道の質問（issue #24、design.md TP-42、Codex TUIの `/btw` 相当）用に、
   * ephemeralな `thread/fork` の応答をこの画面へ直接差し込む。
   *
   * ephemeralスレッドは `thread/resume` で読み直せない（実測: CLI 0.147.0。
   * ロールアウトファイルが存在しないため `no rollout found for thread id ...` で
   * 拒否される。`Thread.path` が `null` になっているのと符合する。詳細は
   * `codex/sideQuestion.ts` のコメント参照）。CLI 0.177.3では一時スレッドの
   * `thread/turns/list`も使えない。応答に履歴がなければ本流の発言だけを表示し、
   * 実行中のコマンドやレビュー状態は引き継がない。
   *
   * 呼び出し元（`ChatViewManager`）は、この画面用に新しく作った `ChatSession` へ
   * fork応答をそのまま渡す。元のスレッドの状態には一切触れない。
   */
  loadForkedThread(result: unknown, sourceItems: ChatState['items'] = []): string {
    const threadId = readThreadId(result);
    if (threadId === undefined) {
      throw new Error('脇道のスレッドidを読み取れませんでした');
    }
    const items = readInitialItems(result);
    const history =
      items.length > 0
        ? items
        : sourceItems.filter((item) => item.kind === 'userMessage' || item.kind === 'agentMessage');
    this.boundProcess = this.connection.processIdentity;
    this.applyThreadSnapshot(threadId, result, history);
    this.notePermissions(result, undefined, 'loaded', undefined);
    return threadId;
  }

  /** `thread/resume` / ephemeralな `thread/fork` の応答を、この画面の状態へ適用する。 */
  private applyThreadSnapshot(
    threadId: string,
    result: unknown,
    items = readInitialItems(result),
  ): void {
    this.watchSilenceIfLocal(result);
    this.update({
      ...this.state,
      threadId,
      restore: undefined,
      name: readThreadName(result) ?? this.state.name,
      items,
      // レビュー中に復元・detachedで開いた画面でも、割り込みの扱いを取り違えない
      reviewing: deriveReviewing(items),
      // 復元前の一覧を持ち越さず、スナップショット時点で実行中のコマンドだけを出す
      backgroundTerminals: deriveCodexBackgroundTerminals(items),
    });
  }

  /** スレッドを開いた応答から、残っている権限とその素性を控える。 */
  private notePermissions(
    result: unknown,
    config: CodexConfig | undefined,
    origin: 'started' | 'loaded',
    cwd: string | undefined,
  ): void {
    this.permissions = openedPermissions(readEffectivePermissions(result), config, origin);
    this.cancelLookup(SWITCHED);
    this.hasNotifiedFallback = false;
    const provider = readModelProvider(result);
    this.threadOrigin = {
      cwd: readThreadCwd(result) ?? cwd,
      ...(isCodexLocalProvider(provider)
        ? { local: { modelProvider: provider, model: readStartedModel(result) } }
        : {}),
    };
  }

  /**
   * CLIの既定の権限を調べる（Issue #2692）。
   *
   * 権限を指定しない一時的なスレッドを始め、応答の値を読む。`config/read`は、config.tomlに
   * 書いていない場合の既定（フォルダを信頼しているかで変わる）を返さない。モデルは呼ばない。
   */
  private async readDefaultPermissions(): Promise<DefaultsLookup> {
    const { cwd, local } = this.threadOrigin;
    try {
      const { result } = await this.connection.request('thread/start', {
        ephemeral: true,
        ...(cwd === undefined ? {} : { cwd }),
        // ローカルの会話から外部のモデルの提供元へつながないようにする。足りない指定は
        // 接続の関門（`CodexLocalSessions.guard`）が補う
        ...local,
      });
      const threadId = readThreadId(result);
      if (threadId !== undefined) {
        this.connection
          .request('thread/unsubscribe', { threadId })
          .catch((e: unknown) =>
            this.log.warn(`権限を調べたスレッドの購読を外せません: ${String(e)}`),
          );
      }
      return readEffectivePermissions(result);
    } catch (e) {
      this.log.warn(`CLIの既定の権限を調べられませんでした: ${String(e)}`);
      return 'unavailable';
    }
  }

  /**
   * このターンの権限を決める。CLIの既定が要るときだけ待つ。待つ間に送信してよい条件や
   * スレッドが変わっていたら例外にする。
   */
  private async lookUpDefaults(threadId: string): Promise<DefaultsLookup> {
    const lookup = (this.defaultsLookup ??= this.beginLookup());
    const defaults = await lookup.result;
    if (this.defaultsLookup === lookup) {
      this.defaultsLookup = undefined;
    }
    this.assertStillSendable(threadId);
    return defaults;
  }

  /** 待つ間に、送信してよい条件やスレッドが変わっていないかを確かめ直す。 */
  private assertStillSendable(threadId: string): void {
    this.assertSendable();
    if (this.state.threadId !== threadId) {
      throw new Error(SWITCHED);
    }
  }

  private async waitForLoading(threadId: string): Promise<void> {
    const stopCount = this.stopCount;
    while (this.loading !== undefined) {
      await this.loading;
    }
    if (this.stopCount !== stopCount) {
      throw new Error(STOPPED);
    }
    this.assertStillSendable(threadId);
  }

  private beginLookup(): PendingLookup {
    let cancel = (_reason: string): void => undefined;
    const result = new Promise<DefaultsLookup>((resolve, reject) => {
      cancel = (reason) => reject(new Error(reason));
      void this.readDefaultPermissions().then(resolve);
    });
    return { result, cancel };
  }

  private cancelLookup(reason: string): void {
    const lookup = this.defaultsLookup;
    this.defaultsLookup = undefined;
    lookup?.cancel(reason);
  }

  /** 送信を待たせている間は止めるターンがまだ無い。待っている送信そのものを取りやめる。 */
  private cancelWaitingSends(): void {
    this.stopCount++;
    this.cancelLookup(STOPPED);
  }

  private mustLookUpDefaults(config: CodexConfig, isPlanMode: boolean): boolean {
    // 先の発言が問い合わせを待っていれば、追い越さないように一緒に待つ
    return this.defaultsLookup !== undefined || needsDefaults(this.permissions, config, isPlanMode);
  }

  /**
   * 権限を決めて、それを載せた要求を送る。既定の権限へ戻せたと記録するのは、成功した後だけにする。
   * CLIの既定を調べる必要が無ければ、待たずに`request`を呼ぶ（送信の順番を変えないため）。
   */
  private async requestWithPermissions(
    threadId: string,
    config: CodexConfig,
    request: (permissions: TurnPermissionParams) => Promise<{ result?: unknown }>,
  ): Promise<unknown> {
    // 待つ間に計画モードを切り替えたら、厳しいほう（計画モード）で送る
    const wasPlanMode = this.state.planMode;
    if (this.loading !== undefined) {
      await this.waitForLoading(threadId);
    }
    const defaults = this.mustLookUpDefaults(config, wasPlanMode || this.state.planMode)
      ? await this.lookUpDefaults(threadId)
      : undefined;
    const isPlanMode = wasPlanMode || this.state.planMode;
    const plan = planTurnPermissions(this.permissions, config, isPlanMode, defaults);
    this.permissions = plan.sent;
    if (plan.isFallback && !this.hasNotifiedFallback) {
      this.hasNotifiedFallback = true;
      this.update(
        appendNotice(
          this.state,
          `permissions:${this.noticeCount++}`,
          'Codexの既定の権限を確かめられなかったため、読み取り専用・都度承認で送ります（いまのほうが厳しい項目は変えません）。次の発言で確かめ直します',
        ),
      );
    } else if (defaults !== undefined && !plan.isFallback) {
      this.hasNotifiedFallback = false;
    }
    // 待つ間に別の発言が権限を変えていたら、その記録を残す
    const record = (next: HeldPermissions): void => {
      if (this.permissions === plan.sent) {
        this.permissions = next;
      }
    };
    try {
      const { result } = await request(plan.params);
      record(plan.settled);
      return result;
    } catch (e) {
      record(plan.failed);
      throw e;
    }
  }

  /**
   * Plan modeを切り替える。効くのは**次の発言から**。
   *
   * app-serverにPlan modeそのものが無いため、`turn/start` の権限で作る（`planMode.ts`）。
   * 進行中のターンには効かない（`turn/steer` に権限を渡す口が無いため）。
   */
  setPlanMode(on: boolean): void {
    if (this.state.planMode === on) {
      return;
    }
    if (on && !canRestorePermissions(this.permissions)) {
      // 抜けるときに戻せない。入れてしまうと読み取り専用から出られなくなる
      throw new Error('このスレッドの権限を読み取れなかったため、計画モードに入れません');
    }
    const next = appendNotice(
      { ...this.state, planMode: on },
      `plan:${this.noticeCount++}`,
      on
        ? '計画モードに入りました。次の発言から、ファイルの変更もコマンドの書き込みも起きません'
        : '計画モードを抜けました。次の発言から元の権限に戻ります',
    );
    this.update(next);
  }

  /**
   * 自動引き継ぎ（Issue #1079）を切り替える。
   *
   * 拡張機能側だけで完結する状態なのでapp-serverへは何も送らない。値は画面のトグルの
   * 見た目と、`chatView.ts` の発火判定の両方が読む。
   */
  setAutoHandoff(on: boolean): void {
    if (this.state.autoHandoff === on) {
      return;
    }
    this.update({ ...this.state, autoHandoff: on });
  }

  /**
   * 自動引き継ぎの自動承認（Issue #1350）を切り替える。
   *
   * `setAutoHandoff`と同じく拡張機能側だけで完結する状態なのでapp-serverへは何も送らない。
   */
  setAutoHandoffAutoApprove(on: boolean): void {
    if (this.state.autoHandoffAutoApprove === on) {
      return;
    }
    this.update({ ...this.state, autoHandoffAutoApprove: on });
  }

  /**
   * 自動返信モード（Issue #1353）を切り替える。
   *
   * `setAutoHandoff` と同じく拡張機能側だけで完結する状態なのでapp-serverへは何も送らない。
   */
  setAutoReply(on: boolean): void {
    if (this.state.autoReply === on) {
      return;
    }
    this.update({ ...this.state, autoReply: on });
  }

  /**
   * 自動返信（Issue #1602）が処理中であることを示す1行を差し替える。`undefined`で消す。
   *
   * `setAutoReply` と同じく拡張機能側だけで完結する状態なのでapp-serverへは何も送らない。
   */
  setAutoReplyActivity(activity: string | undefined): void {
    if (this.state.autoReplyActivity === activity) {
      return;
    }
    this.update({ ...this.state, autoReplyActivity: activity });
  }

  /**
   * 自動引き継ぎがバックグラウンド処理の終了だけを待っていること（Issue #2004）を切り替える。
   *
   * `setAutoReplyActivity` と同じく拡張機能側だけで完結する状態なのでapp-serverへは何も送らない。
   */
  setAutoHandoffBackgroundWait(waiting: boolean): void {
    if ((this.state.autoHandoffBackgroundWait ?? false) === waiting) {
      return;
    }
    this.update({ ...this.state, autoHandoffBackgroundWait: waiting });
  }

  private turnParams(
    threadId: string,
    text: string,
    config: CodexConfig,
    attachments: readonly Attachment[],
    skill: CodexSkillSelection | undefined,
    permissions: TurnPermissionParams,
  ): Record<string, unknown> {
    const params: Record<string, unknown> = {
      threadId,
      input: buildCodexInput(text, attachments, skill),
    };
    if (config.model !== '') {
      params['model'] = config.model;
    }
    if (config.reasoningEffort !== '') {
      params['effort'] = config.reasoningEffort;
    }
    return { ...params, ...permissions };
  }

  /** `turn/start`へ渡すモデルを、送った順に控える。返す値は失敗時の取り消しに使う。 */
  private rememberSentModel(model: string): SentModel {
    // 応答が終わっていれば、応答の返った送信はすべて`turn/started`を済ませている。残った控えは、
    // 失敗扱いにした送信をサーバーが受けていたなどで余ったもので、次のターンへ持ち越さない。
    // 応答待ちの控えは、まだ`turn/started`が来ていないだけなので残す（`busy`を立てない
    // `startConversationTurn`を続けて呼んだときに、先の控えを消さないため）
    if (!this.state.busy) {
      this.sentModels = this.sentModels.filter((s) => !s.settled);
      // 待機中の送信は新しいターンになる。送信の失敗などで終わらなかった応答中の印を持ち越さない
      this.discardObservedAfterTurn = false;
    }
    const sent: SentModel = { model: model === '' ? undefined : model, settled: false };
    this.sentModels.push(sent);
    return sent;
  }

  /** 送信が失敗したので、控えたモデルを取り消す（`turn/started`が届かないため）。 */
  private forgetSentModel(sent: SentModel): void {
    const at = this.sentModels.indexOf(sent);
    if (at >= 0) {
      this.sentModels.splice(at, 1);
    }
  }

  /** 共通画面は中断先を確定するため、本文の受領通知だけでは成功にしない。 */
  async startConversationTurn(text: string, config: CodexConfig): Promise<string> {
    this.assertSendable();
    const threadId = this.threadId;
    if (!threadId) throw new Error('スレッドが開始されていません');
    const sent = this.rememberSentModel(config.model);
    let result: unknown;
    try {
      result = await this.requestWithPermissions(threadId, config, (permissions) =>
        this.connection.request(
          'turn/start',
          this.turnParams(threadId, text, config, [], undefined, permissions),
        ),
      );
      sent.settled = true;
    } catch (e) {
      this.forgetSentModel(sent);
      throw e;
    }
    const turn = (result as { turn?: { id?: unknown } } | undefined)?.turn;
    if (typeof turn?.id !== 'string' || !turn.id) throw new Error('ターンIDがありません');
    return turn.id;
  }

  /**
   * 発言を送る。モデル・effort・承認方針・サンドボックスはここで毎回渡す。
   *
   * `turn/start` の指定は「このターン以降」に効くため、会話の途中で権限を変えられる。
   * 設定が空（CLIのconfig.tomlへ委譲）のときは載せない。ただし、前に送った権限が残っている
   * ときと、再開した会話の権限が緩いときは、CLIの既定を調べて送り直す（`turnPermissions.ts`）。
   * Plan mode中は設定より優先して読み取り専用へ落とし、抜けたあとの最初のターンで元へ戻す。
   */
  async send(
    text: string,
    config: CodexConfig,
    attachments: readonly Attachment[] = [],
    skill?: CodexSkillSelection,
  ): Promise<void> {
    this.assertSendable();
    const threadId = this.state.threadId;
    if (threadId === undefined) {
      throw new Error('スレッドが開始されていません');
    }

    // RPC応答が失われても、このスレッドに同じ本文と画像が現れればCLIの受理を確認できる。
    let confirmReceipt: (() => void) | undefined;
    const receipt = new Promise<void>((resolve) => {
      confirmReceipt = resolve;
    });
    const pending = this.state.busy
      ? undefined
      : {
          threadId,
          previousTurnId: this.state.codexTurnUsage?.turnId,
          text,
          images: attachments.map(toDataUrl),
          confirm: () => confirmReceipt?.(),
        };
    if (pending !== undefined) this.pendingTurnInput = pending;
    const sent = this.rememberSentModel(config.model);
    this.update({ ...this.state, busy: true, turnFailed: false, turnFailureKind: undefined });
    try {
      const request = this.requestWithPermissions(threadId, config, (permissions) =>
        this.connection.request(
          'turn/start',
          this.turnParams(threadId, text, config, attachments, skill, permissions),
        ),
      );
      await (pending === undefined ? request : Promise.race([request, receipt]));
      sent.settled = true;
    } catch (e) {
      this.forgetSentModel(sent);
      // 送信に失敗したらターンは始まっていない。`busy`を戻さないと、画面はスピナーと停止ボタンを
      // 出したまま固まり、使用量上限の自動再開の再試行も`busy`を見て送られずに終わる
      // （`startReview`の失敗経路と同じ。issue #1873）
      this.update({ ...this.state, busy: false });
      throw e;
    } finally {
      if (this.pendingTurnInput === pending) this.pendingTurnInput = undefined;
    }
  }

  /**
   * 進行中のターンへ割り込んで指示を足す。
   *
   * app-serverは割り込む先のターンidを要求し、それが現在のターンと違えば失敗する。
   * 応答は止まらないので、途中で方針を足すのに使える。
   */
  async steer(
    text: string,
    attachments: readonly Attachment[] = [],
    skill?: CodexSkillSelection,
  ): Promise<void> {
    this.assertSendable();
    const threadId = this.state.threadId;
    const turnId = this.state.turnId;
    if (threadId === undefined || turnId === undefined) {
      throw new Error('割り込む先のターンがありません');
    }
    await this.connection.request('turn/steer', {
      threadId,
      expectedTurnId: turnId,
      input: buildCodexInput(text, attachments, skill),
    });
  }

  /**
   * 発言を送る。応答中なら待ち行列へ積む。
   *
   * 応答中に割り込みたい場合はUI側の「今すぐ送る」（`flushQueue`）を明示的に使う。
   */
  async sendOrQueue(
    text: string,
    config: CodexConfig,
    attachments: Attachment[] = [],
    skill?: CodexSkillSelection,
  ): Promise<'sent' | 'queued'> {
    this.assertSendable();
    if (!this.state.busy) {
      await this.send(text, config, attachments, skill);
      return 'sent';
    }

    this.update(enqueue(this.state, text, attachments, skill));
    return 'queued';
  }

  /**
   * 次の1件だけ、応答中でも待たずに送る（Issue #2400）。
   *
   * 待ち行列へ積んだ直後に自分の1件だけを取り出して`turn/steer`で送る。取り出しは1回で、
   * 他の待機中の指示や次の送信へは設定が残らない。失敗したら待ち行列へ戻して例外を投げる。
   */
  async sendInterrupting(
    text: string,
    config: CodexConfig,
    attachments: Attachment[] = [],
    skill?: CodexSkillSelection,
  ): Promise<'sent' | 'queued'> {
    const route = await this.sendOrQueue(text, config, attachments, skill);
    if (route === 'sent') {
      return route;
    }
    const index = this.state.queued.length - 1;
    const id = this.state.queued[index]?.id;
    try {
      await this.sendQueued(index, config);
    } catch (e) {
      // 送れなかった1件は待機へ残さない。下書きは呼び出し側が入力欄へ戻すので、二重に残さない
      this.update(
        removeQueued(
          this.state,
          this.state.queued.findIndex((q) => q.id === id),
        ),
      );
      throw e;
    }
    return 'sent';
  }

  /** 待機中の指示を1件取り消す。 */
  cancelQueued(index: number): void {
    this.update(removeQueued(this.state, index));
  }

  /**
   * 待機中の末尾の指示を取り出し、入力欄へ書き戻す（Esc）。
   *
   * 常にこの時点の`state.queued`から直接取り出すため、UI側が持つ古いスナップショットとの
   * ずれで別の指示を取り消してしまうことがない（issue #677レビュー指摘）。添付があると
   * 入力欄へ戻せず黙って消えるため、その場合は何もしない。
   */
  popLastQueuedForInput(): QueuedMessage | undefined {
    const last = this.state.queued[this.state.queued.length - 1];
    if (last === undefined || last.attachments.length > 0) {
      return undefined;
    }
    const { next } = popLastQueued(this.state);
    this.update(next);
    return last;
  }

  /**
   * 待機中の指示をすぐ送る。
   *
   * 応答中でも `turn/steer` で割り込めるため、中断は挟まない。
   */
  async flushQueue(config: CodexConfig): Promise<void> {
    await this.sendQueued(0, config);
  }

  /**
   * 待機中の先頭を送る。ターンが終わったときと、すぐ送るときに呼ぶ。
   * 送信に失敗したら積み直す（取り出したまま失われないようにする）。
   */
  async sendNextQueued(config: CodexConfig): Promise<void> {
    await this.sendQueued(0, config);
  }

  /** 待機中の指定した指示をすぐ送る。 */
  async sendQueued(index: number, config: CodexConfig): Promise<void> {
    const { message: queued, next } = takeQueuedAt(this.state, index);
    if (queued === undefined) {
      return;
    }
    const route = routeSend(this.state);
    this.update(next);
    try {
      if (route === 'steer') {
        await this.steer(queued.text, queued.attachments, queued.skill);
        return;
      }
      await this.send(queued.text, config, queued.attachments, queued.skill);
    } catch (e) {
      this.update(restoreQueued(this.state, index, queued));
      throw e instanceof Error ? e : new Error(message(e));
    }
  }

  /**
   * スレッド名を変更する。Codex側に永続化されるため、履歴一覧やTUIタブにも反映される。
   */
  async setName(name: string): Promise<void> {
    const threadId = this.state.threadId;
    if (threadId === undefined) {
      return;
    }
    await this.connection.request('thread/name/set', { threadId, name });
    this.update({ ...this.state, name });
  }

  /**
   * 会話を要約して圧縮する。
   *
   * 会話の内容を不可逆に変えるため、確認は呼び出し側で済ませてから呼ぶこと。
   * 完了は `contextCompaction` 項目と `thread/tokenUsage/updated` で判る
   * （`thread/compacted` 通知はプロトコル側で非推奨のため見ない）。
   */
  async compact(): Promise<void> {
    this.assertSendable();
    const threadId = this.state.threadId;
    if (threadId === undefined) {
      throw new Error('スレッドが開始されていません');
    }
    this.update({ ...this.state, busy: true, turnFailed: false, turnFailureKind: undefined });
    await this.connection.request('thread/compact/start', { threadId });
  }

  /**
   * 会話の1行要約をいま作る（issue #228、design.md §14.41）。
   *
   * Codex CLIには`/recap`に相当する概念が無い（design.md §14.41参照）。そのため
   * `compact()`のような専用の制御要求は無く、要約を依頼する指示文（`RECAP_INSTRUCTION`）を
   * 通常のターンとして`send()`経由で送るしかない。応答は`<synthetic>`ではなく通常の
   * モデル応答として会話に残る。トークン・費用も通常のターンと同じだけ掛かる
   * （Claude Code側との違い。design.md参照）。
   *
   * 会話がまだ無い状態（`items.length === 0`）で呼ぶと、要約する対象が無いままモデルの
   * ターンを1つ消費するだけになってしまう。Claude Code側はCLI内部の`/recap`がこの判定を
   * 持ち「Nothing to recap yet」で応答するが、Codexにはその判定を持つ経路が無いため、
   * ここで同じ判定を拡張機能側で行う。該当すれば`turn/start`は送らず、`hookBlocked`と
   * 同じ`appendNotice`でその旨だけを会話に一言残す。
   */
  async recap(config: CodexConfig): Promise<void> {
    this.assertSendable();
    const threadId = this.state.threadId;
    if (threadId === undefined) {
      throw new Error('スレッドが開始されていません');
    }
    if (this.state.items.length === 0) {
      this.update(
        appendNotice(
          this.state,
          `recap:${this.noticeCount++}`,
          'まだ要約できる会話がありません。まず何か送ってから試してください',
        ),
      );
      return;
    }
    await this.send(RECAP_INSTRUCTION, config);
  }

  /**
   * コードレビューを開始する（`review/start`）。
   *
   * `inline` はこのスレッドの新しいターンとして動くため、`send()` と同じく応答前に
   * `busy` を立てる。`detached` は別スレッドで動くため、このセッションの状態には
   * 触れない（呼び出し側が `reviewThreadId` で新しい画面を開いて追う）。
   *
   * `review/start` は権限を受け取らず、スレッドに残っている権限で動く。載せる権限があるときは、
   * 先に `thread/settings/update` で反映する（Issue #2692）。
   *
   * レビュー中かどうかの表示は `enteredReviewMode` / `exitedReviewMode` 項目の到着
   * （`chatState.deriveReviewing`）を正とする。ここでは開始の合図だけ扱う。
   */
  async startReview(
    target: ReviewTarget,
    delivery: ReviewDelivery,
    config: CodexConfig,
  ): Promise<string> {
    this.assertSendable();
    const threadId = this.state.threadId;
    if (threadId === undefined) {
      throw new Error('スレッドが開始されていません');
    }
    const params = buildReviewStartParams(threadId, target, delivery);
    // レビューのターンも`turn/started`を起こす。控えの順を保つため、モデルなしの控えを置く
    const sent = delivery === 'inline' ? this.rememberSentModel('') : undefined;
    if (delivery === 'inline') {
      this.update({ ...this.state, busy: true, turnFailed: false, turnFailureKind: undefined });
    }
    try {
      const result = await this.requestWithPermissions(threadId, config, async (permissions) => {
        if (Object.keys(permissions).length > 0) {
          await this.connection.request('thread/settings/update', { threadId, ...permissions });
        }
        return this.connection.request('review/start', params);
      });
      if (sent !== undefined) sent.settled = true;
      const reviewThreadId = readReviewThreadId(result);
      if (reviewThreadId === undefined) {
        throw new Error('reviewThreadIdを読み取れませんでした');
      }
      return reviewThreadId;
    } catch (e) {
      // 応答が返った後の失敗は、サーバーがターンを始めていることがあるので控えを残す
      // （`startConversationTurn`のターンID欠落と同じ扱い。余れば次の待機中の送信で捨てる）
      if (sent !== undefined && !sent.settled) {
        this.forgetSentModel(sent);
      }
      if (delivery === 'inline') {
        this.update({ ...this.state, busy: false });
      }
      throw e;
    }
  }

  async interrupt(): Promise<void> {
    this.cancelWaitingSends();
    const threadId = this.state.threadId;
    const turnId = this.state.turnId;
    // app-serverは中断するターンの指定を要求する。進行中のターンが無ければ何もしない
    if (threadId === undefined || turnId === undefined) {
      return;
    }
    // 同じターンへ2回目の`turn/interrupt`を送ると、app-serverは応答を返さない（実測。
    // design.md §9.6）。要求は120秒のタイムアウトまで宙に浮くため、応答を待っている間の
    // 呼び出しは要求そのものを送らずに返す（issue #261）
    if (this.interruptingTurnId === turnId) {
      return;
    }
    this.interruptingTurnId = turnId;
    try {
      await this.connection.request('turn/interrupt', { threadId, turnId });
    } catch (e) {
      // 失敗しても`busy`は戻す（`startReview`と同じ）。戻さないと画面はスピナーと停止ボタンを
      // 出したまま固まる。ターンは終わっていない可能性が高いので、`turnId`と実行中コマンドの
      // 印（`interruptedWhileRunning`）には触らない。呼び出し元（`chatView.ts`）が例外から
      // エラー通知を出すが、通知は消えるため会話にも1行残す
      this.update(
        appendNotice(
          { ...this.state, busy: false },
          interruptFailedNoticeId(turnId),
          '中断できませんでした。ターンはそのまま続いていることがあります。' +
            'もう一度中断するか、CLI側の状態を確認してください。',
        ),
      );
      throw e;
    } finally {
      // 別のターンの中断が始まっていたら、そちらの番人を消さない
      if (this.interruptingTurnId === turnId) {
        this.interruptingTurnId = undefined;
      }
    }
    // 中断はターンを終わらせるだけで、実行中のコマンドの子プロセスはCLI側に残る（issue #246）。
    // 画面がそれを伝えないと「中断が効かない」としか見えないため、印と注記を残す。
    // 注記のidは要求を投げる前に捕まえた turnId から作る。応答を待つ間に `Esc` をもう一度
    // 押されると、そのときには state.turnId が落ちていて別idの注記がもう1行出てしまう（issue #258）
    // **`turnCompletionSeq`はここで進めない**（issue #939）。app-serverは`turn/interrupt`が
    // 成功したターンも`turn/completed`（`status: "interrupted"`）で終わらせる
    // （`codex-rs/app-server/README.md`）。ここで進めると同じターンを2回確定させ、
    // 作業記録・ターン完了の通知が二重になり、待機列があれば次の指示まで余分に送る。
    // ターンの結果を確定させるのは`turn/completed`だけにする
    const marked = markInterruptedCommands({ ...this.state, busy: false }, turnId);
    this.update({ ...marked, turnId: undefined });
  }

  applyNotification(method: string, params: Record<string, unknown>): void {
    if (method === SERVER_REQUEST_RESOLVED) {
      const requestId = params['requestId'];
      if (typeof requestId === 'number' || typeof requestId === 'string') {
        this.dropResolvedRequest(requestId);
      }
    }
    if (method === AUTO_APPROVAL_REVIEW_COMPLETED) {
      this.rememberDeniedReview(params);
    }
    const pending = this.pendingTurnInput;
    if (
      pending !== undefined &&
      (method === 'item/started' || method === 'item/completed') &&
      params['threadId'] === pending.threadId &&
      typeof params['turnId'] === 'string' &&
      params['turnId'] === this.state.codexTurnUsage?.turnId &&
      params['turnId'] !== pending.previousTurnId
    ) {
      const item = normalizeItem(params['item']);
      if (
        item?.kind === 'userMessage' &&
        item.text === pending.text &&
        (item.images?.length ?? 0) === pending.images.length &&
        (item.images?.every((image, index) => image.dataUrl === pending.images[index]) ?? true)
      ) {
        pending.confirm();
      }
    }
    let next = applyEvent(this.state, method, params);
    if (next !== this.state && method === 'turn/started') {
      next = this.recordTurnModel(next);
    }
    if (next !== this.state && method === 'model/rerouted') {
      this.recordReroutedModel(params);
    }
    if (next !== this.state) {
      if (next.turnCompletionSeq !== this.state.turnCompletionSeq) {
        const turn = params['turn'];
        const interrupted =
          typeof turn === 'object' &&
          turn !== null &&
          'status' in turn &&
          turn.status === 'interrupted';
        this.log.info(
          this.turnUsageLog.line(
            'codex',
            next.turnFailed ? 'failed' : interrupted ? 'interrupted' : 'completed',
            next.turnTokens,
            this.endSummaryUsageState(next),
          ),
        );
        const finishedTurnId = this.state.codexTurnUsage?.turnId ?? this.state.turnId;
        this.reportTurnUsage(
          finishedTurnId,
          next.turnTokens,
          next.turnFailed || interrupted ? 'provisional' : 'final',
        );
        this.finishTurnModel(finishedTurnId);
        if (this.takeObservedDiscard()) {
          // 応答中に設定のモデルが変わった。終わったターンの値は前のモデルのものなので出さない
          next = { ...next, observedModel: undefined };
        } else if (next.observedModel === undefined && this.silenceWatch === undefined) {
          void this.refreshObservedModel(finishedTurnId, next.threadId, next.turnCompletionSeq);
        }
      }
      this.update(next);
    }
    // 表示の変わらない通知でも、推論先が動いている証拠になる
    if (method.startsWith('turn/') || method.startsWith('item/')) {
      this.silenceWatch?.restart();
    }
  }

  /** 要約が選ぶ直近の利用者発言を、完了したターンのものと確認できたときだけ結び付ける。 */
  private endSummaryUsageState(next: ChatState): ChatState | undefined {
    const turnId = this.state.codexTurnUsage?.turnId;
    if (turnId === undefined) return undefined;
    for (let i = next.items.length - 1; i >= 0; i -= 1) {
      const item = next.items[i];
      if (item?.kind === 'userMessage' && item.text.trim() !== '') {
        return item.turnId === turnId ? next : undefined;
      }
    }
    return undefined;
  }

  /**
   * 自動レビューが止めた操作だけを覚えておく（覆しの材料）。
   *
   * 承認された審査まで持つと、後から「承認済みのものを承認し直す」要求を送れてしまう。
   * 止まった状態（`denied` / `timedOut`）に限る。
   */
  private rememberDeniedReview(params: Record<string, unknown>): void {
    const review = readAutoApprovalReview(params);
    if (review === undefined || !isBlockedByReview(review.status)) {
      return;
    }
    this.deniedReviews.set(review.reviewId, params);
  }

  /**
   * 自動レビューが拒否した操作を、人の指示で承認し直す（`thread/approveGuardianDeniedAction`）。
   *
   * 覆しの要求は `event` に「シリアライズ済みの `GuardianAssessmentEvent`」を求めるが、
   * スキーマはその中身を定義していない（CLI 0.147.0）。こちらで組み立てようが無いため、
   * 届いた完了通知をそのまま返す。知らない `reviewId`（＝止められていない操作）は送らない。
   */
  async approveDeniedReview(reviewId: string): Promise<void> {
    const threadId = this.state.threadId;
    const event = this.deniedReviews.get(reviewId);
    if (threadId === undefined || event === undefined) {
      return;
    }
    await this.connection.request('thread/approveGuardianDeniedAction', { threadId, event });
    this.deniedReviews.delete(reviewId);
  }

  /**
   * 承認要求を受け取り、ユーザーの決定まで応答を保留する。
   * 応答を返さない限りCodexは待ち続けるため、画面を閉じる際は必ず解決すること。
   */
  requestApproval(request: ServerRequest): Promise<unknown> {
    // ユーザーへの問い合わせは承認カードと別の形。フォームとして出す
    const prompt = describePrompt(request.id, request.method, request.params);
    if (prompt !== undefined) {
      return new Promise<unknown>((resolve) => {
        this.waitingPrompts.set(request.id, { resolve, prompt });
        this.update(addPrompt(this.state, prompt));
      });
    }

    const approval = describeApproval(request.id, request.method, request.params);
    if (approval === undefined) {
      // 承認カードに出せない要求。要求ごとに形の合う拒否を返す
      const denial = defaultDenyResponse(request.method, request.params);
      if (denial === undefined) {
        // 値を捏造せず、エラーとして相手を解放する
        this.log.warn(`応答を組み立てられない要求を拒否しました: ${request.method}`);
        return Promise.reject(new Error(`この拡張機能は ${request.method} に応答できません`));
      }
      this.log.info(`画面に出せない要求を拒否しました: ${request.method}`);
      return Promise.resolve(denial);
    }

    if (
      this.fileChangeDenier !== undefined &&
      (approval.kind === 'fileChange' || approval.kind === 'applyPatch')
    ) {
      const paths =
        approval.kind === 'applyPatch'
          ? approval.fileChangePaths
          : this.state.items.find((i) => i.id === approval.itemId)?.fileChangePaths;
      if (this.fileChangeDenier(paths === undefined || paths.length === 0 ? undefined : paths)) {
        this.log.info('読み取り専用のリポジトリへの変更を拒否しました');
        return Promise.resolve(buildApprovalResponse(approval.kind, 'decline', request.params));
      }
    }

    return new Promise<unknown>((resolve) => {
      this.waiting.set(request.id, { resolve, approval, params: request.params });
      this.update(addApproval(this.state, approval));
    });
  }

  /**
   * 承認・質問が別の経路で解決されたとき。応答は返さず、画面の保留だけを取り下げる。
   *
   * 同じスレッドを別のウィンドウやTUIでも開いている場合、そちらの承認・回答でこちらの
   * カードが宙に浮く。`serverRequest/resolved` を受けてここで片付ける。取り下げず放置すると、
   * 遅れて届いたWebviewの回答（`answerPrompt`）が用済みの要求へ応答を返してしまう。
   */
  private dropResolvedRequest(requestId: number | string): void {
    if (this.waiting.delete(requestId)) {
      this.log.info(`他の経路で解決された承認を取り下げました: ${String(requestId)}`);
    }
    if (this.waitingPrompts.delete(requestId)) {
      this.log.info(`他の経路で解決された問い合わせを取り下げました: ${String(requestId)}`);
    }
  }

  /** ユーザーが承認カードのボタンを押したとき。 */
  decide(requestId: number | string, decision: ApprovalDecision): void {
    const waiting = this.waiting.get(requestId);
    if (waiting === undefined) {
      return;
    }
    this.waiting.delete(requestId);
    waiting.resolve(buildApprovalResponse(waiting.approval.kind, decision, waiting.params));
    this.log.info(`承認: ${waiting.approval.kind} → ${decision}`);
    this.update(removeApproval(this.state, requestId));
  }

  /**
   * ユーザーがフォームに答えたとき。
   *
   * 未入力のまま送っても形は揃える（質問idを落とすと相手が読めない）。中身を
   * 作らないのは `buildPromptResponse` の役目。
   *
   * スキーマの必須・数値の制約に反する回答は送らずに差し戻す。ここで通すと、
   * 要求元が拒否したときには回答待ちもカードも消えており、同じフォームで
   * 直せない（issue #1188）。
   */
  answerPrompt(requestId: number | string, submission: PromptSubmission): void {
    const waiting = this.waitingPrompts.get(requestId);
    if (waiting === undefined) {
      // 非同期の質問は応答の返し先が無い。拒否・取り消しだけここで外す（答えは`answerAsyncPrompt`）
      const asyncPrompt = this.findAsyncPrompt(requestId);
      if (asyncPrompt !== undefined && submission.action !== 'submit') {
        this.update(removePrompt(this.state, requestId));
      }
      return;
    }
    const errors = validatePromptSubmission(waiting.prompt, submission);
    if (Object.keys(errors).length > 0) {
      // 伏せ字の項目があるため、理由に値そのものは載せない
      this.log.warn(`問い合わせの回答を差し戻しました: ${Object.keys(errors).join(', ')}`);
      this.update(setPromptErrors(this.state, requestId, errors));
      return;
    }
    this.waitingPrompts.delete(requestId);
    waiting.resolve(buildPromptResponse(waiting.prompt, submission));
    // 伏せ字の項目があるため、答えの中身はログに出さない
    this.log.info(`問い合わせに回答: ${waiting.prompt.kind} → ${submission.action}`);
    this.update(removePrompt(this.state, requestId));
  }

  /** 非同期の質問の問い合わせ（Issue #2533）。無ければ`undefined`。 */
  findAsyncPrompt(requestId: number | string): PendingPrompt | undefined {
    return this.state.prompts.find((p) => p.requestId === requestId && isAsyncPrompt(p));
  }

  /**
   * 非同期の質問（Issue #2533）への回答を、普通の利用者入力として送る。
   *
   * この質問にはサーバー要求が無く、答え専用の窓口も無い。応答中なら`turn/steer`、
   * それ以外は`turn/start`（`routeSend`）。非同期の質問でなければ`false`を返し何もしない。
   * 検証で止めたときは理由を問い合わせへ載せ、送らず`true`を返す。
   */
  async answerAsyncPrompt(
    requestId: number | string,
    submission: PromptSubmission,
    config: CodexConfig,
  ): Promise<boolean> {
    const prompt = this.findAsyncPrompt(requestId);
    if (prompt === undefined) {
      return false;
    }
    if (submission.action !== 'submit') {
      this.update(removePrompt(this.state, requestId));
      return true;
    }
    const errors = validatePromptSubmission(prompt, submission);
    if (Object.keys(errors).length > 0) {
      this.update(setPromptErrors(this.state, requestId, errors));
      return true;
    }
    const text = buildAsyncAnswerText(prompt, submission);
    const route = routeSend(this.state);
    // 送る前に外す。二重送信を防ぎ、送れなければ戻す
    this.update(removePrompt(this.state, requestId));
    try {
      if (route === 'queue') {
        this.update(enqueue(this.state, text, [], undefined));
      } else if (route === 'steer') {
        await this.steer(text);
      } else {
        await this.send(text, config);
      }
    } catch (e) {
      if (this.findAsyncPrompt(requestId) === undefined) {
        this.update(addPrompt(this.state, prompt));
      }
      throw e instanceof Error ? e : new Error(message(e));
    }
    return true;
  }

  /**
   * 接続断（app-serverのクラッシュ等）で保留中の承認・問い合わせを解放する（issue #354）。
   *
   * `AppServerConnection`は全スレッドで共有される単一プロセスのため、app-serverが落ちると
   * `waiting` / `waitingPrompts` は二度と解決されない応答を待ち続け、承認カード・問い合わせ
   * フォームが永久にハングする。画面やセッション状態そのものは残し、次の発言で
   * `ensureStarted()`が再接続を試みられるようにする（`dispose()`と違い、ここでは
   * `deniedReviews`には触れない。まだ有効な自動レビューの覆し履歴のため）。
   */
  releasePendingApprovals(): void {
    for (const [requestId] of this.waiting) {
      this.decide(requestId, 'cancel');
    }
    // 問い合わせも解放する。放置するとapp-serverが待ち続ける
    for (const [requestId] of this.waitingPrompts) {
      this.answerPrompt(requestId, { action: 'cancel', values: {} });
    }
  }

  /**
   * 接続断で`busy`が戻らなくなっている場合に、ターン失敗として状態を戻す（issue #420）。
   *
   * `send()`・`compact()`・`startReview()`（inline）は`turn/start`等を待つ前に
   * `busy: true`にするが、待っている最中に接続が切れると要求は永遠にresolve/rejectされず、
   * `busy: true`のまま画面がスピナーと停止ボタンを出し続けて固まる。Claude側
   * （`ClaudeStreamSession`の`exit`/`error`ハンドラ）は接続が切れた時点で
   * `busy: false, turnFailed: true`まで戻しており、`releasePendingApprovals()`と並べて
   * `handleConnectionLost()`から呼び、Codex側も同じ状態・同じ文言（`turnFailed`）に揃える。
   *
   * ターンを抱えていないセッションには何もしない（issue #420レビュー指摘）。
   * `handleConnectionLost()`は開いている全パネルへ無条件に呼ぶため、ガード無しだと
   * ターンを送っていないセッションにまで`turnFailed: true`が立ち、`update()`経由で
   * 全パネルに不要な`postState`が撒かれてしまう。
   *
   * **判定は`busy`だけでは足りない**（issue #939）。`thread/status/changed`（idle）は
   * `turn/completed`より先に届くため、その間に接続が切れると`busy`は既に`false`で、
   * それでも結果の確定していないターンが残っている。この窓で何もしないと、世代の変化を
   * 待つ側（`LoopController.observe`）が永久に`turn/completed`を待つ。`turnId`が残って
   * いるかどうかを「未確定のターンがあるか」の印として併せて見る。
   *
   * `turnId`をここで落とすのは、接続断の通知が複数回届いても確定を1回に留めるため。
   * **1つのターンについて`turnCompletionSeq`を2回以上進めてはいけない。**
   */
  markTurnFailed(): void {
    const hasOutstandingTurn = this.state.busy || this.state.turnId !== undefined;
    if (!hasOutstandingTurn) {
      return;
    }
    const next: ChatState = {
      ...this.state,
      busy: false,
      turnId: undefined,
      turnFailed: true,
      turnTokens: undefined,
      codexTurnUsage: {
        completedTurnIds: finishCodexTurnUsage(this.state.codexTurnUsage, this.state.turnId)
          .completedTurnIds,
      },
      // 走っていたターンが「失敗として確定した」（issue #939）。`turn/completed`を
      // 受け取れないと確定した経路なので、ここが唯一の確定点になる
      turnCompletionSeq: this.state.turnCompletionSeq + 1,
    };
    this.log.info(
      this.turnUsageLog.line('codex', 'failed', undefined, this.endSummaryUsageState(next)),
    );
    const failedTurnId = this.state.codexTurnUsage?.turnId ?? this.state.turnId;
    this.reportTurnUsage(failedTurnId, this.state.turnTokens, 'provisional');
    this.finishTurnModel(failedTurnId);
    // `turn/completed`が届かないので、失敗したことをここで会話へ残す（Issue #2639）。
    // idは`chatState`の`turnFailed:<turnId>`と同じ形で、どちらか一方だけが足す
    this.update(
      appendNotice(
        this.takeObservedDiscard() ? { ...next, observedModel: undefined } : next,
        `turnFailed:${this.state.turnId ?? `seq${next.turnCompletionSeq}`}`,
        '応答が失敗した（Codexとの接続が切れた）',
      ),
    );
  }

  /**
   * `turn/started`が届いたターンのモデルを決める（Issue #2665）。送ったモデルを、このターンの
   * モデルとして控える。いまの「実測」がそれと違うときは、開始時や前のターンの値が古いので消す
   * （ターンが終わったら記録ファイルから読み直す）。ローカルの推論先は、モデルを書き換えて
   * 送るので、送ったモデルが使われたモデルとは限らず、何も変えない。
   */
  private recordTurnModel(next: ChatState): ChatState {
    const sent = this.sentModels.shift();
    const turnId = next.codexTurnUsage?.turnId;
    if (this.silenceWatch !== undefined || sent?.model === undefined || turnId === undefined) {
      return next;
    }
    this.turnModels.set(turnId, sent.model);
    const observed = next.observedModel;
    return observed?.model !== undefined && observed.model !== sent.model
      ? { ...next, observedModel: undefined }
      : next;
  }

  /** サーバーがモデルを振り替えたターンは、振り替え先を、そのターンのモデルにする。 */
  private recordReroutedModel(params: Record<string, unknown>): void {
    const notified = params['turnId'];
    const turnId =
      typeof notified === 'string' && notified !== ''
        ? notified
        : this.state.codexTurnUsage?.turnId;
    const toModel = params['toModel'];
    if (turnId !== undefined && typeof toModel === 'string' && toModel !== '') {
      this.turnModels.set(turnId, toModel);
    }
  }

  /**
   * 設定のモデルが変わったので、前のモデルの「実測」を出さない（Issue #2665）。捨てるかどうかの
   * 判定（別名の吸収を含む）は呼び出し側が行う。応答中に変えたときは、走っているターンの値も
   * 前のモデルのものになるので、その場で消したうえで、ターンが終わっても埋め直さない
   * （残すと、利用者が自分で変えただけなのに「設定と違います」が出続ける）。
   */
  discardObservedModel(): void {
    // ローカルの推論先は、モデルを書き換えて送るので、設定と「実測」の違いは古さを意味しない
    if (this.silenceWatch !== undefined) {
      return;
    }
    // 記録ファイルを読んでいる途中なら、その値も前のモデルのものなので入れさせない
    this.observedDiscards += 1;
    // `thread/status/changed`は`turn/completed`より先に`busy`を下ろす。その間もターンは終わって
    // いないので、`turnId`が残っていれば応答中として扱う（`markTurnFailed`と同じ見方）
    if (this.state.busy || this.state.turnId !== undefined) {
      this.discardObservedAfterTurn = true;
    }
    if (this.state.observedModel !== undefined) {
      this.update({ ...this.state, observedModel: undefined });
    }
  }

  /** 応答中に設定のモデルが変わっていたかを返し、印を下ろす。ターンが終わるたびに呼ぶ。 */
  private takeObservedDiscard(): boolean {
    const discard = this.discardObservedAfterTurn;
    this.discardObservedAfterTurn = false;
    return discard;
  }

  /** ターンが終わったので控えを捨てる。 */
  private finishTurnModel(turnId: string | undefined): void {
    if (turnId !== undefined) {
      this.turnModels.delete(turnId);
    }
  }

  /**
   * 消してあった「実測」を、記録ファイルのそのターンの値で埋める。読めなければ空のまま
   * （古い値を出すより、設定だけを出す）。読む間に次のターンが始まっていたら何もしない。
   */
  private async refreshObservedModel(
    turnId: string | undefined,
    threadId: string | undefined,
    completionSeq: number,
  ): Promise<void> {
    if (turnId === undefined || this.observedModelReader === undefined) {
      return;
    }
    const discards = this.observedDiscards;
    let observed: ObservedModel | undefined;
    try {
      observed = await this.observedModelReader(turnId);
    } catch (e) {
      this.log.warn(
        `rolloutからモデルを読めませんでした: ${e instanceof Error ? e.message : String(e)}`,
      );
      return;
    }
    // 読む間に、次のターンが終わった・会話が替わった・値が入った・設定のモデルが変わったときは、
    // 古い読み取りを捨てる
    if (
      observed === undefined ||
      this.observedDiscards !== discards ||
      this.state.busy ||
      this.state.observedModel !== undefined ||
      this.state.threadId !== threadId ||
      this.state.turnCompletionSeq !== completionSeq
    ) {
      return;
    }
    this.update({ ...this.state, observedModel: observed });
  }

  /**
   * 完了したターンの利用量を渡す。完了は確定値、中断・失敗は最後に見えた値を暫定値にする。
   * 値が1つも見えていなければ欠測。ターンIDが分からなければ欠測として数える（重複を判別できない）。
   */
  private reportTurnUsage(
    turnId: string | undefined,
    tokens: TurnTokens | undefined,
    status: 'final' | 'provisional',
  ): void {
    const conversation = this.state.threadId ?? 'unknown';
    // 途中でモデルを変えた会話では、始めたときのモデルでなく、そのターンのモデルの分にする
    const turnModel = turnId === undefined ? undefined : this.turnModels.get(turnId);
    const row = modelUsageFromTokens(
      turnModel ?? this.state.observedModel?.model ?? 'unknown',
      tokens,
    );
    emitTurnUsage({
      cli: 'codex',
      account: this.usageAccount ?? 'default',
      conversation,
      // ターンIDが分からないターンは重複を判別できないので、利用量は渡さず欠測として数える
      turnId: turnId ?? randomUUID(),
      at: Date.now(),
      status: row === undefined || turnId === undefined ? 'missing' : status,
      models: row === undefined || turnId === undefined ? [] : [row],
    });
  }

  /** 画面を閉じるときなど。保留中の要求を全て拒否して解放し、覚えていた状態も破棄する。 */
  dispose(): void {
    this.cancelWaitingSends();
    this.releasePendingApprovals();
    this.silenceWatch?.stop();
    this.silenceWatch = undefined;
    // 自動レビューが拒否した操作の覚え書き（issue #354）。画面を閉じた後に
    // `approveDeniedReview`を呼べても意味が無いため、他の保留と同様にここで解放する
    this.deniedReviews.clear();
    // 退避した本文はこのセッションの控えに過ぎない。閉じたら消す（issue #1325）
    this.offload?.dispose();
  }
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function readThreadId(result: unknown): string | undefined {
  if (typeof result !== 'object' || result === null) {
    return undefined;
  }
  const thread = (result as Record<string, unknown>)['thread'];
  if (typeof thread !== 'object' || thread === null) {
    return undefined;
  }
  const id = (thread as Record<string, unknown>)['id'];
  return typeof id === 'string' && id !== '' ? id : undefined;
}

/** スレッドを開く応答の`modelProvider`（推論先の提供元）。 */
function readModelProvider(result: unknown): unknown {
  return typeof result === 'object' && result !== null && 'modelProvider' in result
    ? result.modelProvider
    : undefined;
}

/** `thread/start`の応答（`ThreadStartResponse`）の`model`。無ければ`undefined`。 */
function readStartedModel(result: unknown): string | undefined {
  if (typeof result !== 'object' || result === null) {
    return undefined;
  }
  const model = (result as Record<string, unknown>)['model'];
  return typeof model === 'string' && model !== '' ? model : undefined;
}

/** スレッドを開いた応答の作業フォルダ。無ければ`undefined`。 */
function readThreadCwd(result: unknown): string | undefined {
  const cwd =
    typeof result === 'object' && result !== null && 'cwd' in result ? result.cwd : undefined;
  return typeof cwd === 'string' && cwd !== '' ? cwd : undefined;
}

function readThreadName(result: unknown): string | undefined {
  const root =
    typeof result === 'object' && result !== null ? (result as Record<string, unknown>) : {};
  const thread =
    typeof root['thread'] === 'object' && root['thread'] !== null
      ? (root['thread'] as Record<string, unknown>)
      : {};
  const name = thread['name'];
  return typeof name === 'string' && name !== '' ? name : undefined;
}

/** resume応答に含まれる既存のやり取り。 */
export function readInitialItems(result: unknown): ChatState['items'] {
  const root =
    typeof result === 'object' && result !== null ? (result as Record<string, unknown>) : {};
  const thread =
    typeof root['thread'] === 'object' && root['thread'] !== null
      ? (root['thread'] as Record<string, unknown>)
      : {};
  const turns = thread['turns'];
  if (!Array.isArray(turns)) {
    return [];
  }

  const items: ChatState['items'] = [];
  for (const turn of turns) {
    const t = typeof turn === 'object' && turn !== null ? (turn as Record<string, unknown>) : {};
    // ターンIDは**外側**（`turns[].id`）にあり、項目自身は持たない（実測: codex-cli 0.154.0。
    // `turns[0].items[0]` のキーは `{type, id, clientId, content}`）。ここで各項目へ移して
    // おかないと、復元した会話の項目は `turnId: undefined` のままになり、「ここから分岐」も
    // 編集再送も境界を決められなくなる（Issue #1155）。ライブ通知の経路（`chatState.ts` の
    // `item/started` 等）が `{ ...item, turnId }` で付けているものと同じ値・同じ形にする
    const turnId = typeof t['id'] === 'string' && t['id'] !== '' ? t['id'] : undefined;
    const turnItems = t['items'];
    if (!Array.isArray(turnItems)) {
      continue;
    }
    for (const raw of turnItems) {
      const normalized = normalizeItem(raw, t['status'] === 'completed');
      if (normalized !== undefined) {
        items.push(turnId === undefined ? normalized : { ...normalized, turnId });
      }
    }
  }
  return items;
}

/**
 * `thread/start`と`thread/resume`に共通の設定（権限・モデル・スレッド限定のconfig）。
 * `thread/resume`も同じ項目を受ける（`ThreadResumeParams`。CLI 0.155.1のスキーマで確認）。
 */
function threadSettingsParams(
  config: CodexConfig,
  threadConfig: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const params: Record<string, unknown> = {};
  // `thread/start` は `SandboxMode` の3値しか取らず、サンドボックスを張らない指定
  // （`externalSandbox`）を表現できない。bypassのときは承認まわりを一切載せず、
  // ターン側の `sandboxPolicy` で決める（issue #222。`planTurnPermissions` 参照）
  if (!config.bypassApprovalsAndSandbox) {
    if (config.sandbox !== '') {
      params['sandbox'] = config.sandbox;
    }
    if (config.approvalMode !== '') {
      params['approvalPolicy'] = config.approvalMode;
    }
    if (isApprovalsReviewer(config.approvalsReviewer)) {
      params['approvalsReviewer'] = config.approvalsReviewer;
    }
  }
  if (config.model !== '') {
    params['model'] = config.model;
  }
  if (threadConfig !== undefined) {
    params['config'] = splitMcpServerKeys(threadConfig);
  }
  return params;
}
