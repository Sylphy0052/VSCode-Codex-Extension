import { trackChatPanel } from './backgroundPanelTabs';
import { MissionControlArtifacts } from './missionControlArtifacts';
import { MissionControlDocuments } from './missionControlDocuments';
import {
  MissionControlPreviews,
  probeLoopbackPort,
  type PreviewConfirmation,
} from './missionControlPreviews';
import {
  announcedUrls,
  MissionControlDevServers,
  type DevServerConfirmation,
} from './missionControlDevServers';
import { runCandidateRequest, type CandidatePort } from './missionControlCandidates';
import type { ServerActionResult } from '../localInference/server';
import { folderElsewhere } from '../process/portWorkspace';
import { parseLocalServerRequest, type LocalServerRequest } from './localInferenceServers';
import type { DevServers } from '../process/devServers';
import { runRestoreRequest, type RestorePort } from './missionControlRestore';
import { runTakeoverRequest, type TakeoverPort } from './missionControlTakeover';
import { PreviewPages } from './previewPages';
import { trackWebviewInputFocus } from './chatInputFocus';
import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import type { ConversationTarget } from '../provider/conversation';
import type { GitChangeController, GitSession } from './missionControlGitChange';
import { OTHER_WINDOW_GIT } from '../webview/missionControl/gitProtocol';
import { GitCountsTracker } from './missionControlGitCounts';
import type { Logger } from '../log';
import { ProviderHealth } from './providerHealth';
import { RoundtableSession } from './missionControlRoundtable';
import {
  confirmRoundtable,
  createRoundtablePort,
  readRoundtableSettings,
} from '../roundtable/transport';
import { formatSessionTarget, isSessionProvider } from '../orchestrator/sessionBridge';
import type {
  McHandoffListing,
  McHandoffQuery,
  McHistoryItem,
  McLineage,
  McLineageTarget,
  McOpenMode,
  McOpenResult,
  McHistorySearchResult,
  McLaunchChoices,
  McLocalEndpoint,
  McLocalServer,
  McLaunchRepo,
  McAntigravityLaunchRequest,
  McLaunchRequest,
  McPresetPreview,
  McPresetRow,
  McSettingOrigin,
  McLifecycleOp,
  McProvider,
  McSharedReference,
  McSnapshot,
  McTarget,
  McTokenHistory,
  McUsageForecast,
  McUsageHistory,
  McWorkCalendar,
  McUnitCost,
  McWorkUnit,
} from '../webview/missionControl/protocol';
import { validCalendarMonth } from './workCalendar';
import { HISTORY_SEARCH_QUERY_MAX } from './historyBodySearch';
import { parseTodoInput, type TodoChange, type TodoStore } from './missionControlTodos';
import {
  parseTemplateInput,
  templateRepoKey,
  type TemplateChange,
  type TemplateStore,
} from './missionControlTemplates';
import {
  antigravityIdOf,
  groupRefOf,
  parseGroupInput,
  type GroupChange,
  type SessionGroupStore,
} from './missionControlGroups';
import { collectLineage, type LineageSources, MAX_LINEAGE_NODES } from './conversationLineage';
import { isLineageFocus } from './lineageBanner';
import { asNoticeText } from '../restore/files';
import { isValidSessionId } from './sessionLinks';
import { type LineageEntrySources, readLineageDetail, readLineageEntries } from './lineageEntries';
import {
  parseReferenceInput,
  type ReferenceChange,
  type ReferenceStore,
} from './missionControlReferences';
import {
  applyCitations,
  CITATION_ELSEWHERE_ERROR,
  containsCitationMarker,
  describeRemoved,
  CITATION_UNCHECKED_ERROR,
  hasCitationMarker,
  shareReference,
  type ReferenceTarget,
} from '../provider/sharedReferences';
import { MISSION_CONTROL_STYLES } from '../webview/missionControl/styles';
import type { SessionControlResult } from './chatManagerBase';
import {
  CitationRefusedError,
  runAntigravityCapabilities,
  runAntigravityControl,
  type AntigravityCapabilitiesPort,
  type AntigravityControlPort,
  type McCitationResult,
} from './antigravityControl';
import { runAntigravityChildHistory, type AntigravityChildPort } from './antigravityChildHistory';
import { runAntigravityTurns, type AntigravityTurnsPort } from './antigravityTurns';
import type { readAntigravityModels } from './antigravityLaunch';
import { parseLaunchRequest, type McLaunchResult } from './missionControlLaunch';
import { parseSettingSourceRequest } from './settingOrigin';
import { MissionControlConversations } from './missionControlConversations';
import { missionControlTitle } from './missionControlModel';
import {
  parseIssueStart,
  parseRunOp,
  parseRunParallel,
  parseRunTaskOp,
  parseRunTaskOpenFailure,
  pickFolder as pickRunFolder,
  type McRunsPort,
} from './missionControlRuns';
import { parseRunCommand } from './missionControlCommands';
import { applyDeleteFilter, applySaveFilter, parseSetPref } from './missionControlPrefs';
import type { McSettingsPort } from './missionControlSettings';
import { parseSpanExportChange, type McSpanExportPort } from './missionControlSpanExport';
import { isConfigCli, type McConfigSyncPort } from './missionControlConfigSync';
import { daysBetween, isValidDay, isValidTimeZone, MAX_RANGE_DAYS } from './tokenHistory';
import type { TokenHistoryQuery } from './tokenHistoryLoader';
import {
  parseHandoffQuery,
  parseLifecycleRequest,
  ReadMarker,
  type McLifecycleRunResult,
} from './missionControlSessions';
import { MAX_TASK_RUN_PARALLEL } from '../orchestrator/taskRunState';
import {
  findChangedAttachmentFiles,
  parseAttachmentFileStamps,
  pickAttachmentFiles,
} from './missionControlAttachments';
import { parseAction, parseTarget, type SessionControl } from './sessionControlMessage';

/**
 * 照合のために覚える、選ばせたファイルの数（Issue #2402）。1回の送信の枚数より十分大きくする。
 * 溢れて忘れたパスは照合で「変わった」扱いになり、送らずに再選択を求める（安全側）。
 */
const MAX_PICKED_ATTACHMENT_FILES = 200;

export const MISSION_CONTROL_OPEN_COMMAND = 'agent.missionControl.open';

/**
 * 開くコマンドの引数から、年表の行き先を取り出す（Issue #2742）。コマンドはメニューや
 * ほかの拡張機能からも呼ばれるため、形の合わない引数は無かったものとして扱う。
 */
export function lineageTargetOf(value: unknown): McLineageTarget | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { ref, focus } = value as Record<string, unknown>;
  if (typeof ref !== 'string' || !isLineageFocus(focus)) return undefined;
  const [, provider, id] = /^(claude|codex):(.+)$/u.exec(ref) ?? [];
  return provider !== undefined && id !== undefined && isValidSessionId(id)
    ? { ref, focus }
    : undefined;
}
/** Mission Controlのタブを閉じる（Issue #2152の5。開いていなければ何もしない）。 */
export const MISSION_CONTROL_CLOSE_COMMAND = 'agent.missionControl.close';

/** webviewのbundle（`npm run build`が`src/webview/missionControl/main.tsx`から作る）。 */
const SCRIPT_PATH = ['dist', 'missionControl.js'] as const;

/**
 * スナップショットを送る間隔（旧統括ページと同じ流儀）。
 * 最初の1件はすぐ送り、以降は間隔ごとにまとめ、最後の1回は必ず送る。
 */
const POST_INTERVAL_MS = 250;

/** ライブtailで他ウィンドウのセッションの直近のやり取りを取り直す間隔（Issue #2137の3）。 */
export const LIVE_POLL_MS = 2_000;
/**
 * ライブtailで送る直近のやり取りの件数。
 *
 * webviewは届いた末尾の範囲を、読み足した古いやり取りへ位置で継ぎ足す（Issue #2157）。取り直しの
 * 間にこれより多く増えると範囲が離れて継ぎ足せず、末尾だけに戻るため、ツール呼び出しも数える
 * ようになった分だけ多めにとる。
 */
export const LIVE_TURNS = 20;

/** 状態を変えない取り寄せの操作（Issue #2158）。結果を返した後に一覧を組み直さない。 */
const READ_ONLY_CONTROL_KINDS: ReadonlySet<string> = new Set([
  'fileCandidates',
  'commandCandidates',
  'capabilities',
  // 子の記録を読むだけ（Issue #2438）
  'childHistory',
  'queuedMessages',
  'sessionSettings',
  // 巻き戻しで戻るファイルを確かめるだけ（Issue #2160）
  'rewindPreview',
]);

/** 新規セッションの起動（Issue #2137の1）。vscodeに依る部分は`extension.ts`が組む。 */
export interface McLaunchPort {
  options(): Promise<McLaunchRepo[]>;
  /** model・effort・承認方針・プリセットの候補と、repoごとの前回の選択（Issue #2149の2）。 */
  choices?(): Promise<McLaunchChoices>;
  /** ローカル推論の接続先と、モデルの読み込みの状態（Issue #2436）。 */
  localEndpoints?(): Promise<McLocalEndpoint[]>;
  /** 推論サーバーを起動・停止する（Issue #2435）。停止の確認も出す。 */
  localServer?(
    request: LocalServerRequest,
  ): Promise<{ result: ServerActionResult; server?: McLocalServer }>;
  /** モデルの取得・削除の画面を出す（Issue #2434）。取得の終わりは待たない。 */
  manageModels?(endpointId: string): void;
  /** フォルダ選択のダイアログを出す。選ばれなければ`undefined`。 */
  pickFolder(): Promise<McLaunchRepo | undefined>;
  previewPreset?(request: McLaunchRequest): Promise<McPresetPreview | { error: string }>;
  /** 起動値の採用元を開く（Issue #2405）。失敗したら理由の文。 */
  openSettingSource?(
    provider: McProvider,
    key: McPresetRow['key'],
    origin: McSettingOrigin,
  ): Promise<string | undefined>;
  /**
   * `remember: false`なら、最近使ったrepoと前回の起動オプションに残さない。
   * `background: true`なら、見ているタブを隠さずに会話を開く。
   */
  launch(
    request: McLaunchRequest,
    options?: { remember?: boolean; background?: boolean },
  ): Promise<McLaunchResult>;
  /** Antigravityのモデルの候補（Issue #2653）。始められないときは`error`。 */
  antigravityModels?(cwd: string): ReturnType<typeof readAntigravityModels>;
  /** Antigravityの会話を始める。`canChoose: false`なら、使えない設定の選び直しを求めない。 */
  launchAntigravity?(
    request: McAntigravityLaunchRequest,
    options?: {
      canChoose?: boolean;
      /** `canChoose: false`でも実行モードを絞らない（VS Codeで選んだ設定のまま始める）。 */
      allowAnyMode?: boolean;
      /** 見ているタブを隠さずに開く。 */
      background?: boolean;
      /** `false`なら、最近使ったrepoに残さない。 */
      remember?: boolean;
      /** `cwd`は作成済みのworktree。開く前に記録する（複数案の比較。Issue #2439）。 */
      recordGivenWorktree?: boolean;
    },
  ): Promise<McLaunchResult>;
  /** `baseCommit`からworktreeを作る（複数案の比較。Issue #2439）。会話は開かない。 */
  createWorktree?(
    cwd: string,
    baseCommit: string,
  ): Promise<{ ok: true; cwd: string } | { ok: false; error: string }>;
  /** 複数案の比較（Issue #2439）。 */
  candidates?: CandidatePort | undefined;
}

const ANTIGRAVITY_UNAVAILABLE = 'Antigravityはこの画面では始められません';
/** Antigravityの会話IDの長さの上限。実際のID（UUID）より十分長い。 */
const MAX_ANTIGRAVITY_THREAD_ID_LENGTH = 256;
/** 復元の失敗を画面が表示したと答えるのを待つ長さ。過ぎたら通知する。 */
const RESTORE_SHOWN_WAIT_MS = 3_000;
const TAB_REQUIRED =
  'この会話は、このウィンドウの信頼済みの作業フォルダーのタブで開いていないため使えません。タブで開いてから確認してください。';

/**
 * レビュー待ち・再開待ち・Reload（Issue #2138）。vscodeに依る部分は`extension.ts`が組む。
 * 失敗したときは理由の文を返し、成功なら`undefined`を返す。
 */
export interface McHostPort {
  /** 会話から起動した開発サーバー（Issue #2430）。 */
  devServers?: DevServers | undefined;
  /**
   * 会話の作業フォルダー。`gitScreen`と違い、開いているフォルダーの外でも返す。
   * プレビューのポートの持ち主との照合に使う（Issue #2756）。
   */
  conversationCwd?: ((target: ConversationTarget) => string | undefined) | undefined;
  /** 担当CLIの交代（Issue #2428）。 */
  takeover?: TakeoverPort | undefined;
  /** 会話とファイルの復元（Issue #2429）。 */
  restorer?: RestorePort | undefined;
  /** 一覧からのAntigravityのタブの操作（Issue #2654）。 */
  antigravityControl?: AntigravityControlPort | undefined;
  /** Antigravityの会話で使えるスキル・MCPの照会（Issue #2404）。 */
  antigravityCapabilities?: AntigravityCapabilitiesPort | undefined;
  /** Antigravityの会話のやり取りの読み取り（Issue #2712）。 */
  antigravityTurns?: AntigravityTurnsPort | undefined;
  /** Antigravityの子の会話の読み取り（Issue #2714）。 */
  antigravityChild?: AntigravityChildPort | undefined;
  gitScreen?:
    | {
        controller: GitChangeController;
        resolve(target: McTarget | ConversationTarget): GitSession | undefined;
      }
    | undefined;
  openDiff(target: McTarget, file: string): Promise<string | undefined>;
  /** レビュー待ちの1ファイルの差分を文字で返す（Issue #2519）。表示できなければ`error`。 */
  reviewDiff(target: McTarget, file: string): Promise<{ diff: string } | { error: string }>;
  reviewAck(target: McTarget): string | undefined;
  resume(target: McTarget): Promise<string | undefined>;
  resumeDismiss(target: McTarget): string | undefined;
  reloadWindow(): Promise<string | undefined>;
  /** スナップショットを作るたびに呼ぶ（通知のまとめ）。`foreground`はMCが前面にあるか。 */
  observe?(snapshot: McSnapshot, foreground: boolean): void;
}

