import { TurnUsageLog } from '../provider/turnUsage';
import { emitTurnUsage } from '../provider/turnUsageSink';
import { ModelUsageMeter } from './modelUsageMeter';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { ApprovalDecision } from '../appserver/approvals';
import {
  addApproval,
  appendNotice,
  appendEndSummary,
  appendSecondOpinion,
  appendSideQuestion,
  enqueue,
  NO_BACKGROUND_TERMINALS,
  popLastQueued,
  removeApproval,
  removeQueued,
  removeReconnectNotice,
  restoreQueued,
  takeQueuedAt,
  type ChatState,
  type PendingApproval,
  type QueuedMessage,
} from '../appserver/chatState';
import { OutputOffloadRunner, type OutputOffloadPort } from '../appserver/outputOffload';
import type { LaunchTarget } from '../codex/types';
import type { Logger } from '../log';
import type { ApprovalHandlerResult } from '../orchestrator/taskSession';
import { killWithEscalation, MAX_LINE_BUFFER_BYTES } from '../process/childProcess';
import { canWriteStdin, guardStdinErrors, safeWriteStdin } from '../process/stdinSafety';
import { extensionPluginRoots, omitDuplicatedBundledRoot } from '../provider/extensionSkills';
import { consumeNdjson } from '../util/ndjson';
import { buildAskUserQuestionDenyResponse, buildAskUserQuestionResponse } from './askUserQuestion';
import type { AskUserQuestionSelections } from './askUserQuestion';
import { buildClaudeStreamArgs } from './argvBuilder';
import { withoutAuthEnv } from './authEnv';
import { readClaudeAutoCompactWindow } from './autoCompactSettings';
import {
  claudeLocalEnv,
  claudeLocalSettings,
  conflictingLocalArgs,
} from '../localInference/cliLaunch';
import type { LocalLaunch } from '../localInference/launch';
import {
  buildCanUseToolResponse,
  defaultDenyControlResponse,
  buildContextUsageRequest,
  buildControlRequest,
  buildControlResponse,
  buildMcpStatusRequest,
  buildReloadSkillsRequest,
  buildRenameSessionRequest,
  buildRewindFilesRequest,
  buildSessionCostRequest,
  buildSetEffortRequest,
  buildSetModelRequest,
  buildSetPermissionModeRequest,
  buildSideQuestionRequest,
  buildStopTaskRequest,
  buildUserMessage,
  describeCanUseTool,
  readCommandList,
  readModelList,
  readFastModeState,
  readCommandsChanged,
  readContextUsage,
  readCurrentPermissionMode,
  readControlRequest,
  readControlRequestProgress,
  readControlResponse,
  readExtraUsage,
  readMcpServersList,
  readRewindFilesResult,
  readSessionCost,
  readSideQuestionResult,
  type ControlResponse,
  type ControlRequestProgress,
  type IncomingControlRequest,
  type RewindFilesResult,
  type SideQuestionHistoryEntry,
  type SideQuestionResult,
} from './control';
import { applyResultCost } from './costText';
import { describeResumedMcp, readInitMcpServers, type InitMcpServer } from './idleShutdown';
import {
  alignPluginSkillNames,
  readInitCapabilities,
  readMcpStatusCapabilities,
  type InitCapabilities,
} from './capabilitiesSource';
import {
  buildCapabilitiesView,
  failedCapabilitiesView,
  type CapabilitiesView,
  type CapabilityCandidate,
  type Observed,
  type ObservedMcpServer,
} from '../provider/capabilities';
import { mergeDynamicMcpServer } from './mcpDynamic';
import { buildClaudeContent, type Attachment } from '../provider/attachments';
import type { McpServerView } from '../provider/mcpServers';
import type { SkillView, SkillsSnapshot } from '../provider/skills';
import type { SlashCommand } from '../provider/slashCommands';
import type { ModelInfo } from '../codex/modelCatalog';
import { answerSandboxBashGuard, sandboxBashGuardHooks } from './sandboxBashGuard';
import { buildSkillsSnapshot } from './skillsList';
import { appendResultFailureNotice, applyStreamEvent, initialClaudeState } from './streamJson';
import type { ClaudeConfig } from './types';

interface WaitingApproval {
  approval: PendingApproval;
  input: Record<string, unknown>;
}

export interface ClaudeStreamOptions {
  cwd: string;
  target: LaunchTarget;
  /** 新規セッションのid。呼び出し側で採番して渡す。 */
  sessionId: string | undefined;
  config: ClaudeConfig;
  /** 過去の会話。resume時にtranscriptから読んだものを初期表示に使う。 */
  initialItems?: ChatState['items'];
  /** 過去の会話に含まれていた最後のTODO一覧。resume時にtranscriptから読んだものを使う。 */
  initialTodos?: ChatState['todos'];
  /**
   * 過去の会話に含まれていたTODOの書き換え履歴（issue #721）。resume時にtranscriptから
   * 読んだものを使う。進捗画面のタイムラインだけが読む。
   */
  initialTodoHistory?: ChatState['todoHistory'];
  /**
   * 人が付けた会話名（issue #199）。`ClaudeSessionStore.getName()` を呼び出し側
   * （`claudeChatView.ts`）が読み、既に付いていれば開いた時点からタブ名に反映する。
   */
  initialName?: string | undefined;
}

/**
 * 使っていないCLIの終了と再開（Issue #1808）の段階。`resumeFailed`の後はCLIが落ちたときと
 * 同じく送信を受け付けない。`closed`は`dispose()`の後（再開の失敗とは別の終わり方）。
 */
type ProcessLifecycle =
  'running' | 'stopping' | 'suspended' | 'resuming' | 'resumeFailed' | 'closed';

/** 休止していた会話を再開できなかった後に、CLIが要る操作へ返す文言（Issue #1859）。 */
const RESUME_FAILED_MESSAGE = '休止していた会話を再開できていません';

/** 休止からの再開の結果（Issue #1808）。 */
export type ResumeOutcome =
  | { kind: 'resumed'; mcpServers: InitMcpServer[] }
  | { kind: 'failed'; reason: string; text: string; attachments: readonly Attachment[] };

/** 最初のresultがまだ届いていない分岐（Issue #2209・#2210）。 */
export interface PendingForkLaunch {
  sourceId: string;
  forkId: string;
  /** 途中の発言からの分岐で切る位置（`--resume-session-at`）。全体の分岐では無い。 */
  resumeSessionAt?: string;
}

/** 切る位置を付けた分岐の起動の成否（Issue #2210）。 */
export type ForkLaunchOutcome = { ok: true } | { ok: false; reason: string };

/**
 * resume・分岐の元の会話の、履歴の持ち主のプロファイル（Issue #2427）。既定の履歴なら`undefined`、
 * 持ち主のプロファイルが削除済みなら`'deleted'`。
 */
export type ProfileResolver = (sessionId: string) => ClaudeProfileLaunch | 'deleted' | undefined;

/**
 * 起動する会話の推論先（Issue #2422）。ローカルの会話なのに起動条件を満たさないときは
 * `refusal`を返し、クラウドの既定で起動させない。
 */
export type LaunchInference = 'cloud' | LocalLaunch | { refusal: string };

/** 起動の直前に推論先を引く関数。分岐では`sessionId`が分岐先、`sourceId`が分岐元。 */
export type LocalInferenceResolver = (launch: {
  kind: LaunchTarget['kind'];
  sessionId: string | undefined;
  sourceId: string | undefined;
}) => LaunchInference;

/** 休止のために入力を閉じてから、シグナルで止めるまで待つ時間。 */
const SUSPEND_GRACE_MS = 5_000;
/** 使えるスキル・ツールの照会（mcp_status・reload_skills）を待つ時間。 */
const CAPABILITIES_QUERY_TIMEOUT_MS = 10_000;
/** 先に出した`get_usage`の応答を待って、モデルの切り替えの時間切れを延ばす上限（Issue #2844）。 */
const USAGE_WAIT_MAX_MS = 45_000;

/**
 * `claude` プロセスの起動（統合テストの差し替え口。Issue #186）。
 *
 * stream-json の組み立てとcontrol protocolの往復は `ClaudeStreamSession` 自身の責務なので、
 * 差し替えるのは**プロセスを起こす一点だけ**にする。フェイクは `stdin` へ書かれた内容を
 * そのまま観測でき、`stdout` から応答を流し込める。
 */
export type ClaudeSpawnPort = (
  command: string,
  args: readonly string[],
  options: { cwd: string; env: NodeJS.ProcessEnv },
) => ChildProcessWithoutNullStreams;

export type ClaudeConversationNotice =
  | { kind: 'approval' | 'resolved'; requestId: string }
  | { kind: 'ended'; text: string }
  | { kind: 'closed' };

/**
 * `claude --print --input-format stream-json` を1会話につき1つ常駐させる。
 *
 * Codexのapp-serverと違い1プロセス1セッションなので、画面ごとにプロセスを持つ。
 * プロセスは使い回し、発言のたびに起動し直さない（文脈が切れるため）。
 */
/** プロファイルの会話の起動に要るもの。秘密値は持たない。 */
export interface ClaudeProfileLaunch {
  id: string;
  /** 表示名。起動時に保存先から引けたときだけ（Issue #2427）。 */
  name?: string | undefined;
  configDir: string;
  /**
   * `--settings`で渡す既定の`settings.json`。資格情報の設定を含むときは渡さない（resumeの経路。
   * hooks・pluginsは共有されなくなるが、別アカウントの資格情報は持ち込まない）。
   */
  settingsPath?: string | undefined;
}

/** 設定を変える要求に、時間内に応答が無かった。CLIが後から受け付けることがある。 */
export class ControlTimeoutError extends Error {
  override readonly name = 'ControlTimeoutError';
}

export class ClaudeStreamSession {
  private readonly turnUsageLog = new TurnUsageLog();
  private readonly modelUsageMeter = new ModelUsageMeter();
  /** 直前に利用量を数えた会話。同じプロセスで替わったら`/clear`として起点を0へ戻す。 */
  private meteredConversation: string | undefined;
  private identity: object | undefined;
  get processEnded(): boolean {
    return this.identity !== undefined && this.proc === undefined;
  }
  get processIdentity(): object | undefined {
    return this.proc?.exitCode === null && this.proc.signalCode === null && !this.proc.killed
      ? this.identity
      : undefined;
  }

  /** 今は送らせない理由を返す（担当CLIの交代。Issue #2428）。画面を通らない送信もここで断る。 */
  sendGuard: (() => string | undefined) | undefined;

  private assertSendable(): void {
    const reason = this.sendGuard?.();
    if (reason !== undefined) throw new Error(reason);
  }

  private proc: ChildProcessWithoutNullStreams | undefined;
  /** `halt`で止めた直後は、待ち行列の指示を送ってCLIを起こさない（Issue #2146）。 */
  private holdQueueAfterStop = false;
  /** sandboxの外へ回らない形のネットワークコマンドを止めるhookを登録するか（Issue #1668）。 */
  private sandboxBashGuard = false;
  /** 設定で足したsandboxの除外パターン。hookの判定へ渡す（Issue #2133）。 */
  private sandboxExtraExcludedCommands: readonly string[] = [];
  /** 直近の起動でargvへ載せたmodel/effort（Issue #2016）。 */
  private launchedModel: { model: string; effort: string } | undefined;
  private buffer = '';
  private state: ChatState = initialClaudeState;
  private nextControlId = 1;
  private readonly waiting = new Map<string, WaitingApproval>();
  /** こちらから出した要求の用途。応答は種類ごとに形が違うため、idで引く。 */
  private readonly outgoing = new Map<string, Outgoing>();
  /** 取り込み待ちがあるため、`interrupt()`がターンの確定を中断の応答まで見送った（Issue #2022）。 */
  private interruptDeferred = false;
  /** 中断後にもresultが届くことがあるため、欠測の記録は次のターンかプロセス終了まで待つ。 */
  private interruptedUsagePending = false;
  /** 中断の直後に送った発言をCLIが取り込んだことを見分ける。 */
  private interruptedUsageBoundary: string | undefined;
  /** 中断応答より先にエコーされた取り込み待ちの発言。 */
  private readonly earlyInterruptEchoes = new Set<string>();
  private pendingUserEcho:
    { uuid: string; text: string; attachments: readonly Attachment[] } | undefined;
  /** 承認要求が一度でも届いたか。届かない構成を利用者へ知らせるために見る。 */
  private sawApprovalRequest = false;
  private handshakeDone = false;
  private controlReady: boolean | undefined;
  private readonly readyListeners = new Set<(ready: boolean) => void>();
  private readonly conversationListeners = new Set<(notice: ClaudeConversationNotice) => void>();
  private readonly approvalRequests = new Set<string>();
  private approvalGeneration = 0;

  /** CLIが持っている使えるコマンド。取れるまでは空。 */
  private commandList: SlashCommand[] = [];
  private modelList: ModelInfo[] | undefined;
  private onModels: ((models: ModelInfo[]) => void) | undefined;
  /** `rewind_files` の応答待ち。requestIdごとに解決関数を覚える（design.md「Claude Codeの巻き戻し」）。 */
  private readonly rewindWaiting = new Map<string, (result: RewindFilesResult) => void>();
  /**
   * `side_question` の応答待ち（issue #334、design.md §14.62）。
   * `rewindWaiting` と同じ形に、進捗通知（`control_request_progress`。
   * `api_retry`時にユーザーへ「なぜ待たされているか」を伝えるために使う）を都度渡す
   * `onProgress` を添える。
   */
  private readonly sideQuestionWaiting = new Map<
    string,
    {
      resolve: (result: SideQuestionResult) => void;
      onProgress: (progress: ControlRequestProgress) => void;
    }
  >();
  /**
   * 起動前にidを決めた分岐のうち、最初のresultがまだ届いていないもの。分岐先のtranscriptは
   * それまで存在しないため、休止からの再開は`-r <forkId>`ではなく元idからの分岐で起動し直す。
   * 途中の発言からの分岐（Issue #2210）は、切る位置`resumeSessionAt`も同じに渡し直す。
   */
  private pendingFork: PendingForkLaunch | undefined;

  /** 最初のresultが届いて分岐が確定したときの通知先（`pendingFork`を保存している側が消す）。 */
  onForkSettled: ((forkId: string) => void) | undefined;

  /** 未確定の分岐（元idと分岐先id）。確定済み・分岐でないときは`undefined`。 */
  getPendingFork(): PendingForkLaunch | undefined {
    return this.pendingFork;
  }

  /**
   * 切る位置を付けた分岐の起動を見届けている間の状態（Issue #2210）。最初の`system/init`で
   * 成功、その前のエラーのresult・終了で失敗とする。CLIは切る位置が見つからないと入力を待たずに
   * `error_during_execution`のresultを出して終了し、引数を知らない古いCLIは`error: unknown option`を
   * stderrへ出して終了する（実測、CLI 2.1.332）。成功時は最初の入力まで何も出さない。
   */
  private forkLaunch: { stderr: string | undefined } | undefined;
  /** `start()`の後、CLIが会話を始められたと分かるまで置く（Issue #2824）。 */
  private startupWatch: { stderr: string | undefined } | undefined;

  /** 切る位置を付けた分岐の起動の成否。1回の起動につき1度だけ呼ぶ。 */
  onForkLaunch: ((outcome: ForkLaunchOutcome) => void) | undefined;

  private settleForkLaunch(outcome: ForkLaunchOutcome): void {
    if (this.forkLaunch === undefined) {
      return;
    }
    this.forkLaunch = undefined;
    this.onForkLaunch?.(outcome);
  }
  /**
   * `mcp_status` の応答待ち（design.md §16.21「ツールの可視性の確認」）。
   * `rewindWaiting` と同じ形（requestIdごとに解決関数を覚える）。
   */
  private readonly mcpStatusWaiting = new Map<
    string,
    (servers: McpServerView[] | undefined) => void
  >();
  private readonly configurationWaiting = new Map<
    string,
    { resolve: (response: ControlResponse) => void; reject: (error: Error) => void }
  >();
  private mcpConfiguring = false;
  /**
   * `reload_skills` の応答待ち（issue #202、design.md TP-90）。
   * `mcpStatusWaiting` と同じ形。プロセスが無ければ`undefined`で即解決する
   * （`checkMcpStatus`と同じ「見えない」側への倒し方）。
   */
  private readonly skillsWaiting = new Map<
    string,
    (snapshot: SkillsSnapshot | undefined) => void
  >();
  /**
   * 使っていないCLIの終了と再開（Issue #1808）の段階。`running`以外の段階はタブの表示
   * （`ChatState.processSuspension`）にも出す。
   */
  private lifecycle: ProcessLifecycle = 'running';
  /** 休止から再開するときの起動の材料。休止した時点で決める。 */
  private relaunchOptions:
    { cwd: string; config: () => ClaudeConfig; planMode: boolean } | undefined;
  /** 最後に届いた`system`/`init`の`mcp_servers`。休止の時点で`mcpBeforeSuspend`へ写す。 */
  private lastInitMcpServers: InitMcpServer[] | undefined;
  private mcpBeforeSuspend: InitMcpServer[] | undefined;
  /** 最後に届いた`system/init`の`tools`・`skills`・`plugins`（Issue #2404）。 */
  private lastInitCapabilities: InitCapabilities | undefined;
  /** 再開を確定したが、再開後のMCPの接続状態（`system`/`init`）をまだ見ていない（Issue #1859）。 */
  private resumeMcpPending = false;
  /** 再開のきっかけになった発言。再開に失敗したら新しい会話で送り直す材料として渡す。 */
  private resumeRequest: { text: string; attachments: readonly Attachment[] } | undefined;
  /** 再開中のCLIがstderrへ出した最後の行（失敗の理由に使う）。 */
  private resumeStderr: string | undefined;
  private resumeListener: ((outcome: ResumeOutcome) => void) | undefined;
  /** 休止・再開の段階が落ち着く（`running`/`suspended`/`resumeFailed`）のを待つ呼び出し。 */
  private lifecycleWaiters: (() => void)[] = [];

