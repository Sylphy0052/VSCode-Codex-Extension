/**
 * Mission Control（Issue #2136）の拡張ホストとwebviewの間でやり取りする形。
 *
 * webview側のbundle（`main.tsx`）と拡張ホスト側（`missionControlView.ts`）の両方が読む。
 * webviewのbundleへNode向けのモジュールが紛れ込まないよう、このファイルは実行時のimportを持たない。
 * 元の型（`PendingItem`・`SessionApprovalDetail`など）と同じ形を、ここで独立に書く。
 */

import type { ArtifactRequest, ArtifactResult, ArtifactUpdate } from './artifactProtocol';
import type { CandidateRequest, CandidateResult } from './candidateProtocol';
import type { DevServerRequest, DevServerResult } from './devServerProtocol';
import type { RestoreRequest, RestoreResult } from './restoreProtocol';
import type { TakeoverRequest, TakeoverResult } from './takeoverProtocol';
import type { PreviewRequest, PreviewResult } from './previewProtocol';
import type { DocumentRequest, DocumentScreen } from './documentProtocol';
import type { GitRequest, GitScreen } from './gitProtocol';
import type {
  ConversationAdapter,
  ConversationFailure,
  ConversationFeature,
  ConversationState,
} from '../../provider/conversation';
import type { CapabilitiesView } from '../../provider/capabilities';
import type { ChildHistoryResult } from '../../provider/childHistoryTypes';
import type { LoadedTokenHistory } from '../../view/tokenHistory';
import type { LoadedUsageForecast } from '../../view/usageForecast';
import type { SpanExporterStatus } from '../../telemetry/spanExportStatus';
import type { ToolTiming } from '../../chat/toolIntervals';
import type { CheckpointView } from '../../chat/checkpointView';
import type { SessionProvider } from '../../orchestrator/sessionBridge';
import type { ConversationIdentity } from '../../provider/conversationIdentity';
import type { RoundtableRecord } from '../../roundtable/types';
import type { ChatUsageMetric, UsageMeasurement } from '../../provider/chatUsageMetrics';

export interface McProviderHealth {
  sourceId: SessionProvider;
  officialUrl: string | undefined;
  /** 直近の取得試行、最終成功、提供元での更新の各時刻（ミリ秒）。 */
  fetchedAt?: number;
  observedAt?: number;
  updatedAt?: number;
  incident?: 'none' | 'minor' | 'major' | 'critical' | 'maintenance';
  fetchError?: 'auth' | 'http' | 'time' | 'format' | 'timeout' | 'network' | 'noSource' | 'stale';
}

/** 設定の同期（Issue #2414）の画面向けの型。`env`・`headers`の値は持たず、キー名だけを送る。 */
export type McConfigCli = 'claude' | 'codex' | 'antigravity';

export interface McConfigSyncItem {
  id: string;
  kind: 'mcp' | 'skill';
  name: string;
  status: 'add' | 'update' | 'same' | 'unsupported';
  reason?: string | undefined;
  summary?:
    | {
        transport: 'stdio' | 'http';
        command?: string | undefined;
        url?: string | undefined;
        envKeys: string[];
        headerKeys: string[];
      }
    | undefined;
}

export interface McConfigSyncPreview {
  from: McConfigCli;
  to: McConfigCli;
  /** 反映時に宛先の変化を照合するための版。 */
  destVersion: string;
  /** 読めなかったスキルも`unsupported`の項目として含む。 */
  items: McConfigSyncItem[];
}

export interface McConfigSyncApplied {
  applied: string[];
  /** 反映前の退避の置き場。 */
  backupDir: string;
}

export interface McChatUsageRow {
  kind: 'main' | 'aux';
  /** 空文字は会話または補助処理全体。 */
  purpose: string;
  records: number;
  launches: number;
  retries: number;
  skipped: number;
  metrics: Record<ChatUsageMetric, UsageMeasurement>;
}

export interface McChatUsage {
  rows: McChatUsageRow[];
  unavailableWindows: number;
}

export type McProvider = 'codex' | 'claude';

/** `SessionActivityState`と同じ5値。 */
export type McActivity =
  'idle' | 'running' | 'approvalPending' | 'handoffPending' | 'backgroundRunning';

/** `PendingItemKind`と同じ区分。 */
export type McPendingKind =
  | 'unclassified'
  | 'toolApproval'
  | 'askUserQuestion'
  | 'codexPrompt'
  | 'workflowApproval'
  | 'taskRunQuestion'
  | 'handoff';

export type McAnswerMode = 'decision' | 'choices' | 'text';

/** Inboxの1行。`PendingItem`から、画面に要る分だけを持つ。 */
export interface McPendingItem {
  /** COREで購読中の項目だけが持つ。従来のセッション操作の宛先には使わない。 */
  conversationKey?: string;
  id: string;
  kind: McPendingKind;
  windowId: string;
  /** 会話のid。task runの質問ではrunId。 */
  threadId: string;
  provider: McProvider | 'antigravity';
  isCurrentWindow: boolean;
  repoKey: string;
  title: string;
  summary: string;
  /** 待ち始めた時刻（ms）。 */
  createdAt: number;
  answer: McAnswerMode;
  /** 会話の項目の元の要求id。`approvalDetail`の応答と突き合わせる。 */
  requestId?: string | undefined;
  /** task runの質問の選択肢。 */
  options?: string[] | undefined;
}

export interface McGitCounts {
  checkedAt: number;
  changedPaths?: string[];
  changedCount?: number;
  changesStale?: boolean;
  upstreamState: 'available' | 'unconfigured' | 'unborn' | 'detached' | 'failed' | 'outside';
  ahead?: number;
  commits?: string[];
}

/** Antigravityのタブだけが持つ状態（Issue #2654）。 */
export interface McAntigravityTab {
  models: McAntigravityModel[];
  modes: McAntigravityModel[];
  /** 待ち行列に入っている指示の数。 */
  queued: number;
  isStopping: boolean;
  /** 応答の停止を待って送る、割り込みの指示があるか（Issue #2400）。 */
  hasInterrupt: boolean;
  /** 画像を受け取れる会話か（Issue #2717）。CLIと、ローカルの会話ではモデルの対応で決まる。 */
  acceptsImages: boolean;
  /** やり取りが変わるたびに増える値（Issue #2712）。画面を隠していた間の変化を見つけるのに使う。 */
  turnsRevision: number;
  /** モデルの自動選択（Issue #2426）。無ければこの会話で使えない。 */
  autoModel?: McAutoModel | undefined;
  /** 自動圧縮のしきい値（Issue #2720）。文書レビューの会話には無い。 */
  compaction?: McSessionCompaction | undefined;
  /** しきい値を指定できない理由。指定できるなら無い。 */
  compactionProblem?: string | undefined;
  /** 会話に追加したリポジトリ（Issue #2420）。無ければこの会話で追加できない。 */
  roots?: McSessionRoot[] | undefined;
  /** ローカルの推論先で動く会話のモデル（Issue #2437）。使用量と解放予定は画面が推論先へ聞く。 */
  localModel?: McLocalModelRef | undefined;
}

/** 一覧からAntigravityのタブへの操作（Issue #2654）。ここに無い操作は受けない。 */
export type McAntigravityAction =
  | { action: 'reveal' }
  | { action: 'interrupt' }
  | { action: 'changeSetting'; setting: 'model' | 'mode'; value: string }
  /** モデルの自動選択を有効にするか（`null`は解除）。応答中でも変えられる（Issue #2426）。 */
  | { action: 'changeSetting'; setting: 'autoModel'; value: McAutoModelRequest | null }
  /** 自動圧縮のしきい値（使用率%。`null`はCLIの既定）。応答中でも変えられる（Issue #2720）。 */
  | { action: 'changeSetting'; setting: 'compactThreshold'; value: number | null }
  /**
   * 会話に追加するリポジトリの全体（Issue #2420）。待機中だけ変えられ、タブを閉じて同じ会話を
   * 開き直す。ブラウザーからは変えられない。
   */
  | { action: 'changeSetting'; setting: 'roots'; value: McSessionRoot[] }
  | {
      action: 'send';
      text: string;
      /** 画面が見ていたモデルと実行モード。タブの今の値と違えば送らない。 */
      model: string;
      mode: string;
      /** 同じ送信が2回届いたときに、1回だけ送るための印。 */
      operationId: string;
      /**
       * 応答中に送るときの、次の1件の送り方（Issue #2400）。`wait`（既定）は待ち行列へ入れ、
       * `interrupt`は今の応答を止め、止まったのを確かめてからこの1件だけを送る。
       */
      sendMode?: 'wait' | 'interrupt' | undefined;
      /** 添える画像（Issue #2717）。待機中の送信だけに付けられ、応答中は送信ごと断る。 */
      attachments?: Pick<McAttachment, 'name' | 'dataUrl'>[] | undefined;
    };
export type McAntigravityControl = Pick<McSession, 'threadId'> & {
  cwd: string;
} & McAntigravityAction;

/** このウィンドウのACP会話。従来のセッション操作の宛先にはしない。 */
export interface McAntigravitySession extends Pick<
  McSession,
  | 'key'
  | 'windowId'
  | 'threadId'
  | 'repoKey'
  | 'title'
  | 'cwdLabel'
  | 'cwdFull'
  | 'activity'
  | 'gitCounts'
> {
  provider: 'antigravity';
  isCurrentWindow: true;
  conversationKey?: string;
  /** モデルと実行モードの値。「会話の接続」の会話は実行モードを持たない。 */
  model: string;
  mode?: string;
  /** タブで開いている会話。「会話の接続」欄の会話には付かない。 */
  tab?: McAntigravityTab;
}

/** セッション一覧の1行。 */
export interface McSession {
  gitCounts?: McGitCounts | undefined;
  /** `session:<provider>:<windowId>:<threadId>`。一覧の中で一意。 */
  key: string;
  windowId: string;
  threadId: string;
  provider: McProvider;
  isCurrentWindow: boolean;
  repoKey: string;
  title: string;
  activity: McActivity;
  /** 今の状態になった（と拡張ホストが最初に見た）時刻（ms）。 */
  activitySince: number;
  /** 作業ディレクトリの末尾の要素。絶対パスはhoverにだけ出す（Issue #1039）。 */
  cwdLabel: string;
  cwdFull: string;
  loop?: { running: boolean; paused: boolean } | undefined;
  pendingCount: number;
  /** 最後の出力の1行（Issue #2137）。外部由来のテキストなので文字列として描くだけにする。 */
  lastOutput?: string | undefined;
  /** 出力が最後に変わった時刻（ms）。停滞の判定に使う。古い版のウィンドウでは無い。 */
  lastOutputAt?: number | undefined;
  /** CLIが通知したmodel（Issue #2151）。外部由来のテキストなので文字列として描くだけにする。 */
  model?: string | undefined;
  /** セッション累計のトークン数（Codexだけ）。 */
  tokens?: number | undefined;
  /** セッションの推定費用（USD。Claude Codeだけ）。 */
  costUsd?: number | undefined;
  /**
   * レビュー待ち（Issue #2138の1）。ターンが終わって作業ツリーに変更が残っていて、まだ
   * 「確認済み」にしていないときだけ載る。
   */
  review?: McReview | undefined;
  /** 履歴でピン留めしているか（Issue #2160）。古い版の拡張ホストは返さない。 */
  pinned?: boolean | undefined;
  /** オーケストレータ配下の子セッション（Issue #2171）。返事待ちに出さない。 */
  taskManaged?: boolean | undefined;
  /** 引き継ぎ後に旧タブとして残っている（Issue #2171）。返事待ちに出さない。 */
  handoffKept?: boolean | undefined;
  /** 返事待ちのまま人がまだ見ていない（Issue #2171）。全ウィンドウで同じ値になる。 */
  unread?: boolean | undefined;
  /**
   * セッションの目的の1文要約（Issue #2172）。別のAIが利用者の発話から作った外部由来の
   * テキストなので、文字列として描くだけにする。まだ無いとき・古い版のウィンドウでは無い。
   */
  purpose?: string | undefined;
  /** 目的を要約したときのブランチ名（Issue #2172）。似た要約が並ぶときだけ添える。 */
  branch?: string | undefined;
  /**
   * セッションで起動したskill（Issue #2173。Claude Codeだけ）。古い順。skill名は外部由来の
   * テキストなので、文字列として描くだけにする。まだ無いとき・古い版のウィンドウでは無い。
   */
  skills?: McSkillUse[] | undefined;
  /** モデルの自動選択の履歴に最後に足した時刻（ms。Issue #2761）。設定欄が履歴を読み直す合図。 */
  autoModelAt?: number | undefined;
}