/**
 * セッションを閉じる・archive・deleteと履歴（Issue #2149の1・3）。vscodeに依る部分は
 * `extension.ts`が組む。
 */
export interface McSessionPort {
  /** 確認を出してから、宛先のウィンドウで実行する。確認で取りやめたら`cancelled`。 */
  lifecycle(op: McLifecycleOp, targets: readonly McTarget[]): Promise<McLifecycleRunResult>;
  /** archive済みを含む過去のセッション（新しい順）。 */
  history(): Promise<McHistoryItem[]>;
  resetOpenings?(): void;
  openSession?(
    windowId: string,
    sessionId: string,
    generation: number,
    mode: McOpenMode,
  ): Promise<McOpenResult>;
  /** 直前の`history`で渡した一覧の本文を検索する（Issue #2397）。 */
  historySearch?(
    query: string,
    cursor: number | undefined,
    generation: number,
  ): Promise<McHistorySearchResult>;
  /** 直前の`history`で、件数の上限により載せなかった古いセッションの数（Issue #2178）。 */
  historyOmitted?(): number;
  /** 履歴の1件をこのウィンドウで開き直す。失敗したら理由の文を返す。 */
  historyOpen(provider: McProvider, threadId: string): Promise<string | undefined>;
  /** handoff台帳を絞り込む（Issue #2178）。 */
  handoffLedger?(query: McHandoffQuery): Promise<McHandoffListing>;
  /** handoff本文をエディタで開く。失敗したら理由の文を返す。 */
  handoffOpen?(name: string): Promise<string | undefined>;
  /**
   * 作業履歴を作業単位にまとめたもの（Issue #2177）。`days`は直近何日分か（0なら保持期間の
   * 全部）。並べ替えはwebviewが行う。
   */
  workUnits?(days: number): Promise<McWorkUnit[]>;
  /** 完了1件あたりの使用量（Issue #2411）。 */
  unitCost?(days: number): Promise<McUnitCost>;
  /** 作業履歴カレンダーの1か月分（Issue #2179）。`month`は1〜12。 */
  workCalendar?(year: number, month: number): Promise<McWorkCalendar>;
  /** 期日付きのTodoの保存先（Issue #2180）。 */
  todos?: TodoStore;
  /** 会話の入力欄へ挿入する定型文の保存先（Issue #2415）。 */
  templates?: TemplateStore;
  /** 複数の会話で使い回す参照資料の保存先（Issue #2416）。 */
  references?: ReferenceStore;
  /** プロジェクトやCLIをまたいで会話を束ねるグループの保存先（Issue #2398）。 */
  groups?: SessionGroupStore;
  /** 会話のつながり記録の親と子（Issue #2399）。無ければ系列はCLIが残した分岐元だけになる。 */
  relations?: LineageSources['relations'];
  /** Antigravityの会話の分岐元を、CLIの記録から読む（Issue #2721）。`unread`は読めない記録があったとき。 */
  antigravityForks?(
    sessionIds: readonly string[],
  ): Promise<{ parentOf: ReadonlyMap<string, string>; unread: boolean }>;
  /** 年表の各会話の項目を取る先（Issue #2742）。題名は直前の`history`から取る。 */
  lineageSources?: Omit<LineageEntrySources, 'relations' | 'title'>;
  /**
   * handoff台帳の1件から参照資料の下書きを作る（Issue #2416）。`name`は台帳の索引にある
   * ファイル名だけを受ける。失敗は理由の文。
   */
  handoffReference?(name: string): Promise<McReferenceDraft | string>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** handoff台帳から作った参照資料の下書き（Issue #2416）。保存は利用者が確かめてから。 */
export interface McReferenceDraft {
  title: string;
  body: string;
  sourceLabel: string;
}

/** 作業単位の集計で受け付ける日数の上限（保持期間の上限と同じ）。 */
const MAX_WORK_UNIT_DAYS = 3650;

/**
 * Mission Control（Issue #2136）のエディタタブ。
 *
 * 全ウィンドウのセッションと回答待ちの項目を1画面に出し、Inboxから答えさせる。宛先の解決
 * （自ウィンドウか、共有ディレクトリ経由で別ウィンドウか）は統括ページと同じ
 * `controlSessionAnywhere`（`extension.ts`）に任せる。
 */
export class MissionControlViewManager implements vscode.Disposable {
  static readonly viewType = 'agent.missionControl';
  private panel: vscode.WebviewPanel | undefined;
  private readonly documents = new MissionControlDocuments();
  private readonly artifacts = new MissionControlArtifacts();
  private readonly stopWatchingServers: (() => void) | undefined;
  private readonly previewPages = new PreviewPages((port, cwd) => this.serverElsewhere(port, cwd));
  /** 会話ごとのプレビュー用ポート（Issue #2410）。 */
  private readonly previews = new MissionControlPreviews({
    hostEnvironmentId: vscode.env.remoteName ?? 'local',
    probe: (port) => probeLoopbackPort(port),
    elsewhere: (port, cwd) => this.serverElsewhere(port, cwd),
    confirm: confirmPreview,
    resolve: resolvePreviewUri,
    pages: this.previewPages,
  });
  private readonly health = new ProviderHealth();
  /** このウィンドウで添付に選ばせたファイル（Issue #2402）。照合はここにあるパスだけ調べる。 */
  private readonly pickedAttachmentFiles = new Set<string>();
  private healthGeneration = 0;
  readonly conversations = new MissionControlConversations(
    (view) => {
      void this.panel?.webview.postMessage(view);
      const id = view.pendingIds.join(',');
      if (id !== this.lastPendingIds) {
        this.lastPendingIds = id;
        this.refresh();
      }
    },
    () => this.log.warn('Mission Control: 会話の購読を解除できませんでした'),
  );
  activeReportTarget() {
    return this.panel?.active ? { conversation: this.conversations.reportTarget() } : undefined;
  }

  private readonly panelDisposables: vscode.Disposable[] = [];
  private lastPendingIds: string | undefined;
  private dirty = false;
  /** 今の画面から`ready`が届いたか。届く前に送ったメッセージは画面に届かない。 */
  private webviewReady = false;
  /** まだ画面へ送っていない年表の行き先（Issue #2742）。 */
  private pendingLineage: McLineageTarget | undefined;
  private postTimer: ReturnType<typeof setTimeout> | undefined;
  private lastPostAt = 0;
  // webviewを読み直すとseqは1から始まる。以前の履歴を新しい要求に返さない。
  private historyEpoch = 0;
  /**
   * 最後に`history`で渡した一覧の会話の参照（`<provider>:<会話ID>`。Issue #2398）。グループへ
   * 新しく足せる参照をこの中に限る（webviewの値で任意の参照を保存させない）。
   */
  private historyRefs = new Set<string>();
  /** 直前に渡した履歴の一覧。系列でCLIが残した分岐元を引くのに使う（Issue #2399）。 */
  private historyItems: readonly McHistoryItem[] = [];
  /** たどっている最中の系列（Issue #2399）。同じ会話の要求が重なったら1回の読み取りを共有する。 */
  private readonly lineageRuns = new Map<string, Promise<McLineage | undefined>>();
  /** 実行中の詳細の読み取り。会話記録は大きいので、同じ会話の要求が重なったら1回にまとめる。 */
  private readonly detailRuns = new Map<string, ReturnType<typeof readLineageDetail>>();
  // 履歴一覧を取り直すたびに進める。系列の共有は同じ一覧を見ている要求の間に限る
  private historyGeneration = 0;
  /** 最後に送ったスナップショットのウィンドウid（自ウィンドウか他ウィンドウかの判定に使う）。 */
  private windowId: string | undefined;
  /** ライブtailの対象（詳細で選択中のセッション）。 */
  private watched: McTarget | undefined;
  private watchingSessionDetail = false;
  /** 判断を待っている復元の失敗。キーは確かめた内容の番号、値は画面が表示したと答えたか。 */
  private readonly restoreFailures = new Map<string, boolean>();
  private liveTimer: ReturnType<typeof setInterval> | undefined;
  private liveInFlight = false;
  private readonly gitCounts = new GitCountsTracker(() => this.refresh());
  private latestSnapshot: McSnapshot | undefined;
  /** 詳細ペインで表示した返事待ちの既読（Issue #2171）。 */
  private readonly readMarker = new ReadMarker();
  /** 複数のAIの議論（Issue #2418）。1枚のMission Controlにつき1件だけ進める。 */
  private readonly roundtable = new RoundtableSession(
    {
      readSettings: readRoundtableSettings,
      confirm: confirmRoundtable,
      createPort: (settings) => createRoundtablePort({ timeoutMs: settings.timeoutMs }),
    },
    (notice) => void this.panel?.webview.postMessage({ type: 'roundtableUpdate', ...notice }),
  );

  constructor(
    private readonly read: () => McSnapshot,
    private readonly control: SessionControl,
    private readonly extensionUri: vscode.Uri,
    private readonly log: Logger,
    private readonly launcher?: McLaunchPort,
    private readonly host?: McHostPort,
    private readonly sessionPort?: McSessionPort,
    /** オーケストレータモードのrun（Issue #2150）。task runの組み立ての後に入るため関数で受ける。 */
    private readonly runsPort?: () => McRunsPort | undefined,
    /** MCの設定の変更と絞り込みの保存（Issue #2162）。 */
    private readonly settingsPort?: McSettingsPort,
    /** 作業履歴から利用枠の推移を組む（Issue #2176）。 */
    private readonly usageHistory?: () => Promise<McUsageHistory>,
    /** 3つのCLIの間の設定の同期（Issue #2414）。 */
    private readonly configSync?: McConfigSyncPort,
    /** 期間別のトークン・費用の集計（Issue #2432）。 */
    private readonly tokenHistory?: (query: TokenHistoryQuery) => Promise<McTokenHistory>,
    /** 会話の終了時のトークン数・費用の予測（Issue #2440）。 */
    private readonly usageForecast?: () => Promise<McUsageForecast>,
    /** 処理記録の出力（Issue #2433）。 */
    private readonly spanExport?: McSpanExportPort,
  ) {
    this.stopWatchingServers = this.host?.devServers?.onRunning((port) => {
      this.previewPages.recheckPort(port).catch((error: unknown) => {
        const reason = error instanceof Error ? error.message : String(error);
        this.log.warn(`Mission Control: プレビューの作業場所を確かめられませんでした: ${reason}`);
      });
    });
  }

  /** ポートを`cwd`以外の作業場所のサーバーが使っていれば、そのフォルダー（Issue #2756）。 */
  private async serverElsewhere(port: number, cwd: string): Promise<string | undefined> {
    return folderElsewhere(port, cwd, await this.host?.devServers?.cwdOn(port));
  }