  constructor(
    private readonly claudePath: () => string,
    private readonly log: Logger,
    private readonly onChange: (state: ChatState) => void,
    /** 承認要求を扱えないと判った時に一度だけ呼ぶ。 */
    private readonly onApprovalUnavailable: () => void = () => undefined,
    /** 使えるコマンドが判った時と、途中で増減した時に呼ぶ。 */
    private readonly onCommands: (commands: readonly SlashCommand[]) => void = () => undefined,
    /**
     * 承認要求を、承認カードを出す前に自動判定へ回す（design.md §16.10の6）。
     *
     * 既定は常に `ask`（従来通り必ず承認カードを出す）。タスク管理下のセッションだけ
     * `ClaudeChatViewManager` が実際の判定へ差し替える。判定そのもの
     * （`classifyApprovalRequest`）を呼ぶのは runner.ts の責務で、ここは口を通すだけ。
     *
     * 第2引数は `can_use_tool` 要求の生payload（`tool_name` / `input` を含む）。
     * `PendingApproval`（表示用に文字列結合済み）だけでは判定に使う `command` /
     * 変更対象パスを取り出せないため渡す（design.md §16.7）。
     */
    private readonly interceptApproval: (
      approval: PendingApproval,
      rawParams: Record<string, unknown>,
    ) => Promise<ApprovalHandlerResult> = () => Promise.resolve({ kind: 'ask' }),
    /**
     * プロセスの起こし方（Issue #186）。既定は実際に `claude` を起動する。統合テストだけが
     * ここをフェイクへ差し替え、stdin へ書かれたcontrol_requestを観測する。
     */
    private readonly spawnProcess: ClaudeSpawnPort = (command, args, options) =>
      spawn(command, [...args], { ...options, stdio: ['pipe', 'pipe', 'pipe'] }),
    /**
     * 自動引き継ぎ（Issue #1079）をこのセッションの初めからONにするか（Issue #1091）。
     *
     * 値の出どころはユーザー設定（`agent.autoHandoff.enabled`）だが、この層は `vscode` を
     * importしない（CONTRIBUTING.mdの「レイヤの制約」）ため、読むのは呼び出し側の
     * `claudeChatView.ts` に任せて値だけ受け取る。`LoopController` のしきい値と同じ流儀。
     */
    private readonly initialAutoHandoff: boolean = initialClaudeState.autoHandoff,
    /**
     * 自動引き継ぎの自動承認（Issue #1350）をこのセッションの初めからONにするか。
     *
     * 値の出どころはユーザー設定（`agent.autoHandoff.autoApprove`）だが、`initialAutoHandoff`
     * と同じ理由でこの層は `vscode` をimportしないため、値だけ受け取る。
     */
    private readonly initialAutoHandoffAutoApprove: boolean = initialClaudeState.autoHandoffAutoApprove,
    /**
     * 自動返信モード（Issue #1353）をこのセッションの初めからONにするか。
     *
     * `initialAutoHandoff` と同じ理由・同じ流儀で、値の出どころ（ユーザー設定
     * `agent.chat.autoReply.enabled`）を読むのは呼び出し側の `claudeChatView.ts` に任せる。
     */
    private readonly initialAutoReply: boolean = initialClaudeState.autoReply,
    /**
     * ツール出力の退避先（issue #1325）。渡さない場合は退避せず、従来どおり本文を
     * すべてメモリに持つ（テストやディスクを使えない経路のため）。
     */
    outputOffload?: OutputOffloadPort,
    /**
     * CLIの設定ディレクトリ（`claude.configDir`。Issue #1924）。渡したときだけ `CLAUDE_CONFIG_DIR`
     * へ入れる。アカウントの認証情報（`.credentials.json`）をCLIと拡張機能が同じ場所で扱うため。
     */
    private readonly configDir?: string,
  ) {
    this.state = {
      ...initialClaudeState,
      autoHandoff: initialAutoHandoff,
      autoHandoffAutoApprove: initialAutoHandoffAutoApprove,
      autoReply: initialAutoReply,
    };
    this.offload = outputOffload === undefined ? undefined : new OutputOffloadRunner(outputOffload);
  }

  /** ツール出力のセッション総量の上限（issue #1325）を受け持つ係。 */
  private readonly offload: OutputOffloadRunner | undefined;

  /**
   * 使えるスラッシュコマンド。
   *
   * 組込コマンドをこちらで並べるのはやめた（手で並べた一覧は実在しないものを含んでいた）。
   * CLIが `initialize` の応答で返し、増減は `commands_changed` で届く。
   */
  get commands(): readonly SlashCommand[] {
    return this.commandList;
  }

  /**
   * CLIが`initialize`の応答で返したモデル一覧（Issue #2427）。まだ届いていなければ`undefined`。
   * プロファイルごとに使えるモデルが違いうるため、その会話のCLIが返した値を持っておく。
   */
  getAvailableModels(): ModelInfo[] | undefined {
    return this.modelList;
  }

  /** モデル一覧が届いた時に呼ぶ。コンストラクタの引数を増やさないよう後から差し込む。 */
  setOnModels(listener: ((models: ModelInfo[]) => void) | undefined): void {
    this.onModels = listener;
  }

  /** 動いているCLIのpid（資源の計測と一時停止の子孫プロセスの終了に使う。Issue #1629）。 */
  get pid(): number | undefined {
    return this.proc?.pid;
  }

  // 取り込み待ちの指示があると、画面の完了番号は変わらなくても相談のターンは終わる。
  onAdvisorTurnEnd: (() => void) | undefined;

  canConsult(name: string): boolean {
    return (
      !this.interruptedUsagePending &&
      this.lastInitMcpServers?.some((s) => s.name === name && s.status === 'connected') === true
    );
  }

  get threadId(): string | undefined {
    return this.state.threadId;
  }

  getState(): ChatState {
    return this.state;
  }

  /**
   * CLIとはやり取りせず、拡張機能側だけで完結した出来事を会話に1行残す
   * （issue #5のシェルコマンド入力など）。プロセスが生きていなくても呼べる
   * （会話を閉じた後の操作を弾く理由が無いため）。
   */
  noteLocalEvent(id: string, text: string): void {
    this.update(appendNotice(this.state, id, text));
  }

  /**
   * 脇道の質問（issue #334、design.md §14.62）を会話へ1項目として残す/更新する。
   * `noteLocalEvent`と同じくCLIとのやり取り（transcript）には一切乗らない、
   * この画面だけの表示。同じidで呼び直すと上書きする（`appendSideQuestion`参照）。
   */
  noteSideQuestion(id: string, display: { status: string; text: string; detail: string }): void {
    this.update(appendSideQuestion(this.state, id, display));
  }

  /**
   * セカンドオピニオン（Issue #894）を会話へ1項目として残す/更新する。
   * `noteSideQuestion` と同じくCLIとのやり取り（transcript）には乗らない画面だけの表示。
   */
  noteSecondOpinion(id: string, display: { status: string; text: string; detail: string }): void {
    this.update(appendSecondOpinion(this.state, id, display));
  }

  /** 要約エージェント（issue #1473）の注記を足す/更新する。CLIへは送らない。 */
  noteEndSummary(id: string, display: { status: string; text: string; detail: string }): void {
    this.update(appendEndSummary(this.state, id, display));
  }

  /**
   * プロセスを起動せず、会話を表示するだけの状態にする（Issue #1775）。VS Codeが復元した
   * オーケストレータモードのタブを表示専用で戻すのに使う。続きは`openTaskSession`が別の
   * インスタンスで開く。
   */
  showReadOnly(
    sessionId: string,
    initial: Pick<
      ClaudeStreamOptions,
      'initialItems' | 'initialTodos' | 'initialTodoHistory' | 'initialName'
    >,
  ): void {
    this.update({
      ...initialClaudeState,
      threadId: sessionId,
      items: initial.initialItems ?? [],
      todos: initial.initialTodos ?? initialClaudeState.todos,
      todoHistory: initial.initialTodoHistory ?? initialClaudeState.todoHistory,
      name: initial.initialName,
    });
  }

  /** プロセスを起動する。発言はこの後 `send` で流す。 */
  start(options: ClaudeStreamOptions): void {
    // 現状の`claudeChatView.ts`（`openNew`/`openTaskSession`/resume/fork/restore）は
    // いずれも`buildEntry()`で`new ClaudeStreamSession(...)`した直後のインスタンスへ
    // 一度だけ`start()`を呼ぶ経路で、同一インスタンスへ再度`start()`が呼ばれる経路は
    // 現状無い。ただしそれは呼び出し側の運用に依存した前提であり、`ClaudeStreamSession`
    // 自身が「一度きりの前提」を強制してもいない。将来同一インスタンスを使い回す変更が
    // 入った場合や、クラッシュ後の再起動が同一インスタンスへ`start()`し直す形に変わった
    // 場合に備え、前回分の応答待ちを積み残さないよう新しいプロセスを起こす前に必ず
    // 解放しておく。現状の呼び出し方では各Mapは常に空のため、この呼び出しは実質no-op
    // （issue #355のレビュー指摘: 断定していた「複数回呼ばれる」根拠が誤りだったため
    // 訂正）。
    this.recordUnfinishedTurnUsage();
    this.releasePendingWaiters();
    this.approvalRequests.clear();
    // 分岐先のtranscriptは最初のresultまで無い。それまでの再起動は元idからの分岐でやり直す
    this.pendingFork =
      options.target.kind === 'fork' && options.sessionId !== undefined
        ? {
            sourceId: options.target.sessionId,
            forkId: options.sessionId,
            ...(options.target.resumeSessionAt === undefined
              ? {}
              : { resumeSessionAt: options.target.resumeSessionAt }),
          }
        : undefined;
    this.forkLaunch =
      options.target.kind === 'fork' && options.target.resumeSessionAt !== undefined
        ? { stderr: undefined }
        : undefined;
    // 切る位置を付けた分岐の失敗は、`onForkLaunch`の受け手がいれば、そちらが知らせる
    this.startupWatch =
      this.forkLaunch === undefined || this.onForkLaunch === undefined
        ? { stderr: undefined }
        : undefined;
    this.lifecycle = 'running';
    this.relaunchOptions = undefined;
    // 前のプロセスで持ち越した再開後のMCP比較を、新しい会話の最初の`init`へ混ぜない
    this.mcpBeforeSuspend = undefined;
    this.resumeMcpPending = false;
    // 残量の分母（Issue #1747）。`/autocompact` の応答が届けば `streamJson.ts` が上書きする
    this.state = {
      ...this.state,
      autoCompactLimit: readClaudeAutoCompactWindow(options.cwd, undefined, undefined, this.log),
    };
    this.sandboxBashGuard = options.config.sandboxBashGuard === true;
    this.sandboxExtraExcludedCommands = options.config.sandboxExtraExcludedCommands ?? [];

    this.launch(options);

    const threadId =
      options.target.kind === 'resume' ? options.target.sessionId : options.sessionId;
    this.update({
      ...initialClaudeState,
      threadId,
      items: options.initialItems ?? [],
      todos: options.initialTodos ?? initialClaudeState.todos,
      todoHistory: options.initialTodoHistory ?? initialClaudeState.todoHistory,
      name: options.initialName,
      // ここが実効値になるため、構築時と同じ初期値を入れ直す（Issue #1091）
      autoHandoff: this.initialAutoHandoff,
      // 自動承認（Issue #1350）も同じ理由で入れ直す
      autoHandoffAutoApprove: this.initialAutoHandoffAutoApprove,
      // 自動返信モード（Issue #1353）も同じ理由で入れ直す
      autoReply: this.initialAutoReply,
    });

    this.initializeControl();
  }

  /**
   * 直近の起動でargvの`--model` / `--effort`へ載せた値（Issue #2016）。載せなかった項目は
   * 空文字。まだ起動していなければ`undefined`。
   */
  getLaunchedModel(): { model: string; effort: string } | undefined {
    return this.launchedModel;
  }

  /**
   * 工程セッションでpluginのhookを止める環境変数を渡すか。Stop hook（skill-retro。Issue #2087）の
   * `SKILL_RETRO_DISABLE`と、推奨・回答・判断のツールの直前に審査を挟むhookの
   * `DECISION_GATE_DISABLE`（Issue #2238。工程の送信上限とぶつかる）を一緒に渡す。
   */
  private suppressSkillRetro = false;

  /**
   * プロファイルの会話か（Issue #2427）。あれば`CLAUDE_CONFIG_DIR`をプロファイルの設定ディレクトリに
   * し、認証を上書きする環境変数を外し、`settingsPath`を`--settings`で渡す。
   */
  private profile: ClaudeProfileLaunch | undefined;
  private profileResolver: ProfileResolver | undefined;

  /** プロファイルを次回起動から使う。起動前に呼ぶ。 */
  setProfile(profile: ClaudeProfileLaunch | undefined): void {
    this.profile = profile;
  }

  /**
   * resume・分岐の起動で、元の会話の履歴があるプロファイルを引く関数（Issue #2427）。
   * 履歴は持ち主のプロファイルの設定ディレクトリにしか無いため、そこで起動しないと
   * CLIが会話を見つけられない。持ち主のプロファイルが削除済みなら`'deleted'`を返す。
   */
  setProfileResolver(resolver: ProfileResolver | undefined): void {
    this.profileResolver = resolver;
  }

  /** 次回起動で使うプロファイル。分岐などで元の会話から引き継ぐのに使う。 */
  getProfile(): ClaudeProfileLaunch | undefined {
    return this.profile;
  }

  /** 次回起動で使うプロファイルのID。無ければ既定のアカウント。 */
  get profileId(): string | undefined {
    return this.profile?.id;
  }

  private localInferenceResolver: LocalInferenceResolver | undefined;
  /** 直近の起動で使ったローカルの推論先（Issue #2422）。クラウドの会話は`undefined`。 */
  private launchedLocal: LocalLaunch | undefined;

  /** 会話の推論先を引く関数（Issue #2422）。新規・再開・分岐・休止からの再開のすべてで呼ぶ。 */
  setLocalInferenceResolver(resolver: LocalInferenceResolver | undefined): void {
    this.localInferenceResolver = resolver;
  }

  /** 直近の起動で使ったローカルの推論先。 */
  get localLaunch(): LocalLaunch | undefined {
    return this.launchedLocal;
  }

  /** 起動に使うローカルの推論先。クラウドなら`undefined`、起動してはならなければ例外にする。 */
  private resolveLocalLaunch(
    options: Pick<ClaudeStreamOptions, 'target' | 'sessionId' | 'config'>,
  ): LocalLaunch | undefined {
    const { target } = options;
    const inference =
      this.localInferenceResolver?.({
        kind: target.kind,
        sessionId: target.kind === 'resume' ? target.sessionId : options.sessionId,
        sourceId: target.kind === 'fork' ? target.sessionId : undefined,
      }) ?? 'cloud';
    if (inference === 'cloud') {
      return undefined;
    }
    if ('refusal' in inference) {
      throw new Error(inference.refusal);
    }
    if (this.profile !== undefined) {
      throw new Error('プロファイルの会話では、ローカルの推論先を使えません');
    }
    const conflicts = conflictingLocalArgs(options.config.additionalArgs);
    if (conflicts.length > 0) {
      throw new Error(
        `起動引数の${conflicts.join('、')}が推論の送り先を変えうるため、ローカルの会話を開始できません。設定 claude.additionalArgs と、読み取り専用で足したリポジトリを確認してください`,
      );
    }
    return inference;
  }

  /** CLIの接続先・認証に関わる環境変数。ローカルの会話は、利用者の認証と接続先を外して上書きする。 */
  private inferenceEnv(): NodeJS.ProcessEnv {
    if (this.launchedLocal !== undefined) {
      const inherited = withoutAuthEnv(process.env);
      return { ...inherited, ...claudeLocalEnv(this.launchedLocal, inherited) };
    }
    // プロファイルの会話は、環境変数のアカウントで動かないよう認証の環境変数を外す（Issue #2427）
    return this.profile === undefined ? process.env : withoutAuthEnv(process.env);
  }

  /** `SKILL_RETRO_DISABLE=1`と`DECISION_GATE_DISABLE=1`を次回起動から渡す。起動前に呼ぶ。 */
  setSuppressSkillRetro(on: boolean): void {
    this.suppressSkillRetro = on;
  }