/** セッションで起動したskillの1件（Issue #2173）。 */
export interface McSkillUse {
  name: string;
  /** 起動した時刻（ms）。 */
  at: number;
}

/** レビュー待ちの変更1ファイル。 */
export interface McReviewFile {
  /** gitのtoplevelからの相対パス（`/`区切り）。 */
  path: string;
  /** 追加行数。バイナリ・未追跡は`undefined`。 */
  added?: number | undefined;
  /** 削除行数。バイナリ・未追跡は`undefined`。 */
  deleted?: number | undefined;
  /** 未追跡（新規）のファイル。 */
  untracked: boolean;
}

/** セッションの作業ツリーの変更（未commitと、比較元からの差分）。 */
export interface McReview {
  /** 比較元の表示名（`origin/main`か`HEAD`）。 */
  baseLabel: string;
  files: McReviewFile[];
  added: number;
  deleted: number;
  /** ファイルが多すぎて`files`を途中で切ったか。 */
  truncated: boolean;
}

/** Reloadで切れたセッション（Issue #2138の3）。Inboxに「再開待ち」として出す。 */
export interface McResumeItem {
  /** 一覧の中で一意（`resume:<provider>:<threadId>`）。 */
  id: string;
  windowId: string;
  provider: McProvider;
  threadId: string;
  title: string;
  repoKey: string;
  cwdLabel: string;
  /** Reloadの前に実行中だと最初に見た時刻（ms）。 */
  since: number;
}

/** 左のrepoレールの1行。 */
export interface McRepo {
  key: string;
  label: string;
  /** hoverにだけ出す絶対パス。 */
  full: string;
  sessionCount: number;
  pendingCount: number;
}

export interface McSnapshot {
  /** 拡張ホストが作った時刻（ms）。経過時間の基準にする。 */
  now: number;
  windowId: string;
  repos: McRepo[];
  sessions: McSession[];
  antigravitySessions?: McAntigravitySession[];
  /** 待ちの長い順（`createdAt`の古い順）。 */
  pending: McPendingItem[];
  /** 実行中のまま出力がこの時間（ms）動かなければ「停滞」とする（Issue #2137の5）。 */
  stallMs: number;
  /**
   * 返事待ちがこの時間（ms）を超えたら強調する（Issue #2171）。古い版の拡張ホストでは無い
   * （webviewは既定の30分で判定する）。
   */
  replyWaitMs?: number | undefined;
  /** Reloadで切れたセッション（このウィンドウの分だけ）。古い版の拡張ホストでは無い。 */
  resumable?: McResumeItem[] | undefined;
  /** オーケストレータモードのrun（Issue #2150）。task runが使えないときは無い。 */
  runs?: McRunsSnapshot | undefined;
  /** 利用枠（Issue #2162）。ステータスバーと同じ取得元。古い版の拡張ホストでは無い。 */
  usage?: McUsage | undefined;
  chatUsage?: McChatUsage | undefined;
  /** MCから変えられる設定の今の値（Issue #2162）。古い版の拡張ホストでは無い。 */
  prefs?: McPrefs | undefined;
  /**
   * 起動値に効く設定（model・effort・承認・サンドボックス・プリセット・追加の起動引数）の
   * 層ごとの値から作った照合用の文字列（Issue #2405）。変わったら起動値の確認をやり直す。
   */
  launchConfigKey?: string | undefined;
  /** 名前を付けて保存した絞り込み（Issue #2162）。古い版の拡張ホストでは無い。 */
  savedFilters?: McSavedFilter[] | undefined;
}

/** 利用枠の窓1つ（Issue #2162）。 */
export interface McUsageWindow {
  /** 窓の表示名（週次・5時間など）。外部由来なので拡張ホストで1行にしてある。 */
  label: string;
  /** 使用率（%）。分からなければ無い。 */
  usedPercent?: number | undefined;
  /** リセット時刻（ms）。分からなければ無い。 */
  resetsAt?: number | undefined;
  /**
   * 窓の長さ（ms。Issue #2174）。現ペースでの到達見込みに使う。長さが決まらない窓
   * （Claudeの「セッション」など）と、古い版の拡張ホストでは無い。
   */
  windowMs?: number | undefined;
  /**
   * 使用率を計測した時刻（ms。Issue #2174）。見込みのペースはこの時点で測る。分からなければ
   * 無く、画面の今の時刻で測る。
   */
  sampledAt?: number | undefined;
  /** 上限に達しているか。 */
  limited: boolean;
  /** リセット時刻を過ぎていて、使用率がもう今の値ではない。 */
  stale: boolean;
}

/** 取得元1つ（Codex・Claude Code）の利用枠。 */
export interface McUsageSource {
  windows: McUsageWindow[];
  /** 値を受け取った時刻（ms）。分からなければ無い。 */
  capturedAt?: number | undefined;
  /** プラン名（Codexだけ）。 */
  plan?: string | undefined;
}

/** 利用枠。取得できていない取得元は無い（画面には「取得できない」と出す）。 */
export interface McUsage {
  codex?: McUsageSource | undefined;
  claude?: McUsageSource | undefined;
}

/** 利用枠の推移の1点（Issue #2176）。 */
export interface McUsageHistoryPoint {
  /** 使用率を計測した時刻（ms）。 */
  at: number;
  /** 使用率（%）。 */
  usedPercent: number;
}

/** 利用枠の窓1つ分の推移（Issue #2176）。 */
export interface McUsageHistorySeries {
  provider: McProvider;
  /** 窓の表示名。外部由来なので拡張ホストで1行にしてある。 */
  label: string;
  /** 窓の長さ（ms）。分からなければ無い。 */
  windowMs?: number | undefined;
  /** リセットごとに区切った推移。区切りの中も外も古い順。 */
  segments: McUsageHistoryPoint[][];
  /** 日別の使用量（窓の上限に対する%）。`McUsageHistory.days`と同じ並び。 */
  daily: number[];
}

/** 作業履歴から組んだ利用枠の推移（Issue #2176）。 */
export interface McUsageHistory {
  /** 期間の始まり（ms。`days`の先頭の日の0時）。 */
  since: number;
  /** 期間の終わり（ms。組んだ時刻）。 */
  until: number;
  /** 期間の日（`YYYY-MM-DD`、拡張ホストの地方時）。古い順。 */
  days: string[];
  series: McUsageHistorySeries[];
}

/** 期間別のトークン・費用の集計（Issue #2432）。 */
export type McTokenHistory = LoadedTokenHistory;

/** 会話の終了時のトークン数・費用の予測（Issue #2440）。 */
export type McUsageForecast = LoadedUsageForecast;

/** 処理記録の出力の状態と、送る項目の説明（Issue #2433）。 */
export interface McSpanExport extends SpanExporterStatus {
  items: readonly string[];
  excluded: string;
}

/** MCから変えられる設定（Issue #2162）。キーは`agent.`を除いた設定名。 */
export type McBooleanPrefKey =
  | 'notifications.approvalPending'
  | 'notifications.turnComplete'
  | 'notifications.sound.enabled'
  | 'notifications.sound.turnComplete'
  | 'notifications.sound.approvalPending'
  | 'notifications.sound.handoff'
  | 'notifications.sound.onlyWhenHidden';
export type McNumberPrefKey = 'missionControl.stallMinutes' | 'missionControl.replyWaitMinutes';
export type McPrefKey = McBooleanPrefKey | McNumberPrefKey;

export type McPrefs = Record<McBooleanPrefKey, boolean> & Record<McNumberPrefKey, number>;

/** 絞り込みの中身（webviewの`McFilter`と同じ形）。 */
export interface McFilterSpec {
  repoKey?: string | undefined;
  provider: 'all' | McProvider;
  currentWindowOnly: boolean;
  query: string;
  activity?: McActivity | undefined;
}

/** 名前を付けて保存した絞り込み。`name`は拡張ホストで1行にし、長さを切ってある。 */
export interface McSavedFilter {
  name: string;
  filter: McFilterSpec;
}

/**
 * runの状態の区分（Issue #2150）。`waiting`は一時停止中と計画の承認待ち、`suspended`は中断中、
 * `finished`は終えたrun。
 */
export type McRunState = 'running' | 'waiting' | 'suspended' | 'finished';

/** runのタスク1件。 */
export interface McRunTask {
  taskId: string;
  title: string;
  /** 工程の列の表示名（計画承認待ち・実装・レビューなど）。 */
  stage: string;
  /** 依存待ち・失敗・停止などのバッジの表示名。 */
  badges: string[];
  /** 人の対応が要るバッジがあるか。 */
  warn: boolean;
  done: boolean;
  issueNumber?: number | undefined;
  pullRequestNumber?: number | undefined;
  /** 工程を止められるか（Kanbanの「停止」と同じ条件。Issue #2162）。 */
  canStop?: boolean | undefined;
  /** 工程をやり直せるか（Kanbanの「やり直す」と同じ条件）。 */
  canRetry?: boolean | undefined;
  /** 失敗で終えた実行回（Issue #2413）。無ければ省く。 */
  failures?: McRunFailure[] | undefined;
}

/** 失敗で終えた実行回1件（Issue #2413）。 */
export interface McRunFailure {
  /** 工程のキー。開く要求にそのまま返す。 */
  stage: string;
  stageLabel: string;
  /** 同じ工程の中での実行回の番号（1始まり）。 */
  attempt: number;
  /** 無害化済みの失敗の理由。 */
  reason: string;
  /** 失敗で止めた時刻（ISO8601）。 */
  at: string;
  /** 失敗した時点の会話の最後の項目のid。 */
  callId?: string | undefined;
  /** 戻る会話があるか。 */
  canOpen: boolean;
}

export interface McRequirementTask {
  taskId: string;
  title: string;
  design: string;
  implementationHistory?: { status: string; attemptIds: string[] };
  issueNumber?: number | undefined;
  change: string;
  pullRequestUrl?: string | undefined;
  changeRef?: string | undefined;
}

export interface McRequirementLink {
  taskId: string;
  status: '合格' | '未確認' | '未対応' | '不合格' | '再確認が必要' | '参照切れ';
  records: {
    stage: 'implement' | 'review';
    attemptId: string;
    changeRef: string;
    pullRequestNumber: number;
    result: string;
    evidence: string;
  }[];
  /** タスクの題名・要約・受入基準のsha256先頭16桁。変更前後の比較で入力が同じか見る。 */
  inputDigest: string;
  /** 合否を決めた実行回のIDとモデルとeffort。合否が未確定なら無い。 */
  decidedAttemptId?: string | undefined;
  model?: string | undefined;
  effort?: string | undefined;
  /** runの実行先。比較には使わず表示だけする。 */
  engine: McProvider;
}

export interface McRequirement {
  requirementId: string;
  specRevision: number;
  text: string;
  /** 要件の文言のsha256先頭16桁。判定基準が同じか見る。 */
  criterionDigest: string;
  links: McRequirementLink[];
}