  /** webviewの設定。`createWebviewPanel`と、Reload後の復元の両方で使う。 */
  webviewOptions(): vscode.WebviewPanelOptions & vscode.WebviewOptions {
    return {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'dist')],
    };
  }

  /** `lineage`を渡すと、その会話の系列の年表を開く（Issue #2742）。 */
  show(lineage?: McLineageTarget): void {
    if (lineage !== undefined) this.pendingLineage = lineage;
    if (this.panel !== undefined) {
      this.panel.reveal();
      this.schedulePost();
      this.sendLineage();
      return;
    }
    const snapshot = this.read();
    const panel = vscode.window.createWebviewPanel(
      MissionControlViewManager.viewType,
      missionControlTitle(snapshot.pending.length),
      vscode.ViewColumn.Active,
      this.webviewOptions(),
    );
    this.attach(panel);
    this.log.info('Mission Controlを開いた');
  }

  /** 年表の行き先を画面へ送る。画面の準備ができる前なら、`ready`が届くまで待つ。 */
  private sendLineage(): void {
    const target = this.pendingLineage;
    if (target === undefined || !this.webviewReady || this.panel === undefined) return;
    this.pendingLineage = undefined;
    void this.panel.webview.postMessage({ type: 'openLineage', ...target });
  }

  close(): void {
    this.panel?.dispose();
  }

  /** Reload後に、VS Codeが残しておいたタブを引き取る（`registerWebviewPanelSerializer`）。 */
  restore(panel: vscode.WebviewPanel): void {
    if (this.panel !== undefined) {
      // 既に開いている（復元より先にコマンドで開かれた）。2枚目は持たない
      panel.dispose();
      this.panel.reveal();
      return;
    }
    panel.webview.options = this.webviewOptions();
    this.attach(panel);
    this.log.info('Mission Controlを復元した');
  }

  /** 最後に作ったスナップショット（ライフサイクル操作の確認文・実行中の判定に使う）。 */
  lastSnapshot(): McSnapshot | undefined {
    return this.latestSnapshot;
  }

  refresh(): void {
    if (this.panel === undefined) {
      return;
    }
    this.schedulePost();
  }

  dispose(): void {
    this.stopWatchingServers?.();
    this.roundtable.dispose();
    this.clearTimer();
    this.stopLive();
    this.panel?.dispose();
  }

  private attach(panel: vscode.WebviewPanel): void {
    this.panel = panel;
    trackWebviewInputFocus(panel);
    // 背面で開いた会話のタブに隠されたとき、表示し直せるようにする（Issue #2439）
    trackChatPanel(panel);
    let wasVisible = panel.visible;
    panel.webview.html = renderMissionControlHtml(
      panel.webview,
      vscode.Uri.joinPath(this.extensionUri, ...SCRIPT_PATH),
    );
    this.panelDisposables.push(
      panel.onDidDispose(() => {
        this.conversations.reset();
        this.roundtable.dispose();
        this.clearTimer();
        this.gitCounts.stop();
        this.stopLive();
        this.host?.gitScreen?.controller.cancel();
        this.artifacts.disposeAll();
        this.watched = undefined;
        this.watchingSessionDetail = false;
        this.resetHistory();
        this.dirty = false;
        this.webviewReady = false;
        this.pendingLineage = undefined;
        this.panel = undefined;
        for (const d of this.panelDisposables.splice(0)) {
          d.dispose();
        }
      }),
      // 非表示の間の更新は溜めておき、表に戻った時点で送り直す。ライブtailの取り直しも
      // 非表示の間は止め、表に戻ったら再開する
      panel.onDidChangeViewState(() => {
        if (!panel.visible) this.gitCounts.stop();
        if (panel.visible !== wasVisible) this.postVisibility(panel);
        if (this.panel?.visible === true && (this.dirty || !wasVisible)) {
          this.schedulePost();
        }
        if (panel.visible && !wasVisible) {
          this.requestWatchedPurpose();
        }
        wasVisible = panel.visible;
        this.restartLive();
        this.markWatchedRead();
      }),
      panel.webview.onDidReceiveMessage((message: unknown) => this.receive(message)),
    );
  }

  private postVisibility(panel: vscode.WebviewPanel): void {
    void panel.webview.postMessage({ type: 'visibility', visible: panel.visible });
  }

  private schedulePost(): void {
    if (this.postTimer !== undefined) {
      return;
    }
    const since = Date.now() - this.lastPostAt;
    if (since >= POST_INTERVAL_MS) {
      this.post();
      return;
    }
    this.postTimer = setTimeout(() => {
      this.postTimer = undefined;
      this.post();
    }, POST_INTERVAL_MS - since);
  }

  private clearTimer(): void {
    if (this.postTimer !== undefined) {
      clearTimeout(this.postTimer);
      this.postTimer = undefined;
    }
  }

  private post(): void {
    const panel = this.panel;
    if (panel === undefined) {
      return;
    }
    this.lastPostAt = Date.now();
    const snapshot = this.withSettings(this.read());
    this.latestSnapshot = snapshot;
    // タブ名の件数は非表示の間も合わせる（タブ自体は見えている）
    panel.title = missionControlTitle(snapshot.pending.length);
    this.windowId = snapshot.windowId;
    // 終了した会話のプレビュー台帳を、次の一覧要求を待たずに消す
    this.previews.retain(this.conversations.liveTargets());
    this.host?.observe?.(snapshot, panel.active && vscode.window.state.focused);
    this.dirty = !panel.visible;
    if (this.dirty) {
      return;
    }
    this.gitCounts.observe(
      [...snapshot.sessions, ...(snapshot.antigravitySessions ?? [])],
      vscode.workspace?.isTrusted
        ? (vscode.workspace.workspaceFolders ?? [])
            .filter((f) => f.uri.scheme === 'file')
            .map((f) => f.uri.fsPath)
        : [],
    );
    void panel.webview.postMessage({ type: 'snapshot', snapshot });
    // 自ウィンドウのセッションは状態の変化（このpostの契機）ごとにやり取りを送り直す
    if (this.watched !== undefined && this.watched.windowId === this.windowId) {
      this.pushLive();
    }
    this.markWatchedRead();
  }

  /**
   * 詳細ペインで表示中のセッションが未読の返事待ちなら既読にする（Issue #2171）。宛先の解決
   * （自ウィンドウか別ウィンドウか）は他の操作と同じ`control`に任せる。MCが見えている間だけ。
   */
  private markWatchedRead(): void {
    if (this.panel?.visible !== true) {
      return;
    }
    const target = this.watched;
    if (target === undefined || !this.readMarker.take(this.latestSnapshot?.sessions, target)) {
      return;
    }
    void this.control(target, { kind: 'markRead' })
      .then((result) => {
        if (result.ok) {
          this.refresh();
        }
      })
      .catch((e: unknown) => {
        this.log.warn(`Mission Control: 既読にできませんでした: ${String(e)}`);
      });
  }

  private resetHistory(): void {
    this.historyEpoch++;
    this.sessionPort?.resetOpenings?.();
  }

  private receive(message: unknown): void {
    if (typeof message !== 'object' || message === null) {
      return;
    }
    const m = message as Record<string, unknown>;
    if (m.type === 'ready') this.resetHistory();
    switch (m.type) {
      case 'conversation':
        if (m.action === 'select' || m.action === 'reload')
          this.host?.gitScreen?.controller.cancel();
        this.conversations.receive(m);
        if (m.action === 'inspect') this.refresh();
        return;
      case 'ready':
        this.healthGeneration++;
        this.host?.gitScreen?.controller.cancel();
        // 画面が作り直されたので、開いた成果物の購読は意味を失う（タブやパネルは閉じない）。
        this.artifacts.disposeAll();
        this.watched = undefined;
        this.conversations.reset();
        this.conversations.publish();
        // 背面で作り直された画面は、見えている前提で始まる
        if (this.panel?.visible === false) this.postVisibility(this.panel);
        this.post();
        this.webviewReady = true;
        this.sendLineage();
        return;
      case 'refreshSnapshot':
        this.post();
        return;
      case 'control':
        this.handleControl(m);
        return;
      case 'roundtableStart':
      case 'roundtableCancel':
        this.handleRoundtable(m);
        return;
      case 'artifacts':
        this.handleArtifacts(m);
        return;
      case 'previews':
        this.handlePreviews(m);
        return;
      case 'devServers':
        this.handleDevServers(m);
        return;
      case 'candidates':
        this.handleCandidates(m);
        return;
      case 'takeover':
        this.handleTakeover(m);
        return;
      case 'restore':
        this.handleRestore(m);
        return;
      case 'restoreShown':
        this.handleRestoreShown(m);
        return;
      case 'documentLinks':
        this.handleDocumentLinks(m);
        return;
      case 'gitChange':
        this.handleGitChange(m);
        return;
      case 'reviewDiff':
        this.handleReviewDiff(m);
        return;
      case 'watch':
        this.setWatch(m.target, m.sessionDetail === true);
        return;
      case 'previewPreset':
      case 'openSettingSource':
      case 'launchOptions':
      case 'localEndpoints':
      case 'localServer':
      case 'manageModels':
      case 'pickFolder':
      case 'antigravityModels':
      case 'launch':
        this.handleLaunch(m);
        return;
      case 'openDiff':
      case 'reviewAck':
      case 'resume':
      case 'resumeDismiss':
      case 'reloadWindow':
        this.handleHost(m);
        return;
      case 'antigravityControl':
        this.handleAntigravityControl(m);
        return;
      case 'antigravityCapabilities':
        this.handleAntigravityCapabilities(m);
        return;
      case 'antigravityTurns':
        this.handleAntigravityTurns(m);
        return;
      case 'antigravityChildHistory':
        this.handleAntigravityChildHistory(m);
        return;
      case 'copyRef':
        this.handleCopyRef(m);
        return;
      case 'pickAttachments':
        this.handlePickAttachments(m);
        return;
      case 'checkAttachmentFiles':
        this.handleCheckAttachmentFiles(m);
        return;
      case 'runCommand':
        this.handleRunCommand(m);
        return;
      case 'lifecycle':
      case 'history':
      case 'openSession':
      case 'historyOpen':
      case 'historySearch':
      case 'handoffLedger':
      case 'handoffOpen':
      case 'workUnits':
      case 'workCalendar':
      case 'todos':
      case 'todoSave':
      case 'todoDone':
      case 'todoDelete':
      case 'templates':
      case 'templateSave':
      case 'templateDelete':
      case 'groups':
      case 'groupSave':
      case 'groupDelete':
      case 'historyLineage':
      case 'lineageEntries':
      case 'lineageDetail':
      case 'references':
      case 'referenceSave':
      case 'referenceRevoke':
      case 'referenceDelete':
      case 'referenceCite':
      case 'referenceFromHandoff':
        this.handleSessions(m);
        return;
      case 'runOp':
      case 'runParallel':
      case 'runStart':
      case 'issueList':
      case 'forgeListing':
      case 'forgeIssueBody':
      case 'issueStart':
      case 'runTaskOp':
      case 'runTaskOpenFailure':
        this.handleRuns(m);
        return;
      case 'setPref':
      case 'saveFilter':
      case 'deleteFilter':
        this.handleSettings(m);
        return;
      case 'providerHealth': {
        const { seq, sourceId, refresh } = m;
        if (
          typeof seq !== 'number' ||
          !Number.isSafeInteger(seq) ||
          !isSessionProvider(sourceId) ||
          typeof refresh !== 'boolean'
        )
          return;
        const panel = this.panel;
        const generation = this.healthGeneration;
        void this.health.providerHealth(sourceId, refresh).then((providerHealth) => {
          if (this.panel === panel && generation === this.healthGeneration) {
            this.postReply(seq, { ok: true, providerHealth });
          }
        });
        return;
      }
      case 'usageHistory':
        this.handleUsageHistory(m);
        return;
      case 'tokenHistory':
        this.handleTokenHistory(m);
        return;
      case 'spanExport':
      case 'setSpanExport':
        this.handleSpanExport(m);
        break;
      case 'usageForecast':
        this.handleUsageForecast(m);
        return;
      case 'configSyncPreview':
      case 'configSyncApply':
        this.handleConfigSync(m);
        return;
      default:
        return;
    }
  }

  /**
   * ライブtailの対象を差し替える（Issue #2137の3）。自ウィンドウのセッションは状態の変化で
   * 送り、他ウィンドウのセッションは選択中の間だけ`recentTurns`を間隔を空けて取り直す。
   */
  private setWatch(raw: unknown, sessionDetail: boolean): void {
    const target =
      typeof raw === 'object' && raw !== null
        ? parseTarget(raw as Record<string, unknown>)
        : undefined;
    this.host?.gitScreen?.controller.cancel();
    this.watched = target;
    this.watchingSessionDetail = sessionDetail;
    this.requestWatchedPurpose();
    this.restartLive();
    this.markWatchedRead();
  }

  private requestWatchedPurpose(): void {
    const target = this.watched;
    if (
      this.panel?.visible !== true ||
      !this.watchingSessionDetail ||
      target === undefined ||
      !this.latestSnapshot?.sessions.some(
        (session) =>
          session.windowId === target.windowId &&
          session.provider === target.provider &&
          session.threadId === target.threadId,
      )
    ) {
      return;
    }
    // 応答は受領確認だけ。結果は宛先のセッション一覧を通るため、選択が変わっても混ざらない。
    void this.control(target, { kind: 'sessionPurpose' }).catch((e: unknown) => {
      this.log.warn(`Mission Control: 目的の要約を依頼できませんでした: ${String(e)}`);
    });
  }

  private restartLive(): void {
    this.stopLive();
    const target = this.watched;
    if (target === undefined || this.panel?.visible !== true) {
      return;
    }
    this.pushLive();
    if (target.windowId !== this.windowId) {
      this.liveTimer = setInterval(() => this.pushLive(), LIVE_POLL_MS);
    }
  }

  private stopLive(): void {
    if (this.liveTimer !== undefined) {
      clearInterval(this.liveTimer);
      this.liveTimer = undefined;
    }
  }

  /** 直近のやり取りを1回取り、webviewへ送る。前の取り寄せが返るまでは重ねない。 */
  private pushLive(): void {
    const target = this.watched;
    if (target === undefined || this.liveInFlight || this.panel?.visible !== true) {
      return;
    }
    this.liveInFlight = true;
    void this.control(target, { kind: 'recentTurns', limit: LIVE_TURNS })
      .then((result) => {
        // 取り寄せの間に選択が変わっていたら捨てる（前の会話のやり取りを出さない）
        if (this.watched !== target) {
          return;
        }
        void this.panel?.webview.postMessage({
          type: 'liveTurns',
          target,
          ok: result.ok,
          error: result.error,
          turns: result.turns,
          turnStart: result.turnStart,
          turnTotal: result.turnTotal,
        });
      })
      .catch((e: unknown) => {
        this.log.warn(`Mission Control: やり取りを取り寄せられませんでした: ${String(e)}`);
      })
      .finally(() => {
        this.liveInFlight = false;
      });
  }

  /** 新規セッションの起動にかかわる要求（Issue #2137の1）。応答は`reply`で返す。 */
  private handleLaunch(message: Record<string, unknown>): void {
    const seq = message.seq;
    if (typeof seq !== 'number') {
      return;
    }
    const launcher = this.launcher;
    if (launcher === undefined) {
      this.postReply(seq, { ok: false, error: '新規起動はこの画面では使えません' });
      return;
    }
    const run = async (): Promise<Record<string, unknown>> => {
      if (message.type === 'launchOptions') {
        // 候補（model一覧はCLIへ問い合わせる）が取れなくても、起動先の候補は返す
        const choices = await launcher.choices?.().catch((e: unknown) => {
          this.log.warn(`Mission Control: 起動オプションの候補を読めませんでした: ${String(e)}`);
          return undefined;
        });
        return { ok: true, repos: await launcher.options(), choices };
      }
      if (message.type === 'localEndpoints') {
        return { ok: true, localEndpoints: (await launcher.localEndpoints?.()) ?? [] };
      }
      if (message.type === 'localServer') {
        const request = parseLocalServerRequest(message);
        if (request === undefined) {
          return { ok: false, error: '推論サーバーの操作の指定が正しくありません' };
        }
        if (launcher.localServer === undefined) {
          return { ok: false, error: '推論サーバーはこの画面では操作できません' };
        }
        const { result, server } = await launcher.localServer(request);
        return result.ok
          ? { ok: true, message: result.message, server }
          : { ok: false, error: result.message, server };
      }
      if (message.type === 'manageModels') {
        const { endpointId } = message;
        if (typeof endpointId !== 'string' || launcher.manageModels === undefined) {
          return { ok: false, error: 'モデルの管理はこの画面では開けません' };
        }
        launcher.manageModels(endpointId);
        return { ok: true };
      }
      if (message.type === 'pickFolder') {
        const repo = await launcher.pickFolder();
        return { ok: true, repo };
      }
      if (message.type === 'openSettingSource') {
        const parsed = parseSettingSourceRequest(message);
        if (parsed === undefined) return { ok: false, error: '採用元の指定が正しくありません' };
        if (launcher.openSettingSource === undefined) {
          return { ok: false, error: '採用元はこの画面では開けません' };
        }
        const error = await launcher.openSettingSource(parsed.provider, parsed.key, parsed.origin);
        return error === undefined ? { ok: true } : { ok: false, error };
      }
      if (message.type === 'antigravityModels') {
        const { cwd } = message;
        if (typeof cwd !== 'string') return { ok: false, error: '作業ディレクトリが不正です' };
        const answer = await launcher.antigravityModels?.(cwd);
        if (answer === undefined) return { ok: false, error: ANTIGRAVITY_UNAVAILABLE };
        return 'error' in answer
          ? { ok: false, error: answer.error }
          : { ok: true, antigravityModels: answer.models, message: answer.notice };
      }
      const request = parseLaunchRequest(message);
      if (typeof request === 'string') {
        return { ok: false, error: request };
      }
      // 起動時の最初の指示は引用を照合しない（会話がまだ無い）ので、引用入りは断る（Issue #2416）
      if (hasCitationMarker(request.prompt)) {
        return { ok: false, error: CITATION_ELSEWHERE_ERROR };
      }
      if (request.provider === 'antigravity') {
        if (message.type !== 'launch') {
          return { ok: false, error: 'Antigravityではプリセットを使えません' };
        }
        const launched = await launcher.launchAntigravity?.(request);
        if (launched === undefined) return { ok: false, error: ANTIGRAVITY_UNAVAILABLE };
        if (!launched.ok) return { ok: false, error: launched.error };
        this.log.info(`Mission Control: antigravityの会話を起動した（${launched.cwd}）`);
        this.refresh();
        return { ok: true, cwd: launched.cwd, threadId: launched.threadId };
      }
      if (message.type === 'previewPreset') {
        const preview = await launcher.previewPreset?.(request);
        if (!preview) return { ok: false, error: 'プレビューを取得できません' };
        return 'error' in preview ? { ok: false, error: preview.error } : { ok: true, preview };
      }
      const result = await launcher.launch(request);
      if (!result.ok) {
        return { ok: false, error: result.error };
      }
      this.log.info(`Mission Control: ${request.provider}の会話を起動した（${result.cwd}）`);
      this.refresh();
      // 起動した会話を画面で選べるよう、会話のIDも返す（Issue #2518）
      return { ok: true, cwd: result.cwd, threadId: result.threadId };
    };
    void run()
      .then((reply) => this.postReply(seq, reply))
      .catch((e: unknown) => {
        this.log.warn(`Mission Control: 起動にかかわる操作に失敗しました: ${String(e)}`);
        this.postReply(seq, { ok: false, error: '操作に失敗しました' });
      });
  }

  /**
   * 会話の系列をたどる。Antigravityの会話では、拡張機能の外で作られた分岐も出すため、一覧にある
   * 会話の分岐元をCLIの記録から補う（Issue #2721）。CLIをまたぐ関係は無いので、ほかでは読まない。
   */
  private async collectLineageOf(ref: string, port: McSessionPort): Promise<McLineage | undefined> {
    const relations = port.relations ?? (async () => ({ parents: [], children: [] }));
    const items = this.historyItems;
    const selected = antigravityIdOf(ref);
    if (selected === undefined || port.antigravityForks === undefined) {
      return collectLineage(ref, { relations, items });
    }
    // 選んだ会話が一覧に無いこともある（「未解決」の会話から開いたとき）
    const { parentOf, unread } = await port.antigravityForks([
      selected,
      ...items.flatMap((item) => (item.provider === 'antigravity' ? [item.threadId] : [])),
    ]);
    const refOf = (threadId: string) => groupRefOf({ provider: 'antigravity', threadId });
    const lineage = await collectLineage(ref, {
      relations,
      items,
      forkParents: new Map([...parentOf].map(([child, parent]) => [refOf(child), refOf(parent)])),
    });
    return lineage && { ...lineage, forksUnread: unread };
  }

  /** 期日付きのTodoの一覧・追加・編集・完了・削除（Issue #2180）。 */
  private async handleTodos(
    store: TodoStore | undefined,
    message: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (store === undefined) {
      return { ok: false, error: 'Todoはこの画面では使えません' };
    }
    let change: TodoChange;
    if (message.type === 'todos') {
      return { ok: true, todos: store.list() };
    } else if (message.type === 'todoSave') {
      const input = parseTodoInput(message.todo);
      if (typeof input === 'string') {
        return { ok: false, error: input };
      }
      change = await store.save(input);
    } else if (message.type === 'todoDone') {
      change = await store.setDone(message.id, message.done);
    } else {
      change = await store.remove(message.id);
    }
    return change.ok ? { ok: true, todos: change.todos } : { ok: false, error: change.error };
  }

  /** 定型文の一覧・追加・編集・削除（Issue #2415）。 */
  private async handleTemplates(
    store: TemplateStore | undefined,
    message: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (store === undefined) {
      return { ok: false, error: '定型文はこの画面では使えません' };
    }
    // 画面に出ている会話のrepoKeyだけを受ける（webviewの値で任意のrepoの定型文へ届かせない）
    const repoKey = this.knownRepoKey(message.repoKey);
    const listing = (): Record<string, unknown> => ({
      templates: store.list(repoKey),
      templateRepo: templateRepoKey(repoKey) ?? null,
    });
    if (message.type === 'templates') {
      return { ok: true, ...listing() };
    }
    let change: TemplateChange;
    if (message.type === 'templateSave') {
      const input = parseTemplateInput(message.template);
      if (typeof input === 'string') {
        return { ok: false, error: input };
      }
      change = await store.save(input, repoKey);
    } else {
      change = await store.remove(message.id, message.scope, message.revision, repoKey);
    }
    if (change.ok) return { ok: true, ...listing() };
    if ('conflict' in change) {
      return {
        ok: false,
        error:
          change.conflict === null
            ? '定型文は別の画面で削除されました'
            : '定型文は別の画面で保存し直されました',
        templateConflict: change.conflict,
        ...listing(),
      };
    }
    return { ok: false, error: change.error };
  }

  /**
   * 会話グループの一覧・作成と編集・削除（Issue #2398）。どのCLIにも送らず、履歴や会話には
   * 触れない。所属と閲覧可否の照合はwebviewが履歴の一覧と突き合わせて行う。
   */
  private async handleGroups(
    store: SessionGroupStore | undefined,
    message: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (store === undefined) {
      return { ok: false, error: '会話のグループはこの画面では使えません' };
    }
    if (store.isNewer()) {
      // 一覧が空に見えると、グループが消えたと誤解させる
      return {
        ok: false,
        error: '新しい版の拡張で保存されたグループのため、この版では表示できません',
      };
    }
    if (message.type === 'groups') {
      return { ok: true, groups: store.list() };
    }
    let change: GroupChange;
    if (message.type === 'groupSave') {
      const input = parseGroupInput(message.group);
      if (typeof input === 'string') {
        return { ok: false, error: input };
      }
      const known = this.historyRefs;
      change = await store.save(input, (ref) => known.has(ref));
    } else {
      change = await store.remove(message.id, message.revision);
    }
    if (change.ok) return { ok: true, groups: store.list(), savedGroup: change.saved };
    if ('conflict' in change) {
      return {
        ok: false,
        error:
          change.conflict === null
            ? 'グループは別の画面で削除されました'
            : 'グループは別の画面で変更されました。最新の内容を読み直しました',
        groupConflict: change.conflict,
        groups: store.list(),
      };
    }
    return { ok: false, error: change.error };
  }

  /** 最新のsnapshotにある会話のrepoKeyなら、その値。無ければ`undefined`（個人用だけになる）。 */
  private knownRepoKey(value: unknown): string | undefined {
    if (typeof value !== 'string') return undefined;
    const snapshot = this.latestSnapshot;
    const sessions = [...(snapshot?.sessions ?? []), ...(snapshot?.antigravitySessions ?? [])];
    return sessions.some((s) => s.repoKey === value) ? value : undefined;
  }

  /**
   * 会話の宛先（webviewの値）を、最新のsnapshotにある会話と照合して参照資料の照合先にする。
   * repoKeyはホストが会話の作業ディレクトリから求めた値を使う（webviewの値は使わない）。
   */
  private referenceTarget(message: Record<string, unknown>): ReferenceTarget | undefined {
    if (message.provider === 'antigravity') {
      return this.antigravityReferenceTarget(message.threadId, message.cwd);
    }
    const target = parseTarget(message);
    if (target === undefined) return undefined;
    const session = this.latestSnapshot?.sessions.find(
      (s) =>
        s.windowId === target.windowId &&
        s.provider === target.provider &&
        s.threadId === target.threadId,
    );
    if (session === undefined) return undefined;
    return {
      provider: session.provider,
      threadId: session.threadId,
      repoKey: templateRepoKey(session.repoKey),
    };
  }

  /** Antigravityのタブの会話を参照資料の照合先にする（Issue #2716）。無ければ`undefined`。 */
  private antigravityReferenceTarget(threadId: unknown, cwd: unknown): ReferenceTarget | undefined {
    const session = this.latestSnapshot?.antigravitySessions?.find(
      (s) => s.tab !== undefined && s.threadId === threadId && s.cwdFull === cwd,
    );
    if (session === undefined) return undefined;
    return {
      provider: session.provider,
      threadId: session.threadId,
      repoKey: templateRepoKey(session.repoKey),
    };
  }

  /** 参照資料の一覧・追加・編集・取消・削除・挿入・台帳からの下書き（Issue #2416）。 */
  private async handleReferences(
    port: McSessionPort,
    message: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const store = port.references;
    if (store === undefined) {
      return { ok: false, error: '参照資料はこの画面では使えません' };
    }
    if (message.type === 'referenceFromHandoff') {
      const { name } = message;
      if (typeof name !== 'string' || name === '' || port.handoffReference === undefined) {
        return { ok: false, error: '取り込むhandoffが正しくありません' };
      }
      const draft = await port.handoffReference(name);
      return typeof draft === 'string'
        ? { ok: false, error: draft }
        : { ok: true, referenceDraft: draft };
    }
    // 会話を指定した要求（ブラウザー版はこれだけ）は、その会話で今使える資料だけを返す
    const scoped = message.type === 'referenceCite' || isRecord(message.usableBy);
    const target = scoped
      ? this.referenceTarget(isRecord(message.usableBy) ? message.usableBy : message)
      : undefined;
    if (scoped && target === undefined) {
      return { ok: false, error: '参照資料を使う会話が見つかりません' };
    }
    const listing = (): McSharedReference[] =>
      target === undefined ? store.list() : store.usable(target);
    if (message.type === 'referenceCite' && target !== undefined) {
      const ref = typeof message.id === 'string' ? store.get(message.id) : undefined;
      if (ref === undefined || typeof message.revision !== 'number') {
        return { ok: false, error: '参照資料は削除されました', references: store.usable(target) };
      }
      const shared = shareReference(ref, message.revision, target, store.now());
      if (!shared.ok) {
        return {
          ok: false,
          error:
            shared.reason === 'stale'
              ? '参照資料は別の画面で保存し直されました。一覧を読み直しました'
              : 'この会話では使えない参照資料です（共有の取消・期限切れ・共有先の外）',
          references: store.usable(target),
        };
      }
      return { ok: true, citation: shared.citation };
    }
    if (message.type === 'references') {
      return { ok: true, references: listing() };
    }
    let change: ReferenceChange;
    if (message.type === 'referenceSave') {
      const input = parseReferenceInput(message.reference, store.now());
      if (typeof input === 'string') return { ok: false, error: input };
      change = await store.save(input);
    } else if (message.type === 'referenceRevoke') {
      change = await store.revoke(message.id, message.revision);
    } else if (message.type === 'referenceDelete') {
      change = await store.remove(message.id, message.revision);
    } else {
      return { ok: false, error: '参照資料の操作が正しくありません' };
    }
    if (change.ok) return { ok: true, references: listing() };
    if ('conflict' in change) {
      return {
        ok: false,
        error:
          change.conflict === null
            ? '参照資料は別の画面で削除されました'
            : '参照資料は別の画面で保存し直されました',
        // 会話を指定した要求には、その会話で使えない資料の中身を返さない
        referenceConflict: target === undefined ? change.conflict : undefined,
        references: listing(),
      };
    }
    return { ok: false, error: change.error };
  }

  /**
   * 送信直前の引用の照合（Issue #2416）。本文に引用の境界行が無ければそのまま。
   * 使えない引用・崩れた境界があれば送らない理由と、外した下書きを返す。
   */
  private checkCitations(
    refTarget: ReferenceTarget | undefined,
    text: string,
  ):
    | { ok: true; text: string; record?: () => void }
    | { ok: false; result: SessionControlResult & McCitationResult } {
    if (!hasCitationMarker(text)) return { ok: true, text };
    const store = this.sessionPort?.references;
    if (store === undefined || refTarget === undefined) {
      return {
        ok: false,
        result: { ok: false, error: CITATION_UNCHECKED_ERROR },
      };
    }
    const checked = applyCitations(text, (id) => store.get(id), refTarget, store.now());
    switch (checked.kind) {
      case 'none':
        return { ok: true, text };
      case 'broken':
        return {
          ok: false,
          result: {
            ok: false,
            error: `送信を止めました: ${checked.error}。引用を消すか挿入し直してください`,
          },
        };
      case 'stripped':
        return {
          ok: false,
          result: {
            ok: false,
            error: describeRemoved(checked.removed),
            citationDraft: checked.draft,
            citationsRemoved: checked.removed,
          },
        };
      case 'ok':
        return {
          ok: true,
          text: checked.text,
          record: () => {
            void store.recordUse(checked.used, refTarget).then((r) => {
              if (!r.ok) this.log.warn('Mission Control: 参照資料の利用を記録できませんでした');
            });
          },
        };
    }
  }

  /** 閉じる・archive・delete・履歴の要求（Issue #2149）。応答は`reply`で返す。 */
  private handleSessions(message: Record<string, unknown>): void {
    const epoch = this.historyEpoch;
    const expired = () =>
      (message.type === 'history' ||
        message.type === 'openSession' ||
        message.type === 'historySearch' ||
        message.type === 'historyLineage' ||
        message.type === 'lineageEntries' ||
        message.type === 'lineageDetail') &&
      this.historyEpoch !== epoch;
    const seq = message.seq;
    if (typeof seq !== 'number') {
      return;
    }
    const port = this.sessionPort;
    if (port === undefined) {
      this.postReply(seq, { ok: false, error: 'この操作はこの画面では使えません' });
      return;
    }
    const run = async (): Promise<Record<string, unknown>> => {
      if (message.type === 'history') {
        const history = await port.history();
        this.historyRefs = new Set(history.map(groupRefOf));
        this.historyItems = history;
        this.historyGeneration += 1;
        return { ok: true, history, historyOmitted: port.historyOmitted?.() };
      }
      if (message.type === 'historyLineage') {
        const raw: unknown = message.ref;
        const ref = typeof raw === 'string' ? raw : '';
        const key = `${this.historyGeneration}\n${ref}`;
        let run = this.lineageRuns.get(key);
        if (run === undefined) {
          run = this.collectLineageOf(ref, port).finally(() => this.lineageRuns.delete(key));
          this.lineageRuns.set(key, run);
        }
        const lineage = await run;
        return lineage === undefined
          ? { ok: false, error: '会話を指定できませんでした' }
          : { ok: true, lineage };
      }
      if (message.type === 'lineageEntries' || message.type === 'lineageDetail') {
        const { relations, lineageSources } = port;
        if (relations === undefined || lineageSources === undefined) {
          return { ok: false, error: 'この操作はこの画面では使えません' };
        }
        const titles = new Map(
          this.historyItems.map((item) => [`${item.provider}:${item.threadId}`, item.title]),
        );
        const sources: LineageEntrySources = {
          ...lineageSources,
          relations: async (id) => {
            const { parents, children, partial } = await relations(id);
            return { parents: [...parents], children: [...children], partial: partial === true };
          },
          title: (ref) => titles.get(ref),
        };
        if (message.type === 'lineageDetail') {
          const { ref } = message;
          if (typeof ref !== 'string' || ref === '') {
            return { ok: false, error: '会話を指定できませんでした' };
          }
          const key = `${this.historyGeneration}\n${ref}`;
          let run = this.detailRuns.get(key);
          if (run === undefined) {
            run = readLineageDetail(ref, sources).finally(() => this.detailRuns.delete(key));
            this.detailRuns.set(key, run);
          }
          return { ok: true, lineageEntries: [await run] };
        }
        const refs: unknown = message.refs;
        return Array.isArray(refs) &&
          // 経路の両端には、たどる上限の外の会話が葉として付く
          refs.length <= MAX_LINEAGE_NODES + 2 &&
          refs.every((ref): ref is string => typeof ref === 'string')
          ? { ok: true, lineageEntries: await readLineageEntries(refs, sources) }
          : { ok: false, error: '会話を指定できませんでした' };
      }
      if (message.type === 'workUnits') {
        const { days } = message;
        if (
          typeof days !== 'number' ||
          !Number.isInteger(days) ||
          days < 0 ||
          days > MAX_WORK_UNIT_DAYS
        ) {
          return { ok: false, error: '集計する期間が正しくありません' };
        }
        if (port.workUnits === undefined) {
          return { ok: false, error: '作業単位の集計はこの画面では使えません' };
        }
        return {
          ok: true,
          workUnits: await port.workUnits(days),
          // 完了1件あたりの集計が失敗しても、作業単位の一覧は返す
          unitCost: await port.unitCost?.(days).catch(() => undefined),
        };
      }
      if (
        message.type === 'todos' ||
        message.type === 'todoSave' ||
        message.type === 'todoDone' ||
        message.type === 'todoDelete'
      ) {
        return this.handleTodos(port.todos, message);
      }
      if (
        message.type === 'templates' ||
        message.type === 'templateSave' ||
        message.type === 'templateDelete'
      ) {
        return this.handleTemplates(port.templates, message);
      }
      if (
        message.type === 'groups' ||
        message.type === 'groupSave' ||
        message.type === 'groupDelete'
      ) {
        return this.handleGroups(port.groups, message);
      }
      if (typeof message.type === 'string' && message.type.startsWith('reference')) {
        return this.handleReferences(port, message);
      }
      if (message.type === 'workCalendar') {
        const { year, month } = message;
        if (!validCalendarMonth(year, month)) {
          return { ok: false, error: 'カレンダーの年月が正しくありません' };
        }
        if (port.workCalendar === undefined) {
          return { ok: false, error: '作業履歴カレンダーはこの画面では使えません' };
        }
        return { ok: true, calendar: await port.workCalendar(year as number, month as number) };
      }
      if (message.type === 'openSession') {
        const { windowId, sessionId, generation, mode } = message;
        if (
          !port.openSession ||
          typeof windowId !== 'string' ||
          typeof sessionId !== 'string' ||
          typeof generation !== 'number' ||
          !Number.isSafeInteger(generation) ||
          (mode !== 'terminal' && mode !== 'history' && mode !== 'resume')
        ) {
          return { ok: false, error: '会話の指定が正しくありません' };
        }
        return { ok: true, opened: await port.openSession(windowId, sessionId, generation, mode) };
      }
      if (message.type === 'historySearch') {
        const { query, cursor, generation } = message;
        if (
          !port.historySearch ||
          typeof query !== 'string' ||
          query.trim() === '' ||
          query.length > HISTORY_SEARCH_QUERY_MAX ||
          (cursor !== undefined && (typeof cursor !== 'number' || !Number.isSafeInteger(cursor))) ||
          typeof generation !== 'number' ||
          !Number.isSafeInteger(generation)
        ) {
          return { ok: false, error: '検索の指定が正しくありません' };
        }
        return { ok: true, historySearch: await port.historySearch(query, cursor, generation) };
      }
      if (message.type === 'historyOpen') {
        const { provider, threadId } = message;
        if ((provider !== 'codex' && provider !== 'claude') || typeof threadId !== 'string') {
          return { ok: false, error: '開くセッションが正しくありません' };
        }
        const error = await port.historyOpen(provider, threadId);
        return error === undefined ? { ok: true } : { ok: false, error };
      }
      if (message.type === 'handoffLedger') {
        const query = parseHandoffQuery(message.query);
        if (query === undefined || port.handoffLedger === undefined) {
          return { ok: false, error: 'handoff台帳の条件が正しくありません' };
        }
        return { ok: true, handoffs: await port.handoffLedger(query) };
      }
      if (message.type === 'handoffOpen') {
        const { name } = message;
        if (typeof name !== 'string' || name === '' || port.handoffOpen === undefined) {
          return { ok: false, error: '開くhandoffが正しくありません' };
        }
        const error = await port.handoffOpen(name);
        return error === undefined ? { ok: true } : { ok: false, error };
      }
      const request = parseLifecycleRequest(message);
      if (typeof request === 'string') {
        return { ok: false, error: request };
      }
      const result = await port.lifecycle(request.op, request.targets);
      if (result.cancelled) {
        return { ok: false, error: '取りやめました' };
      }
      return { ok: true, outcomes: result.outcomes };
    };
    void run()
      .then((reply) => {
        if (expired()) return;
        this.postReply(seq, reply);
        this.refresh();
      })
      .catch((e: unknown) => {
        if (expired()) return;
        this.log.warn(
          `Mission Control: 操作に失敗しました（${String(message.type)}）: ${String(e)}`,
        );
        this.postReply(seq, { ok: false, error: '操作に失敗しました' });
      });
  }

  /**
   * 設定の同期の比較・反映（Issue #2414）。webviewから届いた値は信頼せず、CLI名・版・選択idの形を
   * ここで確かめる。宛先の版と選択idが差分に合うかは`syncConfig`が確かめ、確認ダイアログはポートが出す。
   */
  private handleConfigSync(message: Record<string, unknown>): void {
    const seq = message.seq;
    if (typeof seq !== 'number' || !Number.isSafeInteger(seq)) return;
    const port = this.configSync;
    const { from, to } = message;
    if (port === undefined || !isConfigCli(from) || !isConfigCli(to) || from === to) {
      this.postReply(seq, { ok: false, error: 'この操作はこの画面では使えません' });
      return;
    }
    const fail = (e: unknown): void => {
      this.log.warn(`Mission Control: 設定の同期に失敗しました: ${String(e)}`);
      this.postReply(seq, { ok: false, error: '設定の同期に失敗しました' });
    };
    if (message.type === 'configSyncPreview') {
      void port
        .preview(from, to)
        .then((r) =>
          this.postReply(
            seq,
            r.ok ? { ok: true, configSyncPreview: r.preview } : { ok: false, error: r.error },
          ),
        )
        .catch(fail);
      return;
    }
    const { destVersion, selectedIds } = message;
    if (
      typeof destVersion !== 'string' ||
      destVersion.length > 200 ||
      !Array.isArray(selectedIds) ||
      selectedIds.length > 2000 ||
      !selectedIds.every((id): id is string => typeof id === 'string' && id.length <= 200)
    ) {
      this.postReply(seq, { ok: false, error: '選択の形が正しくありません' });
      return;
    }
    void port
      .apply({ from, to, destVersion, selectedIds })
      .then((r) =>
        this.postReply(
          seq,
          r.ok
            ? { ok: true, configSyncApplied: r.applied }
            : { ok: false, error: r.error, stale: r.stale === true },
        ),
      )
      .catch(fail);
  }

  /** 議論の開始・取消（Issue #2418）。開始は同意の後に応答し、記録は`roundtableUpdate`で流す。 */
  private handleRoundtable(message: Record<string, unknown>): void {
    const seq = message.seq;
    if (typeof seq !== 'number') {
      return;
    }
    if (message.type === 'roundtableCancel') {
      const cancelled =
        typeof message.discussionId === 'string' && this.roundtable.cancel(message.discussionId);
      this.postReply(
        seq,
        cancelled ? { ok: true } : { ok: false, error: '止める議論がありません' },
      );
      return;
    }
    void this.roundtable
      .start(message.request)
      .then((result) => this.postReply(seq, result))
      .catch((e: unknown) => {
        this.log.warn(`Mission Control: 議論を始められませんでした: ${String(e)}`);
        this.postReply(seq, { ok: false, error: '議論を始められませんでした' });
      });
  }

  /** 期間別のトークン・費用の要求（Issue #2432）。応答は`reply`の`tokenHistory`で返す。 */
  private handleTokenHistory(message: Record<string, unknown>): void {
    const seq = message.seq;
    if (typeof seq !== 'number') {
      return;
    }
    const load = this.tokenHistory;
    if (load === undefined) {
      this.postReply(seq, { ok: false, error: 'この操作はこの画面では使えません' });
      return;
    }
    const { from, to, timeZone, modelId } = message;
    if (
      typeof from !== 'string' ||
      typeof to !== 'string' ||
      typeof timeZone !== 'string' ||
      (modelId !== undefined && (typeof modelId !== 'string' || modelId.length > 200)) ||
      !isValidDay(from) ||
      !isValidDay(to) ||
      !isValidTimeZone(timeZone)
    ) {
      this.postReply(seq, { ok: false, error: '開始日・終了日・タイムゾーンを確認してください' });
      return;
    }
    if (from > to || daysBetween(from, to).length > MAX_RANGE_DAYS) {
      this.postReply(seq, {
        ok: false,
        error: `期間は開始日から終了日まで、${String(MAX_RANGE_DAYS)}日以内で指定してください`,
      });
      return;
    }
    void load({ from, to, timeZone, modelId: typeof modelId === 'string' ? modelId : undefined })
      .then((tokenHistory) => this.postReply(seq, { ok: true, tokenHistory }))
      .catch((e: unknown) => {
        this.log.warn(`Mission Control: 期間別の利用量を読めませんでした: ${String(e)}`);
        this.postReply(seq, { ok: false, error: '利用量の履歴を読めませんでした' });
      });
  }

  /** 処理記録の出力の状態の要求と変更（Issue #2433）。応答は`reply`の`spanExport`で返す。 */
  private handleSpanExport(message: Record<string, unknown>): void {
    const seq = message.seq;
    if (typeof seq !== 'number') {
      return;
    }
    const port = this.spanExport;
    if (port === undefined) {
      this.postReply(seq, { ok: false, error: 'この操作はこの画面では使えません' });
      return;
    }
    if (message.type === 'spanExport') {
      this.postReply(seq, { ok: true, spanExport: port.status() });
      return;
    }
    const change = parseSpanExportChange(message);
    if (typeof change === 'string') {
      this.postReply(seq, { ok: false, error: change });
      return;
    }
    void port
      .set(change)
      .then((error) =>
        this.postReply(seq, {
          ok: error === undefined,
          ...(error !== undefined ? { error } : {}),
          spanExport: port.status(),
        }),
      )
      .catch((e: unknown) => {
        this.log.warn(`Mission Control: 処理記録の出力を変えられませんでした: ${String(e)}`);
        this.postReply(seq, { ok: false, error: '設定を変えられませんでした' });
      });
  }

  /** 会話の終了時の予測の要求（Issue #2440）。応答は`reply`の`usageForecast`で返す。 */
  private handleUsageForecast(message: Record<string, unknown>): void {
    const seq = message.seq;
    if (typeof seq !== 'number') {
      return;
    }
    const load = this.usageForecast;
    if (load === undefined) {
      this.postReply(seq, { ok: false, error: 'この操作はこの画面では使えません' });
      return;
    }
    void load()
      .then((usageForecast) => this.postReply(seq, { ok: true, usageForecast }))
      .catch((e: unknown) => {
        this.log.warn(`Mission Control: 終了時の予測を読めませんでした: ${String(e)}`);
        this.postReply(seq, { ok: false, error: '終了時の予測を読めませんでした' });
      });
  }

  /** 利用枠の推移の要求（Issue #2176）。応答は`reply`の`usageHistory`で返す。 */
  private handleUsageHistory(message: Record<string, unknown>): void {
    const seq = message.seq;
    if (typeof seq !== 'number') {
      return;
    }
    const load = this.usageHistory;
    if (load === undefined) {
      this.postReply(seq, { ok: false, error: 'この操作はこの画面では使えません' });
      return;
    }
    void load()
      .then((usageHistory) => this.postReply(seq, { ok: true, usageHistory }))
      .catch((e: unknown) => {
        this.log.warn(`Mission Control: 利用枠の推移を読めませんでした: ${String(e)}`);
        this.postReply(seq, { ok: false, error: '作業履歴を読めませんでした' });
      });
  }

  /**
   * runの操作とroadmap・Issueからの起動（Issue #2150）。応答は`reply`で返す。webviewから届いた
   * 値は形を確かめ、フォルダは開いているワークスペースフォルダとの一致だけを受ける。
   */
  private handleRuns(message: Record<string, unknown>): void {
    const seq = message.seq;
    if (typeof seq !== 'number') {
      return;
    }
    const port = this.runsPort?.();
    if (port === undefined) {
      this.postReply(seq, { ok: false, error: 'オーケストレータモードはこの画面では使えません' });
      return;
    }
    const folders = (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath);
    const done = (error: string | undefined): Record<string, unknown> =>
      error === undefined ? { ok: true } : { ok: false, error };
    const run = async (): Promise<Record<string, unknown>> => {
      switch (message.type) {
        case 'runOp': {
          const request = parseRunOp(message);
          return typeof request === 'string'
            ? { ok: false, error: request }
            : done(await port.runOp(request.op, request.runId));
        }
        case 'runParallel': {
          const request = parseRunParallel(message, MAX_TASK_RUN_PARALLEL);
          return typeof request === 'string'
            ? { ok: false, error: request }
            : done(await port.setMaxParallel(request.runId, request.maxParallel));
        }
        case 'runStart':
          return done(await port.start());
        case 'runTaskOp': {
          const request = parseRunTaskOp(message);
          if (typeof request === 'string') {
            return { ok: false, error: request };
          }
          if (port.taskOp === undefined) {
            return { ok: false, error: 'タスクの操作はこの画面では使えません' };
          }
          return done(await port.taskOp(request.op, request.runId, request.taskId));
        }
        case 'runTaskOpenFailure': {
          const request = parseRunTaskOpenFailure(message);
          if (typeof request === 'string') {
            return { ok: false, error: request };
          }
          if (port.openFailure === undefined) {
            return { ok: false, error: '失敗した会話を開く操作はこの画面では使えません' };
          }
          return done(
            await port.openFailure(request.runId, request.taskId, request.stage, request.attempt),
          );
        }
        case 'issueList': {
          const folder = pickRunFolder(message.folder, folders);
          if (folder === undefined) {
            return { ok: false, error: '開いているワークスペースフォルダを選んでください' };
          }
          const listing = await port.listIssues(folder);
          return typeof listing === 'string'
            ? { ok: false, error: listing }
            : { ok: true, issues: listing };
        }
        case 'forgeListing': {
          const folder = pickRunFolder(message.folder, folders);
          if (folder === undefined) {
            return { ok: false, error: '開いているワークスペースフォルダを選んでください' };
          }
          if (port.listForge === undefined) {
            return { ok: false, error: 'Issue・PR/MRの一覧はこの画面では使えません' };
          }
          const listing = await port.listForge(folder);
          return typeof listing === 'string'
            ? { ok: false, error: listing }
            : { ok: true, forge: listing };
        }
        case 'forgeIssueBody': {
          const folder = pickRunFolder(message.folder, folders);
          if (folder === undefined) {
            return { ok: false, error: '開いているワークスペースフォルダを選んでください' };
          }
          if (port.issueBody === undefined) {
            return { ok: false, error: 'Issueの本文はこの画面では使えません' };
          }
          const read = await port.issueBody(
            folder,
            typeof message.number === 'number' ? message.number : Number.NaN,
          );
          return typeof read === 'string'
            ? { ok: false, error: read }
            : { ok: true, issueBody: read.body };
        }
        default: {
          const request = parseIssueStart(message, folders);
          if (typeof request === 'string') {
            return { ok: false, error: request };
          }
          const result = await port.startFromIssues(request);
          return result.ok
            ? { ok: true, message: result.message }
            : { ok: false, error: result.message };
        }
      }
    };
    void run()
      .then((reply) => {
        this.postReply(seq, reply);
        this.refresh();
      })
      .catch((e: unknown) => {
        this.log.warn(
          `Mission Control: runの操作に失敗しました（${String(message.type)}）: ${String(e)}`,
        );
        this.postReply(seq, { ok: false, error: '操作に失敗しました' });
      });
  }

  /** 設定の今の値と保存した絞り込みをスナップショットへ載せる（Issue #2162）。 */
  private withSettings(snapshot: McSnapshot): McSnapshot {
    const port = this.settingsPort;
    if (port === undefined) {
      return snapshot;
    }
    return {
      ...snapshot,
      prefs: port.prefs(),
      savedFilters: port.savedFilters(),
      launchConfigKey: port.launchConfigKey?.(),
    };
  }

  /**
   * 設定の変更と絞り込みの保存・削除（Issue #2162）。設定は`parseSetPref`で許可リストと
   * 値の型・範囲を、絞り込みは`applySaveFilter`等で名前と中身を確かめてから書く。
   */
  private handleSettings(message: Record<string, unknown>): void {
    const seq = message.seq;
    if (typeof seq !== 'number') {
      return;
    }
    const port = this.settingsPort;
    if (port === undefined) {
      this.postReply(seq, { ok: false, error: 'この画面では使えません' });
      return;
    }
    const run = async (): Promise<string | undefined> => {
      if (message.type === 'setPref') {
        const change = parseSetPref(message);
        return typeof change === 'string' ? change : port.setPref(change);
      }
      const current = port.savedFilters();
      const next =
        message.type === 'saveFilter'
          ? applySaveFilter(current, message)
          : applyDeleteFilter(current, message);
      if (typeof next === 'string') {
        return next;
      }
      await port.writeSavedFilters(next);
      return undefined;
    };
    void run()
      .then((error) => {
        if (error !== undefined) {
          this.log.warn(
            `Mission Control: 設定の操作を拒みました（${String(message.type)}）: ${error}`,
          );
        }
        this.postReply(seq, error === undefined ? { ok: true } : { ok: false, error });
        this.refresh();
      })
      .catch((e: unknown) => {
        this.log.warn(
          `Mission Control: 設定の操作に失敗しました（${String(message.type)}）: ${String(e)}`,
        );
        this.postReply(seq, { ok: false, error: '操作に失敗しました' });
      });
  }

  private handleDocumentLinks(message: Record<string, unknown>): void {
    const { seq, conversationKey, expectedRevision } = message;
    if (
      typeof seq !== 'number' ||
      !Number.isSafeInteger(seq) ||
      typeof conversationKey !== 'string'
    )
      return;
    const panel = this.panel;
    const epoch = this.historyEpoch;
    const resolve = () => {
      const selected = this.conversations.gitSelection(conversationKey);
      if (
        !selected ||
        selected.revision !== expectedRevision ||
        !panel?.visible ||
        panel !== this.panel ||
        epoch !== this.historyEpoch ||
        selected.target.windowId !== this.windowId
      )
        return;
      // ローカル登録から作業場所だけを解決する。Git操作用のthread/readは行わない。
      const session = this.host?.gitScreen?.resolve(selected.target);
      return session && { watch: selected.watch, root: session.cwd };
    };
    const reply = (result: Record<string, unknown>) => {
      if (this.panel === panel && epoch === this.historyEpoch) this.postReply(seq, result);
    };
    void this.documents.run(resolve, message.request).then(
      (documents) => reply({ ok: true, documents }),
      (error: unknown) =>
        reply({
          ok: false,
          error:
            error instanceof Error && !('code' in error)
              ? error.message
              : '作業場所と読み取り権限を確認してください。',
        }),
    );
  }

  private handleArtifacts(message: Record<string, unknown>): void {
    const { seq, conversationKey, expectedRevision } = message;
    if (
      typeof seq !== 'number' ||
      !Number.isSafeInteger(seq) ||
      typeof conversationKey !== 'string'
    )
      return;
    const panel = this.panel;
    const epoch = this.historyEpoch;
    const resolve = () => {
      const selected = this.conversations.gitSelection(conversationKey);
      if (
        !selected ||
        selected.revision !== expectedRevision ||
        !panel?.visible ||
        panel !== this.panel ||
        epoch !== this.historyEpoch ||
        selected.target.windowId !== this.windowId
      )
        return;
      // 読み取りだけ。会話への実行要求（execute）やthread/readは行わない。
      const session = this.host?.gitScreen?.resolve(selected.target);
      return session && { watch: selected.watch, root: session.cwd, output: selected.output };
    };
    const reply = (result: Record<string, unknown>) => {
      if (this.panel === panel && epoch === this.historyEpoch) this.postReply(seq, result);
    };
    this.artifacts.setNotifier((update) => {
      if (this.panel === panel) void panel?.webview.postMessage({ type: 'artifactUpdate', update });
    });
    const why = () =>
      panel?.visible === false
        ? 'Mission Controlの画面が表示されていないため開けません。'
        : undefined;
    void this.artifacts.run(resolve, message.request, why).then(
      (artifact) => reply({ ok: true, artifact }),
      (error: unknown) =>
        reply({
          ok: false,
          error:
            error instanceof Error && !('code' in error)
              ? error.message
              : '作業場所と読み取り権限を確認してください。',
        }),
    );
  }

  private handlePreviews(message: Record<string, unknown>): void {
    const { seq, conversationKey, expectedRevision } = message;
    if (
      typeof seq !== 'number' ||
      !Number.isSafeInteger(seq) ||
      typeof conversationKey !== 'string'
    )
      return;
    const panel = this.panel;
    const epoch = this.historyEpoch;
    // 終了した会話・切り替わった接続の登録を、一覧や開く前に消す
    this.previews.retain(this.conversations.liveTargets());
    const selected = this.conversations.gitSelection(conversationKey);
    const place = selected && this.host?.gitScreen?.resolve(selected.target)?.cwd;
    const selection =
      selected &&
      selected.revision === expectedRevision &&
      panel?.visible === true &&
      selected.target.windowId === this.windowId
        ? {
            target: selected.target,
            output: [selected.output, ...this.announcedUrls(selected.target, place)].join('\n'),
            place: place ?? this.host?.conversationCwd?.(selected.target),
          }
        : undefined;
    const isCurrent = () => this.panel === panel && epoch === this.historyEpoch;
    const reply = (result: Record<string, unknown>) => {
      if (isCurrent()) this.postReply(seq, result);
    };
    const unavailableReason = () =>
      panel?.visible !== true
        ? 'Mission Controlの画面が表示されていないため開けません。'
        : selected && selected.target.windowId !== this.windowId
          ? '別のウィンドウの会話です。その会話のウィンドウで確かめてください。'
          : selected && selected.revision !== expectedRevision
            ? '会話が更新されました。一覧を更新してから選び直してください。'
            : undefined;
    void this.previews.run(selection, message.request, unavailableReason, isCurrent).then(
      (portPreview) => reply({ ok: true, portPreview }),
      (error: unknown) =>
        reply({
          ok: false,
          error: error instanceof Error ? error.message : 'プレビューを開けませんでした。',
        }),
    );
  }

  /** 会話から起動した開発サーバーのURL。会話の出力には出ないので、プレビューの候補に足す。 */
  private announcedUrls(target: ConversationTarget, cwd: string | undefined): string[] {
    const servers = this.host?.devServers;
    return servers && cwd !== undefined
      ? announcedUrls(servers, { target, cwd }, this.conversations.liveTargets())
      : [];
  }

  private handleDevServers(message: Record<string, unknown>): void {
    const { seq, conversationKey } = message;
    if (
      typeof seq !== 'number' ||
      !Number.isSafeInteger(seq) ||
      typeof conversationKey !== 'string'
    )
      return;
    const panel = this.panel;
    const epoch = this.historyEpoch;
    const isCurrent = () => this.panel === panel && epoch === this.historyEpoch;
    const reply = (result: Record<string, unknown>) => {
      if (isCurrent()) this.postReply(seq, result);
    };
    const target = this.conversations.gitSelection(conversationKey)?.target;
    const session =
      target !== undefined &&
      target.windowId === this.windowId &&
      // 起動は拡張ホストで行うので、別の実行環境の会話では使わせない
      target.environmentId === (vscode.env.remoteName ?? 'local')
        ? this.host?.gitScreen?.resolve(target)
        : undefined;
    const servers = this.host?.devServers;
    if (!target || !session || !servers) {
      const reason = target
        ? 'この会話の作業フォルダーは、このウィンドウで開いた信頼済みのフォルダーではないため使えません。'
        : '会話の切り替え中か処理中です。少し待ってから更新してください。';
      reply({ ok: true, devServers: { kind: 'unavailable', reason } });
      return;
    }
    const { cwd } = session;
    void new MissionControlDevServers({ servers, confirm: confirmDevServer })
      .run({ target, cwd, verify: session.verify?.bind(session) }, message.request, {
        live: () => this.conversations.liveTargets(),
        isCurrent,
      })
      .then(
        (devServers) => reply({ ok: true, devServers }),
        (error: unknown) =>
          reply({
            ok: false,
            error: error instanceof Error ? error.message : '開発サーバーを操作できませんでした。',
          }),
      );
  }

  private handleCandidates(message: Record<string, unknown>): void {
    const { seq } = message;
    if (typeof seq !== 'number' || !Number.isSafeInteger(seq)) return;
    const panel = this.panel;
    const epoch = this.historyEpoch;
    const reply = (result: Record<string, unknown>) => {
      if (this.panel === panel && epoch === this.historyEpoch) this.postReply(seq, result);
    };
    const port = this.launcher?.candidates;
    if (port === undefined) {
      reply({ ok: false, error: '複数案の比較はこの画面では使えません。' });
      return;
    }
    void runCandidateRequest(port, message.request, vscode.workspace.isTrusted).then(
      (candidates) => reply({ ok: true, candidates }),
      (error: unknown) =>
        reply({
          ok: false,
          error: error instanceof Error ? error.message : '複数案を操作できませんでした。',
        }),
    );
  }

  /** 詳細で開いている会話。要求の宛先が違えば`undefined`。 */
  private detailTarget(message: Record<string, unknown>) {
    const watch = this.watched;
    const target = parseTarget(message);
    return watch &&
      target &&
      this.watchingSessionDetail &&
      target.windowId === watch.windowId &&
      target.provider === watch.provider &&
      target.threadId === watch.threadId
      ? watch
      : undefined;
  }

  /**
   * 復元の失敗を画面が表示しなければ通知する（Issue #2338）。待つ間に別の会話へ切り替えると復元の
   * 欄が無くなるため、画面からの返事で確かめる。分岐先のタブを開いてから失敗すると画面は一時的に
   * 裏へ回るので、見えているかは少し待ってから判断する。
   */
  private reportRestoreFailure(previewId: string, text: string): void {
    const { panel } = this;
    this.restoreFailures.set(previewId, false);
    setTimeout(() => {
      const wasShown = this.restoreFailures.get(previewId) === true;
      this.restoreFailures.delete(previewId);
      // 開き直した画面には失敗の文が残っていないので、答えた画面と同じかも見る
      const isStillShown = wasShown && this.panel === panel && panel?.visible === true;
      if (!isStillShown) void vscode.window.showErrorMessage(asNoticeText(text));
    }, RESTORE_SHOWN_WAIT_MS);
  }

  private handleRestoreShown({ previewId }: Record<string, unknown>): void {
    if (typeof previewId === 'string' && this.restoreFailures.has(previewId))
      this.restoreFailures.set(previewId, true);
  }

  private handleRestore(message: Record<string, unknown>): void {
    const { seq } = message;
    if (typeof seq !== 'number' || !Number.isSafeInteger(seq)) return;
    const panel = this.panel;
    const reply = (result: Record<string, unknown>) => {
      if (this.panel === panel) this.postReply(seq, result);
    };
    const restorer = this.host?.restorer;
    const opened =
      message.provider === 'antigravity'
        ? this.antigravityTakeoverTarget(message)
        : this.openTabTarget(message);
    if (!restorer || !opened) {
      reply({ ok: true, restore: { kind: 'unavailable', reason: TAB_REQUIRED } });
      return;
    }
    void runRestoreRequest(restorer, opened.ref, message.request, {
      lateFailure: (text) => {
        const { provider, threadId } = message;
        if (this.panel !== panel) return;
        void panel?.webview.postMessage({
          type: 'restoreFailed',
          provider,
          threadId,
          message: text,
        });
      },
    }).then(
      (restore) => reply({ ok: true, restore }),
      (error: unknown) => {
        const text = error instanceof Error ? error.message : '会話とファイルを戻せませんでした。';
        const { op, previewId } = (message.request ?? {}) as Record<string, unknown>;
        if (op === 'apply' && typeof previewId === 'string')
          this.reportRestoreFailure(previewId, text);
        reply({ ok: false, error: text });
      },
    );
  }

  /** 詳細で開いている会話が、このウィンドウの信頼済みの作業フォルダーのタブなら、その場所を返す。 */
  private openTabTarget(message: Record<string, unknown>) {
    const target = this.detailTarget(message);
    const cwd =
      target && target.windowId === this.windowId
        ? this.host?.gitScreen?.resolve(target)?.cwd
        : undefined;
    return target && cwd !== undefined
      ? { ref: { provider: target.provider, sessionId: target.threadId }, cwd }
      : undefined;
  }

  /**
   * Antigravityの詳細は会話の詳細と別の画面で、見ている会話の記録が無い。このウィンドウの
   * タブで開いている会話かを、交代の口で確かめる（Issue #2428）。
   */
  private antigravityTakeoverTarget(message: Record<string, unknown>) {
    const { windowId, threadId } = message;
    if (
      windowId !== this.windowId ||
      typeof threadId !== 'string' ||
      threadId === '' ||
      threadId.length > MAX_ANTIGRAVITY_THREAD_ID_LENGTH ||
      /[\r\n]/u.test(threadId)
    )
      return undefined;
    const cwd = this.host?.takeover?.antigravityPlace?.(threadId);
    return cwd === undefined
      ? undefined
      : { ref: { provider: 'antigravity' as const, sessionId: threadId }, cwd };
  }

  private handleTakeover(message: Record<string, unknown>): void {
    const { seq } = message;
    if (typeof seq !== 'number' || !Number.isSafeInteger(seq)) return;
    const panel = this.panel;
    const reply = (result: Record<string, unknown>) => {
      if (this.panel === panel) this.postReply(seq, result);
    };
    const port = this.host?.takeover;
    const opened =
      message.provider === 'antigravity'
        ? this.antigravityTakeoverTarget(message)
        : this.openTabTarget(message);
    if (!port || !opened) {
      reply({ ok: true, takeover: { kind: 'unavailable', reason: TAB_REQUIRED } });
      return;
    }
    void runTakeoverRequest(port, opened.ref, opened.cwd, message.request).then(
      (takeover) => reply({ ok: true, takeover }),
      (error: unknown) =>
        reply({
          ok: false,
          error: error instanceof Error ? error.message : '担当CLIを交代できませんでした。',
        }),
    );
  }

  private handleGitChange(message: Record<string, unknown>): void {
    const { seq } = message;
    if (typeof seq !== 'number') return;
    const git = this.host?.gitScreen;
    const key = message.conversationKey;
    const current = () => {
      if ('conversationKey' in message) {
        return typeof key === 'string' ? this.conversations.gitSelection(key) : undefined;
      }
      const watch = this.detailTarget(message);
      return watch && { watch, target: watch };
    };
    const { watch, target } = current() ?? {};
    // 配信担当以外のウィンドウの会話は、読み取りも操作も断る。ブラウザー版では全ウィンドウの
    // 会話が並ぶので、選び直しでは済まないことを伝える（Issue #2519）
    if (target && target.windowId !== this.windowId) {
      this.postReply(seq, { ok: false, error: OTHER_WINDOW_GIT });
      return;
    }
    if (!git || !watch || !target) {
      this.postReply(seq, { ok: false, error: 'このウィンドウで会話を選び直してください' });
      return;
    }
    const resolve = (): GitSession | undefined =>
      current()?.watch === watch && this.panel?.visible ? git.resolve(target) : undefined;
    void git.controller.gitChange(watch, resolve, message.request).then(
      (screen) => {
        if (current()?.watch === watch) this.postReply(seq, { ok: true, git: screen });
      },
      (error: unknown) => {
        if (current()?.watch === watch)
          this.postReply(seq, {
            ok: false,
            error:
              error instanceof Error && !('code' in error)
                ? error.message
                : '作業場所を確認して更新してください',
          });
      },
    );
  }

  /** レビュー待ちの1ファイルの差分を文字で返す（Issue #2519）。応答は`reply`の`diff`。 */
  private handleReviewDiff(message: Record<string, unknown>): void {
    const seq = message.seq;
    if (typeof seq !== 'number') return;
    const host = this.host;
    const target = parseTarget(message);
    if (host === undefined || target === undefined || typeof message.path !== 'string') {
      this.postReply(seq, { ok: false, error: '宛先かファイルが正しくありません' });
      return;
    }
    if (target.windowId !== this.windowId) {
      this.postReply(seq, { ok: false, error: OTHER_WINDOW_GIT });
      return;
    }
    void host.reviewDiff(target, message.path).then(
      (result) =>
        this.postReply(
          seq,
          'diff' in result ? { ok: true, diff: result.diff } : { ok: false, error: result.error },
        ),
      (e: unknown) => {
        this.log.warn(`Mission Control: 差分を読めませんでした: ${String(e)}`);
        this.postReply(seq, { ok: false, error: '差分を読めませんでした' });
      },
    );
  }

  /** 一覧からのAntigravityのタブの操作（Issue #2654）。応答は`reply`で返す。 */
  private handleAntigravityControl(message: Record<string, unknown>): void {
    const { seq } = message;
    if (typeof seq !== 'number') return;
    const control = this.host?.antigravityControl;
    if (control === undefined) {
      this.postReply(seq, { ok: false, error: 'この操作はこの画面では使えません' });
      return;
    }
    // 送る直前に引用の共有先・期限・取消を照合する（Issue #2716）
    let record: (() => void) | undefined;
    const prepareSend = (text: string): string => {
      const target = this.antigravityReferenceTarget(message.threadId, message.cwd);
      const checked = this.checkCitations(target, text);
      if (!checked.ok) {
        const { error, citationDraft, citationsRemoved } = checked.result;
        throw new CitationRefusedError(error ?? CITATION_UNCHECKED_ERROR, {
          citationDraft,
          citationsRemoved,
        });
      }
      record = checked.record;
      return checked.text;
    };
    void runAntigravityControl(message, control, this.log, prepareSend).then((reply) => {
      if (reply.ok) record?.();
      this.postReply(seq, { ...reply });
    });
  }

  /** Antigravityの会話で使えるスキル・MCPの照会（Issue #2404）。応答は`reply`で返す。 */
  private handleAntigravityCapabilities(message: Record<string, unknown>): void {
    const { seq } = message;
    if (typeof seq !== 'number') return;
    const port = this.host?.antigravityCapabilities;
    if (port === undefined) {
      this.postReply(seq, { ok: false, error: 'この操作はこの画面では使えません' });
      return;
    }
    void runAntigravityCapabilities(message, port, this.log).then((reply) =>
      this.postReply(seq, reply),
    );
  }

  /** Antigravityの会話のやり取りの読み取り（Issue #2712）。応答は`reply`で返す。 */
  private handleAntigravityTurns(message: Record<string, unknown>): void {
    const { seq } = message;
    if (typeof seq !== 'number') return;
    const port = this.host?.antigravityTurns;
    if (port === undefined) {
      this.postReply(seq, { ok: false, error: 'この操作はこの画面では使えません' });
      return;
    }
    void runAntigravityTurns(message, port, this.log).then((reply) => this.postReply(seq, reply));
  }

  /** Antigravityの子の会話の読み取り（Issue #2714）。応答は`reply`で返す。 */
  private handleAntigravityChildHistory(message: Record<string, unknown>): void {
    const { seq } = message;
    if (typeof seq !== 'number') return;
    const port = this.host?.antigravityChild;
    if (port === undefined) {
      this.postReply(seq, { ok: false, error: 'この操作はこの画面では使えません' });
      return;
    }
    void runAntigravityChildHistory(message, port, this.log).then((reply) =>
      this.postReply(seq, reply),
    );
  }

  /** レビュー待ち・再開待ち・Reloadの要求（Issue #2138）。応答は`reply`で返す。 */
  private handleHost(message: Record<string, unknown>): void {
    const seq = message.seq;
    if (typeof seq !== 'number') {
      return;
    }
    const host = this.host;
    if (host === undefined) {
      this.postReply(seq, { ok: false, error: 'この操作はこの画面では使えません' });
      return;
    }
    const run = async (): Promise<string | undefined> => {
      if (message.type === 'reloadWindow') {
        return host.reloadWindow();
      }
      const target = parseTarget(message);
      if (target === undefined) {
        return '宛先が正しくありません';
      }
      switch (message.type) {
        case 'openDiff':
          return typeof message.path === 'string'
            ? host.openDiff(target, message.path)
            : 'ファイルが正しくありません';
        case 'reviewAck':
          return host.reviewAck(target);
        case 'resume':
          return host.resume(target);
        default:
          return host.resumeDismiss(target);
      }
    };
    void run()
      .then((error) => {
        this.postReply(seq, error === undefined ? { ok: true } : { ok: false, error });
        this.refresh();
      })
      .catch((e: unknown) => {
        this.log.warn(
          `Mission Control: 操作に失敗しました（${String(message.type)}）: ${String(e)}`,
        );
        this.postReply(seq, { ok: false, error: '操作に失敗しました' });
        // 失敗で戻した項目（再開待ちなど）を画面へ反映する
        this.refresh();
      });
  }

  /**
   * セッションid（`send_message` / `ask_session`の宛先）をクリップボードへ書く。旧統括ページの
   * 「idをコピー」（Issue #1305）をMCへ移した（Issue #2138）。webviewは信頼境界の外側なので、
   * 届いた文字列をそのまま書かず、`parseTarget`で確かめた宛先から組み立て直す。
   */
  private handleCopyRef(message: Record<string, unknown>): void {
    const seq = message.seq;
    if (typeof seq !== 'number') {
      return;
    }
    const target = parseTarget(message);
    if (target === undefined) {
      this.postReply(seq, { ok: false, error: '宛先が正しくありません' });
      return;
    }
    void Promise.resolve(vscode.env.clipboard.writeText(formatSessionTarget(target))).then(
      () => this.postReply(seq, { ok: true }),
      (e: unknown) => {
        this.log.warn(`Mission Control: セッションidをコピーできませんでした: ${String(e)}`);
        this.postReply(seq, { ok: false, error: 'コピーできませんでした' });
      },
    );
  }

  /**
   * Composerの添付（Issue #2158）。ダイアログはこのウィンドウに出す。会話が別ウィンドウでも
   * 同じマシンのファイルなので、画像は中身を、ほかはパスをwebviewへ返す。
   */
  private handlePickAttachments(message: Record<string, unknown>): void {
    const seq = message.seq;
    if (typeof seq !== 'number') {
      return;
    }
    // 既定の場所は会話の作業ディレクトリ。webview由来の値なので、ダイアログの初期位置にだけ使う
    const cwd =
      typeof message.cwd === 'string' && message.cwd !== '' && message.cwd.length <= 4096
        ? message.cwd
        : undefined;
    void pickAttachmentFiles(cwd).then(
      (picked) => {
        for (const image of picked?.attachments ?? []) {
          this.rememberPickedFile(image.file.path);
        }
        this.postReply(
          seq,
          picked === undefined
            ? { ok: true, attachments: [], paths: [] }
            : {
                ok: true,
                attachments: picked.attachments,
                paths: picked.paths,
                message: picked.skipped.length === 0 ? undefined : picked.skipped.join('\n'),
              },
        );
      },
      (e: unknown) => {
        this.log.warn(`Mission Control: 添付を選べませんでした: ${String(e)}`);
        this.postReply(seq, { ok: false, error: '添付を選べませんでした' });
      },
    );
  }

  /** 選ばせたパスを覚える。古いものから捨て、覚える数に上限を設ける。 */
  private rememberPickedFile(filePath: string): void {
    this.pickedAttachmentFiles.delete(filePath);
    this.pickedAttachmentFiles.add(filePath);
    while (this.pickedAttachmentFiles.size > MAX_PICKED_ATTACHMENT_FILES) {
      const oldest = this.pickedAttachmentFiles.values().next().value;
      if (oldest === undefined) {
        break;
      }
      this.pickedAttachmentFiles.delete(oldest);
    }
  }

  /** 送り直す前に、添付の元ファイルが変わっていないかを確かめる（Issue #2402）。 */
  private handleCheckAttachmentFiles(message: Record<string, unknown>): void {
    const seq = message.seq;
    if (typeof seq !== 'number') {
      return;
    }
    const stamps = parseAttachmentFileStamps(message.files);
    if (stamps === undefined) {
      this.postReply(seq, { ok: false, error: '添付の照合の依頼が不正です' });
      return;
    }
    void findChangedAttachmentFiles(stamps, this.pickedAttachmentFiles).then(
      (changedFiles) => this.postReply(seq, { ok: true, changedFiles }),
      (e: unknown) => {
        this.log.warn(`Mission Control: 添付の元ファイルを確かめられませんでした: ${String(e)}`);
        this.postReply(seq, { ok: false, error: '添付の元ファイルを確かめられませんでした' });
      },
    );
  }

  /**
   * 許可リストの拡張コマンドを実行する（Issue #2161）。webviewからはidだけを受け、
   * `parseRunCommand`で許可リストとの完全一致と形を確かめる。引数はここで決め、宛先は
   * 最後に送ったスナップショットに載っているセッションだけを認める。
   */
  private handleRunCommand(message: Record<string, unknown>): void {
    const seq = message.seq;
    if (typeof seq !== 'number') {
      return;
    }
    const sessions = this.latestSnapshot?.sessions ?? [];
    const request = parseRunCommand(message, (target) =>
      sessions.some(
        (s) =>
          s.windowId === target.windowId &&
          s.provider === target.provider &&
          s.threadId === target.threadId,
      ),
    );
    if (typeof request === 'string') {
      this.log.warn(`Mission Control: コマンドの実行を拒みました: ${request}`);
      this.postReply(seq, { ok: false, error: request });
      return;
    }
    void Promise.resolve(vscode.commands.executeCommand(request.id, ...request.args)).then(
      () => this.postReply(seq, { ok: true }),
      (e: unknown) => {
        this.log.warn(`Mission Control: コマンドに失敗しました（${request.id}）: ${String(e)}`);
        this.postReply(seq, { ok: false, error: 'コマンドに失敗しました' });
      },
    );
  }

  private postReply(seq: number, reply: Record<string, unknown>): void {
    void this.panel?.webview.postMessage({ ...reply, type: 'reply', seq });
  }

  /**
   * webviewからの操作。webviewは信頼境界の外側として、統括ページと同じ関数で形を確かめる。
   * 中身（承認の内容・回答）の妥当性は宛先側（`controlSession`）が確かめる。
   */
  private handleControl(message: Record<string, unknown>): void {
    const target = parseTarget(message);
    let action = parseAction(message);
    if (target === undefined || action === undefined || typeof message.seq !== 'number') {
      return;
    }
    const seq = message.seq;
    // 本文を送る操作は、送る直前に引用の共有先・期限・取消を照合する（Issue #2416）
    let record: (() => void) | undefined;
    const freeText =
      action.kind === 'answerQuestion'
        ? action.answers
        : action.kind === 'answerPrompt'
          ? action.submission
          : undefined;
    if (freeText !== undefined && containsCitationMarker(freeText)) {
      // 質問への回答は引用を照合できないので、引用入りは送らない
      this.postResult(seq, { ok: false, error: CITATION_ELSEWHERE_ERROR });
      return;
    }
    if ('text' in action && typeof action.text === 'string') {
      const checked = this.checkCitations(this.referenceTarget({ ...target }), action.text);
      if (!checked.ok) {
        this.postResult(seq, checked.result);
        return;
      }
      record = checked.record;
      action = { ...action, text: checked.text };
    }
    void this.control(target, action)
      .then((result) => {
        if (result.ok) record?.();
        this.postResult(seq, result);
        // 候補・キューの取り寄せは入力のたびに来る。一覧は変わらないので組み直さない
        if (!READ_ONLY_CONTROL_KINDS.has(action.kind)) {
          this.refresh();
        }
      })
      .catch((e: unknown) => {
        this.log.warn(`Mission Control: 操作に失敗しました（${action.kind}）: ${String(e)}`);
        this.postResult(seq, { ok: false, error: '操作に失敗しました' });
      });
  }

  private postResult(seq: number, result: SessionControlResult & McCitationResult): void {
    // 承認の中身・直近のやり取りは応答にだけ載せ、スナップショットには混ぜない
    void this.panel?.webview.postMessage({
      type: 'controlResult',
      seq,
      ok: result.ok,
      error: result.error,
      approvals: result.approvals,
      turns: result.turns,
      turnStart: result.turnStart,
      turnTotal: result.turnTotal,
      handoff: result.handoff,
      sideQuestion: result.sideQuestion,
      files: result.files,
      commands: result.commands,
      capabilities: result.capabilities,
      childHistory: result.childHistory,
      queued: result.queued,
      settings: result.settings,
      rewindFiles: result.rewindFiles,
      citationDraft: result.citationDraft,
      citationsRemoved: result.citationsRemoved,
    });
  }
}