  /**
   * CLIを起動し、stdout・終了の受け口を配線する。会話の状態には触れない（`start()`と、
   * 休止からの再開（Issue #1808）の`resumeProcess()`で共用する）。
   */
  private launch(
    options: Pick<ClaudeStreamOptions, 'cwd' | 'target' | 'sessionId' | 'config'>,
  ): void {
    this.lastInitMcpServers = undefined;
    this.lastInitCapabilities = undefined;
    // 累計はプロセスごとに数え直す。起点は起動直後の`get_usage`で取り直す
    this.modelUsageMeter.reset();
    this.meteredConversation = undefined;
    if (options.target.kind !== 'new') {
      const owner = this.profileResolver?.(options.target.sessionId);
      if (owner === 'deleted') {
        // 前の起動のプロファイルを残すと、消えた設定ディレクトリをCLIが空のまま作り直す
        this.profile = undefined;
      } else if (owner !== undefined) {
        this.profile = owner;
      }
    }
    const local = this.resolveLocalLaunch(options);
    this.launchedLocal = local;
    const { args, warnings } = buildClaudeStreamArgs({
      target: options.target,
      sessionId: options.sessionId,
      cwd: options.cwd,
      config:
        local === undefined
          ? options.config
          : { ...options.config, model: local.modelId, effort: '' },
      pluginDirs: omitDuplicatedBundledRoot(
        extensionPluginRoots(),
        this.profile?.configDir ?? this.configDir,
        (m) => this.log.warn(m),
      ),
      ...(this.profile?.settingsPath === undefined ? {} : { settings: this.profile.settingsPath }),
      ...(local === undefined
        ? {}
        : {
            settings: JSON.stringify(claudeLocalSettings(local, withoutAuthEnv(process.env))),
          }),
    });
    for (const w of warnings) {
      this.log.warn(w);
    }
    // 起動前の検証（Issue #2016）のため、実際にargvへ載せた値を覚えておく
    this.launchedModel = { model: argValue(args, '--model'), effort: argValue(args, '--effort') };

    const proc = this.spawnProcess(this.claudePath(), args, {
      cwd: options.cwd,
      // `rewind_files`（ファイルの巻き戻し）はこの環境変数を立てないと、非対話
      // （`--print`）環境ではチェックポイントが作られず常に失敗する（実測。CLIバイナリの
      // strings解析で見つけたゲート関数 `QF()` がinteractive判定を見ている。
      // design.md「Claude Codeの巻き戻し」参照）。ドキュメントに無い変数だが、名前
      // （SDK向け）と挙動から拡張機能のような非対話クライアント向けの明示的な入口と判断し、
      // 常に立てる。CLIの更新で消える・形が変わる可能性はあり、その場合は
      // `rewind_files` の応答が失敗として返るだけで、会話自体は影響を受けない。
      //
      // `AGENT_EXTENSION_AUTO_HANDOFF` は、引き継ぎを拡張が受け持つことをhookへ知らせる
      // （Issue #1747）。`~/.claude/hooks/user-prompt-submit/context-check.py` はこれを見て、
      // 拡張と別の基準で引き継ぎを指示しない。自動引き継ぎが切れている会話で立てると、hookも
      // 拡張も引き継がなくなるので、起動時点で有効なときだけ立てる。環境変数は起動時に固定
      // されるため、会話中にトグルを切り替えても次の起動まで反映されない
      env: {
        ...this.inferenceEnv(),
        CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING: '1',
        ...(this.profile !== undefined
          ? { CLAUDE_CONFIG_DIR: this.profile.configDir }
          : this.configDir === undefined || this.configDir === ''
            ? {}
            : { CLAUDE_CONFIG_DIR: this.configDir }),
        ...(this.state.autoHandoff ? { AGENT_EXTENSION_AUTO_HANDOFF: '1' } : {}),
        // 工程セッションでpluginのStop hookが停止を止めないようにする（Issue #2087）。
        // 判断の審査hookも工程では外す（Issue #2238）。未知の環境変数は無視される
        ...(this.suppressSkillRetro
          ? { SKILL_RETRO_DISABLE: '1', DECISION_GATE_DISABLE: '1' }
          : {}),
      },
    });
    this.identity = {};
    this.proc = proc;

    // `proc.on('error')`は起動失敗しか拾わない。起動後に相手が終了した状態へ書き込むと
    // 飛ぶEPIPE等はここで捕まえないとNodeの未捕捉例外になる（issue #155、design.md
    // §14.31）。常駐セッションなので、既存のexit/errorハンドラと同じ「ターン失敗」の
    // 経路へ寄せる。
    //
    // 以下の5ハンドラは、この`start()`呼び出しでクロージャに捕まえた`proc`（この世代の
    // プロセス）を対象とする。overflow等で`this.proc`を`undefined`へ戻した後、次の
    // `start()`が新しいプロセスを起こし終えてから、古い世代の`exit`/`error`/`stdin`
    // エラーやstdout/stderrの出力が遅れて届くことがある（issue #419、`connection.ts`の
    // CRITICALと同種）。その時点で`this.proc`は既に新しいプロセスを指しているため、
    // 素通りで`this.proc = undefined`にすると新しいターンを巻き込んで壊す。
    // `this.proc !== proc`で世代のずれを検出し、古い世代からの通知は捨てる。
    guardStdinErrors(proc, (e) => {
      if (this.proc !== proc) {
        return;
      }
      this.log.error(`claudeへの書き込みに失敗しました: ${e.message}`);
      this.proc = undefined;
      // 休止のために入力を閉じた後のEPIPEは、終了したのと同じに扱う（Issue #1808）。
      // 世代がずれてexitハンドラは素通りになるため、ここで休止を確定させる
      if (this.lifecycle === 'stopping') {
        this.finishSuspend();
        return;
      }
      if (this.lifecycle === 'resuming') {
        this.failResume(e.message);
      }
      this.settleForkLaunch({ ok: false, reason: this.forkLaunch?.stderr ?? e.message });
      this.reportStartupFailure(this.startupWatch?.stderr ?? e.message);
      // exit/errorハンドラと同じ「ターン失敗」の経路なので、承認待ち・各種応答待ちも
      // 同じく解放する。放置するとawaitしている側が永遠に待つ（issue #355）
      this.releasePendingWaiters();
      this.update(this.stateAfterProcessGone());
    });

    proc.stdout.on('data', (chunk: Buffer) => {
      if (this.proc !== proc) {
        return;
      }
      this.receive(chunk.toString('utf8'));
    });
    proc.stderr.on('data', (chunk: Buffer) => {
      if (this.proc !== proc) {
        return;
      }
      const line = chunk.toString('utf8').trim();
      if (line !== '') {
        this.log.info(`[claude] ${line.slice(0, 300)}`);
        // 再開に失敗した理由（`No conversation found ...`）はstderrにだけ出る（Issue #1808）
        if (this.lifecycle === 'resuming') {
          this.resumeStderr = line.slice(0, 300);
        }
        // 古いCLIの`error: unknown option '--resume-session-at'`もstderrにだけ出る（Issue #2210）
        if (this.forkLaunch !== undefined && this.forkLaunch.stderr === undefined) {
          this.forkLaunch.stderr = line.split('\n')[0]?.slice(0, 300);
        }
        // 失敗の理由は警告の後に出るため、最後の行を残す（Issue #2824）
        if (this.startupWatch !== undefined) {
          this.startupWatch.stderr = line.split('\n').at(-1)?.slice(0, 300);
        }
      }
    });
    proc.on('exit', (code) => {
      if (this.proc !== proc) {
        return;
      }
      this.log.info(`claudeが終了しました (code ${code ?? 'unknown'})`);
      this.proc = undefined;
      if (this.lifecycle === 'stopping') {
        this.finishSuspend();
        return;
      }
      if (this.lifecycle === 'resuming') {
        this.failResume(this.resumeStderr ?? `CLIが終了しました (code ${code ?? 'unknown'})`);
      }
      this.settleForkLaunch({
        ok: false,
        reason: this.forkLaunch?.stderr ?? `CLIが終了しました (code ${code ?? 'unknown'})`,
      });
      this.reportStartupFailure(
        this.startupWatch?.stderr ?? `CLIが終了しました (code ${code ?? 'unknown'})`,
      );
      // 承認待ち（waiting）・rewind_files/mcp_status/reload_skillsの応答待ちを解放する。
      // 放置するとCLIの異常終了時にawaitしている側が永遠に待つ（issue #355、dispose()と
      // 同じ解放処理を共有）
      this.releasePendingWaiters();
      // 会話の途中でプロセスが消えた形なので、続きは送れない
      this.update(this.stateAfterProcessGone());
    });
    proc.on('error', (e) => {
      if (this.proc !== proc) {
        return;
      }
      this.log.error(`claudeを起動できません: ${e.message}`);
      this.proc = undefined;
      if (this.lifecycle === 'resuming') {
        this.failResume(e.message);
      }
      this.settleForkLaunch({ ok: false, reason: e.message });
      this.reportStartupFailure(e.message);
      // 起動直後にCLIが異常終了した場合も、exitハンドラと同様に解放する（issue #355）
      this.releasePendingWaiters();
      this.update(this.stateAfterProcessGone());
    });
  }

  /**
   * 休止・再開の受け口（Issue #1808）。再開の成否を呼び出し側（view層）へ知らせる。
   * 失敗したときは、再開のきっかけになった発言を渡す（新しい会話として送り直すかを選ばせるため）。
   */
  setResumeListener(listener: (outcome: ResumeOutcome) => void): void {
    this.resumeListener = listener;
  }

  /**
   * 使っていないCLIを終了してよい状態か（Issue #1808）。
   *
   * ターン・承認・問い合わせ・待ち行列・backgroundの処理・こちらから出した要求の応答待ちの
   * どれも残っていないこと。view層が持つ条件（ループ・引き継ぎ・工程など）は別に見る。
   */
  get idleForSuspend(): boolean {
    const s = this.state;
    return (
      this.proc !== undefined &&
      this.lifecycle === 'running' &&
      s.threadId !== undefined &&
      s.restore === undefined &&
      !s.busy &&
      this.interruptedUsageBoundary === undefined &&
      s.approvals.length === 0 &&
      s.prompts.length === 0 &&
      s.queued.length === 0 &&
      s.backgroundTerminals.length === 0 &&
      this.waiting.size === 0 &&
      this.rewindWaiting.size === 0 &&
      this.sideQuestionWaiting.size === 0 &&
      this.mcpStatusWaiting.size === 0 &&
      this.configurationWaiting.size === 0 &&
      !this.mcpConfiguring &&
      this.skillsWaiting.size === 0
    );
  }

  /** 既存の起動経路を使い、実際にinitializeを受けた世代だけを接続する。 */
  async connectConversation(): Promise<'ready' | 'unsupported' | 'failed' | 'timeout'> {
    if (this.suspended) this.resumeProcess('', []);
    if (
      !this.proc ||
      this.lifecycle === 'closed' ||
      this.lifecycle === 'resumeFailed' ||
      this.lifecycle === 'stopping'
    )
      return 'failed';
    if (this.controlReady !== undefined) return this.controlReady ? 'ready' : 'unsupported';
    return new Promise((resolve) => {
      const done = (ready: boolean) => {
        clearTimeout(timer);
        this.readyListeners.delete(done);
        resolve(ready ? 'ready' : this.controlReady === false ? 'unsupported' : 'failed');
      };
      const timer = setTimeout(() => {
        this.readyListeners.delete(done);
        resolve('timeout');
      }, 30_000);
      this.readyListeners.add(done);
    });
  }

  get conversationReady(): boolean {
    return (
      this.lifecycle === 'running' &&
      this.controlReady === true &&
      this.proc !== undefined &&
      canWriteStdin(this.proc)
    );
  }

  observeConversation(listener: (notice: ClaudeConversationNotice) => void): () => void {
    this.conversationListeners.add(listener);
    return () => this.conversationListeners.delete(listener);
  }

  reportConversationError(error: unknown): void {
    this.log.warn(`会話の通知に失敗しました: ${String(error)}`);
  }

  private notifyConversation(notice: ClaudeConversationNotice): void {
    for (const listener of this.conversationListeners) {
      try {
        listener(notice);
      } catch (error) {
        this.reportConversationError(error);
      }
    }
  }

  /** CLIのプロセスが動いているか。落ちた・休止した後は`false`。 */
  get hasProcess(): boolean {
    return this.proc !== undefined;
  }

  /** 休止中（次の送信で`--resume`する）か。 */
  get suspended(): boolean {
    return this.lifecycle === 'suspended';
  }

  /**
   * 使っていないCLIを終了する（Issue #1808）。session-idは残し、次の`send()`で`--resume`する。
   *
   * 入力を閉じてCLI自身の終了を待ち、`graceMs`で終わらなければシグナルで止める。終了を待つ
   * 間に来た送信は待ち行列へ積み、終了を待ってから再開して送る。
   *
   * @param relaunch 再開に使う作業ディレクトリと起動設定。設定は再開する時点で読み直す
   *   （休止中に変えたモデル・effortを効かせるため）
   * @returns 終了させたか。終了してよい状態でなければ何もせず`false`
   */
  async suspend(
    relaunch: { cwd: string; config: () => ClaudeConfig },
    graceMs = SUSPEND_GRACE_MS,
  ): Promise<boolean> {
    const proc = this.proc;
    if (proc === undefined || !this.idleForSuspend) {
      return false;
    }
    await this.stopProcessKeepingSession(proc, relaunch, graceMs);
    return true;
  }

  /**
   * ターンの途中でもCLIを終了する（引き継ぎで前の世代を止める。Issue #2146）。`suspend`と違い
   * 使っていない状態を求めない。session-idとタブは残し、次の送信で`--resume`する。
   *
   * @returns プロセスが無ければ`undefined`。あれば、`graceMs`の間に終わらずシグナルで止めたか
   */
  async halt(
    relaunch: { cwd: string; config: () => ClaudeConfig },
    graceMs = SUSPEND_GRACE_MS,
  ): Promise<{ forced: boolean } | undefined> {
    const proc = this.proc;
    if (proc === undefined) {
      return undefined;
    }
    // 待たせていた指示を終了の直後に送ると、止めたCLIをすぐ起こしてしまう
    this.holdQueueAfterStop = true;
    if (this.lifecycle === 'running') {
      return this.stopProcessKeepingSession(proc, relaunch, graceMs);
    }
    // running以外でもプロセスが生きていれば止める。再開中は発言を失わないよう失敗として
    // 呼び出し側へ返し、停止中・その他は既に進んでいる終了の完了を待つ（必要なら強制終了）
    if (this.lifecycle === 'resuming') {
      this.failResume('引き継ぎのため停止しました');
    }
    return this.stopProcess(proc, graceMs);
  }

  private async stopProcessKeepingSession(
    proc: ChildProcessWithoutNullStreams,
    relaunch: { cwd: string; config: () => ClaudeConfig },
    graceMs: number,
  ): Promise<{ forced: boolean }> {
    this.lifecycle = 'stopping';
    // Plan modeは起動引数ではなく実行中の切り替えで入るため、再開後に入れ直す
    this.relaunchOptions = { ...relaunch, planMode: this.state.planMode };
    this.mcpBeforeSuspend = this.lastInitMcpServers;
    this.resumeMcpPending = false;
    this.update({ ...this.state, processSuspension: 'stopping' });
    return this.stopProcess(proc, graceMs);
  }

  /** stdinを閉じ、`graceMs`で終わらなければシグナルで止めて、終了を待つ。 */
  private async stopProcess(
    proc: ChildProcessWithoutNullStreams,
    graceMs: number,
  ): Promise<{ forced: boolean }> {
    const exited = new Promise<void>((resolve) => {
      if (typeof proc.exitCode === 'number' || typeof proc.signalCode === 'string') {
        resolve();
        return;
      }
      proc.once('exit', () => resolve());
    });
    proc.stdin.end();
    let forced = false;
    const timer = setTimeout(() => {
      forced = true;
      killWithEscalation(proc);
    }, graceMs);
    try {
      await exited;
    } finally {
      clearTimeout(timer);
    }
    return { forced };
  }

  /** 休止のための終了を見届けた後の状態にする。終了を待つ間に来た送信があれば再開して送る。 */
  private finishSuspend(): void {
    this.lifecycle = 'suspended';
    this.buffer = '';
    this.recordUnfinishedTurnUsage();
    this.releasePendingWaiters();
    this.update({
      ...this.state,
      processSuspension: 'suspended',
      busy: false,
      // CLIの子だったbackgroundの処理はCLIと一緒に消える（`stateAfterProcessGone`と同じ理由）
      backgroundTerminals: NO_BACKGROUND_TERMINALS,
      // 再開するまで効いている承認方法は無い。画面はタブの値（再開時の起動引数）を出す（Issue #1888）
      permissionMode: undefined,
    });
    this.log.info('使っていないためClaude Codeを終了しました。次の送信で再開します');
    this.wakeLifecycleWaiters();
    const hold = this.holdQueueAfterStop;
    this.holdQueueAfterStop = false;
    if (!hold && this.state.queued.length > 0) {
      this.sendNextQueued();
    }
  }

  private wakeLifecycleWaiters(): void {
    const waiters = this.lifecycleWaiters;
    this.lifecycleWaiters = [];
    for (const wake of waiters) {
      wake();
    }
  }

  /**
   * 発言以外の操作（MCP状態確認・脇道の質問・巻き戻しなど）の前に、CLIが使える状態にする
   * （Issue #1835）。休止中なら再開し、終了を待っている間・再開している間はその完了を待つ。
   *
   * @returns CLIが使えるか。再開に失敗した、またはCLIが落ちていれば`false`
   */
  private async ensureProcess(): Promise<boolean> {
    for (;;) {
      switch (this.lifecycle) {
        case 'running':
          return this.proc !== undefined;
        case 'resumeFailed':
        case 'closed':
          return false;
        case 'suspended':
          // 発言が無い再開。失敗したときの送り直し（`resumeRequest`）は空になる
          this.resumeProcess('', []);
          break;
        case 'stopping':
        case 'resuming':
          await new Promise<void>((resolve) => this.lifecycleWaiters.push(resolve));
          break;
      }
    }
  }

  /** `ensureProcess()`が`false`だったときの、操作の失敗の文言。 */
  private unavailableMessage(): string {
    return this.lifecycle === 'resumeFailed'
      ? RESUME_FAILED_MESSAGE
      : 'セッションが起動していません';
  }