export interface McRequirementCoverage {
  coverage: McRequirement[];
  missing: string[];
  history: McRequirement[];
  tasks: McRequirementTask[];
}

/** run一覧の1行。 */
export interface McRun {
  requirements?: McRequirementCoverage;
  runId: string;
  label: string;
  /** 状態の表示名（実行中・一時停止中・中断中・終了など）。 */
  status: string;
  state: McRunState;
  /** runの進み具合の説明（人の対応待ち・すべて完了など）。 */
  assessment: string;
  workspaceRoot: string;
  /** `workspaceRoot`の末尾の要素。 */
  repoLabel: string;
  engine: McProvider;
  maxParallel: number;
  activeSessions: number;
  halted: boolean;
  /** 開始時刻（ISO 8601）。 */
  startedAt: string;
  inCurrentFolder: boolean;
  taskTotal: number;
  taskDone: number;
  /** 終えたrunでは空（一覧を軽くするため）。 */
  tasks: McRunTask[];
}

/** roadmapから起動するときのフォルダの候補（開いているワークスペースフォルダ）。 */
export interface McRunFolder {
  path: string;
  label: string;
}

export interface McRunsSnapshot {
  /** Kanbanと同じ並び（開いているフォルダのrunが先、それぞれ新しい順）。 */
  runs: McRun[];
  /** 並列上限の最大値。 */
  maxParallelLimit: number;
  folders: McRunFolder[];
}

/** runへの操作（Issue #2150）。`finish`・`suspend`は拡張ホストが確認を出す。 */
export type McRunOp = 'switch' | 'pause' | 'unpause' | 'suspend' | 'resume' | 'finish';

/**
 * runのタスク1件への操作（Issue #2162）。Kanbanの「やり直す」（`retryStage`）と
 * 「停止」（`stopStage`）と同じ。`stop`は拡張ホストが確認を出す。
 */
export type McRunTaskOp = 'retry' | 'stop';

/** roadmap・Issueの一覧の1件。 */
export interface McIssueItem {
  number: number;
  title: string;
  /** `roadmap`ラベルが付いているか。 */
  roadmap: boolean;
}

/** roadmapの着手順（本文のチェックリストの並び）。 */
export interface McRoadmapOrder {
  number: number;
  title: string;
  children: Array<{ number: number; title: string; checked: boolean }>;
}

export interface McIssueListing {
  folder: string;
  roadmaps: McRoadmapOrder[];
  /** OPENのIssue（roadmapを含む）。 */
  issues: McIssueItem[];
}

/** Issue・PR/MRの状態。GitHubとGitLabの語をこの3つに畳む（Issue #2519）。 */
export type McForgeState = 'open' | 'closed' | 'merged';

/** ブラウザー版のIssue・PR/MRの一覧の1件（Issue #2519）。 */
export interface McForgeItem {
  number: number;
  title: string;
  state: McForgeState;
  /** 更新日時（ミリ秒）。取れなければ無い。 */
  updatedAt?: number | undefined;
  /** 下書きのPR/MR。 */
  draft?: boolean | undefined;
}

/** 開いているフォルダーのIssueとPR/MR（各20件まで。Issue #2519）。 */
export interface McForgeListing {
  folder: string;
  host: 'github' | 'gitlab';
  issues: McForgeItem[];
  pulls: McForgeItem[];
  /** Issueだけ取れなかったときの理由。 */
  issuesError?: string | undefined;
  /** PR/MRだけ取れなかったときの理由。 */
  pullsError?: string | undefined;
}

/**
 * roadmap・Issueからの起動。`roadmapIssueNumbers`は1本ずつそのroadmapで起動し（`start_roadmap_orchestrator`
 * と同じ経路）、`issueNumbers`は自由な指示から始めるrunを1本始めて、選んだIssue番号を最初の指示文で渡す。
 */
export interface McIssueStartRequest {
  folder: string;
  engine: McProvider;
  roadmapIssueNumbers: number[];
  issueNumbers: number[];
}

/** 新規セッションの起動先の候補（Issue #2137の1）。 */
export interface McLaunchRepo {
  /** 起動に使う絶対パス（gitのtoplevel、または選んだフォルダ）。 */
  path: string;
  /** `McRepo.key`と同じ形。同じrepoで動いているセッションを数えるのに使う。 */
  key: string;
  label: string;
  /** `workspace`は、VS Codeでいま開いているフォルダー（Issue #2750）。 */
  source: 'workspace' | 'session' | 'recent' | 'history' | 'picked';
}

/**
 * 起動時に選べる設定（Issue #2149の2）。空文字・未指定は「拡張機能の設定のまま」を表す。
 * 承認方針は拡張機能の設定より緩められない（拡張ホストがクランプする）。
 */
export interface McLaunchSettings {
  model?: string | undefined;
  effort?: string | undefined;
  /** Codexは`approvalMode`、Claudeは`permissionMode`の値。 */
  approval?: string | undefined;
  /** `agent.sessionPresets`の`name`。プリセットの値を土台にし、上の3つで上書きする。 */
  preset?: string | undefined;
  /** Claudeのプロファイルのid（Issue #2427）。空は既定のアカウント。起動の既定値には記憶しない。 */
  profile?: string | undefined;
  /**
   * ローカル推論の接続先のidとモデル（Issue #2422）。空は外部のモデル。選ぶとmodel・effort・
   * プリセット・プロファイルは使わない。起動の既定値には記憶しない。
   */
  localEndpoint?: string | undefined;
  localModel?: string | undefined;
}

/** ローカル推論の接続先1件（`agent.localInference.endpoints`。Issue #2422）。 */
export interface McLocalEndpoint {
  id: string;
  label: string;
  baseUrl: string;
  /** 推論が動く場所の、利用者による申告。 */
  runsOn?: string | undefined;
  models: McLocalModel[];
  /** モデルの一覧を取れなかった理由。 */
  error?: string | undefined;
  /** 稼働中のモデルの一覧だけを取れなかった理由（Issue #2436）。 */
  runningError?: string | undefined;
  /** モデルの状態を聞いた時刻（ミリ秒。Issue #2436）。 */
  observedAt: number;
  /** 推論サーバーの状態（Issue #2435）。 */
  server?: McLocalServer | undefined;
}

/** 推論サーバーの状態（Issue #2435）。値の意味は`src/localInference/server.ts`の`ServerView`と同じ。 */
export interface McLocalServer {
  state: 'running' | 'starting' | 'unresponsive' | 'stopped';
  owner?: 'extension' | 'external' | undefined;
  /** 停止の要求に付けて返す。見ていたサーバーと、止めるサーバーが同じかを確かめるのに使う。 */
  generation?: string | undefined;
  /** 利用中の会話の名前（全ウィンドウ）。 */
  users: string[];
  /** この環境で起動と停止ができない理由。 */
  unsupported?: string | undefined;
}

/** 導入済みのモデル1件（Issue #2436）。`src/localInference/modelState.ts`の`LocalModelState`と同じ形。 */
export interface McLocalModel {
  id: string;
  /** モデルの中身を表す値。 */
  digest?: string | undefined;
  status: 'loading' | 'resident' | 'otherVersion' | 'installed' | 'unknown';
  /** 読み込み済みのモデルの使用量と解放予定（Issue #2437）。取れなければ無い。 */
  memory?: McModelMemory | undefined;
}

/** `src/localInference/modelMemory.ts`の`ModelMemory`と同じ形（Issue #2437）。 */
export interface McModelMemory {
  endpointRef: string;
  modelId: string;
  /** デバイスを区別できない実行環境では無い。 */
  deviceId?: string | undefined;
  generation?: string | undefined;
  /** 実行環境が報告した量。報告が無ければ無い（0ではない）。 */
  bytes?: number | undefined;
  /** 解放の予定時刻（ISO 8601）。`residency`が`scheduled`のときだけある。 */
  expiresAt?: string | undefined;
  residency: 'scheduled' | 'indefinite' | 'unknown';
}

/** 会話で使っているローカルのモデル（Issue #2436）。 */
export interface McLocalModelRef {
  endpointId: string;
  modelId: string;
  modelDigest: string;
  /** 会話を始めたときの接続先。照合を終えていなければ無い。 */
  baseUrl?: string | undefined;
}

export interface McPresetRow {
  key: 'model' | 'effort' | 'approvalMode' | 'sandbox' | 'workingDirectory';
  requested: string;
  effective: string;
  reason: string;
  source: string;
  /** 候補の層を優先順位の高い順に並べたもの（Issue #2405）。古い版の拡張ホストでは無い。 */
  sources?: McSettingSource[] | undefined;
  /** 採用された層。どの層も採用されていない（未適用）ときは無い。 */
  winner?: McSettingOrigin | undefined;
}

/**
 * 設定値の出所（Issue #2405）。`workspace`・`user`・`default`はVS Codeの設定の層、
 * `extension`は層の内訳を受け取れなかったときの拡張機能の設定、`cliConfig`はCLIの設定ファイル
 * （settings.json・config.toml）、`cliDefault`はCLIが自分で決める値（拡張機能からは未確認）。
 */
export type McSettingOrigin =
  | 'turnOverride'
  | 'additionalArgs'
  | 'conversation'
  | 'launchTarget'
  | 'preset'
  | 'workspace'
  | 'user'
  | 'default'
  | 'extension'
  | 'cliConfig'
  | 'cliDefault';

/** 設定値の候補1つ。値は拡張ホストでマスク済み。 */
export interface McSettingSource {
  origin: McSettingOrigin;
  label: string;
  value: string;
  /** 採用・上位より優先されるのに採らなかった・下位で隠れた・値なし。 */
  state: 'winner' | 'ignored' | 'shadowed' | 'unset';
  /** 無視・隠れた理由。 */
  note: string;
  /** 「開く」で開ける層か。 */
  openable: boolean;
}

export interface McPresetPreview {
  rows: McPresetRow[];
  revision: string;
}

/** 新規セッションの起動の要求。 */
export interface McLaunchRequest extends McLaunchSettings {
  previewRevision?: string | undefined;
  cwd: string;
  provider: McProvider;
  /** 最初の指示。空なら会話を開くだけにする。 */
  prompt: string;
  /** 別のworktree（`<repo>/.claude/worktrees/`配下）で動かすか。 */
  worktree: boolean;
  /**
   * 開いた会話の入力欄へ入れる下書き（送信しない。Issue #2180のTodoから起動）。`prompt`と
   * 両方は指定しない。
   */
  draft?: string | undefined;
}

/** Antigravityの会話を始める要求（Issue #2653）。指定できる項目がCodex・Claudeと違う。 */
export interface McAntigravityLaunchRequest extends Pick<
  McLaunchRequest,
  'cwd' | 'prompt' | 'worktree' | 'draft'
> {
  provider: 'antigravity';
  /** 無ければCLIの既定。 */
  model?: string | undefined;
  /** 実行モード。無ければCLIの既定。 */
  mode?: string | undefined;
  /** ローカルの推論先（Issue #2671）。`localModel`と組で指定し、`model`とは同時に指定しない。 */
  localEndpoint?: string | undefined;
  localModel?: string | undefined;
}

/** 起動画面で選べるCLIの要求。 */
export type McAnyLaunchRequest = McLaunchRequest | McAntigravityLaunchRequest;

/** Antigravityのモデルの候補1件。 */
export interface McAntigravityModel {
  id: string;
  label: string;
}

/** 期日付きのTodo（Mission Control 段階24。Issue #2180）。ホストのglobalStateに保存する。 */
export interface McTodo {
  /** ホストが振るid。 */
  id: string;
  /** 作業名（1行、1〜200文字）。 */
  title: string;
  /** 期日（ローカル日付の`YYYY-MM-DD`。カレンダーの`calendarDayKey`と同じ書式）。 */
  due: string;
  /** 使うskill（`/`・`$`を付けない名前）。無ければ空文字。 */
  skill: string;
  /** 起動するrepoの絶対パス。無ければ空文字。 */
  repo: string;
  /** 起動するCLI。 */
  provider: McProvider;
  done: boolean;
  createdAt: number;
  updatedAt: number;
}