/**
 * webviewのHTML。CSPは`default-src 'none'`で、scriptはnonce付きの1ファイルだけを許す。
 * スタイルは`<style>`へ埋める（`style-src 'unsafe-inline'`は他の画面と同じ）。
 */
export function renderMissionControlHtml(webview: vscode.Webview, scriptUri: vscode.Uri): string {
  const nonce = randomBytes(16).toString('base64');
  const csp = [
    "default-src 'none'",
    `style-src ${webview.cspSource} 'unsafe-inline'`,
    `script-src 'nonce-${nonce}'`,
    // 指示欄に添えた画像のサムネイル（Issue #2158）。webviewが自分で作ったデータURLだけ
    'img-src data:',
  ].join('; ');
  const src = webview.asWebviewUri(scriptUri).toString();
  return `<!DOCTYPE html><html lang="ja"><head><meta charset="UTF-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>Mission Control</title><style>${MISSION_CONTROL_STYLES}</style></head><body><div id="root"></div><script nonce="${nonce}" src="${escapeAttribute(src)}"></script></body></html>`;
}

function escapeAttribute(value: string): string {
  return value.replace(/[&"<>]/gu, (c) =>
    c === '&' ? '&amp;' : c === '"' ? '&quot;' : c === '<' ? '&lt;' : '&gt;',
  );
}

/**
 * 確認済みのプレビューURLをエディタの隣で開く（Issue #2410）。リモートでは`asExternalUri`で
 * ポートの転送先へ変換する。内蔵ブラウザが使えなければ既定のブラウザで開く。
 */
/** 会話の出力に出たURLを、この端末で開けるURLへ変換する（リモートではポートの転送先になる）。 */
async function resolvePreviewUri(uri: string): Promise<string> {
  let external: vscode.Uri;
  try {
    external = await vscode.env.asExternalUri(vscode.Uri.parse(uri));
  } catch {
    throw new Error(
      'ポートの転送先を用意できませんでした。「ポート」ビューで転送の状態を確かめてください。',
    );
  }
  if (external.scheme !== 'http' && external.scheme !== 'https')
    throw new Error('ポートの転送先がhttpでもhttpsでもないため開けません。');
  return external.toString(true);
}

/** 起動前に、実行する中身を示して確かめる（Issue #2430）。 */
async function confirmDevServer({ message, detail }: DevServerConfirmation): Promise<boolean> {
  const choice = await vscode.window.showWarningMessage(message, { modal: true, detail }, '起動');
  return choice === '起動';
}

/** 開く前に、URL・作業場所・転送先を示して確かめる。会話の出力（外部由来）に出たURLのため。 */
async function confirmPreview(c: PreviewConfirmation): Promise<boolean> {
  const detail = [
    `作業場所: ${c.place}（${c.environmentId}・ポート${String(c.port)}）`,
    ...(c.external === c.uri ? [] : [`転送先: ${c.external}`]),
    ...(c.previousExternal
      ? [`前に開いたときの転送先（${c.previousExternal}）から変わっています。`]
      : []),
    '開発サーバーのURLであることを確かめてから開いてください。',
  ].join('\n');
  const choice = await vscode.window.showWarningMessage(
    `会話の出力に出たURLを開きます: ${c.uri}`,
    { modal: true, detail },
    '開く',
  );
  return choice === '開く';
}