  /**
   * 休止したCLIを同じsession-idで`--resume`して起動し直す（Issue #1808）。
   *
   * 起動は同期で`this.proc`へ入るため、続けて送信しても2本目は起動しない（2件目以降は
   * `busy`で待ち行列へ回る）。成否は最初に届く`system`/`init`（成功）か、その前の
   * エラーの`result`・終了（失敗）で決める。
   */
  private resumeProcess(text: string, attachments: readonly Attachment[]): void {
    const relaunch = this.relaunchOptions;
    const sessionId = this.state.threadId;
    if (relaunch === undefined || sessionId === undefined) {
      throw new Error('セッションが起動していません');
    }
    this.lifecycle = 'resuming';
    this.resumeStderr = undefined;
    this.resumeRequest = { text, attachments };
    this.update({ ...this.state, processSuspension: 'resuming' });
    const pending = this.pendingFork;
    // 再開の成否は`observeResume`が決める。起動の見届けを二重にしない
    this.forkLaunch = undefined;
    try {
      this.launch({
        cwd: relaunch.cwd,
        target:
          pending === undefined
            ? { kind: 'resume', sessionId }
            : {
                kind: 'fork',
                sessionId: pending.sourceId,
                ...(pending.resumeSessionAt === undefined
                  ? {}
                  : { resumeSessionAt: pending.resumeSessionAt }),
              },
        sessionId: pending === undefined ? undefined : pending.forkId,
        config: relaunch.config(),
      });
    } catch (error) {
      // ローカルの推論先の登録が消えたなど、起動の前に断ったとき（Issue #2422）
      this.failResume(error instanceof Error ? error.message : String(error));
      return;
    }
    this.initializeControl();
    if (relaunch.planMode) {
      this.setPermissionMode('plan');
    }
  }

  /**
   * 最初の発言より前にCLIが失敗したら、理由を会話へ残す（Issue #2824）。応答中の失敗は
   * ターンの失敗として、休止からの再開の失敗は`failResume`が知らせるため、ここでは足さない。
   */
  private reportStartupFailure(reason: string): void {
    const watch = this.startupWatch;
    this.startupWatch = undefined;
    if (watch === undefined || this.state.busy || this.lifecycle !== 'running') {
      return;
    }
    this.noteLocalEvent(
      'startupFailed',
      `Claude Codeが会話を始められずに終わりました: ${reason || watch.stderr || '不明なエラー'}`,
    );
  }

  /** 起動の成否を、届いたイベントで決める（Issue #2824）。 */
  private observeStartup(event: Record<string, unknown>): void {
    if (this.startupWatch === undefined) {
      return;
    }
    if (event['type'] === 'system' && event['subtype'] === 'init') {
      this.startupWatch = undefined;
      return;
    }
    if (event['type'] !== 'result') {
      return;
    }
    if (event['is_error'] !== true) {
      this.startupWatch = undefined;
      return;
    }
    const errors = Array.isArray(event['errors'])
      ? event['errors'].filter((e): e is string => typeof e === 'string')
      : [];
    const result = typeof event['result'] === 'string' ? event['result'].trim() : '';
    this.reportStartupFailure(errors.join(' / ') || result);
  }

  /** 切る位置を付けた分岐の起動の成否を、届いたイベントで決める（Issue #2210）。 */
  private observeForkLaunch(event: Record<string, unknown>): void {
    if (this.forkLaunch === undefined) {
      return;
    }
    if (event['type'] === 'system' && event['subtype'] === 'init') {
      this.settleForkLaunch({ ok: true });
      return;
    }
    if (event['type'] === 'result' && event['is_error'] === true) {
      const errors = Array.isArray(event['errors'])
        ? event['errors'].filter((e): e is string => typeof e === 'string')
        : [];
      this.settleForkLaunch({
        ok: false,
        reason: errors.join(' / ') || this.forkLaunch.stderr || '不明なエラー',
      });
    }
  }

  /** 再開後のCLIから届いたイベントで、再開の成否を決める（Issue #1808）。 */
  private observeResume(event: Record<string, unknown>): void {
    if (this.lifecycle !== 'resuming') {
      return;
    }
    const mcp = readInitMcpServers(event);
    if (mcp !== undefined) {
      this.completeResume(mcp);
      return;
    }
    if (event['type'] === 'result' && event['is_error'] === true) {
      const errors = Array.isArray(event['errors'])
        ? event['errors'].filter((e): e is string => typeof e === 'string')
        : [];
      this.failResume(errors.join(' / ') || this.resumeStderr || '不明なエラー');
    }
  }

  /**
   * 再開を成功として確定する。`mcp`は`system`/`init`から読めたときだけ渡す。
   * 発言の無い再開（`ensureProcess`）では`init`が届かないため`undefined`のまま確定し、
   * MCPの比較は次に届く`init`で行う（`reportResumedMcp`）。
   */
  private completeResume(mcp: InitMcpServer[] | undefined): void {
    this.lifecycle = 'running';
    this.resumeRequest = undefined;
    this.update({ ...this.state, processSuspension: undefined });
    this.wakeLifecycleWaiters();
    this.resumeMcpPending = true;
    if (mcp !== undefined) {
      this.reportResumedMcp(mcp);
    }
  }

  /**
   * 再開後のMCPの接続状態を、休止前と比べてタブへ残す。再開を確定してから最初に届いた
   * `system`/`init`で1回だけ呼ぶ。発言の無い再開は確定の時点で`init`が無いため、次の
   * ターンの頭まで持ち越す。
   */
  private reportResumedMcp(mcp: InitMcpServer[]): void {
    if (!this.resumeMcpPending) {
      return;
    }
    this.resumeMcpPending = false;
    this.noteLocalEvent(`resumeMcp:${Date.now()}`, describeResumedMcp(this.mcpBeforeSuspend, mcp));
    this.resumeListener?.({ kind: 'resumed', mcpServers: mcp });
  }

  /**
   * 発言の無い再開は、`initialize`の成功応答で確定する（Issue #1859）。`system`/`init`は
   * 最初のターンの頭で出るため、発言を送らない限り届かず、待ち続けてしまう。存在しない
   * 会話の`--resume`は`initialize`の応答の前にエラーの`result`と終了で失敗する（実測）ので、
   * 成功応答が届いたなら再開できている。確定した後にCLIが終了しても、再開の失敗ではなく
   * 通常の「CLIが落ちた」として扱う（再開はもう済んでいるため）。
   *
   * 失敗応答でも同じく確定する。応答を返せた時点でCLIは会話を読み込んで動いており、
   * 通常の起動でも`initialize`の失敗は承認を受けられないだけで会話は続く
   * （`handleControlResponse`の`handshakeDone`の分岐）。ここで再開の失敗にすると、
   * 動いているCLIを残したまま以後の送信をすべて断ってしまう。
   */
  private observeInitializeResponse(): void {
    if (this.lifecycle !== 'resuming' || !this.isControlOnlyResume()) {
      return;
    }
    this.completeResume(undefined);
  }

  /** 発言を伴わない再開（`ensureProcess`が始めたもの）か。 */
  private isControlOnlyResume(): boolean {
    const request = this.resumeRequest;
    return request !== undefined && request.text === '' && request.attachments.length === 0;
  }

  /** 直前の`resumeProcess`が、起動の前に断って終わったか。 */
  private resumeRefused(): boolean {
    return this.lifecycle === 'resumeFailed';
  }

  private failResume(reason: string): void {
    if (this.lifecycle !== 'resuming') {
      return;
    }
    // 黙って新しい会話にしない。以後の送信は通常の「CLIが落ちた」状態と同じく受け付けない
    this.lifecycle = 'resumeFailed';
    const request = this.resumeRequest;
    this.resumeRequest = undefined;
    this.update({ ...this.state, processSuspension: 'resumeFailed' });
    this.wakeLifecycleWaiters();
    this.noteLocalEvent(
      `resumeFailed:${Date.now()}`,
      `会話を再開できませんでした（${reason}）。新しい会話として始めるかを選んでください`,
    );
    this.log.warn(`休止したClaude Codeを再開できませんでした: ${reason}`);
    this.resumeListener?.({
      kind: 'failed',
      reason,
      text: request?.text ?? '',
      attachments: request?.attachments ?? [],
    });
  }

  /**
   * 承認要求を受け取れることをCLIへ伝える。
   * 応答が返らない/失敗しても会話は続けられるため、握り潰してログに残すだけにする。
   */
  private initializeControl(): void {
    const requestId = this.claim('initialize');
    const hooks = this.sandboxBashGuard ? sandboxBashGuardHooks() : {};
    this.write(buildControlRequest(requestId, { subtype: 'initialize', hooks }));
  }

  /** 要求idを採番し、応答を読むときのために用途を覚える。 */
  private claim(kind: OutgoingKind, subject = '', note = ''): string {
    const requestId = `req_${this.nextControlId++}`;
    this.outgoing.set(requestId, { kind, subject, note });
    return requestId;
  }

  /**
   * 会話中にモデルを変える。次の発言から効く。
   *
   * 起動引数はプロセスが生きている間ずっと固定なので、これが唯一の手段。
   * 「既定」（空文字）は元に戻す手段が無いため送らない。
   */
  setModel(model: string): void {
    if (this.proc === undefined || model === '') {
      return;
    }
    const requestId = this.claim('settings', 'モデル', `モデルを ${model} に変えました`);
    this.write(buildSetModelRequest(requestId, model));
  }

  /**
   * モデルを変え、CLIが受け付けたことを確かめてから返す（Issue #2426）。
   *
   * CLIは要求を届いた順に1つずつ処理し、`get_usage`には10秒以上かかる（2026-12-26実測）。先に出した
   * `get_usage`の応答を待つ間は時間切れにしない。その間は発言も処理されないので、送信は遅れない。
   *
   * @returns `nextLaunch`はCLIが休止中（または休止の途中）で、次の起動の引数で決まること
   * @throws {ControlTimeoutError} 応答が無い。後から受け付けられることがある
   * @throws {Error} CLIが断った、または動いていない
   */
  async switchModel(model: string, timeoutMs: number): Promise<'applied' | 'nextLaunch'> {
    if (this.lifecycle === 'suspended' || this.lifecycle === 'stopping') {
      return 'nextLaunch';
    }
    if (!(await this.ensureProcess())) {
      throw new Error('Claude Codeが起動していません');
    }
    await this.requestConfiguration(
      { subtype: 'set_model', model },
      timeoutMs,
      'モデルの切り替えの応答が時間切れになりました',
      USAGE_WAIT_MAX_MS,
    );
    return 'applied';
  }

  /**
   * 会話中に承認方法を変える。
   *
   * 変わったことは `system/status` 通知の側で画面に残す。応答の成功だけを信じない
   * （他の経路で変えられた場合も同じ通知で拾える）。
   */
  setPermissionMode(mode: string): void {
    if (this.proc === undefined || mode === '') {
      return;
    }
    this.write(buildSetPermissionModeRequest(this.claim('settings', '承認方法'), mode));
  }

  /**
   * Plan modeを切り替える。
   *
   * Claude Codeでは承認方法そのものなので `set_permission_mode` で足りる。状態は
   * `system/status` 通知を正として更新するため、ここでは要求を出すだけにする。
   *
   * @param fallback 抜けるときに戻す承認方法。設定が空なら `manual`（既定）へ戻す
   */
  setPlanMode(on: boolean, fallback: string): void {
    this.setPermissionMode(on ? 'plan' : fallback === '' ? 'manual' : fallback);
  }

  /**
   * Fast mode（`/fast`）を切り替える（Issue #198）。
   *
   * 専用の制御要求は無い（CLIバイナリから `set_` 系のsubtypeを抽出しても該当が無かった）。
   * `compact` と同じくTUIと同じコマンドを発言として送る。`/fast` はトグルなので、いまの値と
   * 同じ向きへの操作は送らない（送ると意図と逆になる）。
   *
   * 状態は送った時点で反転させる。`fast_mode_state` は `initialize` の応答にしか無く、
   * 切り替えの通知が来ないため、ここで持たないと画面が追従できない。
   */
  setFastMode(on: boolean): void {
    this.assertSendable();
    if (
      this.proc === undefined ||
      this.state.fastMode === undefined ||
      this.state.fastMode === on
    ) {
      return;
    }
    this.update({ ...this.state, busy: true, turnFailed: false, fastMode: on });
    this.write(buildUserMessage('/fast'));
  }

  /**
   * 自動引き継ぎ（Issue #1079）を切り替える。
   *
   * 拡張機能側だけで完結する状態なのでCLIへは何も送らない。プロセスが動いていなくても
   * 切り替えられる（`setFastMode` と違い、CLIに対応する概念が無いため）。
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
   * `setAutoHandoff`と同じく拡張機能側だけで完結する状態なのでCLIへは何も送らない。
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
   * `setAutoHandoff` と同じく拡張機能側だけで完結する状態なのでCLIへは何も送らない。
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
   * `setAutoReply` と同じく拡張機能側だけで完結する状態なのでCLIへは何も送らない。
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
   * `setAutoReplyActivity` と同じく拡張機能側だけで完結する状態なのでCLIへは何も送らない。
   */
  setAutoHandoffBackgroundWait(waiting: boolean): void {
    if ((this.state.autoHandoffBackgroundWait ?? false) === waiting) {
      return;
    }
    this.update({ ...this.state, autoHandoffBackgroundWait: waiting });
  }

  /**
   * 会話中にeffortを変える。
   *
   * 専用の制御要求が無いため `apply_flag_settings` に載せる。**効いたことは観測できない**
   * ので、画面には「送った」までしか出さない（`control.ts` の説明を参照）。`isQuiet`なら、
   * 呼び出し側が会話に出す案内に含めるので、ここでは断られたときだけ知らせる。
   */
  setEffort(effort: string, isQuiet = false): void {
    if (this.proc === undefined || effort === '') {
      return;
    }
    const requestId = this.claim(
      'settings',
      'effort',
      isQuiet
        ? ''
        : `effort を ${effort} で送りました（CLIが結果を返さないため、効いたかどうかは確かめられません）`,
    );
    this.write(buildSetEffortRequest(requestId, effort));
  }

  /**
   * 会話中にeffortを変え、CLI自身の応答で変わったことを確かめられる経路（Issue #2056）。
   *
   * TUIと同じ `/effort <level>` をユーザー発言として送る。`setEffort`（`apply_flag_settings`）と
   * 違い、CLIが `Set effort level to <level> (this session only)` を返す（CLI 2.1.325で
   * 実測。モデル呼び出しを経由しない `<synthetic>` 応答で、`num_turns` は0）。応答は会話に残る。
   * 呼び出し側は、ターン中でないこと・値が既知の集合にあることを確かめてから呼ぶ。
   */
  setEffortBySlashCommand(effort: string): void {
    this.assertSendable();
    if (this.proc === undefined || effort === '') {
      return;
    }
    this.update({ ...this.state, busy: true, turnFailed: false });
    this.write(buildUserMessage(`/effort ${effort}`));
  }

  /**
   * 会話の名前を変える（issue #199）。
   *
   * 表示用の名前は拡張機能側（`ClaudeSessionStore`）を正とする設計のため（理由は
   * `control.ts` の `buildRenameSessionRequest` のJSDoc参照）、CLIの応答を待たず
   * `setFastMode` と同じくここで即座に `state.name` を更新して画面（タブ名・入力欄）へ
   * 反映する。`rename_session` の送信はCLI側との整合を保つためのベストエフォートで、
   * 失敗しても画面上の名前（呼び出し側が保存済み）は変わらない。
   */
  setName(name: string): void {
    if (name === '') {
      return;
    }
    this.update({ ...this.state, name });
    if (this.proc === undefined) {
      return;
    }
    const requestId = this.claim('settings', '会話名', `会話名を「${name}」に変更しました`);
    this.write(buildRenameSessionRequest(requestId, name));
  }

  /**
   * コンテキストの使用量を読み直す。TUIの `/context` と同じ数字が返る。
   *
   * 会話へ `/context` を送ると応答が会話に混ざるため、control protocol で聞く。
   * 応答が返らなくても会話は続けられるので、失敗は黙って見送る。
   */
  refreshContext(): void {
    // 応答を返さないCLIでは要求が返らない。返事待ちを1件までにして積み上がりを防ぐ
    if (
      this.proc === undefined ||
      [...this.outgoing.values()].some((o) => o.kind === 'contextUsage')
    ) {
      return;
    }
    this.write(buildContextUsageRequest(this.claim('contextUsage')));
  }

  /**
   * セッションのコストを読み直す（issue #37、design.md TP-60）。
   *
   * レート制限の消費率（`usage`）ともコンテキストの使用量（`context`）とも別の数字なので、
   * `refreshContext` と同じ作りで別のフィールド（`sessionCost`）へ持つ。会話へ `/cost` を
   * 送ると応答が会話に混ざるため、control protocolで聞く。応答が返らなくても会話は
   * 続けられるので、失敗は黙って見送る。
   *
   * 追加クレジット（`extraUsage`、issue #204）も同じ応答（`rate_limits.extra_usage`）から
   * 読めるため、専用の要求は足さずここに相乗りする（`handleControlResponse`参照）。
   */
  refreshSessionCost(): void {
    // 応答を返さないCLIでは要求が返らない。返事待ちを1件までにして積み上がりを防ぐ
    if (
      this.proc === undefined ||
      [...this.outgoing.values()].some((o) => o.kind === 'sessionCost')
    ) {
      return;
    }
    this.write(buildSessionCostRequest(this.claim('sessionCost')));
  }