/** Todoの追加・編集の入力。`id`があれば編集。 */
export interface McTodoInput {
  id?: string | undefined;
  title: string;
  due: string;
  skill: string;
  repo: string;
  provider: McProvider;
}

/** 定型文の保存範囲（Issue #2415）。個人用は全会話、プロジェクト用は会話のrepoKeyごと。 */
export type McTemplateScope = 'personal' | 'project';

/** 会話の入力欄へ挿入する定型文（Issue #2415）。ホストのglobalStateに保存する。 */
export interface McPromptTemplate {
  /** ホストが振るid。 */
  id: string;
  /** 一覧に出す名前（1行）。 */
  title: string;
  /** 挿入する本文。改行や行頭の`/`も文字のまま挿入する（実行しない）。 */
  body: string;
  scope: McTemplateScope;
  /** 保存のたびに1つ増える版。保存時に照合して、別の画面の編集との競合を見つける。 */
  revision: number;
  updatedAt: number;
}

/** 定型文の追加・編集の入力。`id`があれば編集で、`revision`は編集を始めた時の版。 */
export interface McPromptTemplateInput {
  id?: string | undefined;
  revision?: number | undefined;
  title: string;
  body: string;
  scope: McTemplateScope;
}

/**
 * 会話のグループ（Issue #2398）。プロジェクトやCLIをまたいで会話を束ねる。保存するのは名前と
 * 会話の参照（`<provider>:<会話ID>`、ピン留めと同じ形）の順序だけで、題名などは表示のたびに
 * 履歴の一覧と突き合わせて出す。一覧に無い参照は消さずに残し、利用不可として出す。
 */
export interface McSessionGroup {
  /** ホストが振るid。 */
  id: string;
  /** 一覧に出す名前（1行）。 */
  name: string;
  /** 会話の参照。並びが表示の順。 */
  refs: string[];
  /** 保存のたびに1つ増える版。保存時に照合して、別の画面の編集との競合を見つける。 */
  revision: number;
  updatedAt: number;
}

/** グループの作成・編集の入力。`id`があれば編集で、`revision`は編集を始めた時の版。 */
export interface McSessionGroupInput {
  id?: string | undefined;
  revision?: number | undefined;
  name: string;
  refs: string[];
}

/**
 * 参照資料の共有先（Issue #2416）。プロジェクトは会話のrepoKeyで、そのリポジトリの会話なら
 * CLIを問わず使える。会話はCLIと会話IDの組で、その1会話だけが使える。
 */
export type McAllowedRef =
  | { kind: 'project'; repoKey: string }
  | { kind: 'conversation'; provider: 'claude' | 'codex' | 'antigravity'; threadId: string };

/** 参照資料の出所（Issue #2416）。`handoff`はhandoff台帳から取り込んだ要約。 */
export interface McReferenceSource {
  kind: 'manual' | 'handoff';
  /** 引用の見出しに出す出典（1行）。 */
  label: string;
}

/**
 * 複数の会話で使い回す参照資料（Issue #2416）。ホストのglobalStateに保存し、表示・挿入・
 * 送信直前に共有先・期限・取消を照合する。
 */
export interface McSharedReference {
  id: string;
  title: string;
  body: string;
  source: McReferenceSource;
  /** 共有先。空ならどの会話からも使えない。 */
  allowed: McAllowedRef[];
  /** 失効時刻（epoch ms）。過ぎたら挿入も送信もできない。 */
  expiresAt: number;
  /** 共有を取り消した時刻。取り消した資料は戻せない（作り直す）。 */
  revokedAt?: number | undefined;
  /** 保存のたびに1つ増える版。引用には挿入した時の版を残す。 */
  revision: number;
  updatedAt: number;
  /** 送信に使った記録（新しい順、上限あり）。 */
  uses: McReferenceUse[];
}

/** 参照資料を送信に使った記録（Issue #2416）。 */
export interface McReferenceUse {
  provider: 'claude' | 'codex' | 'antigravity';
  threadId: string;
  /** 引用に入っていた版。 */
  revision: number;
  at: number;
}

/** 参照資料の追加・編集の入力（Issue #2416）。`id`があれば編集で、`revision`は始めた時の版。 */
export interface McReferenceInput {
  id?: string | undefined;
  revision?: number | undefined;
  title: string;
  body: string;
  source: McReferenceSource;
  allowed: McAllowedRef[];
  expiresAt: number;
}

/** 送信前に外した引用（Issue #2416）。 */
export interface McRemovedCitation {
  id: string;
  title: string;
  /** `stale`は引用を挿入した後に資料が保存し直された（引用の本文が今の版と違う）。 */
  reason: 'revoked' | 'expired' | 'notAllowed' | 'missing' | 'stale';
}

/** 開始ダイアログのmodelの候補1件。 */
export interface McLaunchModel {
  slug: string;
  label: string;
  /** このmodelで選べるeffort。空ならeffortを選べないmodel。 */
  efforts: string[];
}

/** 開始ダイアログの承認方針の候補1件。 */
export interface McLaunchApproval {
  value: string;
  label: string;
}

/** providerごとの候補。 */
export interface McLaunchProviderChoices {
  models: McLaunchModel[];
  /** modelを選ばないときのeffortの候補。 */
  efforts: string[];
  /** 拡張機能の設定と同じか、それより厳しいものだけ。 */
  approvals: McLaunchApproval[];
  /** 拡張機能の設定の値（「設定のまま」の表示に使う）。 */
  current: { model: string; effort: string; approval: string };
}

/** プリセット1件（`agent.sessionPresets`）。 */
export interface McLaunchPreset {
  name: string;
  provider: McProvider;
  model: string;
  effort: string;
  approval: string;
}

/** repoごとに覚えた前回の選択。 */
export interface McLaunchDefaults extends Omit<
  McLaunchSettings,
  'profile' | 'localEndpoint' | 'localModel'
> {
  provider: McProvider;
}

export interface McLaunchChoices {
  providers: Record<McProvider, McLaunchProviderChoices>;
  presets: McLaunchPreset[];
  /** Claudeのプロファイル（Issue #2427）。無ければ選択欄を出さない。 */
  claudeProfiles?: Array<{ id: string; name: string }> | undefined;
  /** Codexのプロファイル（Issue #2427）。無ければCodexでは選択欄を出さない。 */
  codexProfiles?: Array<{ id: string; name: string }> | undefined;
  /** ローカル推論の接続先（Issue #2422）。登録が無ければ選択欄を出さない。 */
  localEndpoints?: McLocalEndpoint[] | undefined;
  /** `McLaunchRepo.key` → 前回の選択。 */
  defaults: Record<string, McLaunchDefaults>;
}

/**
 * セッションのライフサイクル操作（Issue #2149の1）。`archive`は取り消せる（履歴から
 * archive解除できる）。`delete`は取り消せないので拡張ホストが確認を出す。
 */
export type McLifecycleOp = 'close' | 'archive' | 'delete';

/** ライフサイクル操作の1件ごとの結果。 */
export interface McLifecycleOutcome {
  target: McTarget;
  ok: boolean;
  error?: string | undefined;
}

export type McOpenMode = 'terminal' | 'history' | 'resume';
export type McOpenResult =
  | { kind: 'terminal' | 'resumable' }
  | { kind: 'history'; text: string; status: 'ended' | 'unknown' }
  | { kind: 'unknown'; error?: string };

export interface McOpening {
  windowId: string;
  generation: number;
  status: 'running' | 'ended' | 'unknown';
  resumable: boolean;
}

/** 履歴の1件（Issue #2149の3）。archive済みを含む。 */
export interface McHistoryItem {
  opening?: McOpening;
  provider: SessionProvider;
  threadId: string;
  title: string;
  repoKey: string;
  repoLabel: string;
  cwdFull: string;
  /** 最後に更新された時刻（ms）。不明なら0。 */
  updatedAt: number;
  archived: boolean;
  /** 最初の依頼文（Issue #2178）。外部由来のテキストなので文字列として描くだけにする。 */
  firstPrompt?: string | undefined;
  /** handoffに残ったユーザー発話（最も古いhandoffの最初の1件）。 */
  handoffRequest?: string | undefined;
  /** このセッションのhandoffの件数。 */
  handoffCount?: number | undefined;
  /**
   * 会話記録（transcript / rollout）が消えているか。`true`なら開き直せない（handoff台帳で
   * 本文を読む）。確かめられなかったら無い。
   */
  transcriptMissing?: boolean | undefined;
  /** 分岐元の会話ID（Issue #2399）。同じproviderの会話を指す。CLIの記録にあるときだけ持つ。 */
  forkedFrom?: string | undefined;
}

/**
 * 会話の系列の関係（Issue #2399）。`parent`・`child`は`<provider>:<会話ID>`。`handoff`は引き継ぎ、
 * `fork`は分岐。記録に残った関係だけで、推定したものは含まない。
 */
export interface McLineageEdge {
  parent: string;
  child: string;
  kind: 'handoff' | 'fork';
  /** 引き継いだ・分岐した時刻（ms）。CLIが報告した分岐元には無い。 */
  at?: number | undefined;
  /** 作り直しで放棄した引き継ぎ先（Issue #2742）。 */
  abandoned?: true | undefined;
}

/** 1つの会話からたどった関係。 */
export interface McLineage {
  edges: McLineageEdge[];
  /** 関係が多く、途中までたどって打ち切った。 */
  truncated: boolean;
  /** 記録が大きく、古い関係を読めなかった会話がある。 */
  partial?: boolean;
  /** 分岐元の記録を読めなかったAntigravityの会話がある（Issue #2721）。 */
  forksUnread?: boolean;
}

/**
 * 年表の1項目の文（Issue #2742）。過去の会話から取った外部由来のテキストなので、文字列として
 * 描くだけにする。資格情報らしい文字列は伏せてある。
 */
export interface McLineageText {
  text: string;
  /** 取得元。CLIの会話記録・申し送り・系列ファイル・履歴の題名・HTML報告。 */
  source: 'transcript' | 'note' | 'lineage' | 'title' | 'report';
  /** 元の文の一部だけか（申し送りの抜粋、または長さの上限で切った）。 */
  clipped: boolean;
}

/** 年表の1つの会話の項目（Issue #2742）。どこにも記録が無い項目は持たない。 */
export interface McLineageEntry {
  /** `<provider>:<会話ID>`。 */
  ref: string;
  /** 前の会話から移った時刻（ms）。 */
  startedAt?: number | undefined;
  /** 次の会話へ引き継いだ時刻（ms）。 */
  endedAt?: number | undefined;
  /** 次の会話へ引き継いだ契機。 */
  trigger?: string | undefined;
  request?: McLineageText | undefined;
  answer?: McLineageText | undefined;
  issue?: number | undefined;
  /** 申し送りのファイル名（`handoffOpen`に渡す）。 */
  note?: string | undefined;
  /** 残っているのに読めなかった記録がある。無い項目を「記録なし」と言い切れない。 */
  unread?: true;
}

/**
 * 履歴の本文検索の一致（Issue #2397）。`opening`は一致した行の`McOpening.generation`。抜粋は
 * 外部由来のテキストを1行に均したもの。
 */
export interface McHistorySearchHit {
  opening: number;
  excerpt: string;
  /** 本文中の一致の数（上限で打ち切る）。 */
  count: number;
  /** 最初の一致の文字位置（本文の先頭から）。 */
  offset: number;
  /** 最初の一致が、開いたときに表示する範囲（直近の発話）より前にある。 */
  beyondPreview: boolean;
}

/** 本文検索で読めなかった、または途中までしか読めなかった行。 */
export interface McHistorySearchSkip {
  opening: number;
  reason: string;
}

/** 本文検索の1ページ分の結果。本文や索引は保存しない。 */
export interface McHistorySearchResult {
  /** 要求の`generation`をそのまま返す。webviewは今の世代と違う応答を捨てる。 */
  generation: number;
  /** 新しい検索や一覧の取り直しで打ち切った。`hits`は空。 */
  stale: boolean;
  hits: McHistorySearchHit[];
  skipped: McHistorySearchSkip[];
  /** 前のページまでに返した一致のうち、会話記録を読めなくなった行（`opening`）。抜粋を消す。 */
  revoked?: number[] | undefined;
  /** このページで読んだ行の数と、一覧の行の総数。 */
  scanned: number;
  total: number;
  /** 続きの行（`McOpening.generation`）。無ければ一覧の最後まで読んだ。 */
  nextCursor?: number | undefined;
  /** 続きがある、または読めなかった行がある。 */
  partial: boolean;
}

/** handoff台帳の絞り込み（Issue #2178）。日付はwebviewがローカル時刻で範囲（ms）にする。 */
export interface McHandoffQuery {
  /** 本文の部分一致。 */
  query: string;
  /** セッションid・作業ディレクトリ・ブランチの部分一致。 */
  session: string;
  trigger: 'all' | 'manual' | 'auto';
  fromMs?: number | undefined;
  toMs?: number | undefined;
}

/** handoff台帳の1件。値はすべてhandoffファイル由来（外部由来）で、1行に均してある。 */
export interface McHandoffItem {
  /** ファイル名（開くときの鍵）。 */
  name: string;
  provider?: McProvider | undefined;
  sessionId: string;
  repoKey: string;
  repoLabel: string;
  cwdFull: string;
  branch: string;
  model: string;
  trigger: 'manual' | 'auto' | 'unknown';
  triggerLabel: string;
  /** 生成時刻（ms）。不明なら0。 */
  createdAt: number;
  /** ユーザー発話の最初の1件。 */
  request: string;
  /** 本文で一致した前後。本文で探したときだけ。 */
  snippet?: string | undefined;
}

export interface McHandoffListing {
  items: McHandoffItem[];
  /** 本文以外の条件に合った件数。 */
  total: number;
  /** 上限で打ち切ったか。 */
  truncated: boolean;
}

/** 作業単位の利用枠の消費の概算（窓1つ分。Issue #2177）。 */
export interface McWorkUnitUsage {
  provider: McProvider;
  /** 窓の名前（`5h`・`週`など）。 */
  label: string;
  /** この作業単位に割り当てた使用率の増分の合計（%ポイント）。 */
  percent: number;
}

/**
 * 作業単位1つ（Mission Control 段階21。Issue #2177）。作業履歴（`work-history/*.jsonl`）から
 * `aggregateWorkUnits`（`src/view/workUnits.ts`）が作る。
 *
 * - 単位はIssue番号。Issue番号の無いセッションは、handoffの連鎖でつながったセッションと
 *   同じ単位に入る（連鎖のどこかにIssue番号があればその番号の単位、無ければ連鎖で1単位）。
 *   別々のIssue番号の単位どうしは、番号の無いセッションを挟んでもつながない
 * - 費用・トークンはセッションの累計値の記録なので、セッションごとに「集計する期間内の最大値
 *   − 期間より前の最大値」を出して合計したもの
 */
export interface McWorkUnit {
  /** `issue:<番号>`か、Issue番号の無い連鎖なら`chain:<provider>:<最初のthreadId>`。 */
  key: string;
  /** 代表のIssue番号（単位の中で最も多くのセッションが持つ番号）。無ければ無い。 */
  issue?: number | undefined;
  /** 単位に含まれるIssue番号（昇順）。1つの単位に別々の番号は入れないので、要素は高々1つ。 */
  issues: number[];
  /** 最後に記録されたタイトル（1行化済み）。無ければ空文字。 */
  title: string;
  /** 最後に記録されたブランチ（1行化済み）。 */
  branch?: string | undefined;
  providers: McProvider[];
  /** 最初と最後の記録の時刻（ms）。 */
  firstAt: number;
  lastAt: number;
  /** 記録のあった日（ローカル時刻の`YYYY-MM-DD`、昇順）。 */
  days: string[];
  /** セッションの数（provider＋threadIdで数える）。 */
  sessionCount: number;
  /** 推定費用の合計（USD。Claude Codeだけ）。どのセッションにも無ければ無い。 */
  costUsd?: number | undefined;
  /** トークンの合計（Codexだけ）。どのセッションにも無ければ無い。 */
  tokens?: number | undefined;
  /** 利用枠の消費の概算（provider・窓ごと。消費の多い順）。 */
  usage: McWorkUnitUsage[];
  /** `usage`の`percent`の合計。並べ替えに使う目安で、窓の長さの違いは考えない。 */
  usageScore: number;
}

/** 完了1件あたりの使用量の単位。`tokens`はCodex、`usd`はClaude Codeの推定費用。 */
export type McUnitCostUnit = 'tokens' | 'usd';

/** 完了1件あたりの使用量（Issue #2411）。単位ごとに別に出し、混ぜない。 */
export interface McUnitCost {
  /** 期間内に完了した論理タスクの数。 */
  completed: number;
  /** 完了したタスクの再試行の合計。 */
  retries: number;
  /** 未完了のタスクの数（使用量は別枠）。 */
  unfinished: number;
  /** 完了したタスクのうち、どの単位の使用量も取れなかった件数。 */
  missing: number;
  units: {
    unit: McUnitCostUnit;
    /** 完了1件あたり。算出できないときは無く、`unavailable`に理由が入る。 */
    perTask?: number | undefined;
    countedTasks?: number | undefined;
    /** 算出できない理由: 完了0件 / 欠測あり / 完了タスクにこの単位の使用量が1件も無い。 */
    unavailable?: 'noCompleted' | 'missing' | 'unitAbsent' | undefined;
    /** 未完了のタスクが使った分（完了1件あたりには入れない）。 */
    unfinishedTotal: number;
    /** この単位ではなく別の単位でだけ使用量があった完了タスクの数（除外）。 */
    otherUnitTasks: number;
  }[];
}

/** 作業単位の並べ替えの基準。どれも多い順（`recent`は新しい順）。 */
export type McWorkUnitSort = 'cost' | 'tokens' | 'usage' | 'sessions' | 'period' | 'recent';

/** 作業履歴カレンダーの1日に記録のあったセッション1つ（Issue #2179）。 */
export interface McCalendarSession {
  provider: McProvider;
  threadId: string;
  /** 最後に記録されたタイトル（1行化済み）。無ければ空文字。 */
  title: string;
  issue?: number | undefined;
  branch?: string | undefined;
  /** その日の最初と最後の記録の時刻（ms）。 */
  firstAt: number;
  lastAt: number;
  /** その日の最後の記録がセッションの終了（閉じた・ウィンドウの終了）か。 */
  ended: boolean;
  /** その日に終えたターンの数。 */
  turns: number;
  /** その日に使ったskill（1行化済み、名前順）。 */
  skills: string[];
  /** その日の費用・トークンの増分（累計値の差し引き）。記録が無ければ無い。 */
  costUsd?: number | undefined;
  tokens?: number | undefined;
}

/** 作業履歴カレンダーで使ったskill1つと、その日に使った回数。 */
export interface McCalendarSkill {
  name: string;
  count: number;
}

/**
 * 作業履歴カレンダーの1日（Issue #2179）。日の境目はローカル時刻の0時（`localDay`と同じ）。
 * 費用・トークン・利用枠は`aggregateWorkUnits`をその日の範囲で呼んだ結果の合計。
 */
export interface McCalendarDay {
  /** ローカル時刻の`YYYY-MM-DD`。 */
  day: string;
  sessionCount: number;
  /** その日の作業単位（範囲をその日に絞った`aggregateWorkUnits`の結果）。 */
  units: McWorkUnit[];
  /** その日に使ったskill（回数の多い順）。 */
  skills: McCalendarSkill[];
  costUsd?: number | undefined;
  tokens?: number | undefined;
  /** 利用枠の消費の概算（provider・窓ごとに作業単位の分を合計。多い順）。 */
  usage: McWorkUnitUsage[];
  /** その日に記録のあった全セッション（閉じたものを含む。最初の記録の古い順）。 */
  sessions: McCalendarSession[];
}

/** 作業履歴カレンダーの1か月分。記録の無い日は`days`に入れない。 */
export interface McWorkCalendar {
  year: number;
  /** 1〜12。 */
  month: number;
  days: McCalendarDay[];
}

/** AskUserQuestionの質問1件（`SharedAskUserQuestion`と同じ形）。 */
export interface McQuestion {
  question: string;
  header: string;
  options: Array<{ label: string; description: string }>;
  multiSelect: boolean;
}

/** Codexの問い合わせの入力欄（`SharedPromptField`と同じ形）。 */
export interface McPromptField {
  id: string;
  label: string;
  description: string;
  options: Array<{ value: string; label: string }>;
  multiple: boolean;
  allowOther: boolean;
  required: boolean;
}

/** 承認・質問の全文（`SessionApprovalDetail`と同じ形）。 */
export interface McApprovalDetail {
  requestId: string;
  kind: string;
  title: string;
  detail: string;
  paths: string[];
  decidable: boolean;
  answer?: McAnswerMode | undefined;
  questions?: McQuestion[] | undefined;
  fields?: McPromptField[] | undefined;
  answerBlockedReason?: string | undefined;
}

/** 引き継ぎ確認の中身（`SessionHandoffDetail`と同じ形）。 */
export interface McHandoffDetail {
  requestId: string;
  model: string;
  effort: string;
  reasons: string[];
  trigger: string;
  canReclassify: boolean;
  models: Array<{ slug: string; label: string; efforts: string[] }>;
}

export type McHandoffDecision = 'proceed' | 'repick' | 'reclassify' | 'cancel';

/** 脇道の質問1件の進み具合（`SessionSideQuestion`と同じ形）。 */
export interface McSideQuestion {
  id: string;
  status: 'running' | 'done' | 'failed';
  question: string;
  answer?: string | undefined;
  error?: string | undefined;
}

export interface McTurn {
  /** `tool`はツール呼び出し、`diff`はファイル変更（Issue #2157。詳細ペインで折りたたんで出す）。 */
  role: 'user' | 'agent' | 'tool' | 'diff';
  text: string;
  truncated: boolean;
  /** `tool` / `diff`の見出し（コマンド行・ツール名・変更したファイル）。 */
  title?: string | undefined;
  /** 人の発言の固定のid（Issue #2160）。巻き戻しの起点の指定に使う。 */
  id?: string | undefined;
  /** `tool` / `diff`の実行時間と承認・回答待ち（#2412）。計測していない項目には無い。 */
  timing?: ToolTiming | undefined;
  /** `diff`の操作前後の復元点（#2419）。記録していない項目には無い。 */
  checkpoint?: CheckpointView | undefined;
  /** `tool`が属する子（subagent）の印（Issue #2424）。子に関わらない項目には無い。 */
  children?: McChildRef[] | undefined;
}

/** 子の状態（Issue #2424）。判らないものは`unknown`で、推測で補わない。ホストもこの型を使う。 */
export type McChildStatus = 'running' | 'stopped' | 'completed' | 'unknown';

/** 子（subagent）の印（Issue #2424）。`SessionChildRef`（view/sessionHub.ts）と同じ形。 */
export interface McChildRef {
  id: string;
  eventId: string;
  root?: true | undefined;
  status?: McChildStatus | undefined;
}

// 登録ごとにホストが発行するkeyで対象を引く。画面からパスや承認IDは受け取らない。
export interface McConversation extends ConversationState {
  key: string;
  /** 実行先と認証中のアカウントの表示（Issue #2403）。ホストが解決する。無ければ表示しない。 */
  identity?: ConversationIdentity | undefined;
  capabilities: ConversationAdapter['capabilities'];
}