  /**
   * 会話を要約して圧縮する。
   *
   * 専用の制御要求が無いため、TUIと同じく `/compact` を発言として送る
   * （`local_command` の制御要求は `Unsupported control request subtype` で失敗する）。
   * 会話の内容を不可逆に変えるため、確認は呼び出し側で済ませてから呼ぶこと。
   */
  compact(): void {
    this.assertSendable();
    if (this.proc === undefined) {
      throw new Error('セッションが起動していません');
    }
    this.update({ ...this.state, busy: true, turnFailed: false });
    this.write(buildUserMessage('/compact'));
  }

  /**
   * 他エージェント（Codex／Gemini）のローカル設定をClaude Codeへ取り込む
   * （issue #200、design.md TP-88。CodexのTP-57／issue #36に相当するClaude Code側）。
   *
   * **経路の実測（CLI 2.1.227）**: control protocolに専用の制御要求は無い。
   * `import` `import_config` `import_settings` `run_local_command` `local_command`
   * `invoke_command` `run_command` `run_slash_command`
   * `external_agent_config_detect` `detect_import` `config_migration_detect`
   * `migrate_config` の12候補を総当たりし、いずれも
   * `Unsupported control request subtype: <name>` で拒否されることを確認済み
   * （CodexのJSON-RPCのような `externalAgentConfig/detect` 相当は存在しない）。
   *
   * そのため `compact` / `fast` と同じく、TUIと同じ `/import` をユーザー発言として送る。
   * バイナリの文字列解析で `claude import [codex|gemini] [--dry-run]
   * [--yes[=<digest>]]` というサブコマンド定義と、同名のスラッシュコマンド定義
   * （`type:"local-jsx"` はTTYの対話UI専用、`type:"local"` は
   * `supportsNonInteractive:true` を持ち非対話環境向け）が見つかり、
   * `isEnabled` は機能フラグ `tengu_import` を見ている（未提供環境では一覧に出ない）。
   *
   * 実際にこの環境で `/import` を送って実測した結果: 一覧に `import` コマンドが
   * 存在し（フラグが有効）、送るとCLIが実在する `~/.codex` の設定を実際にスキャンし、
   * 32桁16進のダイジェスト付きプレビュー（何が取り込み可能か・何が自動対応不可か）が
   * 会話内の応答として返ってきた。**ただしこの応答は構造化JSONではなく、モデルが
   * 生成する自然文**（応答の言い回しはユーザー自身のCLAUDE.md等の指示にも影響される）
   * なので、拡張機能側で内容やダイジェストを機械的にパースすることはしない
   * （壊れやすく、design.mdの「実測できないことを実測したふりで書かない」に反する）。
   *
   * 実際に書き込むには、この応答に含まれるダイジェストを付けて
   * `/import --yes=<digest>` をユーザー自身がもう一度送る必要があり（ダイジェストが
   * 現在のスキャンと一致しないと拒否される＝確認後に設定が変わっていたら弾かれる）、
   * 対話ターミナルでの `claude import`（チェックボックスUI）はTTY専用のためこの拡張
   * からは使えない。つまりこの呼び出し自体は**一切書き込まない**（プレビューの要求を
   * 送るだけ）。呼び出し側の確認ダイアログは「何を・どこから」を説明するためのもので、
   * 実際の取り込み可否はCLI自身の二段階確認（本呼び出し→ダイジェスト一致の再送信）に
   * 委ねる。取り込み元はCodexまたはGemini固定（`claude import` の引数説明より。
   * このCLI自身をソースにすることはできない）。
   */
  importConfig(): void {
    this.assertSendable();
    if (this.proc === undefined) {
      throw new Error('セッションが起動していません');
    }
    this.update({ ...this.state, busy: true, turnFailed: false });
    this.write(buildUserMessage('/import'));
  }

  /**
   * 追加クレジット（usage credits）の設定・管理者への要求を扱う
   * （issue #204、design.md §14.38）。
   *
   * **経路の実測（CLI 2.1.227）**: 現在値は専用の制御要求を足さなくても取れる
   * （`get_usage`の応答の`rate_limits.extra_usage`。`refreshSessionCost`/`readExtraUsage`
   * 参照）。一方で要求（有効化・上限変更・管理者への要求）を送る専用の制御要求は無く
   * （`^(get|set)_[a-z_]*(credit|usage)[a-z_]*$`に一致するsubtypeは`get_usage`と
   * `get_context_usage`の2つだけ。issue #204のコメントの実測）、`compact` / `import` /
   * `recap`と同じくTUIと同じ`/usage-credits`をユーザー発言として送るのが唯一の経路。
   *
   * バイナリの文字列解析で、この名前のコマンドには**対話専用**（`type:"local-jsx"`、
   * `requires:{ink:true}`）と**非対話対応**（`type:"local"`、
   * `supportsNonInteractive:true`）の2つの定義があると分かった（`/import`と同じ形）。
   * 拡張機能のセッションは常に非対話（TTY無し）なので、実際に使われるのは後者。
   *
   * 実際にこの環境で引数無しの`/usage-credits`を送って実測した結果、CLIは実モデルを
   * 呼ばず（`model`が`"<synthetic>"`、`total_cost_usd`が増えない＝無償）、常に
   * 「Visit https://claude.ai/settings/usage?from=cc_cli_limit_message to manage
   * usage credits.」という**固定の1文**を返した。バイナリ側にも「Requesting usage
   * credits notifies your organization admins. To review and send the request, run
   * /usage-credits in an interactive Claude Code session.」という文字列があり、
   * 実際に管理者へ通知する対話フロー（クレジットの購入・上限変更・管理者への要求の
   * 選択肢を出すink UI）はTTY専用で、非対話のこの拡張機能からは**そもそも到達できない**
   * と読める。つまりこの呼び出しは、いまの状態に関わらず**外部（組織の管理者）への
   * 通知は起こさず**、対話セッションで設定するよう促すURLを返すだけの見込みが高い。
   *
   * ただし実測できたのはこの環境の1状態（追加クレジット無効・`out_of_credits`）だけで、
   * 有効時や他の`disabled_reason`で挙動が変わらない保証はない。応答が固定書式であっても
   * 「管理者への要求を伴いうる操作」として扱い、呼び出し側の確認ダイアログは省かない
   * （design.mdの「実測できないことを実測したふりで書かない」の裏返しとして、安全側に
   * 倒す）。応答は`/import` / `/recap`と同じく会話へそのまま残るテキストで、構造化
   * JSONではないため機械的にはパースしない（この1文自体はURL以外に読み取る値が無く、
   * パースしても得るものが無い）。
   */
  requestUsageCredits(): void {
    this.assertSendable();
    if (this.proc === undefined) {
      throw new Error('セッションが起動していません');
    }
    this.update({ ...this.state, busy: true, turnFailed: false });
    this.write(buildUserMessage('/usage-credits'));
  }

  /**
   * CLI側のデバッグログを実モデルに読ませて診断させる（`/debug`、issue #205、
   * design.md §14.39）。
   *
   * **issue本文の前提が実測で覆っている点に注意**: issue #195の再抽出時点の想定は
   * 「セッションのデバッグログを会話中に有効にする」だったが、本体の事前実測
   * （issue #205のコメント、CLI 2.1.227）で次が判った。
   *
   * 1. ログは`/debug`を送る前から常時出ている。`<claudeHome>/debug/<sessionId>.txt`に
   *    セッション開始の時点で既に書かれており（実測: 送信前で5678バイト）、
   *    `<claudeHome>/debug/latest`が最新のログを指すシンボリックリンク。つまり
   *    「有効にする」操作は要らない（`cliLocator.ts`の`debugLogCandidates`／
   *    `claudeChatView.ts`の`openDebugLog`参照。CLIへは何も送らずログを直接
   *    エディタで開ける）
   * 2. `/debug`は「既に出ているログをモデルに読ませて診断させる」コマンド。送ると
   *    `<synthetic>`ではなく`claude-opus-5`の**実モデルが動き**、モデルが**Bashツールで
   *    `ls`・`cat`を実行**してログを読み、内容を要約して返す
   * 3. **課金される**。実測で`num_turns: 3`、`total_cost_usd: 0.3824885`。`Bash`ツールの
   *    実行を伴うため、承認が要る構成では**承認カードが出る**
   *
   * control protocolに専用の経路は無い（`^(get|set|toggle)_[a-z_]*debug[a-z_]*$`に
   * 一致するsubtypeは存在しない。issue #205のコメントの実測）。つまり`compact` /
   * `importConfig` / `recap` / `requestUsageCredits`と同じくTUIと同じ`/debug`を
   * ユーザー発言として送るのが唯一の経路。
   *
   * `/recap`・`/autocompact`と違い実モデルが動いて課金・ツール実行（承認カード）を
   * 伴うため、`/usage-credits`・`/import`と同じく呼び出し側（`chatView.ts`の
   * `confirmDebugCommand`）で必ず確認する。応答はモデルが生成する自然文（構造化JSON
   * ではない）のため、`/import`・`/recap`と同じく機械的にはパースせず、会話へ
   * そのまま残す。
   */
  sendDebugCommand(): void {
    this.assertSendable();
    if (this.proc === undefined) {
      throw new Error('セッションが起動していません');
    }
    this.update({ ...this.state, busy: true, turnFailed: false });
    this.write(buildUserMessage('/debug'));
  }

  /**
   * 会話の1行要約をその場で作る（issue #203、design.md §14.36）。
   *
   * **経路の実測（CLI 2.1.227）**: 専用の制御要求は無い。バイナリのstrings解析で拾った
   * `recap_command` `recap.trigger` `recap` `local_command` の4候補を実際に
   * `control_request` として送ったが、いずれも `Unsupported control request subtype: <name>`
   * で拒否されることを確認した。一方で同じ解析から `type:"local"` のスラッシュコマンド
   * 定義（`name:"recap"`、`description:"Generate a one-line session recap now"`）が
   * 見つかっており、`compact` / `fast` / `import` と同じくTUIと同じ `/recap` を
   * ユーザー発言として送るのが唯一の経路。
   *
   * 実際にこの環境で送って実測した結果: 会話を1ターン進めた直後に `/recap` を送ると、
   * CLIは実モデルの応答ストリーム（`stream_event`）を経由せず、`model` が
   * `"<synthetic>"`・`stop_reason` が `"stop_sequence"` の `assistant` 発言を1件返し、
   * それが会話（transcript）にそのまま残った。例: 「1+1を聞かれ、2と答えた。それだけの
   * やり取りで、進行中の作業はない。次の指示待ち。」（会話の言語に揃って日本語で返ってきた）。
   * ただし表示上は同期的でも無償ではなく、`result` の `total_cost_usd` は送信前後で
   * 実際に増えていた（実測: 0.2192235 → 0.241251）。バイナリ側にも
   * 「Recap in under 40 words, 1-2 plain sentences, no markdown」という指示文字列が
   * 見つかっており、内部では軽量なモデル呼び出しで要約を作った上で、それを会話ターンでは
   * なく「その場に差し込む1発言」として`<synthetic>`表示にしていると見られる。
   *
   * **この応答は構造化JSONではなく自然文**（strings解析でも `{type:"text",value:o.text}`
   * という素通しの形が見つかっており、長さや言い回しは会話の内容・言語に引きずられる）。
   * そのため `compact` / `import` と同じ理由で、この文面をタブ名・履歴の表示名
   * （`ClaudeSessionNameStore`）へ機械的に反映することはしない。改行や句読点を含む
   * 可変長の自然文を「短い名前」へ機械的に切り詰める処理は壊れやすく、design.mdの
   * 「実測できないことを実測したふりで書かない」の裏返しとして、ここでは
   * 「安全に変換できる保証が無いのでやらない」を選ぶ。名前を変えたい場合は引き続き
   * issue #199の改名操作（`setName`）を使う。
   */
  recap(): void {
    this.assertSendable();
    if (this.proc === undefined) {
      throw new Error('セッションが起動していません');
    }
    this.update({ ...this.state, busy: true, turnFailed: false });
    this.write(buildUserMessage('/recap'));
  }

  /**
   * 自動圧縮の窓サイズを確認・変更する（issue #201、design.md §14.37）。
   *
   * **経路の実測（CLI 2.1.227）**: `get_settings` の応答にも `initialize` の応答にも
   * 現在値は含まれない（未設定時は`effective`に出てこない。実測済み）。専用の制御要求も
   * 無く、`set_autocompact` 等6候補はいずれも `Unsupported control request subtype` で
   * 拒否される。`apply_flag_settings` に `autoCompactWindow` を載せる経路は `success` が
   * 返るが、直後の `get_settings` にも反映が現れず「効いたかどうか確かめられない」
   * （`setEffort` と同じ限界）。そのため `compact` / `recap` と同じく、TUIと同じ
   * `/autocompact` をユーザー発言として送るのが唯一の経路。
   *
   * 引数無し（空文字）で送ると**現在値を問い合わせるだけ**で、CLI側の状態は変わらない。
   * 応答は `<synthetic>` の固定書式テキストで返り（モデル呼び出しを経由しない。実測で
   * コストが増えないことを確認）、`streamJson.ts` の `applyAssistant` が
   * `parseAutocompactReport`（`autocompactText.ts`）で拾って `state.autocompactWindow` へ
   * 反映する。値を渡すと `/autocompact <window>` を送り、CLI側で実際に変更する
   * （`'auto'` または `100k`〜`1M` トークンの数値表現。範囲外・書式不正はCLI自身が
   * `Couldn't parse ...` を返し、値は変わらない）。どちらの応答も会話にそのまま残るため、
   * 変更したことは会話の記録からも分かる（issue #201の受入基準）。
   *
   * 事前バリデーションはしない（CLIの受理を正とする。`compact` / `recap` と同じ流儀）。
   */
  setAutocompactWindow(window: string): void {
    this.assertSendable();
    if (this.proc === undefined) {
      throw new Error('セッションが起動していません');
    }
    this.update({ ...this.state, busy: true, turnFailed: false });
    const trimmed = window.trim();
    this.write(buildUserMessage(trimmed === '' ? '/autocompact' : `/autocompact ${trimmed}`));
  }

  /**
   * 指定した発言の直前まで、ファイルだけを戻せるか確かめる（dry_run）。実際には適用しない。
   *
   * **会話の履歴には触れない**。`rewind_files` はファイルだけを対象にする制御要求で、
   * 会話を戻す `rewind` subtype は非対応（`Unsupported control request subtype: rewind` を
   * 実測済み）。呼び出し側は返ってきた `filesChanged` を確認ダイアログで見せてから
   * `applyRewindFiles` を呼ぶこと（design.md「Claude Codeの巻き戻し」）。
   */
  previewRewindFiles(userMessageId: string): Promise<RewindFilesResult> {
    return this.requestRewindFiles(userMessageId, true);
  }

  /**
   * 指定した発言の直前まで、ファイルを実際に戻す。会話の履歴は変わらない。
   * 元には戻せないため、呼び出し側で確認を済ませてから呼ぶこと。
   */
  applyRewindFiles(userMessageId: string): Promise<RewindFilesResult> {
    return this.requestRewindFiles(userMessageId, false);
  }

  /**
   * MCPサーバーの一覧・状態を問い合わせる（design.md §16.21「ツールの可視性の確認」）。
   *
   * `mcp_status` control requestは`ClaudeMcpProbe`（単発起動の設定パネル用問い合わせ）と
   * 同じ要求だが、こちらは**既に会話用に起動しているプロセスへ**そのまま投げる
   * （タスクのセッションを開いた後に確認する。design.md「確認はタスクのセッションを
   * 開いた後に行う」はCodex固有の制約の記述だが、同じ流儀に合わせておく）。
   * プロセスが無い、または応答が来ない場合は`undefined`を返す（呼び出し側は
   * 「見えない」側へ倒す。`ChatViewManager.checkMcpStartupStatus`と対称の判断）。
   */
  async checkMcpStatus(): Promise<McpServerView[] | undefined> {
    if (!(await this.ensureProcess())) {
      return undefined;
    }
    const requestId = this.claim('mcpStatus');
    return new Promise((resolve) => {
      this.mcpStatusWaiting.set(requestId, resolve);
      this.write(buildMcpStatusRequest(requestId));
    });
  }

  /** 起動中のプロセスへMCPを追加する。既存の動的サーバーと会話状態を残す。 */
  async ensureMcpServer(name: string, config: { command: string; args: string[] }): Promise<void> {
    if (!(await this.ensureProcess()) || this.proc === undefined) {
      throw new Error(this.unavailableMessage());
    }
    if (this.state.busy || this.mcpConfiguring) {
      throw new Error('Claude Codeの応答またはMCP接続の完了後に、もう一度開始してください');
    }
    const proc = this.proc;
    this.mcpConfiguring = true;
    try {
      const status = await this.requestConfiguration({ subtype: 'mcp_status' }, 10000);
      const merged = mergeDynamicMcpServer(status.payload, name, config);
      if (this.proc !== proc || this.state.busy) {
        throw new Error('入力中にClaude Codeの状態が変わったため、議論を中断しました');
      }
      if (merged.connected) return;
      const result = await this.requestConfiguration(
        { subtype: 'mcp_set_servers', servers: merged.servers },
        90000,
      );
      const errors = result.payload?.['errors'];
      if (typeof errors !== 'object' || errors === null || Array.isArray(errors)) {
        throw new Error('MCP追加の結果を確認できませんでした');
      }
      // 既存の動的サーバーも渡し直すため、`errors`には無関係なサーバーの失敗も入る（Issue #2772）。
      const failed = Object.keys(errors).filter((key) => key !== name);
      if (failed.length > 0) {
        this.log.warn(`追加を頼んでいないMCPの接続失敗を無視しました: ${failed.join(', ')}`);
      }
      if (Object.hasOwn(errors, name)) {
        const reason = String((errors as Record<string, unknown>)[name])
          .split('\n')[0]
          ?.trim();
        throw new Error(
          `MCP「${name}」へ接続できませんでした。npxの実行環境とChromeの接続先を確認してください${
            reason ? `（${reason.slice(0, 200)}）` : ''
          }`,
        );
      }
      const updated = await this.requestConfiguration({ subtype: 'mcp_status' }, 10000);
      if (this.proc !== proc || !mergeDynamicMcpServer(updated.payload, name, config).connected) {
        throw new Error('議論用MCPの接続とツールを確認できませんでした');
      }
    } finally {
      this.mcpConfiguring = false;
    }
  }