export interface McConversationView {
  reveal?: boolean;
  type: 'conversations';
  version: number;
  seq: number;
  entries: McConversation[];
  selected: string | undefined;
  pending: string | undefined;
  failure: ConversationFailure | undefined;
  completed: ConversationFeature | undefined;
  subscribed: boolean;
  running: boolean;
  approval: boolean;
  approvalId?: string | undefined;
  pendingIds: string[];
  focusRequest?: string;
  question?: McApprovalDetail;
  output: string;
  /** 選んだ会話に出し続ける警告（Issue #2856）。 */
  warning?: string;
}

export type McConversationAction =
  | { action: 'inspect'; key: string; pendingRequestId: string }
  | { action: 'select'; key: string }
  | { action: 'reload' }
  | {
      action: 'execute';
      key: string;
      expectedRevision: number;
      feature: ConversationFeature;
      pendingRequestId?: string;
      submission?: Extract<McControlAction, { action: 'answerPrompt' }>['submission'];
      text?: string;
    };

/** 議論の開始要求（Issue #2418）。形は`src/roundtable/types.ts`のRoundtableRequestと同じ。 */
export interface McRoundtableRequest {
  discussionId: string;
  topic: string;
  participants: {
    id: string;
    provider: 'claude' | 'codex' | 'antigravity';
    label: string;
    share: 'summary' | 'statements';
    model?: string | undefined;
  }[];
  chair: string;
  roundLimit: number;
  sendLimit: number;
}

/** 系列の年表の行き先。`parent`なら、前の会話の詳細を開く（Issue #2742）。 */
export interface McLineageTarget {
  /** `<provider>:<会話ID>` */
  ref: string;
  focus: 'current' | 'parent';
}

/** 拡張ホスト → webview。 */
export type McHostMessage =
  /** 議論の記録の更新、または失敗（Issue #2418）。 */
  | { type: 'roundtableUpdate'; discussionId: string; record?: RoundtableRecord; error?: string }
  /** 会話画面の帯から、系列の年表を開く（Issue #2742）。 */
  | ({ type: 'openLineage' } & McLineageTarget)
  /** 画面が見えているかの通知（Issue #2336）。見えない間は画面の定期の取り直しを止める。 */
  | { type: 'visibility'; visible: boolean }
  /** `restore`の応答を返した後に、分岐先の起動が失敗した（Issue #2338）。 */
  | { type: 'restoreFailed'; provider: string; threadId: string; message: string }
  | McConversationView
  | { type: 'snapshot'; snapshot: McSnapshot }
  /** 表示中の成果物のファイルが変わった（Issue #2421）。 */
  | { type: 'artifactUpdate'; update: ArtifactUpdate }
  | {
      type: 'controlResult';
      seq: number;
      ok: boolean;
      error?: string | undefined;
      approvals?: McApprovalDetail[] | undefined;
      turns?: McTurn[] | undefined;
      /** `turns`の先頭が会話の何件目か（0始まり）と会話全体の件数（Issue #2157）。古い版は返さない。 */
      turnStart?: number | undefined;
      turnTotal?: number | undefined;
      /** `handoffDetail`の応答。保留が無ければ無い。 */
      handoff?: McHandoffDetail | undefined;
      /** `sideQuestion`・`sideQuestionResult`の応答。 */
      sideQuestion?: McSideQuestion | undefined;
      /** `fileCandidates`の応答（Issue #2158）。会話の作業ディレクトリからの相対パス。 */
      files?: string[] | undefined;
      /** `commandCandidates`の応答（Issue #2158）。 */
      commands?: McSlashCommand[] | undefined;
      /** `capabilities`の応答（Issue #2404）。 */
      capabilities?: CapabilitiesView | undefined;
      /** `childHistory`の応答（Issue #2438）。 */
      childHistory?: ChildHistoryResult | undefined;
      /** `queuedMessages`の応答（Issue #2158）。 */
      queued?: McQueuedMessage[] | undefined;
      /** `sessionSettings`・`changeSetting`の応答（Issue #2159）。 */
      settings?: McSessionSettings | undefined;
      /** `rewindPreview`の応答（Issue #2160）。戻すと変わるファイル。 */
      rewindFiles?: string[] | undefined;
      /** 送信前の照合で使えない引用を外した下書き（Issue #2416）。このときは送っていない。 */
      citationDraft?: string | undefined;
      citationsRemoved?: McRemovedCitation[] | undefined;
    }
  | {
      /** `launchOptions`・`pickFolder`・`launch`への応答（Issue #2137）。 */
      type: 'reply';
      documents?: DocumentScreen | undefined;
      artifact?: ArtifactResult | undefined;
      /** `previews`の応答（Issue #2410）。 */
      portPreview?: PreviewResult | undefined;
      /** `devServers`の応答（Issue #2430）。 */
      devServers?: DevServerResult | undefined;
      /** `candidates`の応答（Issue #2439）。 */
      candidates?: CandidateResult | undefined;
      /** `takeover`の応答（Issue #2428）。 */
      takeover?: TakeoverResult | undefined;
      /** `restore`の応答（Issue #2429）。 */
      restore?: RestoreResult | undefined;
      git?: GitScreen | undefined;
      /** `reviewDiff`の応答（Issue #2519）。 */
      diff?: string | undefined;
      seq: number;
      ok: boolean;
      error?: string | undefined;
      repos?: McLaunchRepo[] | undefined;
      repo?: McLaunchRepo | undefined;
      /** 起動した作業ディレクトリ。worktreeで起動したときはそのパス。 */
      cwd?: string | undefined;
      /** `launch`で起動した会話のID（Issue #2518）。起動した会話を一覧で選ぶのに使う。 */
      threadId?: string | undefined;
      /** `launchOptions`の応答: model・effort・承認方針・プリセットの候補（Issue #2149の2）。 */
      choices?: McLaunchChoices | undefined;
      /** `localEndpoints`の応答（Issue #2436）。 */
      localEndpoints?: McLocalEndpoint[] | undefined;
      /** `antigravityModels`の応答（Issue #2653）。一覧を取れなかった説明は`message`。 */
      antigravityModels?: McAntigravityModel[] | undefined;
      /** `antigravityCapabilities`の応答（Issue #2404）。 */
      capabilities?: CapabilitiesView | undefined;
      /** `antigravityChildHistory`の応答（Issue #2714）。 */
      childHistory?: ChildHistoryResult | undefined;
      /** `antigravityTurns`の応答（Issue #2712）。範囲の意味は`controlResult`と同じ。 */
      turns?: McTurn[] | undefined;
      turnStart?: number | undefined;
      turnTotal?: number | undefined;
      /** `localServer`の応答: 操作の後の状態（Issue #2435）。結果の説明は`message`。 */
      server?: McLocalServer | undefined;
      preview?: McPresetPreview | undefined;
      /** `lifecycle`の応答: 1件ごとの結果（Issue #2149の1）。確認で取りやめたら無い。 */
      outcomes?: McLifecycleOutcome[] | undefined;
      /** `history`の応答（Issue #2149の3）。 */
      opened?: McOpenResult | undefined;
      history?: McHistoryItem[] | undefined;
      /** `history`の応答: 件数の上限で載せなかった古いセッションの数（Issue #2178）。 */
      historyOmitted?: number | undefined;
      /** `historySearch`の応答（Issue #2397）。 */
      historySearch?: McHistorySearchResult | undefined;
      /** `handoffLedger`の応答（Issue #2178）。 */
      handoffs?: McHandoffListing | undefined;
      /** `workUnits`の応答（Issue #2177）。並べ替えはwebviewが行う。 */
      workUnits?: McWorkUnit[] | undefined;
      /** `workUnits`の応答: 完了1件あたりの使用量（Issue #2411）。 */
      unitCost?: McUnitCost | undefined;
      /** `workCalendar`の応答（Issue #2179）。 */
      calendar?: McWorkCalendar | undefined;
      /** `todos`・`todoSave`・`todoDone`・`todoDelete`の応答: 変更後の一覧（Issue #2180）。 */
      todos?: McTodo[] | undefined;
      /** `templates`・`templateSave`・`templateDelete`の応答: 個人用と指定repoKeyの定型文（Issue #2415）。 */
      templates?: McPromptTemplate[] | undefined;
      /** `templateSave`・`templateDelete`で版が合わなかったとき: 保存されている方（消えていれば無い）。 */
      templateConflict?: McPromptTemplate | null | undefined;
      /** 定型文の応答: プロジェクト用に使ったrepoKey。会話のリポジトリが分からなければ`null`。 */
      templateRepo?: string | null | undefined;
      /** `groups`・`groupSave`・`groupDelete`の応答: 変更後のグループの一覧（Issue #2398）。 */
      groups?: McSessionGroup[] | undefined;
      /** `groupSave`の応答: 保存したグループ（新規作成のidを知るため）。 */
      savedGroup?: McSessionGroup | undefined;
      /** `groupSave`・`groupDelete`で版が合わなかったとき: 保存されている方（消えていれば`null`）。 */
      groupConflict?: McSessionGroup | null | undefined;
      /** `lineageEntries`・`lineageDetail`の応答（Issue #2742）。 */
      lineageEntries?: McLineageEntry[] | undefined;
      /** `historyLineage`の応答: 関係と、上限で打ち切ったか（Issue #2399）。 */
      lineage?: McLineage | undefined;
      /** 参照資料の応答（Issue #2416）: 管理の一覧、または指定した会話で使える資料。 */
      references?: McSharedReference[] | undefined;
      /** `referenceSave`などで版が合わなかったとき: 保存されている方（消えていれば`null`）。 */
      referenceConflict?: McSharedReference | null | undefined;
      /** `referenceCite`の応答: 指示欄へ挿入する引用（境界行つき）。 */
      citation?: string | undefined;
      /** `antigravityControl`の送信で、使えない引用を外した下書きと外した引用（Issue #2716）。 */
      citationDraft?: string | undefined;
      citationsRemoved?: McRemovedCitation[] | undefined;
      /** `referenceFromHandoff`の応答: 参照資料の下書き。 */
      referenceDraft?: { title: string; body: string; sourceLabel: string } | undefined;
      /** `issueList`の応答（Issue #2150）。 */
      issues?: McIssueListing | undefined;
      /** `forgeListing`の応答（Issue #2519）。 */
      forge?: McForgeListing | undefined;
      /** `forgeIssueBody`の応答: Issue本文。HTMLとして解釈せず、テキストとして出す。 */
      issueBody?: string | undefined;
      /** run・roadmapの操作の結果の説明（Issue #2150）。 */
      message?: string | undefined;
      /** `pickAttachments`の応答: 画像（Issue #2158）。 */
      attachments?: McAttachment[] | undefined;
      /** `pickAttachments`の応答: 画像以外のファイルの絶対パス。本文へ`@パス`で差し込む。 */
      paths?: string[] | undefined;
      /** `checkAttachmentFiles`の応答: 変わった・消えた・調べられなかった元ファイルのパス（Issue #2402）。 */
      changedFiles?: string[] | undefined;
      /** `usageHistory`の応答（Issue #2176）。 */
      usageHistory?: McUsageHistory | undefined;
      /** `tokenHistory`の応答（Issue #2432）。 */
      tokenHistory?: McTokenHistory | undefined;
      /** `usageForecast`の応答（Issue #2440）。 */
      usageForecast?: McUsageForecast | undefined;
      /** `spanExport`・`setSpanExport`の応答（Issue #2433）。 */
      spanExport?: McSpanExport | undefined;
      providerHealth?: McProviderHealth | undefined;
      /** `configSyncPreview`の応答（Issue #2414）。 */
      configSyncPreview?: McConfigSyncPreview | undefined;
      /** `configSyncApply`の応答（Issue #2414）。 */
      configSyncApplied?: McConfigSyncApplied | undefined;
      /** 画面を比較し直すべきか（宛先がプレビュー後に変わった）。 */
      stale?: boolean | undefined;
    }
  | {
      /** 詳細で選択中のセッションの直近のやり取り（ライブtail。Issue #2137の3）。 */
      type: 'liveTurns';
      target: McTarget;
      ok: boolean;
      error?: string | undefined;
      turns?: McTurn[] | undefined;
      turnStart?: number | undefined;
      turnTotal?: number | undefined;
    };