  /** `requestId`より先に出した`get_usage`の応答を、まだ待っているか。 */
  private isUsagePendingBefore(requestId: string): boolean {
    for (const [id, sent] of this.outgoing) {
      if (id === requestId) return false;
      if (sent.kind === 'sessionCost') return true;
    }
    return false;
  }

  /** 設定を変える要求を送り、応答を待つ（MCPの接続とモデルの切り替え）。 */
  private requestConfiguration(
    request: Record<string, unknown>,
    timeoutMs: number,
    timeoutMessage = 'MCP接続の応答が時間切れになりました。議論は送信していません',
    /** 先に出した`get_usage`の応答を待つ間、時間切れを延ばす上限。0なら延ばさない。 */
    usageWaitMaxMs = 0,
  ): Promise<ControlResponse> {
    if (this.proc === undefined) return Promise.reject(new Error('Claude Codeが終了しました'));
    const requestId = this.claim('configure');
    const startedAt = Date.now();
    return new Promise((resolve, reject) => {
      const finish = () => {
        clearTimeout(timer);
        this.configurationWaiting.delete(requestId);
        this.outgoing.delete(requestId);
      };
      let wasBehindUsage = this.isUsagePendingBefore(requestId);
      const onTimeout = (): void => {
        // 待つ間に`get_usage`の応答が届いていても、そこから処理が始まるので、もう1回待つ
        const remaining = usageWaitMaxMs - (Date.now() - startedAt);
        if (wasBehindUsage && remaining > 0) {
          wasBehindUsage = this.isUsagePendingBefore(requestId);
          timer = setTimeout(onTimeout, Math.min(timeoutMs, remaining));
          return;
        }
        finish();
        reject(new ControlTimeoutError(timeoutMessage));
      };
      let timer = setTimeout(onTimeout, timeoutMs);
      this.configurationWaiting.set(requestId, {
        resolve: (response) => {
          finish();
          if (response.ok) resolve(response);
          else reject(new Error(response.error ?? 'Claude Codeが要求を拒否しました'));
        },
        reject: (error) => {
          finish();
          reject(error);
        },
      });
      this.write(buildControlRequest(requestId, request));
    });
  }

  /**
   * skillsを読み直す（issue #202、design.md TP-90）。
   *
   * 設定パネルの`ClaudeSkillsProbe`（単発起動の問い合わせ）とは別に、**会話中の
   * このプロセス自身へ**`reload_skills`を送る。単発プロセスへ送っても、既に開いている
   * この会話のプロセスには何も起きない（プロセスごとにディスクを読む独立した状態を
   * 持つため）。CLIの `/reload-skills`（「Pick up skills added or changed on disk during
   * this session」）は元々セッション単位の操作であり、実測（CLI 2.1.227）でも
   * ここへ送って初めてこのプロセスの一覧が更新されることを確認した。
   *
   * 応答には最新のskills一覧が乗る（`reload_skills`は一覧の取得を兼ねる。
   * `skillsList.ts`参照）。あわせて届く`system/commands_changed`通知は`receive()`の
   * 既存の経路（`readCommandsChanged`→`setCommands`→`onCommands`）でそのまま
   * スラッシュコマンドの候補へ反映されるため、ここでは制御要求を送って応答を
   * 読むだけでよい。
   *
   * プロセスが無ければ`undefined`を返す（`checkMcpStatus`と同じ「見えない」側への
   * 倒し方）。呼び出し側（`ClaudeChatViewManager`）はこれを「対象外」として扱い、
   * 通知を出さない。
   *
   * `timeoutMs`を渡すと、その時間で応答が無ければ待機（`skillsWaiting`と`outgoing`）を
   * 片付けて`undefined`で解決する。待機が残るとアイドル判定が永久に偽になる。
   */
  reloadSkills(timeoutMs?: number): Promise<SkillsSnapshot | undefined> {
    if (this.proc === undefined) {
      return Promise.resolve(undefined);
    }
    const requestId = this.claim('reloadSkills');
    return new Promise((resolve) => {
      let timer: NodeJS.Timeout | undefined;
      if (timeoutMs !== undefined) {
        timer = setTimeout(() => {
          this.skillsWaiting.delete(requestId);
          this.outgoing.delete(requestId);
          resolve(undefined);
        }, timeoutMs);
      }
      this.skillsWaiting.set(requestId, (snapshot) => {
        clearTimeout(timer);
        resolve(snapshot);
      });
      this.write(buildReloadSkillsRequest(requestId));
    });
  }

  /**
   * この会話で使えるスキル・MCPサーバー・ツール・プラグインを、起動予定と実行時の2段階で返す
   * （Issue #2404）。照会は`mcp_status`・`reload_skills`・直近の`init`の読み取りだけで、
   * ツールは実行しない。プロセスが無いときは起動せず、確認できない旨を返す。
   */
  async readCapabilities(): Promise<CapabilitiesView> {
    const capturedAt = Date.now();
    if (this.proc === undefined) {
      return failedCapabilitiesView(
        'CLIが止まっているため確認できません（次の送信で起動します）',
        capturedAt,
      );
    }
    const proc = this.proc;
    const [mcp, skills] = await Promise.all([
      this.requestConfiguration(
        { subtype: 'mcp_status' },
        CAPABILITIES_QUERY_TIMEOUT_MS,
        'MCPサーバーの照会が時間切れになりました',
      ).then(
        (response) => {
          const parsed = readMcpStatusCapabilities(response.payload);
          return parsed ?? { error: 'MCPサーバーの一覧が応答に含まれていません' };
        },
        (error: unknown) => ({
          error: error instanceof Error ? error.message : 'MCPサーバーの照会に失敗しました',
        }),
      ),
      this.reloadSkills(CAPABILITIES_QUERY_TIMEOUT_MS),
    ]);
    if (this.proc !== proc) {
      // 照会の間にCLIが起動し直した。古いプロセスの結果は今の会話の一覧として出さない
      return failedCapabilitiesView(
        '照会の途中でCLIが起動し直しました。もう一度取得してください',
        capturedAt,
      );
    }

    const candidates: CapabilityCandidate[] = [];
    const warnings: string[] = [];
    let mcpObserved: Observed<readonly ObservedMcpServer[]>;
    if ('error' in mcp) {
      warnings.push(`MCPサーバー: ${mcp.error}`);
      mcpObserved = { ok: false, reason: mcp.error };
    } else {
      candidates.push(...mcp.candidates);
      mcpObserved = { ok: true, value: mcp.observed };
      if (mcp.connectorsPending) {
        warnings.push(
          'MCPサーバー: claude.aiのコネクタを読み込み中です。少し待って再取得してください',
        );
      }
    }
    let skillsObserved: Observed<readonly string[]> = undefined;
    if (skills === undefined || !skills.ok) {
      const reason = skills?.reason ?? '一覧の応答が時間切れになりました';
      warnings.push(`スキル: ${reason}`);
      skillsObserved = { ok: false, reason };
    } else {
      for (const skill of skills.skills) {
        candidates.push({
          kind: 'skill',
          origin: skill.origin,
          name: skill.name,
          enabled: skill.enabled,
        });
      }
    }
    const init = this.lastInitCapabilities;
    if (skillsObserved === undefined && init !== undefined) {
      // 実行時の登録はinitが知らせた一覧だけで判断する。initがまだ無ければ候補は確認中のまま
      // プラグイン由来のスキルは、initだけ`<プラグイン>:`付きで届くことがあるので候補名へそろえる（#2660）
      const skillCandidates = candidates.filter((c) => c.kind === 'skill');
      skillsObserved = { ok: true, value: alignPluginSkillNames(skillCandidates, init.skills) };
    }
    return buildCapabilitiesView({
      candidates,
      warnings,
      capturedAt,
      allFailed: !mcpObserved.ok && skillsObserved?.ok === false,
      observation: {
        mcpServers: mcpObserved,
        skills: skillsObserved,
        plugins: init === undefined ? undefined : { ok: true, value: init.plugins },
        builtinTools: init === undefined ? undefined : { ok: true, value: init.builtinTools },
      },
    });
  }

  /**
   * skill選択（issue #1451）の候補を返す。
   *
   * モデルへ渡す一覧からは隠さない。隠すとモデルが自分でSkillツールを呼んだときに
   * `Skill <name> is disabled for model invocation in skillOverrides settings`で拒否され、
   * 選ばなかったターンで手順どおりにskillを使えなくなる（issue #1531）。
   *
   * プロセスが無い・一覧を取れないときは`undefined`（選択を諦め、そのまま送る）。
   */
  async prepareSkillSelection(): Promise<SkillView[] | undefined> {
    const proc = this.proc;
    if (proc === undefined) {
      return undefined;
    }
    const snapshot = await this.reloadSkills();
    if (snapshot?.ok !== true || this.proc !== proc) {
      return undefined;
    }
    // 選んだskillは`/<skill名>`で送る（issue #1529）。`user-invocable: false`のskillは
    // `/`で呼べず、送ると依頼ごと空振りする。`initialize`のコマンド一覧には載らない（実測）ので、
    // 一覧にあるものだけを候補にする
    const invocable = new Set(this.commandList.map((c) => c.name));
    return snapshot.skills.filter((s) => invocable.has(s.name));
  }

  /**
   * 脇道の質問を送る（issue #334、design.md §14.62、Codexの `/btw` 相当）。
   *
   * Codexの `/btw`（`chatView.ts` の `startSideQuestion`）は `thread/fork` で別スレッドを
   * 作ってから聞くが、Claude Codeの `side_question` は**新しいセッションを作らない**。
   * 今つながっている1本のCLIプロセスへ直接 `control_request` を送り、応答も1往復で返る
   * （design.md §14.62）。そのため戻り値は新しいタブへの案内ではなく、聞いた結果そのもの。
   *
   * 走行中のターンがあっても送れる（実測、design.md §14.62）。`rewind_conversation`の
   * ような「先に確認して弾く」ガードはここには無い（CLI側に制約が無いと分かっているため）。
   *
   * 空文字・空白のみの`question`はCLIへ送らずここで弾く（レビュー指摘・design.md §14.62）。
   * 実測でCLIは`question`の型・空文字を検証せず、省略時は文字列`"undefined"`、オブジェクト
   * なら`"[object Object]"`をそのまま質問文としてモデルへ渡してしまうことが分かっている。
   * 呼び出し元（`claudeChatView.ts`の`runPseudoCommand`）でも`trimmedArgsOrUndefined`で
   * 空文字を弾いているが、境界（`ClaudeStreamSession`の公開API）でも同じ検証を重ねる
   * （呼び出し元の判定漏れや将来の別経路に備えた多層防御）。
   *
   * @param onProgress `control_request_progress`の都度呼ぶ。`api_retry`はモデル呼び出しの
   * 再試行中で、何も出さないと固まって見える（design.md §14.62「600秒」の節参照）。
   */
  askSideQuestion(
    question: string,
    history: readonly SideQuestionHistoryEntry[],
    onProgress: (progress: ControlRequestProgress) => void = () => undefined,
  ): Promise<SideQuestionResult> {
    this.assertSendable();
    if (question.trim() === '') {
      return Promise.resolve({
        ok: false,
        response: undefined,
        synthetic: undefined,
        refusalFallback: undefined,
        error: { message: '質問が空です', origin: 'app' },
      });
    }
    return this.ensureProcess().then((alive): SideQuestionResult | Promise<SideQuestionResult> => {
      if (!alive) {
        return {
          ok: false,
          response: undefined,
          synthetic: undefined,
          refusalFallback: undefined,
          error: { message: this.unavailableMessage(), origin: 'app' },
        };
      }
      const requestId = this.claim('sideQuestion');
      return new Promise<SideQuestionResult>((resolve) => {
        this.sideQuestionWaiting.set(requestId, { resolve, onProgress });
        this.write(buildSideQuestionRequest(requestId, question, history));
      });
    });
  }

  private async requestRewindFiles(
    userMessageId: string,
    dryRun: boolean,
  ): Promise<RewindFilesResult> {
    this.assertSendable();
    if (!(await this.ensureProcess())) {
      return {
        ok: false,
        filesChanged: [],
        insertions: undefined,
        deletions: undefined,
        error: this.unavailableMessage(),
      };
    }
    const requestId = this.claim('rewindFiles');
    return new Promise<RewindFilesResult>((resolve) => {
      this.rewindWaiting.set(requestId, resolve);
      this.write(buildRewindFilesRequest(requestId, userMessageId, dryRun));
    });
  }

  send(text: string, attachments: readonly Attachment[] = [], uuid?: string): void {
    this.assertSendable();
    // 休止のための終了を待っている間（Issue #1808）は積んでおき、終了を見届けてから再開して送る
    if (this.lifecycle === 'stopping') {
      this.update(enqueue(this.state, text, [...attachments]));
      return;
    }
    // 再開に失敗した後は、CLIが残っていても送らない（新しい会話として送り直すかを選ばせている）
    if (this.lifecycle === 'resumeFailed') {
      throw new Error(RESUME_FAILED_MESSAGE);
    }
    if (this.lifecycle === 'suspended') {
      this.resumeProcess(text, attachments);
      if (this.resumeRefused()) {
        // 起動の前に断った。発言は`failResume`が受け口へ渡している
        return;
      }
    } else if (this.lifecycle === 'resuming' && this.isControlOnlyResume()) {
      // 発言以外の操作が始めた再開（`ensureProcess`）の最中に来た送信。再開が失敗したとき
      // 新しい会話で送り直せるよう、この発言を再開のきっかけとして覚える
      this.resumeRequest = { text, attachments };
    }
    if (this.proc === undefined) {
      throw new Error('セッションが起動していません');
    }
    if (this.interruptedUsagePending && !this.state.busy) {
      uuid ??= randomUUID();
      this.interruptedUsageBoundary = uuid;
    }
    if (!this.state.busy && !this.interruptedUsagePending) {
      uuid ??= randomUUID();
      this.pendingUserEcho = { uuid, text, attachments };
    }
    this.update({ ...this.state, busy: true, turnFailed: false });
    this.write(buildUserMessage(text, attachments, uuid));
  }

  /** 発言を送る。応答中なら待ち行列へ積む。 */
  sendOrQueue(text: string, attachments: Attachment[] = []): 'sent' | 'queued' {
    this.assertSendable();
    if (this.state.busy || this.lifecycle === 'stopping') {
      this.update(enqueue(this.state, text, attachments));
      return 'queued';
    }
    this.send(text, attachments);
    return 'sent';
  }