/** 操作の宛先。 */
export interface McTarget {
  windowId: string;
  provider: McProvider;
  threadId: string;
}

/**
 * 参照資料を使う会話（Issue #2716）。Antigravityは同じ会話idでも作業ディレクトリが違えば別の行に
 * なるので、`cwd`で見分ける。
 */
export type McReferenceTarget =
  McTarget | { provider: 'antigravity'; threadId: string; cwd: string };

/**
 * webview → 拡張ホストの操作。`action`以降の形は`sessionControlMessage.ts`の`parseAction`が
 * 受け付けるものと同じにし、拡張ホスト側は同じ関数で確かめる。
 */
export type McControlAction =
  | { action: 'open' }
  | { action: 'interrupt' }
  | { action: 'pauseLoop' }
  | { action: 'resumeLoop' }
  | { action: 'approvalDetail' }
  /** `before`を付けると、その件数目より前を取る（Issue #2157。古いやり取りを遡る）。 */
  | { action: 'recentTurns'; limit: number; before?: number | undefined }
  | { action: 'send'; text: string; mode?: 'wait' | 'interrupt'; sendId?: string }
  | { action: 'approvalDecision'; approvalRequestId: string; decision: 'accept' | 'decline' }
  | { action: 'answerQuestion'; pendingRequestId: string; answers: Record<string, string[]> }
  | {
      action: 'answerPrompt';
      pendingRequestId: string;
      submission: { action: 'submit' | 'decline'; values: Record<string, string[]> };
    }
  | { action: 'answerTaskRunQuestion'; pendingId: string; text: string }
  | { action: 'handoffDetail' }
  | {
      action: 'handoffDecision';
      handoffRequestId: string;
      decision: McHandoffDecision;
      model?: string | undefined;
      effort?: string | undefined;
    }
  | { action: 'sideQuestion'; text: string }
  | { action: 'sideQuestionResult'; sideQuestionId: string }
  // Issue #2158: Composerの添付・補完・送信キュー
  | { action: 'sendWithAttachments'; text: string; attachments: McAttachment[] }
  | { action: 'fileCandidates'; query: string }
  | { action: 'commandCandidates' }
  // Issue #2404: 会話で使えるスキル・MCPサーバー・ツール・プラグイン
  | { action: 'capabilities' }
  // Issue #2438: 子（subagent）の会話の全文を、末尾からページ単位で読む（読み取りだけ）
  | { action: 'childHistory'; childId: string; cursor?: string | undefined; limit: number }
  | { action: 'queuedMessages' }
  | { action: 'cancelQueued'; index: number; queuedId: string }
  // Issue #2159: 実行中セッションの設定
  | { action: 'sessionSettings' }
  | McSettingChangeAction
  // Issue #2160: 選んだセッションへの操作。clear・巻き戻しはwebviewで確認してから送る
  | { action: 'rename'; name: string }
  | { action: 'fork' }
  | { action: 'pin' }
  | { action: 'unpin' }
  | { action: 'clear' }
  | { action: 'handoff' }
  /** `messageId`は`McTurn.id`（人の発言の固定のid）。表示テキストや位置では指さない。 */
  | { action: 'rewindPreview'; messageId: string }
  | { action: 'rewind'; messageId: string };

/** 設定の変更1件（Issue #2159）。形は`sessionHub.ts`の`parseSessionSettingChange`が確かめる。 */
export type McSettingChangeAction =
  | { action: 'changeSetting'; setting: 'model' | 'effort'; value: string }
  | { action: 'changeSetting'; setting: 'approvalLevel'; value: McApprovalLevel }
  | { action: 'changeSetting'; setting: 'planMode' | 'fastMode'; value: boolean }
  /** 自動圧縮のしきい値（使用率%、1〜99）。`null`はCLIの既定へ戻す（Issue #2417）。 */
  | { action: 'changeSetting'; setting: 'compactThreshold'; value: number | null }
  /** 追加するルートの全体（Issue #2420）。 */
  | { action: 'changeSetting'; setting: 'roots'; value: McSessionRoot[] }
  /** モデルの自動選択（Issue #2426）。`null`は解除。 */
  | { action: 'changeSetting'; setting: 'autoModel'; value: McAutoModelRequest | null };

/** モデルの自動選択の依頼（Issue #2426）。`sessionHub.ts`の`AutoModelRequest`と同じ形。 */
export interface McAutoModelRequest {
  light: string;
  heavy: string;
  /** 1回の依頼の見込み額の上限。通貨は2モデルの単価で決まる。 */
  amount: number;
}

/** モデルの自動選択の設定と履歴（Issue #2426）。`autoModelStore.ts`の`AutoModelSession`と同じ形。 */
export interface McAutoModel {
  /** 有効なときだけある。 */
  settings?:
    { light: string; heavy: string; budget: { amount: number; currency: string } } | undefined;
  /** 新しい順。 */
  history: McAutoModelRecord[];
}

export interface McAutoModelRecord {
  at: number;
  /** `use`は選んで送った、`stop`は送信を止めた、`off`は自動選択を解除した。 */
  kind: 'use' | 'stop' | 'off';
  model?: string | undefined;
  reason: string;
  estimatedCost?: { amount: number; currency: string } | undefined;
}

/** 会話に追加したリポジトリのルート（Issue #2420）。`sessionHub.ts`の`SessionRoot`と同じ形。 */
export interface McSessionRoot {
  path: string;
  access: 'read' | 'write';
}

export type McApprovalLevel = 'ask' | 'auto' | 'full';

/**
 * 実行中セッションの今の設定（Issue #2159）。`sessionHub.ts`の`SessionSettingsDetail`と同じ形。
 *
 * `approvalScope`は承認レベルの変更が効く範囲: `session`はこのセッションだけ（Claude）、
 * `global`はCodex全体の設定（タスク設定を持たない全Codexセッション）、`task`は変えられない。
 */
export interface McSessionSettings {
  model: string;
  effort: string;
  /** 先頭は既定（`slug: ''`）。 */
  models: Array<{ slug: string; label: string; efforts: string[] }>;
  /** 空文字はどのレベルにも当たらない（カスタム）。 */
  approvalLevel: string;
  approvalScope: 'session' | 'global' | 'task';
  planMode: boolean;
  /** 無ければこのセッションで使えない。 */
  fastMode?: boolean | undefined;
  editable: boolean;
  /** 自動圧縮のしきい値（Issue #2417）。無ければこのセッションで使えない。 */
  compaction?: McSessionCompaction | undefined;
  /** 追加したルート（Issue #2420）。無ければこの会話で追加できない。 */
  roots?: McSessionRoot[] | undefined;
  /** この会話のプロファイルの表示名（Issue #2427）。無ければ既定のアカウント。読み取り専用。 */
  profile?: string | undefined;
  /** ローカルの推論先の表示名（Issue #2422）。あればmodelとeffortは変えられない。 */
  localInference?: string | undefined;
  /** ローカルの会話で使うモデル（Issue #2436）。古い版のウィンドウの会話では無い。 */
  localModel?: McLocalModelRef | undefined;
  /** モデルの自動選択（Issue #2426）。無ければこの会話で使えない。 */
  autoModel?: McAutoModel | undefined;
}

/**
 * 会話ごとの自動圧縮のしきい値（Issue #2417）。`sessionHub.ts`の`SessionCompactionDetail`と同じ形。
 *
 * `effective`はどこが圧縮を担うか: `default`はCLIの既定、`extension`は拡張がしきい値で要求、
 * `native`はCLIの自動圧縮が先に走る、`unavailable`は使用率を出せず適用できない。
 */
export interface McSessionCompaction {
  thresholdPercent: number | undefined;
  usedPercent: number | undefined;
  nativePercent: number | undefined;
  effective: 'default' | 'extension' | 'native' | 'unavailable';
  /** 直前の圧縮の要求が失敗した理由。無ければ`undefined`。 */
  lastFailure?: string | undefined;
}

/** 送る画像1件（Issue #2158）。`dataUrl`はpng / jpeg / gif / webpのbase64。 */
export interface McAttachment {
  name: string;
  dataUrl: string;
  /**
   * ファイルから選んだ画像の控え（Issue #2402）。送り直す直前に、元のファイルが変わって
   * いないかを確かめるのに使う。貼り付けた画像とブラウザー版の選択には無い。
   */
  file?: McAttachmentFile | undefined;
}

/** 添付の元ファイルの控え（Issue #2402）。 */
export interface McAttachmentFile {
  path: string;
  mtimeMs: number;
  size: number;
}

/** スラッシュコマンドの候補1件（Issue #2158）。 */
export interface McSlashCommand {
  name: string;
  description: string;
  argumentHint: string;
}

/** 送信キューの1件（Issue #2158）。 */
export interface McQueuedMessage {
  /** 項目の安定したid。取り消しの照合に使う。 */
  id: string;
  text: string;
  truncated: boolean;
  /** 添えた画像の枚数。 */
  attachments: number;
}

export type McWebviewMessage =
  | ({ type: 'conversation'; seq: number } & McConversationAction)
  | { type: 'ready' }
  | { type: 'refreshSnapshot' }
  | ({ type: 'control'; seq: number } & McTarget & McControlAction)
  | { type: 'launchOptions'; seq: number }
  /** ローカルの推論先と、モデルの読み込みの状態を聞き直す（Issue #2436）。 */
  | { type: 'localEndpoints'; seq: number }
  /** 推論サーバーを起動・停止する（Issue #2435）。停止の確認は拡張ホストが出す。 */
  | {
      type: 'localServer';
      seq: number;
      endpointId: string;
      action: 'start' | 'stop';
      generation?: string | undefined;
    }
  /** モデルの取得・削除の画面をVS Codeに出す（Issue #2434）。 */
  | { type: 'manageModels'; seq: number; endpointId: string }
  | ({ type: 'previewPreset'; seq: number } & McLaunchRequest)
  /** 起動値の採用元を開く（Issue #2405）。開く先は拡張ホストが許可表から決める。 */
  | {
      type: 'openSettingSource';
      seq: number;
      provider: McProvider;
      key: McPresetRow['key'];
      origin: McSettingOrigin;
    }
  | { type: 'pickFolder'; seq: number }
  | ({ type: 'launch'; seq: number } & McAnyLaunchRequest)
  /** Antigravityのモデルの候補を聞く（Issue #2653）。時間がかかるので、選んだときだけ聞く。 */
  | { type: 'antigravityModels'; seq: number; cwd: string }
  /** 一覧からAntigravityのタブを操作する（Issue #2654）。 */
  | ({ type: 'antigravityControl'; seq: number } & McAntigravityControl)
  /** Antigravityの会話で使えるスキル・MCPを聞く（Issue #2404）。 */
  | { type: 'antigravityCapabilities'; seq: number; threadId: string; cwd: string }
  /** Antigravityの会話のやり取りを読む（Issue #2712）。 */
  | {
      type: 'antigravityTurns';
      seq: number;
      threadId: string;
      cwd: string;
      limit: number;
      before?: number | undefined;
    }
  /** Antigravityの子の会話の全文を読む（Issue #2714）。 */
  | {
      type: 'antigravityChildHistory';
      seq: number;
      threadId: string;
      cwd: string;
      childId: string;
      cursor?: string | undefined;
      limit: number;
    }
  /** 閉じる・archive・delete（Issue #2149の1）。複数選択はまとめて1件で送る。 */
  | { type: 'lifecycle'; seq: number; op: McLifecycleOp; targets: McTarget[] }
  /** 履歴の一覧を取り寄せる（Issue #2149の3）。絞り込みはwebviewで行う。 */
  | { type: 'history'; seq: number }
  /** 履歴の1件をこのウィンドウで開き直す。 */
  | {
      type: 'openSession';
      seq: number;
      windowId: string;
      sessionId: string;
      generation: number;
      mode: McOpenMode;
    }
  | { type: 'historyOpen'; seq: number; provider: McProvider; threadId: string }
  /**
   * 直前に渡した履歴の一覧の本文を検索する（Issue #2397）。`cursor`は続きの行、`generation`は
   * webviewが検索語を変えるたびに上げる番号。
   */
  | {
      type: 'historySearch';
      seq: number;
      query: string;
      cursor?: number | undefined;
      generation: number;
    }
  /**
   * 会話のグループ（Issue #2398）。一覧・作成と編集・削除。`groupSave`で新しく足す参照は、直前に
   * 渡した履歴の一覧にあるものだけを受ける。`revision`は編集・削除を始めた時の版。
   */
  | { type: 'groups'; seq: number }
  | { type: 'groupSave'; seq: number; group: McSessionGroupInput }
  | { type: 'groupDelete'; seq: number; id: string; revision: number }
  /** 会話の系列の関係を取る（Issue #2399）。`ref`は`<provider>:<会話ID>`。 */
  | { type: 'historyLineage'; seq: number; ref: string }
  /** 年表の行の項目（Issue #2742）。`refs`は経路の会話を古い順に並べたもの。 */
  | { type: 'lineageEntries'; seq: number; refs: string[] }
  /** 年表の1つの会話の詳細（Issue #2742）。CLIの会話記録を読む。 */
  | { type: 'lineageDetail'; seq: number; ref: string }
  | { type: 'handoffLedger'; seq: number; query: McHandoffQuery }
  | { type: 'handoffOpen'; seq: number; name: string }
  /** 作業単位の集計（Issue #2177）。`days`は直近何日分か（0なら保持期間の全部）。 */
  | { type: 'workUnits'; seq: number; days: number }
  /** 作業履歴カレンダーの1か月分（Issue #2179）。`month`は1〜12。 */
  | { type: 'workCalendar'; seq: number; year: number; month: number }
  /** 期日付きのTodo（Issue #2180）。 */
  | { type: 'todos'; seq: number }
  | { type: 'todoSave'; seq: number; todo: McTodoInput }
  | { type: 'todoDone'; seq: number; id: string; done: boolean }
  | { type: 'todoDelete'; seq: number; id: string }
  /**
   * 定型文（Issue #2415）。`repoKey`は選んだ会話のrepoKeyで、プロジェクト用の範囲を決める。
   * 無ければ個人用だけを扱う。`revision`は編集・削除を始めた時の版（保存時に照合する）。
   */
  | { type: 'templates'; seq: number; repoKey?: string | undefined }
  | {
      type: 'templateSave';
      seq: number;
      repoKey?: string | undefined;
      template: McPromptTemplateInput;
    }
  | {
      type: 'templateDelete';
      seq: number;
      repoKey?: string | undefined;
      id: string;
      scope: McTemplateScope;
      revision: number;
    }
  /**
   * 参照資料（Issue #2416）。`usableBy`を付けた一覧と`referenceCite`は、その会話で今使える
   * 資料だけを扱う（ホストが共有先・期限・取消を照合する）。`revision`は始めた時の版。
   * `usableBy`を付けた取消は、応答の一覧もその会話で使える資料に絞る（ブラウザー版はこの形だけ）。
   */
  | { type: 'references'; seq: number; usableBy?: McReferenceTarget | undefined }
  | { type: 'referenceSave'; seq: number; reference: McReferenceInput }
  | {
      type: 'referenceRevoke';
      seq: number;
      id: string;
      revision: number;
      usableBy?: McReferenceTarget | undefined;
    }
  | { type: 'referenceDelete'; seq: number; id: string; revision: number }
  | ({ type: 'referenceCite'; seq: number; id: string; revision: number } & McReferenceTarget)
  | { type: 'referenceFromHandoff'; seq: number; name: string }
  /** 議論の開始（Issue #2418）。`request`はホストが検証する。同意の後に応答し、記録は`roundtableUpdate`で流す。 */
  | { type: 'roundtableStart'; seq: number; request: McRoundtableRequest }
  | { type: 'roundtableCancel'; seq: number; discussionId: string }
  /** ライブtailの対象。`target`が無ければ止める。 */
  | { type: 'watch'; target?: McTarget | undefined; sessionDetail?: boolean | undefined }
  /** レビュー待ちの1ファイルをdiffエディタで開く（Issue #2138の1）。 */
  | ({ type: 'openDiff'; seq: number; path: string } & McTarget)
  /** レビュー待ちの1ファイルの差分を文字で返す（ブラウザー版のページ内表示。Issue #2519）。 */
  | ({ type: 'reviewDiff'; seq: number; path: string } & McTarget)
  | {
      type: 'documentLinks';
      seq: number;
      conversationKey: string;
      expectedRevision: number;
      request: DocumentRequest;
    }
  | {
      type: 'artifacts';
      seq: number;
      conversationKey: string;
      expectedRevision: number;
      request: ArtifactRequest;
    }
  /** プレビュー用ポートの一覧・開く（Issue #2410）。 */
  | {
      type: 'previews';
      seq: number;
      conversationKey: string;
      expectedRevision: number;
      request: PreviewRequest;
    }
  /** 開発サーバーの一覧・起動・停止（Issue #2430）。 */
  | {
      type: 'devServers';
      seq: number;
      conversationKey: string;
      request: DevServerRequest;
    }
  /** 複数案の開始・比較・適用（Issue #2439）。 */
  | { type: 'candidates'; seq: number; request: CandidateRequest }
  /** 担当CLIの交代（Issue #2428）。 */
  | ({ type: 'takeover'; seq: number; request: TakeoverRequest } & McTarget)
  /** 会話とファイルの復元（Issue #2429）。 */
  | ({ type: 'restore'; seq: number; request: RestoreRequest } & McTarget)
  /** 復元の失敗を画面に表示した。届かなければ拡張が通知する（Issue #2338）。 */
  | { type: 'restoreShown'; previewId: string }
  | ({ type: 'gitChange'; seq: number; request: GitRequest } & (
      McTarget | { conversationKey: string }
    ))
  /** レビュー待ちを「確認済み」にする。 */
  | ({ type: 'reviewAck'; seq: number } & McTarget)
  /** runの操作（Issue #2150）。 */
  | { type: 'runOp'; seq: number; op: McRunOp; runId: string }
  /** runの並列上限を変える。 */
  | { type: 'runParallel'; seq: number; runId: string; maxParallel: number }
  /** 新しいrunを始める（`agent.taskRun.start`と同じ）。 */
  | { type: 'runStart'; seq: number }
  /** roadmapの着手順とOPENのIssueを取り寄せる。 */
  | { type: 'issueList'; seq: number; folder: string }
  /** IssueとPR/MRの一覧（状態・更新日時付き）を取り寄せる。ブラウザー版だけが使う（Issue #2519）。 */
  | { type: 'forgeListing'; seq: number; folder: string }
  /** Issue本文（テキスト）を取り寄せる。ブラウザー版だけが使う（Issue #2519）。 */
  | { type: 'forgeIssueBody'; seq: number; folder: string; number: number }
  /** roadmap・Issueからオーケストレータを起動する。 */
  | ({ type: 'issueStart'; seq: number } & McIssueStartRequest)
  /** 再開待ちの会話を開き直す（Issue #2138の3）。 */
  | ({ type: 'resume'; seq: number } & McTarget)
  /** 再開待ちを一覧から外す。 */
  | ({ type: 'resumeDismiss'; seq: number } & McTarget)
  /** ウィンドウのReload。実行中のターンがあれば拡張ホストが件数を出して確かめる。 */
  | { type: 'reloadWindow'; seq: number }
  /** セッションidをクリップボードへコピーする（旧統括ページの「idをコピー」）。 */
  | ({ type: 'copyRef'; seq: number } & McTarget)
  /** 添付するファイルを選ぶ（Issue #2158）。`cwd`はダイアログの初期位置にだけ使う。 */
  | { type: 'pickAttachments'; seq: number; cwd?: string | undefined }
  /**
   * 送り直す前に、添付の元ファイルが選んだ時から変わっていないかを確かめる（Issue #2402）。
   * 拡張ホストは、このウィンドウで選ばせたパスだけを調べる。
   */
  | { type: 'checkAttachmentFiles'; seq: number; files: McAttachmentFile[] }
  /**
   * 許可リスト（`extensionCommands.ts`）の拡張コマンドを実行する（Issue #2161）。送るのは
   * コマンドidだけで、引数は拡張ホストが決める。宛先は、選択中のセッションのproviderを渡す
   * コマンドにだけ付ける。
   */
  | ({ type: 'runCommand'; seq: number; command: string } & Partial<McTarget>)
  /** runのタスク1件への操作（Issue #2162）。 */
  | { type: 'runTaskOp'; seq: number; op: McRunTaskOp; runId: string; taskId: string }
  | {
      type: 'runTaskOpenFailure';
      seq: number;
      runId: string;
      taskId: string;
      stage: string;
      attempt: number;
    }
  /**
   * MCの設定を1つ変える（Issue #2162）。`key`は許可リストと完全一致するものだけ、値の型と
   * 範囲は拡張ホストが確かめる。
   */
  | { type: 'setPref'; seq: number; key: McPrefKey; value: boolean | number }
  /** 絞り込みに名前を付けて保存する。同じ名前があれば上書きする。 */
  | { type: 'saveFilter'; seq: number; name: string; filter: McFilterSpec }
  /** 保存した絞り込みを消す。 */
  | { type: 'deleteFilter'; seq: number; name: string }
  | {
      type: 'providerHealth';
      seq: number;
      sourceId: McProviderHealth['sourceId'];
      refresh: boolean;
    }
  /** 作業履歴から利用枠の推移を組ませる（Issue #2176）。応答は`reply`の`usageHistory`。 */
  | { type: 'usageHistory'; seq: number }
  /** 期間別のトークン・費用の集計（Issue #2432）。応答は`reply`の`tokenHistory`。 */
  | {
      type: 'tokenHistory';
      seq: number;
      /** `YYYY-MM-DD`。 */
      from: string;
      to: string;
      /** IANAのタイムゾーン名。 */
      timeZone: string;
      modelId?: string | undefined;
    }
  /** 会話の終了時の予測（Issue #2440）。応答は`reply`の`usageForecast`。 */
  | { type: 'usageForecast'; seq: number }
  /** 処理記録の出力の状態（Issue #2433）。応答は`reply`の`spanExport`。 */
  | { type: 'spanExport'; seq: number }
  /** 処理記録の出力を変える。有効にするときは、拡張ホストが送信先と項目を見せて確かめる。 */
  | { type: 'setSpanExport'; seq: number; enabled: boolean; endpoint: string }
  /** 設定の同期の比較（Issue #2414）。何も書かない。応答は`reply`の`configSyncPreview`。 */
  | { type: 'configSyncPreview'; seq: number; from: McConfigCli; to: McConfigCli }
  /**
   * 設定の同期の反映（Issue #2414）。拡張ホストが確認ダイアログを出し、宛先の版と選択idを
   * 確かめてから書く。応答は`reply`の`configSyncApplied`。
   */
  | {
      type: 'configSyncApply';
      seq: number;
      from: McConfigCli;
      to: McConfigCli;
      destVersion: string;
      selectedIds: string[];
    };