  /**
   * 次の1件だけ、応答中でも待たずに送る（Issue #2400）。
   *
   * 待ち行列へ積んだ直後に自分の1件だけを取り出して送るので、取り出しは1回で、
   * 他の待機中の指示や次の送信へは設定が残らない。CLIは応答中に届いた発言を中断せずに
   * 取り込む（`sendQueued`参照）。送信に失敗したら待ち行列へ戻して例外を投げる。
   */
  sendInterrupting(text: string, attachments: Attachment[] = []): 'sent' | 'queued' {
    const route = this.sendOrQueue(text, attachments);
    if (route === 'sent' || this.lifecycle === 'stopping') {
      return route;
    }
    const index = this.state.queued.length - 1;
    const id = this.state.queued[index]?.id;
    try {
      this.sendQueued(index);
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

  /** 待機中の先頭の指示をすぐ送る。応答中なら走っているターンへ差し込む。 */
  flushQueue(): void {
    this.sendQueued(0);
  }

  /**
   * 待機中の指定した指示をすぐ送る。
   *
   * 応答中でも`interrupt`は出さない（Issue #2020）。CLIは応答中に届いた発言を中断せずに
   * 走っているターンへ取り込む（実測: CLI 2.1.296。subagentの実行中に書き込んだ発言が、
   * ターンを止めずに同じターンの最終応答へ反映された）。中断すると走っていたsubagentまで
   * 止まる。止めてから送りたいときは中断ボタンを使う。
   *
   * 応答中に送った指示は、CLIが取り込むまで`held`に残して画面に出し続ける（Issue #2022）。
   * 取り込まれるのは実行中のツール呼び出しが終わってからで、エコーもそのとき返るため、
   * 残さないと長いツールの実行中は指示が画面から消えて見える。
   */
  sendQueued(index: number): void {
    const { message, next } = takeQueuedAt(this.state, index);
    if (message === undefined) {
      return;
    }
    const uuid = this.state.busy ? randomUUID() : undefined;
    this.update(
      uuid === undefined ? next : { ...next, held: [...next.held, { ...message, uuid }] },
    );
    try {
      this.send(message.text, message.attachments, uuid);
    } catch (e) {
      const restored = restoreQueued(this.state, index, message);
      this.update({ ...restored, held: restored.held.filter((m) => m.uuid !== uuid) });
      throw e;
    }
  }

  /** 待機中の先頭を送る。ターンが終わったときに呼ぶ。 */
  sendNextQueued(): void {
    this.sendQueued(0);
  }

  interrupt(updateState = true): void {
    if (this.proc === undefined) {
      return;
    }
    this.write(buildControlRequest(this.claim('interrupt'), { subtype: 'interrupt' }));
    if (updateState && this.state.busy) {
      this.interruptedUsagePending = true;
      this.onAdvisorTurnEnd?.();
      // 中断済みの要求を再購読時に出さない。判定中の要求もこの時点で失効する。
      this.approvalGeneration++;
      if (this.waiting.size) {
        this.waiting.clear();
        this.update({ ...this.state, approvals: [] });
      }
      this.notifyConversation({ kind: 'ended', text: '' });
      this.pendingUserEcho = undefined;
    }
    // 取り込み待ちの指示は中断しても捨てられない（Issue #2022）。CLIは`interrupt`の応答の
    // `still_queued`にそのuuidを返し、中断の直後に次のターンとして処理する（実測: CLI 2.1.296）。
    // 残っている間は応答中のままにする（`result`での扱いと同じ）。CLIが持っていない分は
    // 応答を受けたときに外す（`releaseHeldAfterInterrupt`）
    if (updateState && this.state.held.length > 0) {
      this.interruptDeferred = true;
      // 応答中のままなので`update()`では消えない。止めた後まで、やり直し中と見せない（Issue #2834）
      this.update(removeReconnectNotice(this.state));
    } else if (updateState) {
      // 走っていたターンがあったときだけ確定させる（issue #939）。CLIは中断後に`result`を
      // 返さないことがあるためここが確定点になるが、ターンを抱えていない状態で進めると、
      // 直前のターンの成果を作業記録へ二重に残すなど、無かった完了を1つ作ってしまう
      this.update({
        ...this.state,
        busy: false,
        turnTokens: undefined,
        turnCompletionSeq: this.state.busy
          ? this.state.turnCompletionSeq + 1
          : this.state.turnCompletionSeq,
      });
    }
  }

  /**
   * バックグラウンドで走っているタスクを止める（issue #33、design.md §14.23）。
   *
   * `stop_task` の応答は常に空で成否を返さない（`control.ts` の説明を参照）ため、
   * `interrupt` と同じく発行するだけにする。止まったことは後続の `background_tasks_changed`
   * 通知（一覧から消える）で画面に反映される。呼び出し側は破壊的操作として確認を
   * 済ませてから呼ぶこと。
   */
  stopBackgroundTask(taskId: string): void {
    if (this.proc === undefined) {
      return;
    }
    this.write(buildStopTaskRequest(`req_${this.nextControlId++}`, taskId));
  }

  /** ユーザーが承認カードのボタンを押したとき。 */
  decide(requestId: number | string, decision: ApprovalDecision): void {
    const key = String(requestId);
    const waiting = this.waiting.get(key);
    if (waiting === undefined) {
      return;
    }
    this.waiting.delete(key);
    this.notifyConversation({ kind: 'resolved', requestId: key });
    // AskUserQuestion（issue #685）は「選んだ回答」を運べない汎用の4値decisionでは
    // 応答を組めない。ここへ`accept`が誤って渡ってきても（想定外の呼び出し元、または
    // ワークフロー実行系からの汎用accept）、答えの無い`allow`をCLIへ送らないよう
    // 常に拒否で返す。実際に選択肢を送るのは`answerAskUserQuestion()`だけ。
    // `decline`はwebview側の拒否ボタンが意図的に通る正規の経路なので、そこだけ
    // 誤動作を疑わせるログにしない
    if (waiting.approval.kind === 'askUserQuestion') {
      this.write(buildControlResponse(key, buildAskUserQuestionDenyResponse()));
      if (decision === 'decline') {
        this.log.info('承認: askUserQuestion → 拒否');
      } else {
        this.log.info(
          `承認: askUserQuestion → 拒否（${decision}経由、選択肢の送信はanswerAskUserQuestionのみ）`,
        );
      }
      this.update(removeApproval(this.state, requestId));
      return;
    }
    this.write(buildControlResponse(key, buildCanUseToolResponse(decision, waiting.input)));
    this.log.info(`承認: ${waiting.approval.kind} → ${decision}`);
    this.update(removeApproval(this.state, requestId));
  }

  /** ユーザーがAskUserQuestionの選択UIで選んで送信したとき。 */
  answerAskUserQuestion(requestId: number | string, selections: AskUserQuestionSelections): void {
    const key = String(requestId);
    const waiting = this.waiting.get(key);
    if (waiting === undefined || waiting.approval.kind !== 'askUserQuestion') {
      return;
    }
    this.waiting.delete(key);
    this.notifyConversation({ kind: 'resolved', requestId: key });
    this.write(buildControlResponse(key, buildAskUserQuestionResponse(waiting.input, selections)));
    this.log.info('AskUserQuestion回答を送信しました');
    this.update(removeApproval(this.state, requestId));
  }

  /**
   * stdoutの1チャンクを処理する。実際の使い手はプロセスのstdoutリスナーだが、
   * テストからも直接呼べるよう公開する（`start()` は実プロセスを起動するため、
   * 承認まわりの分岐だけを検証したいテストは `start()` を経由せずここへ直接流す）。
   */
  receive(chunk: string): void {
    this.buffer += chunk;
    const { values, rest, overflow } = consumeNdjson(this.buffer);
    this.buffer = rest;

    try {
      // 完成した行（values）は、上限超過の判定より先に処理する（レビュー指摘・MEDIUM）。
      // overflowを先に見て早期returnすると、同じチャンクの中に「正常に完成したイベント」と
      // 「上限超過の未完成行」が同居していた場合、正常に届いていたイベントまで握りつぶして
      // しまう（後続の一括解放で待機自体は解けるが、本来成功していたターンが失敗扱いへ
      // すり替わってしまう）。
      for (const event of values) {
        if (
          this.interruptedUsageBoundary !== undefined &&
          event['type'] === 'user' &&
          event['isReplay'] === true &&
          event['uuid'] === this.interruptedUsageBoundary
        ) {
          this.recordMissingInterruptedUsage();
        }
        // コマンドの増減。CLIは差分ではなく一覧を押し付けてくるので入れ替える
        const changed = readCommandsChanged(event);
        if (changed !== undefined) {
          this.setCommands(changed);
        }

        // 脇道の質問の処理経過（issue #334、design.md §14.62）。`control_response`とは
        // 別経路（`type:"system"`）で届くため、control_response読み取りの手前で拾う
        const progress = readControlRequestProgress(event);
        if (progress !== undefined) {
          this.sideQuestionWaiting.get(progress.requestId)?.onProgress(progress);
        }

        const request = readControlRequest(event);
        if (request !== undefined) {
          this.handleControlRequest(request);
          continue;
        }

        const response = readControlResponse(event);
        if (response !== undefined) {
          this.handleControlResponse(response);
          continue;
        }

        // 終了前と再開後のMCPの接続を比べるため、最後に見た一覧を覚える（Issue #1808）
        const initCapabilities = readInitCapabilities(event);
        if (initCapabilities !== undefined) {
          this.lastInitCapabilities = initCapabilities;
        }
        const initMcp = readInitMcpServers(event);
        if (initMcp !== undefined) {
          this.lastInitMcpServers = initMcp;
          this.reportResumedMcp(initMcp);
        }
        this.observeResume(event);
        this.observeForkLaunch(event);
        this.observeStartup(event);
        if (
          this.pendingFork !== undefined &&
          event['type'] === 'result' &&
          event['is_error'] !== true
        ) {
          const settled = this.pendingFork.forkId;
          this.pendingFork = undefined;
          this.onForkSettled?.(settled);
        }

        const wasBusy = this.state.busy;
        let next = applyStreamEvent(this.restoreInputWithoutEcho(event), event);
        // 中断した応答の断片と、切れた本文の出し直しは、中断の後にも届く。これで応答中へ戻すと、
        // 続く`result`を中断ではなく失敗とみなして「応答が失敗した」と出す（Issue #2834）。
        // 次のターンは、自分の送信か`init`で始まる
        const isReplyLine = event['type'] === 'stream_event' || event['type'] === 'assistant';
        if (this.interruptedUsagePending && !wasBusy && next.busy && isReplyLine) {
          next = { ...next, busy: false };
        }
        if (next !== this.state) {
          if (event['type'] === 'result') {
            const outcome = this.interruptedUsagePending
              ? 'interrupted'
              : next.turnFailed
                ? 'failed'
                : 'completed';
            // CLIは知らないモデルにもAPI料金を当てはめる。ローカルの会話には請求が無いため読まない
            if (this.launchedLocal === undefined) {
              next = {
                ...next,
                sessionCost: applyResultCost(next.sessionCost, event, Date.now()),
              };
            }
            // 中断後に遅れて届いたsuccessを完了通知の対象にしない。
            if (outcome === 'interrupted') next = { ...next, successfulTurnSeq: undefined };
            // 利用者の中断と、ターンの無い`result`（分岐の起動失敗など）は失敗として知らせない
            if (outcome === 'failed' && wasBusy) next = appendResultFailureNotice(next, event);
            if (!this.interruptedUsagePending) {
              this.onAdvisorTurnEnd?.();
              this.interruptedUsageBoundary = undefined;
            }
            this.interruptedUsagePending = false;
            this.earlyInterruptEchoes.clear();
            // 中断後の遅延resultと、取り込み待ちが残るresultには要約の確定点がない。
            const completedState =
              outcome !== 'interrupted' && next.turnCompletionSeq !== this.state.turnCompletionSeq
                ? next
                : undefined;
            if (completedState) {
              this.notifyConversation({ kind: 'ended', text: completedState.turnResultText });
            }
            this.log.info(
              this.turnUsageLog.line('claude', outcome, next.turnTokens, completedState),
            );
            this.reportTurnUsage(event, next);
            // 次の送信後に届いた中断結果は使用量・費用と重複判定にだけ使う。
            if (outcome === 'interrupted' && this.interruptedUsageBoundary !== undefined) {
              if (next.claudeResultIds) {
                this.update({
                  ...this.state,
                  claudeResultIds: next.claudeResultIds,
                  sessionCost: next.sessionCost,
                });
              }
              continue;
            }
          } else if (
            this.interruptedUsagePending &&
            next.held.length < this.state.held.length &&
            typeof event['uuid'] === 'string'
          ) {
            if (this.interruptDeferred) {
              this.earlyInterruptEchoes.add(event['uuid']);
            } else {
              // 中断応答後、取り込み待ちの指示がエコーされたら次のターンが始まっている。
              this.interruptedUsageBoundary ??= event['uuid'];
              this.recordMissingInterruptedUsage();
            }
          }
          this.update(next);
        }
        // ターンが終わるたびに読み直す。圧縮の効果もここで表示へ反映される
        if (wasBusy && !next.busy) {
          this.refreshContext();
          this.refreshSessionCost();
        }
      }
    } finally {
      // `finally`へ置くのは、forループ中のハンドラ（`setCommands`/`update`等、
      // 呼び出し側が渡すコールバックを経由する）が同期的に例外を投げた場合でも、
      // overflow時の後始末（プロセスの打ち切り）を必ず実行するため（レビュー指摘・LOW）。
      // ループを先に処理する形へ入れ替えた際、例外で`if (overflow)`まで到達しない
      // 経路ができていた
      if (overflow) {
        // 改行を含まない出力（診断ログの乱れ・バイナリ混入等）が上限を超えて溜まり続けた
        // （issue #402、1点目）。このまま連結し続けると無制限にメモリを消費するため、
        // プロセスを回収して打ち切る。exit/errorハンドラと同じ「ターン失敗」の経路
        // （`releasePendingWaiters()` + `turnFailed: true`）へ寄せ、続きは送らせない。
        // `this.buffer`を`''`へ戻すため、上のforループで処理済みの`values`とは別に、
        // 上限超過分の`rest`がバッファに残り続けることはない
        this.log.error(
          `claudeからの出力が上限（${MAX_LINE_BUFFER_BYTES}バイト）を超えて改行なしで届いたため、セッションを打ち切ります`,
        );
        if (this.proc !== undefined) {
          killWithEscalation(this.proc);
        }
        this.proc = undefined;
        this.buffer = '';
        this.releasePendingWaiters();
        this.update(this.stateAfterProcessGone());
      }
    }
  }

  private restoreInputWithoutEcho(event: Record<string, unknown>): ChatState {
    const pending = this.pendingUserEcho;
    if (pending === undefined) return this.state;
    if (event['type'] === 'user' && event['isReplay'] === true && event['uuid'] === pending.uuid) {
      this.pendingUserEcho = undefined;
      return this.state;
    }
    const type = event['type'];
    const parentToolUse = event['parent_tool_use_id'];
    const mainReply =
      (type === 'stream_event' || type === 'assistant') &&
      (parentToolUse === null || parentToolUse === undefined);
    const newResult =
      type === 'result' &&
      (typeof event['uuid'] !== 'string' || !this.state.claudeResultIds?.has(event['uuid']));
    if (!mainReply && !newResult) return this.state;

    // エコーが欠けても、このターンの応答が来たら送った本文と画像を会話に残す。
    // 遅れて来たエコーも同じuuidで反映される。
    this.pendingUserEcho = undefined;
    return applyStreamEvent(this.state, {
      type: 'user',
      uuid: pending.uuid,
      message: { content: buildClaudeContent(pending.text, pending.attachments) },
    });
  }

  private handleControlRequest(request: IncomingControlRequest): void {
    if (request.subtype === 'hook_callback') {
      // 登録するhookはsandboxのBash判定だけ（Issue #1668）。知らないidには空（続行）を返す
      this.write(
        buildControlResponse(
          request.requestId,
          answerSandboxBashGuard(request.payload, this.sandboxExtraExcludedCommands),
        ),
      );
      return;
    }
    if (request.subtype !== 'can_use_tool') {
      // 未知の要求。応答しないとCLIが待つため、素直に許可も拒否もしない形で返す
      this.write(buildControlResponse(request.requestId, {}));
      return;
    }

    // 同じ制御要求を受け直しても自動判定・承認カードを二重に実行しない。
    if (this.approvalRequests.has(request.requestId)) return;
    this.approvalRequests.add(request.requestId);
    if (this.interruptedUsagePending && !this.state.busy) return;
    this.sawApprovalRequest = true;
    const approval = describeCanUseTool(request.requestId, request.payload);
    if (approval === undefined) {
      this.write(buildControlResponse(request.requestId, defaultDenyControlResponse()));
      return;
    }

    const input = (request.payload['input'] as Record<string, unknown> | undefined) ?? {};
    void this.resolveApproval(request.requestId, approval, input, request.payload);
  }

  /**
   * 承認要求を自動判定へ回し、`auto` なら承認カードを出さずに応答する。
   * `ask`（既定）なら従来通り承認カードを出して人の判断を待つ。
   */
  private async resolveApproval(
    requestId: string,
    approval: PendingApproval,
    input: Record<string, unknown>,
    rawPayload: Record<string, unknown>,
  ): Promise<void> {
    // 判定を待つ間にプロセスが終わることがある（issue #1197）。要求を受けた世代を
    // 捕まえておき、判定が戻った時点でずれていたら捨てる。終了時の解放
    // （`releasePendingWaiters()`）が回収できるのはその時点で`waiting`にある分だけで、
    // 判定中の要求はまだ入っていない。解放が通り過ぎた後から承認カードを出しても、
    // `write()`はプロセスが無ければ何も送らないため、押せない承認待ちが残る。
    // 世代のずれを`this.proc !== proc`で見るのは`start()`の5ハンドラと同じ流儀
    const proc = this.proc;

    const generation = this.approvalGeneration;
    let result: ApprovalHandlerResult;
    try {
      result = await this.interceptApproval(approval, rawPayload);
    } catch (e) {
      // 判定自体が失敗しても要求を放置しない。放置するとCLIが応答を待ち続ける
      // （issue #1197）。内容を読み取れない要求と同じく拒否側へ倒す
      this.log.error(`承認の判定に失敗しました: ${e instanceof Error ? e.message : String(e)}`);
      if (this.proc === proc && generation === this.approvalGeneration) {
        this.write(buildControlResponse(requestId, defaultDenyControlResponse()));
      }
      return;
    }

    if (generation !== this.approvalGeneration) return;
    if (this.proc !== proc) {
      this.log.info(`承認: 判定中にプロセスが終了・交代したため捨てました（${approval.kind}）`);
      return;
    }

    if (result.kind === 'auto') {
      // AskUserQuestionは汎用のdecisionでは回答を運べないため、自動判定では常に拒否で返す
      // （`decide()`と同じ理由）。ワークフローのタスクは拒否の理由で質問の送り先を伝える（Issue #1694）
      if (approval.kind === 'askUserQuestion') {
        this.write(
          buildControlResponse(requestId, buildAskUserQuestionDenyResponse(result.message)),
        );
        this.log.info('承認(自動判定): askUserQuestion → 拒否');
        return;
      }
      this.write(buildControlResponse(requestId, buildCanUseToolResponse(result.decision, input)));
      this.log.info(`承認(自動判定): ${approval.kind} → ${result.decision}`);
      return;
    }
    this.waiting.set(requestId, { approval, input });
    this.update(addApproval(this.state, approval));
    if (this.waiting.has(requestId) && !this.interruptedUsagePending) {
      this.notifyConversation({ kind: 'approval', requestId });
    }
  }

  /**
   * 中断の応答で、CLIがまだ持っている指示（`still_queued`）だけを取り込み待ちに残す
   * （Issue #2022）。残っていた指示がすべて外れたら、`interrupt()`で見送ったターンの確定を
   * ここで行う。CLIが持っていない指示を残すと、エコーが来ないまま応答中に見え続ける。
   */
  private releaseHeldAfterInterrupt(response: ControlResponse): void {
    const deferred = this.interruptDeferred;
    this.interruptDeferred = false;
    const raw = response.payload?.['still_queued'];
    const stillQueued = new Set(
      Array.isArray(raw) ? raw.filter((v): v is string => typeof v === 'string') : [],
    );
    const echoed = deferred
      ? [...this.earlyInterruptEchoes].find((id) => stillQueued.has(id))
      : undefined;
    if (echoed !== undefined) {
      this.interruptedUsageBoundary ??= echoed;
      this.recordMissingInterruptedUsage();
    }
    this.earlyInterruptEchoes.clear();
    const held = this.state.held.filter((m) => stillQueued.has(m.uuid));
    if (held.length > 0 || !deferred) {
      if (held.length !== this.state.held.length) {
        this.update({ ...this.state, held });
      }
      return;
    }
    // 中断の応答より先にエコーが届いて外れていた場合も、ここで確定させる
    this.update({
      ...this.state,
      held,
      busy: false,
      turnTokens: undefined,
      turnCompletionSeq: this.state.busy
        ? this.state.turnCompletionSeq + 1
        : this.state.turnCompletionSeq,
    });
  }

  private handleControlResponse(response: ControlResponse): void {
    const outgoing = this.outgoing.get(response.requestId);
    this.outgoing.delete(response.requestId);

    if (outgoing?.kind === 'interrupt') {
      this.releaseHeldAfterInterrupt(response);
      return;
    }

    if (outgoing?.kind === 'configure') {
      this.configurationWaiting.get(response.requestId)?.resolve(response);
      return;
    }

    if (outgoing?.kind === 'settings') {
      this.noteSettingChange(response, outgoing);
      return;
    }

    if (outgoing?.kind === 'contextUsage') {
      const context = readContextUsage(response.payload, this.state.autoCompactLimit);
      if (context !== undefined) {
        this.update({ ...this.state, context });
      }
      return;
    }

    if (outgoing?.kind === 'sessionCost') {
      // CLIは知らないモデルにもAPI料金を当てはめる。ローカルの会話には請求が無いため読まない
      const sessionCost =
        this.launchedLocal === undefined
          ? readSessionCost(response.payload, Date.now())
          : undefined;
      this.noteModelUsageBaseline(response.payload);
      // 追加クレジット（issue #204）も同じ応答（`rate_limits.extra_usage`）から読む。
      // 別の制御要求を足す必要が無いため、`sessionCost`の応答待ちにそのまま相乗りする
      const extraUsage = readExtraUsage(response.payload);
      if (sessionCost !== undefined || extraUsage !== undefined) {
        this.update({
          ...this.state,
          sessionCost: sessionCost ?? this.state.sessionCost,
          extraUsage: extraUsage ?? this.state.extraUsage,
        });
      }
      return;
    }

    if (outgoing?.kind === 'rewindFiles') {
      this.rewindWaiting.get(response.requestId)?.(readRewindFilesResult(response));
      this.rewindWaiting.delete(response.requestId);
      return;
    }

    if (outgoing?.kind === 'sideQuestion') {
      const result = readSideQuestionResult(response);
      // CLI由来のエラー（origin:'cli'）は画面には汎用文言へ丸めて出す
      // （`sideQuestion.ts`の`describeSideQuestionError`）が、丸めた元の文言はどこにも
      // 残らないと、CLI側の予期しない構造エラーが多発したときに原因調査ができない
      // （セキュリティ監査の指摘、issue #340横断レビュー）。開発者向けの内部ログにだけ
      // 元の文言を残す
      if (result.error?.origin === 'cli') {
        this.log.warn(`side_questionがCLI側のエラーを返しました: ${result.error.message}`);
      }
      this.sideQuestionWaiting.get(response.requestId)?.resolve(result);
      this.sideQuestionWaiting.delete(response.requestId);
      return;
    }

    if (outgoing?.kind === 'mcpStatus') {
      this.mcpStatusWaiting.get(response.requestId)?.(
        response.ok ? readMcpServersList(response.payload) : undefined,
      );
      this.mcpStatusWaiting.delete(response.requestId);
      return;
    }

    if (outgoing?.kind === 'reloadSkills') {
      this.skillsWaiting.get(response.requestId)?.(buildSkillsSnapshot(response));
      this.skillsWaiting.delete(response.requestId);
      return;
    }

    // `initialize` の応答が使えるコマンドを全部返す。一覧のハードコードは要らない
    const commands = readCommandList(response.payload);
    if (commands !== undefined) {
      this.setCommands(commands);
    }

    // 同じ応答のモデル一覧。会話のCLIごとに持ち、プロファイルの会話の選択肢に使う
    const models = readModelList(response.payload);
    if (models !== undefined && models.length > 0) {
      this.modelList = models;
      this.onModels?.(models);
    }

    // 起動引数でPlan modeにした場合、status通知は何かが変わるまで来ない
    const permissionMode = readCurrentPermissionMode(response.payload);
    if (permissionMode !== undefined) {
      this.update({ ...this.state, planMode: permissionMode === 'plan', permissionMode });
    }

    // Fast mode（Issue #198）。`initialize` の応答だけが現在値を持つ（変更の通知は無い）ため、
    // ここで拾えなければ画面はトグルを出さない
    const fastMode = readFastModeState(response.payload);
    if (fastMode !== undefined) {
      this.update({ ...this.state, fastMode });
    }

    if (outgoing?.kind === 'initialize') {
      this.controlReady = response.ok;
      for (const listener of this.readyListeners) listener(response.ok);
      this.observeInitializeResponse();
    }

    if (this.handshakeDone) {
      return;
    }
    this.handshakeDone = true;
    if (!response.ok) {
      // このCLIでは承認をこちらで受けられない。設定側の権限モードに従う
      this.log.warn(
        `承認要求の受け取りを有効にできませんでした: ${response.error ?? '不明'}。claude.permissionMode の設定に従います`,
      );
      this.onApprovalUnavailable();
      return;
    }
    // 会話を始める前の値を出しておく。ここを逃すと最初のターンが終わるまで空になる
    this.refreshContext();
    this.refreshSessionCost();
  }

  /**
   * 設定変更の結果を画面に残す。
   *
   * 失敗を黙って捨てると「変えたつもりで変わっていない」状態になる。成功の一言は
   * 別の通知で判るもの（承認方法）では出さず、二重に並べない。
   */
  private noteSettingChange(response: ControlResponse, outgoing: Outgoing): void {
    if (!response.ok) {
      const reason = response.error ?? '不明';
      this.log.warn(`${outgoing.subject}を変えられませんでした: ${reason}`);
      this.update(
        appendNotice(
          this.state,
          `settings:${response.requestId}`,
          `${outgoing.subject}を変えられませんでした: ${reason}`,
        ),
      );
      return;
    }
    if (outgoing.note !== '') {
      this.update(appendNotice(this.state, `settings:${response.requestId}`, outgoing.note));
    }
  }

  private setCommands(commands: SlashCommand[]): void {
    this.commandList = commands;
    this.onCommands(commands);
  }

  private update(updated: ChatState): void {
    // 応答中でなくなったら、やり直し中の注記は役目を終える（Issue #2834）。中断ではCLIが
    // `result`を返さないことがあるため、行の取り込みだけでは消えない
    const next = updated.busy ? updated : removeReconnectNotice(updated);
    if (!this.state.busy && next.busy && this.interruptedUsageBoundary === undefined) {
      this.recordMissingInterruptedUsage();
    }
    this.state = next;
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
   * 書き込み前に生存判定を行う（issue #155）。判定と書き込みの間の競合までは防げないため、
   * `start()`で購読した`guardStdinErrors`と併用する。
   */
  private write(line: string): void {
    if (this.proc !== undefined) {
      safeWriteStdin(this.proc, line);
    }
  }

  /** 承認要求が一度も来ていないか（劣化検知の補助）。 */
  get approvalsSeen(): boolean {
    return this.sawApprovalRequest;
  }

  /**
   * プロセスが失われたときの状態（issue #897）。
   *
   * `busy`・`turnFailed`に加えてバックグラウンドの一覧も落とす。バックグラウンドのタスク
   * （実測では`local_bash`）はCLIプロセスの子なので、CLIが消えれば一緒に消える。一覧は
   * `background_tasks_changed`通知だけを正としており（`streamJson.ts`）、プロセスが死んだ
   * 後は「消えた」通知も届かない。残したままにすると、走っている処理が何も無いのに
   * チャット画面の外周が黄色（バックグラウンド実行中）のままになる。
   */
  private stateAfterProcessGone(): ChatState {
    this.recordUnfinishedTurnUsage(true);
    const next: ChatState = {
      ...this.state,
      busy: false,
      turnFailed: true,
      turnTokens: undefined,
      // CLIが消えれば取り込み待ちの指示も届かない（Issue #2022）
      held: [],
      // 走っていたターンが「失敗として確定した」（issue #939）。`result`を受け取れない
      // まま終わった経路なので、完了の世代はここで進める。**走っていたターンがあるとき
      // だけ**進めるのは、この関数がプロセスの`exit`・`error`（起動失敗を含む）から
      // 呼ばれるため。1ターンも送っていない状態や、`result`を処理し終えたidleの状態で
      // 進めると、無かった完了を1つ作ってしまう
      turnCompletionSeq: this.state.busy
        ? this.state.turnCompletionSeq + 1
        : this.state.turnCompletionSeq,
      backgroundTerminals: NO_BACKGROUND_TERMINALS,
      // 次に起動するまで効いている承認方法は無い。画面はタブの値を出す（Issue #1888）
      permissionMode: undefined,
    };
    // `result`が届かないので、応答中に落ちたことをここで会話へ残す（Issue #2639）。
    // 休止からの再開の失敗は`failResume`が別に知らせる
    return this.state.busy && this.lifecycle !== 'resumeFailed'
      ? appendNotice(
          next,
          `turnFailed:seq${next.turnCompletionSeq}`,
          '応答が失敗した（Claude Codeのプロセスが終了した）',
        )
      : next;
  }

  private recordMissingInterruptedUsage(): void {
    if (!this.interruptedUsagePending) {
      return;
    }
    this.interruptedUsagePending = false;
    this.earlyInterruptEchoes.clear();
    this.log.info(this.turnUsageLog.line('claude', 'interrupted', undefined));
    this.reportMissingTurnUsage();
  }

  private recordUnfinishedTurnUsage(includeBusy = false): void {
    const outstanding =
      this.interruptedUsageBoundary !== undefined ||
      (includeBusy && this.state.busy && !this.interruptedUsagePending);
    this.recordMissingInterruptedUsage();
    this.interruptedUsageBoundary = undefined;
    if (outstanding) {
      this.log.info(this.turnUsageLog.line('claude', 'failed', undefined));
      this.reportMissingTurnUsage();
    }
  }

  /** 起動直後の`get_usage`が返した累計を、次のターンの差分の起点にする。 */
  private noteModelUsageBaseline(payload: unknown): void {
    const session = (payload as { session?: { model_usage?: unknown } } | null | undefined)
      ?.session;
    if (session?.model_usage !== undefined) {
      this.modelUsageMeter.setBaseline(session.model_usage);
    }
  }

  /** `result`のモデル別の累計から1ターン分を出して渡す。重複したresultはここへ来ない。 */
  private reportTurnUsage(event: Record<string, unknown>, next: ChatState): void {
    const conversation = next.threadId ?? 'unknown';
    // 同じプロセスで会話IDが替わったら`/clear`。新しい会話の累計は0から始まる。
    // IDがまだ分からない（未確定→確定）場合は替わったと見なさない
    if (
      next.threadId !== undefined &&
      this.meteredConversation !== undefined &&
      this.meteredConversation !== next.threadId
    ) {
      this.modelUsageMeter.restartFromZero();
    }
    this.meteredConversation = next.threadId;
    const metered = this.modelUsageMeter.take(event['modelUsage'], next.turnTokens);
    const uuid = event['uuid'];
    emitTurnUsage({
      cli: 'claude',
      account: this.profile?.id ?? 'default',
      conversation,
      turnId: typeof uuid === 'string' && uuid !== '' ? uuid : randomUUID(),
      at: Date.now(),
      status: 'final',
      models:
        this.launchedLocal === undefined
          ? metered.models
          : metered.models.map((row) => ({ ...row, costUsd: undefined })),
    });
  }

  /** 利用量を取れなかったターン（強制終了・中断後に届かないresult）を欠測として渡す。 */
  private reportMissingTurnUsage(): void {
    const conversation = this.state.threadId ?? 'unknown';
    emitTurnUsage({
      cli: 'claude',
      account: this.profile?.id ?? 'default',
      conversation,
      turnId: randomUUID(),
      at: Date.now(),
      status: 'missing',
      models: [],
    });
  }

  /**
   * 承認待ち（waiting）・rewind_files/mcp_status/reload_skillsの応答待ちを解放する
   * （issue #355）。
   *
   * `dispose()`（利用者が明示的に会話を閉じる経路）と、`start()`内の`proc.on('exit')` /
   * `proc.on('error')` / `guardStdinErrors`（CLIが自分で終了・クラッシュする経路）の
   * どちらからも呼ばれる共通処理。放置するとこれらの応答をawaitしている側
   * （`requestRewindFiles()` / `checkMcpStatus()` / `reloadSkills()`の呼び出し元）が
   * 永遠に待ち続ける。
   *
   * プロセスの後始末（kill・stdinのend）はここに含めない。異常終了ハンドラが呼ばれる
   * 時点では既にプロセスは終了しており、killし直す意味が無いため、`dispose()`側だけが
   * 担う（「待機の解放」と「プロセスの後始末」を分ける）。
   *
   * 二重呼び出しでも安全: 各Mapは解放後に`clear()`するため、既に空のMapに対して
   * ループしても何もしない。`decide()`も存在しない`requestId`には何もしないため、
   * `waiting`が空になった後の再呼び出しも安全。
   */
  private releasePendingWaiters(): void {
    this.controlReady = undefined;
    for (const listener of this.readyListeners) listener(false);
    this.notifyConversation({ kind: 'closed' });
    this.conversationListeners.clear();
    this.pendingUserEcho = undefined;
    // 保留中の承認は拒否側で解放する。放置するとCLIが待ち続ける
    for (const [requestId] of this.waiting) {
      this.decide(requestId, 'cancel');
    }
    // rewind_filesの応答待ちも解放する。放置するとawaitしている側が永遠に待つ
    for (const resolve of this.rewindWaiting.values()) {
      resolve({
        ok: false,
        filesChanged: [],
        insertions: undefined,
        deletions: undefined,
        error: 'セッションが終了しました',
      });
    }
    this.rewindWaiting.clear();
    // side_questionの応答待ちも解放する。放置するとawaitしている側が永遠に待つ
    for (const { resolve } of this.sideQuestionWaiting.values()) {
      resolve({
        ok: false,
        response: undefined,
        synthetic: undefined,
        refusalFallback: undefined,
        error: { message: 'セッションが終了しました', origin: 'app' },
      });
    }
    this.sideQuestionWaiting.clear();
    // mcp_statusの応答待ちも解放する。放置するとawaitしている側が永遠に待つ
    for (const resolve of this.mcpStatusWaiting.values()) {
      resolve(undefined);
    }
    this.mcpStatusWaiting.clear();
    for (const waiter of this.configurationWaiting.values()) {
      waiter.reject(new Error('Claude Codeが終了したため要求を中断しました'));
    }
    this.configurationWaiting.clear();
    // reload_skillsの応答待ちも解放する。放置するとawaitしている側が永遠に待つ
    for (const resolve of this.skillsWaiting.values()) {
      resolve(undefined);
    }
    this.skillsWaiting.clear();
    this.outgoing.clear();
  }

  dispose(): void {
    this.recordUnfinishedTurnUsage();
    this.releasePendingWaiters();
    // 休止の段階を待つ呼び出しは、`proc`が無いまま`running`でも`resumeFailed`でもなく残り得る。
    // 再開に失敗したのではないため`resumeFailed`にはしない（送信の文言が変わってしまう）
    this.lifecycle = 'closed';
    this.wakeLifecycleWaiters();
    this.proc?.stdin.end();
    if (this.proc !== undefined) {
      killWithEscalation(this.proc);
    }
    this.proc = undefined;
    this.buffer = '';
    // 退避した本文はこのセッションの控えに過ぎない。閉じたら消す（issue #1325）
    this.offload?.dispose();
  }
}

/** こちらから出した制御要求の用途。 */
type OutgoingKind =
  | 'initialize'
  | 'interrupt'
  | 'contextUsage'
  | 'sessionCost'
  | 'settings'
  | 'rewindFiles'
  | 'sideQuestion'
  | 'mcpStatus'
  | 'configure'
  | 'reloadSkills';

interface Outgoing {
  kind: OutgoingKind;
  /** 何を変えようとしたか。失敗したときの文面に使う。 */
  subject: string;
  /** 成功したとき画面に残す一言。空なら残さない（別の通知で判るとき）。 */
  note: string;
}

/** argvの`flag`の直後の値。無ければ空文字。 */
function argValue(args: readonly string[], flag: string): string {
  const index = args.indexOf(flag);
  return index >= 0 ? (args[index + 1] ?? '') : '';
}
