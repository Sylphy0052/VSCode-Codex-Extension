/**
 * オーケストレータモード（Issue #1505）のController側の状態。自由な指示をタスクへ分解し、
 * 各タスクを5つの工程（Issue計画 → Issue作成 → 実装とPR作成 → レビュー → mergeとcleanup）で
 * 進める。1工程＝1セッション系列で、工程ごとに実行回（attempt）を持つ。
 *
 * 状態の正本はこのファイルの型で表すControllerの状態だけとする。Orchestratorの会話履歴や
 * 工程セッションの自己申告は正本にしない。工程セッションからの報告は`checkStageReport`で
 * 現在の実行（`executionId`）・工程・実行回（`attemptId`）に一致するものだけを受け付け、
 * 自動引き継ぎ前の古いセッションから遅れて届いた報告で状態が変わらないようにする。
 *
 * ロードマップ実行（Issue #1465、廃止: Issue #1623）とは別の型にしていた。あちらはノードの
 * キーがIssue番号で1ノード＝1セッション系列を前提にしており、共通化すると#1465の退行
 * リスクが大きかったため。遷移関数はすべて純粋関数で、変化が無ければ同じ参照を返す。
 * 永続化は`taskRunStore.ts`が担う。`workspaceState`は素の`JSON`を通るため`Record`で持ち、
 * キーは`taskId`（`T1`、`T2`…）だけに限る（`__proto__`等の危険なキーが入らない）。
 */
import type { MergeRepository } from './taskMergeEvidence';
import {
  requirementsOf,
  sharedRevisions,
  versionRequirements,
  type Requirement,
  type RequirementRef,
  type RequirementReport,
  type RequirementResult,
} from './taskRequirements';
import { digestLedger, type LedgerDigest } from '../secondOpinion/ledger';
import { redactCredentials } from '../secondOpinion/redact';
import { readTaskRunGoal } from './taskRunGoal';
import type { OptimizeSummary } from './optimizeLedger';
import type { OptimizeRequest } from './optimizeRequest';
import type { OptimizeLoopState } from './optimizeLoop';
import { sameOptimization, type OptimizationSpec } from './optimizeSpec';
import type { TaskMetricsTally } from './runMetrics';
import { stripControlChars } from './sanitize';
import { sanitizeInlineText } from './untrustedText';
import type { RoadmapScopeSelection } from './taskRunRoadmapScope';
import type { MergeRetentionApproval } from './taskMergeRetention';

/** 工程セッションの実行エンジン。runの開始時に1つ選び、全工程で共通にする。 */
export type TaskRunEngine = 'codex' | 'claude';

/** 並列上限として受け付ける最大値。 */
export const MAX_TASK_RUN_PARALLEL = 8;

/** runの表示名の上限（文字数）。 */
export const TASK_RUN_TITLE_MAX_LENGTH = 80;

/** 工程。この順に進む。 */
export const TASK_STAGES = [
  'issuePlan',
  'issueCreate',
  'implement',
  'review',
  'mergeCleanup',
] as const;
export type TaskStage = (typeof TASK_STAGES)[number];

/** 依存先のタスクが終わるまで始めない工程。コードに依存しない工程は依存に関係なく進める。 */
export const DEPENDENCY_GATED_STAGES: readonly TaskStage[] = ['implement'];

/**
 * 工程の状態: 未着手 / 実行中 / 止まっている / 終わった / 飛ばした。
 * 既存のIssue番号を指定したタスクは「Issue計画」「Issue作成」を飛ばす。
 */
export type StageStatus = 'notStarted' | 'running' | 'halted' | 'done' | 'skipped';

/**
 * タスクの注意: なし / ユーザー判断待ち / 要対応（報告が完了条件を満たさない、報告なしに
 * セッションが終わった） / 失敗 / 停止処理中 / 停止。
 */
export const TASK_ATTENTIONS = [
  'none',
  'awaitingUser',
  'needsAction',
  'failed',
  'stopping',
  'stopped',
] as const;
export type TaskAttention = (typeof TASK_ATTENTIONS)[number];

/** 実行回の種類。最初の実行、自動引き継ぎで替わったセッション、やり直しを別の実行回にする。 */
export type StageAttemptKind = 'initial' | 'handoff' | 'retry';

/** モデルのセッションを開かず、コードで行う工程（Issue #2339）。設定の判断を待たない。 */
export function isCodeStage(stage: TaskStage): boolean {
  return stage === 'issueCreate';
}

/** 起票前のIssueの下書き。 */
export interface IssueDraft {
  title: string;
  body: string;
  /** 下書きを作ったときのoriginのリポジトリ。保存した古いrunには無い。 */
  repository?: MergeRepository;
}

/** `issueCreate`の実行回に残す設定。モデルを使わないので、modelとeffortはKanbanに出す代替の表示。 */
function codeStageDecision(decidedAt: string): StageDecision {
  return {
    model: 'コード',
    effort: '-',
    reason: '下書きをコードで起票する（モデルを使わない）',
    instruction: undefined,
    recommended: undefined,
    decidedAt,
  };
}

/** 工程を始める前にOrchestratorが決めた設定。判断の記録としてKanbanから見られるように残す。 */
export interface StageDecision {
  model: string;
  effort: string;
  /** Orchestratorが選んだ理由。外部由来（LLMの出力）のテキスト。 */
  reason: string;
  /** 工程への追加の指示。外部由来（LLMの出力）のテキスト。 */
  instruction: string | undefined;
  /** Controllerが示した推奨値。求めていなければ`undefined`。 */
  recommended: { model: string; effort: string } | undefined;
  /** ISO8601。 */
  decidedAt: string;
}

export interface StageAttempt {
  /** 実行中の再計画で、古い報告が新しい条件を満たさないようにする。 */
  requirementRefs?: readonly RequirementRef[];
  requirementReport?: RequirementReport;
  attemptId: string;
  kind: StageAttemptKind;
  /** ISO8601。 */
  startedAt: string;
  /** ISO8601。現在の実行回なら`undefined`。 */
  endedAt: string | undefined;
  /** この実行回を担うセッションタブの識別子。まだ開いていなければ`undefined`。 */
  sessionRef: string | undefined;
  /** この実行回で使った設定。自動引き継ぎの実行回は前の実行回の設定を引き継ぐ。 */
  decision: StageDecision;
  /**
   * ウィンドウの再読み込みの後に同じ会話を開き直した回数（Issue #1670）。上限を超えたら開き直さずに
   * 止める。追加前に保存したrunには無い（0回として扱う）。
   */
  reloadResumes?: number;
  /**
   * この実行回で工程が失敗・要対応で止まったときの記録（Issue #2413）。タスクの`failure`は
   * やり直すと消えるため、実行回ごとに残して失敗した呼び出しへ戻れるようにする。追加前に
   * 保存したrunと、失敗せずに終えた実行回には無い。
   */
  failure?: StageAttemptFailure;
}

/** 実行回の失敗の記録（Issue #2413）。会話の本文は持たず、理由と会話内の位置だけを残す。 */
export interface StageAttemptFailure {
  /** 止めた理由。タスクの`failure`と同じ文。外部由来の文を含みうる。 */
  reason: string;
  /** 失敗で止めた時刻（ISO8601）。 */
  at: string;
  /** 止めた時点で会話の最後にあった項目のid。取れなければ`undefined`。 */
  callId: string | undefined;
}

export interface TaskStageRecord {
  status: StageStatus;
  attempts: readonly StageAttempt[];
  /**
   * Controllerが受け付け、並列枠（mergeとcleanupはmergeの鍵も）の空きを待っている設定。
   * 工程を始めると実行回へ移して`undefined`に戻す。
   */
  pendingDecision: StageDecision | undefined;
  /** ISO8601。終わっていなければ`undefined`。 */
  completedAt: string | undefined;
}

/** レビュー工程の結果。 */
export interface StageReviewResult {
  /** 外部由来（LLMの出力）のテキスト。 */
  summary: string;
  /** 直さずに残した指摘。外部由来のテキスト。 */
  remainingFindings: readonly string[];
  /** high・mediumの指摘を残さずに終わった。 */
  passed: boolean;
  /**
   * `summary`から読んだ台帳の集計（Issue #2192）。`completeStage`が拡張側で計算する（LLMには書かせない）。
   * 追加前に保存したrunには無い（`undefined`は「集計していない」で、「台帳なし」とは区別する）。
   */
  ledger?: ReviewLedgerState;
}

/**
 * review工程の報告から読んだ台帳（Issue #2192）。`kind`で分け、後から状態を足せるようにしてある。
 * - none: 報告に台帳が無い、または読めなかった（工程は完了として記録する）
 * - parsed: 台帳を読めた
 */
export type ReviewLedgerState = { kind: 'none' } | { kind: 'parsed'; digest: LedgerDigest };

/** タスクに保存する工程報告の`summary`の上限（Issue #2192）。報告の上限より短く切る。 */
export const MAX_STORED_STAGE_SUMMARY_LENGTH = 1000;

/** 後片付けの工程が報告する「後続への申し送り」の長さの上限（Issue #2238）。 */
export const MAX_HANDOFF_NOTE_LENGTH = 1000;

/**
 * 工程の一時停止の段階（Issue #1629）。
 * - requested: 受け付けた。進行中のターンが終わるのを待っている（セッションはまだ動いている）
 * - paused: セッションを閉じた。並列枠を使わない
 * - resuming: 再開を受け付けた。並列枠と資源の保留が空くのを待っている
 */
export type TaskStagePausePhase = 'requested' | 'paused' | 'resuming';

/** `failure`が無いまま失敗で止めたときに、実行回の記録へ入れる定型文（Issue #2413）。 */
export const NO_FAILURE_REASON = '理由の記録がありません';

/**
 * 工程を再読み込みが原因で止めた印（Issue #2225）。
 * - `reload`: 止めたままにする（自動でやり直さない）
 * - `reloadRetry`: このウィンドウがrunの専有権を取れたら、自動でやり直す
 */
export type TaskHaltCause = 'reload' | 'reloadRetry';

/** 一時停止の理由（Orchestratorが書く）の上限。 */
export const MAX_PAUSE_REASON_LENGTH = 200;

/**
 * 実行中の工程の一時停止（Issue #1629）。工程は`running`のまま、実行回（`currentAttemptId`と
 * `sessionRef`）も残し、再開では同じ会話を開き直す。実行回を閉じると一緒に消える。
 */
export interface TaskStagePause {
  /** 一時停止の理由。外部由来（LLMの出力）のテキスト。表示やプロンプトへ入れるときは無害化する。 */
  reason: string;
  phase: TaskStagePausePhase;
  /** ISO8601。 */
  requestedAt: string;
  /** ISO8601。セッションを閉じた時刻。 */
  pausedAt?: string | undefined;
  /**
   * ウィンドウの再読み込みで工程セッションが終わった一時停止（Issue #1670）。`resuming`のまま置き、
   * run全体が止まっていても開き直す。人が一時停止へ戻したら外す。
   */
  reload?: true | undefined;
  /**
   * 再読み込み後の自動再開で、この開き直しを回数（`reloadAttempts`）に数え済み（Issue #2231）。
   * 開き直しが会話の記録の欠落で失敗して始め直すとき、同じ再読み込みで二重に数えないために使う。
   */
  reloadCounted?: true | undefined;
}

/** 1つのタスク。runの中でタスク1件につき1つだけ作る。 */
export interface OrchestratedTask {
  taskId: string;
  /** 外部由来（LLMの出力）のテキスト。表示やプロンプトへ入れるときは`formatUntrusted`等を通す。 */
  title: string;
  /** 目的の要約。外部由来のテキスト。 */
  summary: string;
  /** 受入基準の案。外部由来のテキスト。 */
  acceptanceCriteria: readonly string[];
  requirements?: readonly Requirement[];
  requirementHistory?: readonly Requirement[];
  /** 依存するタスクの`taskId`。「実装とPR作成」だけに効く。 */
  dependsOn: readonly string[];
  /** 計画の時点で指定された既存のIssue番号。 */
  existingIssueNumber: number | undefined;
  /**
   * ロードマップで完了済みの子Issueとして置いたタスク（Issue #1623）。全工程を飛ばした状態で作り、
   * 依存先としてだけ使う。`hasStarted`は偽になるが、計画からは外せない（`withCarriedTasks`が戻す）。
   */
  completedInRoadmap?: true;
  /**
   * 承認した計画に今の内容で入っている（Issue #2028）。計画を出し直して承認待ちに戻っても、
   * これが付いたタスクは工程を進める。新しいタスクと内容を変えたタスクには付かない。
   * 追加前に保存したrunには無いが、直前のrunが`approved`なら`proposeTaskPlan`が承認済みとみなす。
   */
  planApproved?: true;
  /**
   * 最適化の仕様（Issue #2106）。持つタスクを含む計画は、人がKanbanで承認したときだけ承認済みになる。
   * 外部由来（LLMの出力）のテキストを含む。コマンドは承認済みの値だけを実行する。
   */
  optimization?: OptimizationSpec;
  /**
   * 一度でも`optimization`を持ったタスク（Issue #2106）。仕様を外して出し直しても、通常のタスクとして
   * Reflexの自動承認で進めさせないため、外した後も残す。
   */
  hadOptimization?: true;
  /** 最適化の台帳の要約（試行の数・基準値・最良値・最良のcommit）。台帳の本体はglobalStorageのファイル。 */
  optimizeSummary?: OptimizeSummary;
  /** 最適化のループの状態（Issue #2111）。試行の回数・経過時間・最良の候補・伸び止まりなど。 */
  optimizeLoop?: OptimizeLoopState;
  executionId: string;
  stages: Record<TaskStage, TaskStageRecord>;
  /** 報告を受け付ける実行回。実行中のセッションが無ければ`undefined`（どの報告も受け付けない）。 */
  currentAttemptId: string | undefined;
  attention: TaskAttention;
  /** `attention`が`needsAction`・`failed`のときの理由。 */
  failure: string | undefined;
  /**
   * 工程を止めた原因（Issue #2033）。`attention`が`stopped`のとき、再読み込みで止めたものだけ値が入り、
   * 人が止めたものは`undefined`。追加前に保存したrunには無く、`isReloadHalt`が停止理由の文言で読み替える。
   */
  haltCause?: TaskHaltCause | undefined;
  /**
   * 再読み込みの後に会話を開き直した・工程をやり直した回数（Issue #2225）。工程ごとに持ち、試行を
   * 作り直しても残す。工程が完了したら消す。
   */
  reloadAttempts?: Partial<Record<TaskStage, number>> | undefined;
  /** 「Issue計画」の成果。外部由来のテキスト。 */
  issueDraft: IssueDraft | undefined;
  /** 「Issue作成」の成果、または既存のIssue番号。 */
  issueNumber: number | undefined;
  worktreePath: string | undefined;
  branch: string | undefined;
  pullRequest: { number: number; url: string } | undefined;
  review: StageReviewResult | undefined;
  mergeRetentionApproval?: MergeRetentionApproval;
  /**
   * 工程報告（`done`）の`summary`（Issue #2192）。工程ごとに最後の報告だけを残し、
   * `MAX_STORED_STAGE_SUMMARY_LENGTH`で切る。外部由来（LLMの出力）のテキスト。追加前に保存したrunには無い。
   */
  stageSummaries?: Partial<Record<TaskStage, string>>;
  /**
   * 後片付けの工程が報告した「後続への申し送り」（分かったこと・崩れた前提。Issue #2238）。
   * `MAX_HANDOFF_NOTE_LENGTH`で切る。外部由来（LLMの出力）のテキスト。merge後の見直しの促しへ囲って載せる。
   */
  handoffNote?: string;
  /**
   * 工程セッションが`ask_orchestrator`で尋ねた質問（新しい順ではなく受け付けた順）。
   * 追加前に保存したrunには無い。操作は`taskRunQuestions.ts`。
   */
  questions?: readonly StageQuestion[];
  /**
   * 工程の失敗とレビュー後の残った指摘で開いた判断の関門（開いた順）。追加前に保存したrunには
   * 無い。操作は`taskRunGates.ts`。
   */
  gates?: readonly StageGate[];
  /** レビュー後に実装へ差し戻した回数。追加前に保存したrunには無い（0回として扱う）。 */
  reviewRounds?: number;
  /** runごとの指標（Issue #2081）のうち、刈られて後から数えられなくなる件数。 */
  metricsTally?: TaskMetricsTally;
  /** 実行中の工程の一時停止（Issue #1629）。一時停止していなければ`undefined`。 */
  pause?: TaskStagePause | undefined;
  /**
   * mergeせずに完了にした記録（Issue #1851）。重複・取り下げのように、PRをmergeしないと決めたタスク。
   * 追加前に保存したrunには無い。
   */
  closedWithoutMerge?: TaskClosure | undefined;
  /** ISO8601。 */
  updatedAt: string;
}

/** mergeせずに完了にした理由の上限。 */
export const MAX_CLOSE_REASON_LENGTH = 300;

/** mergeせずに完了にした記録（Issue #1851）。 */
export interface TaskClosure {
  /** 完了にした理由。外部由来（LLMの出力・人の入力）のテキスト。表示やプロンプトへ入れるときは無害化する。 */
  reason: string;
  by: ExternalStageDecider;
  /** ISO8601。 */
  at: string;
}

/**
 * 関門の種類: レビューの後に残った点がある / 工程が失敗・要対応で止まった / 最適化（Issue #2106） /
 * 着手条件（Issue #2222。本文に着手条件があるIssue、または着手条件で外したタスクに依存する）。
 */
export type StageGateKind = 'reviewFindings' | 'stageFailed' | 'optimization' | 'startCondition';

/**
 * 最適化の関門（Issue #2106）を立てた理由。`baselineFailed`（基準値の計測失敗）では`proceed`は測り直しを
 * 意味し、`sendBack`は選べない。
 */
export type OptimizeGateReason =
  'baselineFailed' | 'treeMismatch' | 'worsenedAfterReview' | 'preMergeFailed';

/**
 * 関門の決着: 実装へ差し戻す / 残った点を承知で進める / 同じ工程をやり直す /
 * mergeせずに完了にする（Issue #1851）。
 */
export type StageGateChoice = 'sendBack' | 'proceed' | 'retry' | 'close';

/**
 * 関門の状態。`judging`はReflexの判定中、`awaitingOrchestrator`はオーケストレーターの判断待ち
 * （回答者判定でオーケストレーターが決めてよいとされた。Issue #1708）、`awaitingUser`は
 * ユーザーの判断待ち。
 */
export type StageGateStatus = 'judging' | 'awaitingOrchestrator' | 'awaitingUser' | 'resolved';

/** 関門の決着・質問の回答を誰が出したか。 */
export type StageDecider = 'reflex' | 'orchestrator' | 'user';

/** 工程の外から関門を決着させ、質問へ答える側（Reflexは工程の中で決めるので含まない）。 */
export type ExternalStageDecider = Exclude<StageDecider, 'reflex'>;

export interface StageGate {
  gateId: string;
  kind: StageGateKind;
  /** 関門を開いた工程（`reviewFindings`なら`review`、`stageFailed`なら止まった工程）。 */
  stage: TaskStage;
  status: StageGateStatus;
  /** 残った指摘の一覧、または止まった理由。外部由来のテキストを含む。 */
  detail: string;
  /** Reflexの判定の要約（人へ回した理由を含む）。 */
  reflexSummary: string | undefined;
  resolution: { choice: StageGateChoice; by: StageDecider; at: string } | undefined;
  /** `stageFailed`の関門のうち、人だけが決着できるもの（Issue #2339）。 */
  humanOnly?: true;
  /** `optimization`の関門だけ。立てた理由（Issue #2106）。 */
  optimizeReason?: OptimizeGateReason;
  /**
   * `startCondition`の関門のうち、Issue（本文・ロードマップの行）の着手条件で立てたものだけ。その
   * Issue番号（Issue #2222）。依存先を外したことで立てた関門には無い。
   */
  startConditionIssue?: number;
  /**
   * `startCondition`の関門のうち、依存先を外したことを扱うもの。外した依存先の`taskId`で、「満たした」の
   * 決着はここに載る依存先にだけ効く（Issue #2226）。
   */
  excludedDependencies?: readonly string[];
  /**
   * `startCondition`の関門のうち、本文を取得できずに立てたもの。着手条件を確かめ直す操作で読み直し、
   * 内容を書き換える（Issue #2226）。
   */
  startConditionUnreadable?: boolean;
  /** ISO8601。 */
  openedAt: string;
}

/**
 * 質問の状態。`judging`はReflexの判定中、`awaitingOrchestrator`はオーケストレーターの判断待ち
 * （Issue #1708）、`awaitingUser`はユーザーの判断待ち。回答済み・取り消し済みは変えない。
 */
export type StageQuestionStatus =
  | 'judging'
  | 'awaitingOrchestrator'
  | 'awaitingUser'
  | 'answeredByReflex'
  | 'answeredByOrchestrator'
  | 'answeredByUser'
  | 'cancelled';

export interface StageQuestion {
  questionId: string;
  stage: TaskStage;
  attemptId: string;
  question: string;
  reason: string;
  options: readonly string[];
  recommended: string | undefined;
  blocking: boolean;
  evidence: string | undefined;
  status: StageQuestionStatus;
  /** Reflexの判定の要約（人へ回した理由を含む）。 */
  reflexSummary: string | undefined;
  answer: string | undefined;
  /** ISO8601。 */
  askedAt: string;
  answeredAt: string | undefined;
  /**
   * ユーザーだけが答える質問（危険語・ユーザーが決めるescalationを含む、またはオーケストレーターが
   * ユーザーへ回した）。Orchestratorが答えようとしても回答者を判定し直さない（Issue #1763）。
   */
  userOnly?: true;
  /** 質問したエージェントが付けたescalationの説明（`describeEscalations`）。回答者を判定し直す材料に使う。 */
  escalationNote?: string;
  /**
   * 答えずに考え直しを求めた質問だけ。外れていると判定した観点（Issue #2237）。同じ実行回で
   * 2回目の再考をさせない判定と、再考させた件数の数え上げに使う。
   */
  reconsidered?: readonly StageReconsiderPerspective[];
}

/** 工程の質問を照らす観点（Issue #2237）: runの目的 / 台帳の却下した案 / taskの範囲。 */
export type StageReconsiderPerspective = 'goal' | 'rejected' | 'scope';

/** 計画の状態: Orchestratorが作成中 / ユーザーの承認待ち / 承認済み。 */
export type TaskPlanStatus = 'drafting' | 'awaitingApproval' | 'approved';

/**
 * 直近の計画提案に対するReflex判定の記録（Issue #1554）。設定で自動承認を無効にした場合や、
 * 判定より先に検証で計画が拒否された場合は判定を試みないため`undefined`のまま
 * （`TaskRun.planReview`）。Kanbanで自動承認の有無と理由を見せるために持つ。
 */
export interface TaskPlanReview {
  /** Reflexが「妥当」を閾値以上で答え、承認まで進めた。 */
  autoApproved: boolean;
  /** Reflexの判定の要約（人へ回した理由を含む）。Reflexまで進まなかったときはその旨。 */
  summary: string;
  /** ISO8601。 */
  reviewedAt: string;
  /**
   * 承認した（承認を試みた）主体（Issue #2073）。`agent.taskRun.planApproval.mode=orchestrator`の
   * `approve_plan`が3段を通した記録にだけ付く。無いときは従来どおりReflexの自動承認の記録。
   */
  approver?: 'orchestrator';
  /** Orchestratorの自己確認（確認した項目と結論）。`approver`があるときだけ。 */
  selfCheck?: string;
  /** セカンドオピニオンの結果。`approver`があり、そこまで進んだときだけ。 */
  secondOpinion?: TaskPlanSecondOpinion;
}

/**
 * 計画を承認する主体（設定`agent.taskRun.planApproval.mode`。Issue #2073）。`human`は人がKanbanで
 * 承認する（既定）。`orchestrator`は`approve_plan`が3段（自己確認・セカンドオピニオン・Reflex）を
 * 通した計画をOrchestratorが承認する。
 */
export type PlanApprovalMode = 'human' | 'orchestrator';

/** 計画のセカンドオピニオン（独立した別のheadless CLIによるレビュー）の結果。 */
export interface TaskPlanSecondOpinion {
  /** `valid`=妥当 / `wrong`=誤りがある / `unknown`=判定不能（時間切れ・不正な出力等）。 */
  verdict: 'valid' | 'wrong' | 'unknown';
  /** 指摘の短い一覧。`valid`のとき空のこともある。 */
  findings: readonly string[];
}

export const TASK_RUN_SCHEMA_VERSION = 1;

/** Controllerの実行（run）。1ワークスペースにつき実行中は1つ。 */
export interface TaskRun {
  schemaVersion: typeof TASK_RUN_SCHEMA_VERSION;
  runId: string;
  /** ワークスペースフォルダの絶対パス。mergeの鍵のキーにもする。 */
  workspaceRoot: string;
  engine: TaskRunEngine;
  /**
   * runの会話を開くClaudeのプロファイルID（Issue #2427）。省略なら既定のアカウント。任意項目なので
   * スキーマ版は上げない（古い版は読み飛ばし、既定のアカウントで開く）。
   */
  profileId?: string;
  maxParallel: number;
  /** ISO8601。 */
  startedAt: string;
  /** 実行中は`undefined`。 */
  finishedAt: string | undefined;
  /**
   * 人がrunを中断した時刻（ISO8601、Issue #1560）。中断中は動いているrunとして数えず、同じフォルダで
   * 新しいrunを始められる。再開すると外す。項目の無い保存データは中断していないと読む。
   */
  suspendedAt?: string;
  /**
   * 人が付けた表示名（Issue #1561）。1行へ均して保存する。無いときの表示は`taskRunLabel`が決める。
   * 項目の無い保存データは名前なしと読む。
   */
  title?: string;
  planStatus: TaskPlanStatus;
  /** 着手順（計画の並び）の`taskId`。 */
  taskOrder: readonly string[];
  /** キーは`taskId`。 */
  tasks: Record<string, OrchestratedTask>;
  /** 次に採番する`taskId`の番号。削除したタスクの番号を使い回さない。 */
  nextTaskNumber: number;
  /** 人がrun全体を止めた。真の間は新しい工程を始めない。 */
  haltedByUser: boolean;
  /** Orchestratorセッションを開いた回数。開くたびに+1する。 */
  orchestratorGeneration: number;
  /** 開いたOrchestratorセッションのsessionId（全世代）。リロード後の汎用復元から外す判定に使う。 */
  orchestratorSessionRefs: readonly string[];
  /**
   * Orchestratorへ送ったイベント通知の数（全世代の合計。Issue #2034）。上限（`orchestratorEventsCap`）は
   * run全体で数えるため、拡張の再読み込みを挟んでも数え直さないよう保存する。
   * 追加前に保存したrunには無い（0として扱う）。
   */
  orchestratorEventsSent?: number | undefined;
  /**
   * 直近の計画提案に対するReflex判定（Issue #1554）。判定を試みていなければ`undefined`。
   * 追加前に保存したrunには無い（`undefined`として扱う）。
   */
  planReview?: TaskPlanReview;
  /**
   * Orchestratorがコンテキストの残量不足で次の世代へ自動で引き継いだ記録（Issue #1553）。
   * Kanbanに出す。一度も起きていなければ省略する。
   */
  orchestratorAutoHandoffs?: OrchestratorAutoHandoffRecord;
  /**
   * ロードマップIssueから始めたrunの対象（Issue #1623）。自由な指示から始めたrunには無い。
   * 同じフォルダで同じロードマップIssueを扱う終わっていないrunは1本までとする。
   */
  roadmap?: TaskRunRoadmap;
  /**
   * 終わったrunを再開した時刻（ISO8601、Issue #1626）。これより後に終わった工程が無い間は、全タスクが
   * 完了していても自動では終えない（再開直後の再読み込みで終了へ戻さないため）。計画を出し直すと外す。
   * 項目の無い保存データは再開していないと読む。
   */
  reopenedAt?: string;
  /**
   * このrunで人が着手条件を「満たした」と決着させたIssue番号（Issue #2222）。計画を出し直して
   * タスクを作り直しても、同じIssueに関門を立て直さない。項目の無い保存データは無しと読む。
   */
  startConditionsMet?: readonly number[];
  /**
   * runの目的と完了条件（Issue #2088）。mergeのたびにOrchestratorが残りのタスクを目的に照らして見直す
   * 拠り所にする。項目の無い保存データは目的なしと読む。
   */
  goal?: TaskRunGoal;
  /**
   * `set_goal`でgoalを直した記録（古い順、`MAX_GOAL_REVISIONS`件まで。Issue #2193）。Kanbanに出す。
   * 項目の無い保存データは修正なしと読む。読むときは`readTaskRunGoalRevisions`を通す。
   */
  goalRevisions?: readonly TaskRunGoalRevision[];
  /**
   * 終了レビュー（Issue #2194）の記録。全タスクが終わってrunが終わったときにOrchestratorへ送り、
   * 送ってから上限時間の間だけ、終わったrunへの`propose_plan`を受け付ける。項目の無い保存データは
   * 終了レビューを送っていない（再開0回）と読む。読むときは`readTaskRunEndReview`を通す。
   */
  endReview?: TaskRunEndReview;
  /**
   * `start_run`で渡された最適化の依頼（Issue #2109）。指標・正しさの確認・パス・予算の案を含む外部由来の
   * テキストで、承認済みの仕様ではない（仕様は`propose_plan`の`optimization`を人が承認して初めて決まる）。
   * 項目の無い保存データは依頼なしと読む。
   */
  optimizeRequest?: OptimizeRequest;
}

/**
 * runの目的と完了条件（Issue #2088・#2193）。どれも外部由来の文字列で、保存前に1行へ均してある。
 * 読むときは`readTaskRunGoal`（`taskRunGoal.ts`）を通す（以前の版の固定文を目的なしとして扱うため）。
 */
export interface TaskRunGoal {
  /** 目的。 */
  objective: string;
  /**
   * 完了条件（観測できる結果）。満たしたら残りのタスクがあっても終了を提案する。ロードマップ本文に
   * 目的の節しか無かったときは無い。
   */
  completionCriteria?: string;
  /**
   * 出所（Issue #2193）。`start`は起動時の引数、`roadmap`はロードマップ本文の節、`orchestrator`は
   * `set_goal`。項目の無い保存データは以前の版が入れたもの。
   */
  source?: TaskRunGoalSource;
}

export type TaskRunGoalSource = 'start' | 'roadmap' | 'orchestrator';

/** 終了レビューの記録（Issue #2194）。 */
export interface TaskRunEndReview {
  /** 最後に送った終了レビューが対象にした終わり（その時の`finishedAt`）。 */
  finishedAt: string;
  /** 最後に終了レビューを送った時刻（ISO8601）。再計画の受付時間はここから数える。 */
  sentAt: string;
  /** 終了レビューからの再計画で再開した回数（累計）。 */
  reopens: number;
  /**
   * 最後に送った終了レビューの完了条件の判定（Issue #2195）。判定しなかった・判定できなかったときは
   * 省く。項目の無い保存データは判定なしと読む。
   */
  lastVerdict?: TaskRunEndReviewVerdict;
  /**
   * 判定が未達のまま再開した回数（Issue #2195）。続けて未達だった分だけ数え、達した判定の後の再開で
   * 0へ戻す。停滞の信号に使う。項目の無い保存データは0回と読む。
   */
  unmetReopens?: number;
}

/** 保存する終了レビューの判定。`met`は完了条件を満たした、`unmet`は満たしていない。 */
export type TaskRunEndReviewVerdict = 'met' | 'unmet';

/** `set_goal`でgoalを直した記録（Issue #2193）。 */
export interface TaskRunGoalRevision {
  /** 直した理由。外部由来（Orchestrator）の文字列で、保存前に1行へ均してある。 */
  reason: string;
  /** ISO8601。 */
  at: string;
  /** 直す前のgoal。無かったときは省く。 */
  previous?: TaskRunGoal;
}

/** runが対象にするロードマップIssue（Issue #1623）。 */
export interface TaskRunRoadmap {
  issueNumber: number;
  /** ロードマップIssueのタイトル。外部由来のテキスト。 */
  title: string;
  /** 直近に読んだロードマップの内容。次に読み直したときの差分の基準にする。 */
  snapshot: TaskRunRoadmapSnapshot;
  /**
   * 読み直しと書き戻しで起きたこと（古い順、`MAX_ROADMAP_NOTICES`件まで）。増えた分を
   * Orchestratorへイベントとして届け、Kanbanに出す。
   */
  notices?: readonly TaskRunRoadmapNotice[];
  /**
   * mergeを見届けた子Issueの番号。読み直しで「close」として届けないため。工程の状態は後片付けの
   * 結果次第で`done`にならないことがあるため、状態からではなくここで覚える。拡張を再読み込みしても
   * 忘れないようrunと一緒に保存する。
   */
  mergedIssueNumbers?: readonly number[];
  /**
   * このrunで着手する子Issueの番号（起動時の`issueNumbers`。Issue #2221）。無ければ全子Issue。
   * 外の既存Issueのタスクは始めない（`isTaskOutOfScope`）。
   */
  scope?: readonly number[];
  /** 初回提案と起動時の上限。scopeはKanbanで承認した時点で確定する。 */
  selection?: RoadmapScopeSelection;
}

/** ロードマップの読み直し・書き戻しの記録を残す上限。古いものから捨てる。 */
export const MAX_ROADMAP_NOTICES = 20;

export interface TaskRunRoadmapNotice {
  noticeId: string;
  /**
   * `childrenAdded`は子Issueの追加、`childrenRemoved`は子Issueの削除・close、`planChanged`は
   * 計画区画の依存・並び順の変更、`warning`は読み直し・書き戻しの失敗や計画の注意点。
   */
  kind: 'childrenAdded' | 'childrenRemoved' | 'planChanged' | 'warning';
  /** 拡張が組み立てた文。外部由来のテキスト（Issueのタイトル等）は含めない。 */
  body: string;
  /** ISO8601。 */
  at: string;
}

export interface TaskRunRoadmapSnapshot {
  /** 本文の並びの子Issue。 */
  children: readonly TaskRunRoadmapChild[];
  /** 計画区画の依存（着手順の早い順）。区画が無い・読めなければ`undefined`。 */
  plan: readonly { issueNumber: number; dependsOn: readonly number[] }[] | undefined;
  /**
   * 計画区画の中身のハッシュ（`hashRoadmapPlanSectionContent`）。区画が無ければ`undefined`。
   * 計画を書き戻すとき、読み直した区画がこれと違えば人が手で直したとみなして上書きしない。
   */
  planSectionHash?: string | undefined;
  /**
   * 計画区画を読めなかった理由。読めていれば`undefined`。同じ理由の警告を読み直すたびに
   * 出さないために覚える。
   */
  planErrors?: string | undefined;
  /** ISO8601。 */
  readAt: string;
}

export interface TaskRunRoadmapChild {
  issueNumber: number;
  /** チェックリストの行のタイトル。外部由来のテキスト。 */
  title: string;
  /** `- [x]`の行、またはcloseされたIssue。 */
  completed: boolean;
}

/** Orchestratorの自動引き継ぎの記録（Issue #1553）。 */
export interface OrchestratorAutoHandoffRecord {
  /** 自動引き継ぎの回数。 */
  count: number;
  /** 直近の自動引き継ぎで起こした世代。 */
  lastGeneration: number;
  /** 直近の自動引き継ぎの時刻（ISO 8601）。 */
  lastAt: string;
}

/** 工程セッションからの報告に必ず付ける識別子。 */
export interface StageReportRef {
  taskId: string;
  executionId: string;
  stage: TaskStage;
  attemptId: string;
}

export type StageReportRejection =
  'unknownTask' | 'executionMismatch' | 'stageMismatch' | 'noActiveAttempt' | 'attemptMismatch';

const TASK_ID = /^T[1-9][0-9]{0,5}$/;

export function isValidTaskId(taskId: string): boolean {
  return TASK_ID.test(taskId);
}

export function isValidMaxParallel(n: number): boolean {
  return Number.isSafeInteger(n) && n >= 1 && n <= MAX_TASK_RUN_PARALLEL;
}

function isValidIssueNumber(n: number): boolean {
  return Number.isSafeInteger(n) && n > 0;
}

export interface CreateTaskRunInput {
  runId: string;
  workspaceRoot: string;
  engine: TaskRunEngine;
  /** runの会話を開くClaudeのプロファイルID（Issue #2427）。 */
  profileId?: string;
  maxParallel: number;
  /** 表示名。空なら付けない。 */
  title?: string;
  /** ロードマップIssueから始めるときの対象（Issue #1623）。 */
  roadmap?: TaskRunRoadmap;
  /** 目的と完了条件（Issue #2088）。 */
  goal?: TaskRunGoal;
  /** 最適化の依頼（Issue #2109）。 */
  optimizeRequest?: OptimizeRequest;
  now: Date;
}

/** runの初期状態を作る。計画はOrchestratorが作るまで空。並列上限の範囲外は例外にする。 */
export function createTaskRun(input: CreateTaskRunInput): TaskRun {
  if (!isValidMaxParallel(input.maxParallel)) {
    throw new Error(`並列上限は1〜${MAX_TASK_RUN_PARALLEL}の整数: ${String(input.maxParallel)}`);
  }
  const title = normalizeTaskRunTitle(input.title);
  return {
    schemaVersion: TASK_RUN_SCHEMA_VERSION,
    runId: input.runId,
    workspaceRoot: input.workspaceRoot,
    engine: input.engine,
    ...(input.profileId === undefined ? {} : { profileId: input.profileId }),
    maxParallel: input.maxParallel,
    startedAt: input.now.toISOString(),
    finishedAt: undefined,
    ...(title === undefined ? {} : { title }),
    planStatus: 'drafting',
    taskOrder: [],
    tasks: {},
    nextTaskNumber: 1,
    haltedByUser: false,
    orchestratorGeneration: 0,
    orchestratorSessionRefs: [],
    ...(input.roadmap === undefined ? {} : { roadmap: input.roadmap }),
    ...(input.goal === undefined ? {} : { goal: input.goal }),
    ...(input.optimizeRequest === undefined ? {} : { optimizeRequest: input.optimizeRequest }),
  };
}

export function getTask(run: TaskRun, taskId: string): OrchestratedTask | undefined {
  if (!isValidTaskId(taskId)) {
    return undefined;
  }
  return Object.hasOwn(run.tasks, taskId) ? run.tasks[taskId] : undefined;
}

/** 計画の並びでタスクを返す。 */
export function listTasks(run: TaskRun): OrchestratedTask[] {
  return run.taskOrder
    .map((taskId) => getTask(run, taskId))
    .filter((task): task is OrchestratedTask => task !== undefined);
}

/** 旧runの依存解決に残しているロードマップ完了済みタスクを、今回のタスク表示・集計から除く。 */
export function listTasksForDisplay(run: TaskRun): OrchestratedTask[] {
  return listTasks(run).filter((task) => task.completedInRoadmap !== true);
}

/** いま進めている工程（終わっても飛ばしてもいない最初の工程）。すべて終わっていれば`undefined`。 */
export function currentStage(task: OrchestratedTask): TaskStage | undefined {
  return TASK_STAGES.find((stage) => {
    const status = task.stages[stage].status;
    return status !== 'done' && status !== 'skipped';
  });
}

/** mergeとcleanupまで終わった。依存先として満たされている。 */
export function isTaskDone(task: OrchestratedTask): boolean {
  return currentStage(task) === undefined;
}

/**
 * runの範囲外の既存Issueのタスク（始めない。Issue #2221）。着手済み（実行回か終わった工程が
 * ある）・ロードマップで完了済み・runが作るIssueのタスクは、範囲に関係なく範囲内。
 */
export function isTaskOutOfScope(run: TaskRun, task: OrchestratedTask): boolean {
  const scope = run.roadmap?.scope;
  const issueNumber = task.existingIssueNumber;
  return (
    scope !== undefined &&
    issueNumber !== undefined &&
    !scope.includes(issueNumber) &&
    task.completedInRoadmap !== true &&
    !hasStarted(task) &&
    // やり直しで未着手へ戻した工程は`hasStarted`が偽になるため、実行回の記録でも見る
    TASK_STAGES.every((stage) => task.stages[stage].attempts.length === 0)
  );
}

/** 完了・停滞の判定で数えるタスク（範囲外を除く。計画の並び）。 */
export function listTasksInScope(run: TaskRun): OrchestratedTask[] {
  return listTasks(run).filter((task) => !isTaskOutOfScope(run, task));
}

/**
 * runの範囲を置き換える（`undefined`は全子Issue）。変わらなければ同じrunを返す。ロードマップから
 * 始めていないrunはそのまま返す。
 */
export function setTaskRunScope(run: TaskRun, scope: readonly number[] | undefined): TaskRun {
  const { roadmap } = run;
  if (roadmap === undefined || JSON.stringify(roadmap.scope) === JSON.stringify(scope)) {
    return run;
  }
  const next: TaskRunRoadmap = { ...roadmap };
  if (scope === undefined) {
    delete next.scope;
  } else {
    next.scope = [...scope];
  }
  return { ...run, roadmap: next };
}

/** 最適化のループの状態（Issue #2111）を保存する。タスクが無ければそのまま返す。 */
export function recordOptimizeLoop(
  run: TaskRun,
  taskId: string,
  state: OptimizeLoopState,
  now: Date,
): TaskRun {
  const task = getTask(run, taskId);
  return task === undefined
    ? run
    : withTask(run, { ...task, optimizeLoop: state, updatedAt: now.toISOString() });
}

function withTask(run: TaskRun, next: OrchestratedTask): TaskRun {
  if (!isValidTaskId(next.taskId)) {
    throw new Error(`不正なtaskId: ${next.taskId}`);
  }
  return { ...run, tasks: { ...run.tasks, [next.taskId]: next } };
}

function withStage(
  task: OrchestratedTask,
  stage: TaskStage,
  next: Partial<TaskStageRecord>,
): OrchestratedTask {
  return { ...task, stages: { ...task.stages, [stage]: { ...task.stages[stage], ...next } } };
}

/** 計画に載せるタスクの内容。`taskId`は`allocateTaskIds`で採番済みの前提。 */
export interface TaskDraft {
  taskId: string;
  title: string;
  summary: string;
  acceptanceCriteria: readonly string[];
  dependsOn: readonly string[];
  existingIssueNumber: number | undefined;
  /** ロードマップで完了済みの子Issue（Issue #1623）。全工程を飛ばした状態で作る。 */
  completedInRoadmap?: true;
  /** 最適化の仕様（Issue #2106）。`parseOptimizationSpec`を通した値だけを入れる。 */
  optimization?: OptimizationSpec;
}

/**
 * 新しいタスクへ`taskId`を`count`個採番する。削除したタスクの番号は使い回さない
 * （古い報告やOrchestratorの記憶が別のタスクを指さないように）。
 */
export function allocateTaskIds(run: TaskRun, count: number): { run: TaskRun; taskIds: string[] } {
  if (!Number.isSafeInteger(count) || count < 0) {
    throw new Error(`不正な件数: ${String(count)}`);
  }
  const taskIds = Array.from({ length: count }, (_, i) => `T${String(run.nextTaskNumber + i)}`);
  return count === 0
    ? { run, taskIds }
    : { run: { ...run, nextTaskNumber: run.nextTaskNumber + count }, taskIds };
}

function emptyStage(status: StageStatus): TaskStageRecord {
  return { status, attempts: [], pendingDecision: undefined, completedAt: undefined };
}

function newTask(draft: TaskDraft, executionId: string, at: string): OrchestratedTask {
  // 旧計画に含まれるロードマップ完了済みの子Issueは全工程を飛ばし、依存を満たす
  const completed = draft.completedInRoadmap === true;
  const skipIssueStages = completed || draft.existingIssueNumber !== undefined;
  const issueStage = skipIssueStages ? 'skipped' : 'notStarted';
  const workStage = completed ? 'skipped' : 'notStarted';
  return {
    ...draft,
    ...(draft.optimization === undefined ? {} : { hadOptimization: true as const }),
    executionId,
    stages: {
      issuePlan: emptyStage(issueStage),
      issueCreate: emptyStage(issueStage),
      implement: emptyStage(workStage),
      review: emptyStage(workStage),
      mergeCleanup: emptyStage(workStage),
    },
    currentAttemptId: undefined,
    attention: 'none',
    failure: undefined,
    issueDraft: undefined,
    issueNumber: draft.existingIssueNumber,
    worktreePath: undefined,
    branch: undefined,
    pullRequest: undefined,
    review: undefined,
    updatedAt: at,
  };
}

/**
 * 検証を通った計画を承認待ちとして置く。載っていない未着手のタスクは消し、既存のタスクは
 * 内容（タイトル、要約、受入基準、依存）だけを差し替える。不正な`taskId`・Issue番号・
 * 依存先は例外にする（形式、重複、循環の検証は呼び出し側が先に済ませる前提）。
 *
 * 着手済みタスクの削除・既存Issueの付け替えも例外にする（Issue #1679）。理由を添えて断るのは
 * `resolveTaskPlan`で、ここは検証を経ずに呼ばれたときの防御。
 */
export function proposeTaskPlan(
  run: TaskRun,
  drafts: readonly TaskDraft[],
  newExecutionId: (taskId: string) => string,
  now: Date,
): TaskRun {
  const at = now.toISOString();
  const proposedIds = new Set(drafts.map((d) => d.taskId));
  for (const draft of drafts) {
    if (!isValidTaskId(draft.taskId)) {
      throw new Error(`不正なtaskId: ${draft.taskId}`);
    }
    if (draft.existingIssueNumber !== undefined && !isValidIssueNumber(draft.existingIssueNumber)) {
      throw new Error(`不正なIssue番号: ${String(draft.existingIssueNumber)}`);
    }
    const unknown = draft.dependsOn.find((dep) => !proposedIds.has(dep));
    if (unknown !== undefined) {
      throw new Error(`存在しない依存先: ${draft.taskId} → ${unknown}`);
    }
  }
  if (proposedIds.size !== drafts.length) {
    throw new Error('taskIdが重複しています');
  }
  const draftById = new Map(drafts.map((d) => [d.taskId, d]));
  for (const existing of listTasks(run)) {
    if (!hasStarted(existing)) {
      continue;
    }
    const draft = draftById.get(existing.taskId);
    if (draft === undefined || draft.existingIssueNumber !== existing.existingIssueNumber) {
      throw new Error(
        `着手済みのタスクは外せず、既存のIssue番号も変えられません: ${existing.taskId}`,
      );
    }
  }
  const latest = sharedRevisions(run);
  const tasks: Record<string, OrchestratedTask> = {};
  for (const draft of drafts) {
    const existing = getTask(run, draft.taskId);
    // 未着手のタスクで既存Issueが変わったら、Issue工程を飛ばすかどうかから作り直す（未承認になる）
    const task =
      existing === undefined
        ? newTask(draft, newExecutionId(draft.taskId), at)
        : existing.existingIssueNumber !== draft.existingIssueNumber
          ? withHadOptimization(newTask(draft, existing.executionId, at), existing)
          : withDraftContent(run, existing, draft, at);
    tasks[draft.taskId] = versionRequirements(task, existing, latest);
  }
  const next: TaskRun = {
    ...run,
    planStatus: 'awaitingApproval',
    taskOrder: drafts.map((d) => d.taskId),
    tasks,
  };
  // 計画を出し直したら、再開したrunも通常どおり全タスクの完了で終える（Issue #1626）
  delete next.reopenedAt;
  return next;
}

/**
 * 既存のタスクの内容を計画の案で差し替える。承認済み（直前のrunが`approved`、または
 * `planApproved`）で内容が変わらなければ承認済みのまま残し、変われば外す（Issue #2028）。
 */
function withDraftContent(
  run: TaskRun,
  existing: OrchestratedTask,
  draft: TaskDraft,
  at: string,
): OrchestratedTask {
  const wasApproved = run.planStatus === 'approved' || existing.planApproved === true;
  const unchanged =
    existing.title === draft.title &&
    existing.summary === draft.summary &&
    sameStrings(existing.acceptanceCriteria, draft.acceptanceCriteria) &&
    sameStrings(existing.dependsOn, draft.dependsOn) &&
    // 最適化の仕様は全項目を比べる。変更も削除も再承認を要する（Issue #2106）
    sameOptimization(existing.optimization, draft.optimization);
  const updated: OrchestratedTask = {
    ...existing,
    title: draft.title,
    summary: draft.summary,
    acceptanceCriteria: draft.acceptanceCriteria,
    dependsOn: draft.dependsOn,
    updatedAt: at,
  };
  if (draft.optimization === undefined) {
    delete updated.optimization;
    if (existing.optimization !== undefined) {
      updated.hadOptimization = true;
    }
  } else {
    updated.optimization = draft.optimization;
    updated.hadOptimization = true;
  }
  if (wasApproved && unchanged) {
    updated.planApproved = true;
  } else {
    delete updated.planApproved;
  }
  return updated;
}

/** 作り直したタスクへ、元のタスクが一度でも最適化の仕様を持った記録を引き継ぐ（Issue #2106）。 */
function withHadOptimization(task: OrchestratedTask, existing: OrchestratedTask): OrchestratedTask {
  return existing.hadOptimization === true || existing.optimization !== undefined
    ? { ...task, hadOptimization: true }
    : task;
}

function sameStrings(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, i) => value === b[i]);
}

/**
 * タスクを計画の承認済みとして扱えるか（Issue #2028）。runが`approved`なら全タスク、
 * 承認待ちなら`planApproved`の付いたタスクだけ。計画作成中（`drafting`）は無い。
 */
export function isTaskPlanApproved(run: TaskRun, task: OrchestratedTask): boolean {
  return (
    run.planStatus === 'approved' ||
    (run.planStatus === 'awaitingApproval' && task.planApproved === true)
  );
}

/** 工程を1つでも始めた（飛ばした工程は数えない）。 */
export function hasStarted(task: OrchestratedTask): boolean {
  return TASK_STAGES.some((stage) => {
    const status = task.stages[stage].status;
    return status !== 'notStarted' && status !== 'skipped';
  });
}

/** 計画を承認する主体（Issue #2106）。`human`はKanbanのwebviewからのメッセージの処理だけが渡す。 */
export type PlanApprover = 'human' | 'orchestrator';

/**
 * 最適化の仕様を持つ（または一度でも持った）タスクか。指標や準備のコマンドは拡張がsandboxの外で
 * 実行するので、人だけが承認できる（Issue #2106）。
 */
export function isHumanApprovalTask(task: OrchestratedTask): boolean {
  return task.optimization !== undefined || task.hadOptimization === true;
}

/** 計画に、人だけが承認できるタスクが含まれるか。含まれるとき`approve_plan`とReflexの自動承認は効かない。 */
export function planRequiresHumanApproval(run: TaskRun): boolean {
  return listTasks(run).some(isHumanApprovalTask);
}

/**
 * 承認待ちの計画を承認し、全タスクを承認済みにする（Issue #2028）。承認待ちでなければそのまま返す。
 * 人だけが承認できるタスクを含む計画は、承認者が`human`でなければそのまま返す（Issue #2106）。
 */
export function approveTaskPlan(run: TaskRun, approver: PlanApprover = 'orchestrator'): TaskRun {
  if (run.planStatus !== 'awaitingApproval') {
    return run;
  }
  if (approver !== 'human' && planRequiresHumanApproval(run)) {
    return run;
  }
  const tasks: Record<string, OrchestratedTask> = { ...run.tasks };
  for (const task of listTasks(run)) {
    if (task.planApproved !== true) {
      tasks[task.taskId] = { ...task, planApproved: true };
    }
  }
  return { ...run, planStatus: 'approved', tasks };
}

/** 直近の計画提案に対するReflex判定を記録する（Issue #1554）。判定を試みていなければ`undefined`。 */
export function setTaskPlanReview(run: TaskRun, review: TaskPlanReview | undefined): TaskRun {
  const updated = { ...run };
  if (review === undefined) {
    delete updated.planReview;
  } else {
    updated.planReview = review;
  }
  return updated;
}

/**
 * 工程セッションからの報告を受け付けてよいかを判定する。現在の実行・工程・実行回に一致する
 * ものだけを受け付ける。
 */
export function checkStageReport(
  run: TaskRun,
  ref: StageReportRef,
): { ok: true; task: OrchestratedTask } | { ok: false; reason: StageReportRejection } {
  const task = getTask(run, ref.taskId);
  if (task === undefined) {
    return { ok: false, reason: 'unknownTask' };
  }
  if (task.executionId !== ref.executionId) {
    return { ok: false, reason: 'executionMismatch' };
  }
  if (currentStage(task) !== ref.stage || task.stages[ref.stage].status !== 'running') {
    return { ok: false, reason: 'stageMismatch' };
  }
  if (task.currentAttemptId === undefined) {
    return { ok: false, reason: 'noActiveAttempt' };
  }
  if (task.currentAttemptId !== ref.attemptId) {
    return { ok: false, reason: 'attemptMismatch' };
  }
  return { ok: true, task };
}

/**
 * 現在の実行回を閉じる。実行回が無ければそのまま返す。
 * 実行回が始まる前（`currentAttemptId`が無い）の失敗は実行回に記録せず、タスクの`failure`だけに
 * 残る（戻る会話が無いため。Issue #2413）。
 */
function endCurrentAttempt(
  task: OrchestratedTask,
  at: string,
  failure?: StageAttemptFailure,
): OrchestratedTask {
  const id = task.currentAttemptId;
  if (id === undefined) {
    return task;
  }
  // 一時停止は実行回に付くため、実行回を閉じたら外す（Issue #1629）
  const next: OrchestratedTask = { ...task, currentAttemptId: undefined, pause: undefined };
  const stage = TASK_STAGES.find((s) => task.stages[s].attempts.some((a) => a.attemptId === id));
  if (stage === undefined) {
    return next;
  }
  return withStage(next, stage, {
    attempts: task.stages[stage].attempts.map((a) =>
      a.attemptId === id && a.endedAt === undefined
        ? { ...a, endedAt: at, ...(failure === undefined ? {} : { failure }) }
        : a,
    ),
  });
}

/**
 * Orchestratorが決めた設定を、現在の工程の待ちとして受け付ける。始められるかどうかの検証
 * （`decideStageStart`）は呼び出し側が先に済ませる前提で、現在の工程でない・未着手でない
 * 工程にはそのまま返す。
 */
export function recordStageDecision(
  run: TaskRun,
  taskId: string,
  stage: TaskStage,
  decision: StageDecision,
  now: Date,
): TaskRun {
  const task = getTask(run, taskId);
  if (task === undefined || currentStage(task) !== stage) {
    return run;
  }
  if (task.stages[stage].status !== 'notStarted') {
    return run;
  }
  return withTask(run, {
    ...withStage(task, stage, { pendingDecision: decision }),
    updatedAt: now.toISOString(),
  });
}

/**
 * 現在の工程の新しい実行回を始める。前の実行回は閉じ、以後は新しい`attemptId`の報告だけを
 * 受け付ける。`initial`・`retry`は待っていた設定（`pendingDecision`）を使い、無ければ
 * 何もしない。`handoff`は実行中の工程で、直前の実行回の設定を引き継ぐ。
 */
export function startStageAttempt(
  run: TaskRun,
  taskId: string,
  stage: TaskStage,
  attempt: { attemptId: string; kind: StageAttemptKind; sessionRef: string | undefined },
  now: Date,
): TaskRun {
  const task = getTask(run, taskId);
  if (task === undefined || currentStage(task) !== stage) {
    return run;
  }
  const record = task.stages[stage];
  const at = now.toISOString();
  const decision =
    attempt.kind === 'handoff'
      ? record.status === 'running'
        ? record.attempts.at(-1)?.decision
        : undefined
      : record.status !== 'notStarted'
        ? undefined
        : isCodeStage(stage)
          ? codeStageDecision(at)
          : record.pendingDecision;
  if (decision === undefined) {
    return run;
  }
  const closed = endCurrentAttempt(task, at);
  return withTask(run, {
    ...withStage(closed, stage, {
      status: 'running',
      pendingDecision: undefined,
      attempts: [
        ...closed.stages[stage].attempts,
        {
          attemptId: attempt.attemptId,
          ...(stage === 'implement' || stage === 'review'
            ? {
                requirementRefs:
                  attempt.kind === 'handoff'
                    ? (record.attempts.at(-1)?.requirementRefs ?? [])
                    : requirementsOf(task).map(({ requirementId, specRevision }) => ({
                        requirementId,
                        specRevision,
                      })),
              }
            : {}),
          kind: attempt.kind,
          startedAt: at,
          endedAt: undefined,
          sessionRef: attempt.sessionRef,
          decision,
        },
      ],
    }),
    currentAttemptId: attempt.attemptId,
    attention: 'none',
    failure: undefined,
    haltCause: undefined,
    updatedAt: at,
  });
}

/** 実行回を担うセッションタブを記録する（セッションを開いた後に分かる場合）。 */
export function recordAttemptSession(
  run: TaskRun,
  ref: StageReportRef,
  sessionRef: string,
  now: Date,
): TaskRun {
  const checked = checkStageReport(run, ref);
  if (!checked.ok) {
    return run;
  }
  const { task } = checked;
  const attempt = task.stages[ref.stage].attempts.find((a) => a.attemptId === ref.attemptId);
  if (attempt === undefined || attempt.sessionRef === sessionRef) {
    return run;
  }
  return withTask(run, {
    ...withStage(task, ref.stage, {
      attempts: task.stages[ref.stage].attempts.map((a) =>
        a.attemptId === ref.attemptId ? { ...a, sessionRef } : a,
      ),
    }),
    updatedAt: now.toISOString(),
  });
}

/** 工程が残す成果。工程ごとに持つ値が違う。 */
interface ChangeOutput {
  changeRef?: string;
  requirementResults?: readonly RequirementResult[];
}

export type StageOutput =
  | { stage: 'issuePlan'; issueDraft: IssueDraft }
  | { stage: 'issueCreate'; issueNumber: number }
  | ({ stage: 'implement'; pullRequest: { number: number; url: string } } & ChangeOutput)
  | ({ stage: 'review'; review: StageReviewResult } & ChangeOutput)
  | { stage: 'mergeCleanup'; handoffNote?: string };

/**
 * 工程の完了を確定する。報告の受付（`checkStageReport`）と、Controllerが観測した事実による
 * 完了条件の確認（forgeのIssue・PR、ブランチ）は呼び出し側が先に済ませる前提。
 * mergeとcleanupが終わるとタスクは終わる。
 *
 * `summary`（工程報告の要約）があれば工程ごとに切って残す。reviewの成果には`summary`から読んだ
 * 台帳の集計を添える（Issue #2192）。台帳が読めなくても完了は記録する。
 */
export function completeStage(
  run: TaskRun,
  ref: StageReportRef,
  output: StageOutput,
  now: Date,
  summary?: string,
): TaskRun {
  const checked = checkStageReport(run, ref);
  if (!checked.ok || output.stage !== ref.stage) {
    return run;
  }
  if (output.stage === 'issueCreate' && !isValidIssueNumber(output.issueNumber)) {
    return run;
  }
  const at = now.toISOString();
  const closed = withStage(endCurrentAttempt(checked.task, at), ref.stage, {
    status: 'done',
    completedAt: at,
  });
  let withOutput: OrchestratedTask =
    output.stage === 'issuePlan'
      ? { ...closed, issueDraft: output.issueDraft }
      : output.stage === 'issueCreate'
        ? { ...closed, issueNumber: output.issueNumber }
        : output.stage === 'implement'
          ? { ...closed, pullRequest: output.pullRequest }
          : output.stage === 'review'
            ? { ...closed, review: withReviewLedger(output.review) }
            : output.stage === 'mergeCleanup' && output.handoffNote !== undefined
              ? { ...closed, handoffNote: output.handoffNote.slice(0, MAX_HANDOFF_NOTE_LENGTH) }
              : closed;
  if (
    (output.stage === 'implement' || output.stage === 'review') &&
    output.changeRef &&
    withOutput.pullRequest
  ) {
    const report: RequirementReport = {
      changeRef: output.changeRef,
      pullRequestNumber: withOutput.pullRequest.number,
      results: output.requirementResults ?? [],
    };
    withOutput = withStage(withOutput, ref.stage, {
      attempts: closed.stages[ref.stage].attempts.map((a) =>
        a.attemptId === ref.attemptId ? { ...a, requirementReport: report } : a,
      ),
    });
  }
  const trimmed = summary?.trim() ?? '';
  const withSummary: OrchestratedTask =
    trimmed === ''
      ? withOutput
      : {
          ...withOutput,
          stageSummaries: {
            ...withOutput.stageSummaries,
            [ref.stage]: trimmed.slice(0, MAX_STORED_STAGE_SUMMARY_LENGTH),
          },
        };
  return withTask(run, {
    ...withSummary,
    reloadAttempts: withoutReloadAttempts(withSummary.reloadAttempts, ref.stage),
    attention: 'none',
    failure: undefined,
    haltCause: undefined,
    updatedAt: at,
  });
}

/** 起票先を記録していない下書きに、起票先を記録する（Issue #2339）。 */
export function recordIssueDraftRepository(
  run: TaskRun,
  taskId: string,
  repository: MergeRepository,
  now: Date,
): TaskRun {
  const task = getTask(run, taskId);
  return task?.issueDraft === undefined
    ? run
    : withTask(run, {
        ...task,
        issueDraft: { ...task.issueDraft, repository },
        updatedAt: now.toISOString(),
      });
}

/** 工程の「再読み込み後に開き直した・やり直した回数」（Issue #2225）。 */
export function reloadAttemptsOf(task: OrchestratedTask, stage: TaskStage): number {
  return task.reloadAttempts?.[stage] ?? 0;
}

/** 現在の工程の回数を1つ増やす。自動再開の操作と同じ更新の中で呼ぶ。 */
export function countReloadAttempt(run: TaskRun, taskId: string, now: Date): TaskRun {
  const task = getTask(run, taskId);
  const stage = task === undefined ? undefined : currentStage(task);
  if (task === undefined || stage === undefined) {
    return run;
  }
  return setReloadAttempts(run, taskId, reloadAttemptsOf(task, stage) + 1, now);
}

/**
 * 現在の工程の回数を指定の値にする（Issue #2231）。人のやり直し（`resetStageForRetry`）は回数を
 * 消すので、自動の始め直しはやり直しの後で前の回数を引き継がせる。
 */
export function setReloadAttempts(run: TaskRun, taskId: string, count: number, now: Date): TaskRun {
  const task = getTask(run, taskId);
  const stage = task === undefined ? undefined : currentStage(task);
  if (task === undefined || stage === undefined) {
    return run;
  }
  return withTask(run, {
    ...task,
    reloadAttempts:
      count > 0
        ? { ...task.reloadAttempts, [stage]: count }
        : withoutReloadAttempts(task.reloadAttempts, stage),
    updatedAt: now.toISOString(),
  });
}

/**
 * 再開待ちの開き直しを回数に数え済みにする（Issue #2231）。`countReloadAttempt`と同じ更新で呼ぶ。
 * 再読み込みの開き直し（`pause.reload`）でなければそのまま返す。
 */
export function markReloadAttemptCounted(run: TaskRun, taskId: string, now: Date): TaskRun {
  const task = getTask(run, taskId);
  if (task?.pause?.reload !== true || task.pause.reloadCounted === true) {
    return run;
  }
  return withTask(run, {
    ...task,
    pause: { ...task.pause, reloadCounted: true },
    updatedAt: now.toISOString(),
  });
}

/**
 * 前の再読み込みで付けた数え済みの印（`reloadCounted`）を全タスクの一時停止から消す（Issue #2233）。
 * 印は同じ再読み込みの中でしか意味を持たないため、新しい再読み込みの照合の入口で呼ぶ。
 */
export function clearReloadAttemptCounted(run: TaskRun, now: Date): TaskRun {
  let next = run;
  for (const task of listTasks(run)) {
    if (task.pause?.reloadCounted !== true) {
      continue;
    }
    next = withTask(next, {
      ...task,
      pause: { ...task.pause, reloadCounted: undefined },
      updatedAt: now.toISOString(),
    });
  }
  return next;
}

function withoutReloadAttempts(
  attempts: OrchestratedTask['reloadAttempts'],
  stage: TaskStage,
): OrchestratedTask['reloadAttempts'] {
  if (attempts?.[stage] === undefined) {
    return attempts;
  }
  const rest = { ...attempts };
  delete rest[stage];
  return Object.keys(rest).length === 0 ? undefined : rest;
}

/**
 * reviewの成果に台帳の集計を添える（Issue #2192）。台帳は`reviewSummary`に書かせている（#2065）。
 * 既に集計を持つ成果（呼び出し側で計算済み）はそのまま返す。
 */
function withReviewLedger(review: StageReviewResult): StageReviewResult {
  if (review.ledger !== undefined) {
    return review;
  }
  const digest = digestLedger(review.summary);
  return {
    ...review,
    ledger: digest === undefined ? { kind: 'none' } : { kind: 'parsed', digest },
  };
}

/** 「実装とPR作成」の開始時に作ったworktreeとブランチを記録する。 */
export function recordTaskWorktree(
  run: TaskRun,
  taskId: string,
  worktree: { worktreePath: string; branch: string },
  now: Date,
): TaskRun {
  const task = getTask(run, taskId);
  if (task === undefined) {
    return run;
  }
  if (task.worktreePath === worktree.worktreePath && task.branch === worktree.branch) {
    return run;
  }
  return withTask(run, { ...task, ...worktree, updatedAt: now.toISOString() });
}

/**
 * 現在の工程を止めた状態にする。実行回（あれば）を閉じ、待っていた設定を捨て、工程を
 * `halted`にして理由を残す。
 * - `needsAction`: 報告が完了条件を満たさない、または報告なしにセッションが終わった
 * - `failed`: 工程の実行に失敗した（セッションを開けなかった等）
 * - `stopped`: 人が止めた（worktreeとブランチは残す）
 * - `awaitingUser`: ユーザーの判断を待つ
 *
 * 既に止まっている工程はそのまま返す。人が止めた直後に古いセッションから遅れて届いた失敗で
 * `stopped`を上書きしないため。止めた状態から動かすのは`resetStageForRetry`だけにする。
 *
 * `opts.callId`は止めた時点で会話の最後にあった項目のid（Issue #2413）。拡張の再読み込み後や
 * 人の停止など、会話の項目を持たない経路では渡さない（`undefined`）。
 * `failed`/`needsAction`は`failure`が無くても実行回に失敗を記録する（理由は定型文）。
 */
export function haltStage(
  run: TaskRun,
  taskId: string,
  attention: Extract<TaskAttention, 'needsAction' | 'failed' | 'stopped' | 'awaitingUser'>,
  failure: string | undefined,
  now: Date,
  opts?: { cause?: TaskHaltCause | undefined; callId?: string | undefined },
): TaskRun {
  const task = getTask(run, taskId);
  const stage = task === undefined ? undefined : currentStage(task);
  if (task === undefined || stage === undefined || task.stages[stage].status === 'halted') {
    return run;
  }
  const at = now.toISOString();
  // 人の停止・利用者待ちは失敗ではないので、実行回の失敗の記録に残さない（Issue #2413）
  const attemptFailure =
    attention === 'failed' || attention === 'needsAction'
      ? { reason: failure ?? NO_FAILURE_REASON, at, callId: opts?.callId }
      : undefined;
  return withTask(run, {
    ...withStage(endCurrentAttempt(task, at, attemptFailure), stage, {
      status: 'halted',
      pendingDecision: undefined,
    }),
    attention,
    failure,
    haltCause: opts?.cause,
    updatedAt: at,
  });
}

/** 実行中の工程の停止を始めた。セッションが終わるまで並列枠は空かない。 */
export function markStageStopping(run: TaskRun, taskId: string, now: Date): TaskRun {
  const task = getTask(run, taskId);
  const stage = task === undefined ? undefined : currentStage(task);
  if (task === undefined || stage === undefined || task.stages[stage].status !== 'running') {
    return run;
  }
  if (task.attention === 'stopping') {
    return run;
  }
  return withTask(run, { ...task, attention: 'stopping', updatedAt: now.toISOString() });
}

/** 実行中の工程が一時停止中（受け付けた・閉じた・再開待ちのいずれか）か。 */
export function isStagePaused(task: OrchestratedTask): boolean {
  return task.pause !== undefined;
}

/** 実行中の工程の一時停止の段階を変える。実行中でない工程・段階が`from`でない工程はそのまま返す。 */
function setStagePause(
  run: TaskRun,
  taskId: string,
  from: readonly (TaskStagePausePhase | undefined)[],
  make: (task: OrchestratedTask, at: string) => TaskStagePause | undefined,
  now: Date,
): TaskRun {
  const task = getTask(run, taskId);
  const stage = task === undefined ? undefined : currentStage(task);
  if (
    task === undefined ||
    stage === undefined ||
    task.stages[stage].status !== 'running' ||
    task.currentAttemptId === undefined ||
    !from.includes(task.pause?.phase)
  ) {
    return run;
  }
  const at = now.toISOString();
  return withTask(run, { ...task, pause: make(task, at), updatedAt: at });
}

/** 一時停止を受け付ける（Issue #1629）。進行中のターンが終わるまでセッションは動く。 */
export function requestStagePause(
  run: TaskRun,
  taskId: string,
  reason: string,
  now: Date,
): TaskRun {
  return setStagePause(
    run,
    taskId,
    [undefined],
    (_task, at) => ({ reason, phase: 'requested', requestedAt: at }),
    now,
  );
}

/** 一時停止のためにセッションを閉じた。以後は並列枠を使わない。 */
export function markStagePaused(run: TaskRun, taskId: string, now: Date): TaskRun {
  return setStagePause(
    run,
    taskId,
    ['requested', 'resuming'],
    // 再読み込み由来の印は外す。以後は人の`resume_stage`とrunの再開を待つ普通の一時停止にする
    (task, at) =>
      task.pause && {
        ...task.pause,
        phase: 'paused',
        pausedAt: at,
        reload: undefined,
        reloadCounted: undefined,
      },
    now,
  );
}

/**
 * 再読み込みで工程セッションが終わった工程を、同じ会話を開き直す再開待ちにする（Issue #1670）。
 * 実行回の開き直した回数を1つ増やす。実行中でない・人の一時停止中の工程はそのまま返す。
 */
export function markStageReloadResuming(
  run: TaskRun,
  taskId: string,
  reason: string,
  now: Date,
): TaskRun {
  const task = getTask(run, taskId);
  if (task === undefined || (task.pause !== undefined && task.pause.reload !== true)) {
    return run;
  }
  const next = setStagePause(
    run,
    taskId,
    [undefined, 'resuming'],
    (_task, at) => ({ reason, phase: 'resuming', requestedAt: at, pausedAt: at, reload: true }),
    now,
  );
  const paused = getTask(next, taskId);
  const stage = paused === undefined ? undefined : currentStage(paused);
  if (next === run || paused === undefined || stage === undefined) {
    return next;
  }
  return withTask(
    next,
    withStage(paused, stage, {
      attempts: paused.stages[stage].attempts.map((a) =>
        a.attemptId === paused.currentAttemptId
          ? { ...a, reloadResumes: (a.reloadResumes ?? 0) + 1 }
          : a,
      ),
    }),
  );
}

/** 再開を受け付ける。並列枠と資源の保留が空いたら同じ会話を開き直す。 */
export function requestStageResume(run: TaskRun, taskId: string, now: Date): TaskRun {
  return setStagePause(
    run,
    taskId,
    ['paused'],
    (task) => task.pause && { ...task.pause, phase: 'resuming' },
    now,
  );
}

/** 再開して会話を開き直した。一時停止を外す。 */
export function clearStagePause(run: TaskRun, taskId: string, now: Date): TaskRun {
  return setStagePause(run, taskId, ['requested', 'paused', 'resuming'], () => undefined, now);
}

/**
 * 止まった工程をやり直せる状態へ戻す。工程は未着手に戻り、Orchestratorが設定を決め直してから
 * `retry`の実行回で始める。その工程の再読み込みの回数（`reloadAttempts`）は消す。人・Orchestrator・
 * 関門のやり直しは新しく始めるため（Issue #2231）。自動の始め直しは呼び出し側が回数を引き継ぐ。
 */
export function resetStageForRetry(run: TaskRun, taskId: string, now: Date): TaskRun {
  const task = getTask(run, taskId);
  const stage = task === undefined ? undefined : currentStage(task);
  if (task === undefined || stage === undefined || task.stages[stage].status !== 'halted') {
    return run;
  }
  return withTask(run, {
    ...withStage(task, stage, { status: 'notStarted', pendingDecision: undefined }),
    attention: 'none',
    failure: undefined,
    haltCause: undefined,
    reloadAttempts: withoutReloadAttempts(task.reloadAttempts, stage),
    updatedAt: now.toISOString(),
  });
}

/**
 * 工程セッションの外（再読み込みの間など）でPRがmergeされたタスクを終える。実行回（あれば）を
 * 閉じ、終わっていない工程（PRがあるので残りは実装・レビュー・mergeとcleanupだけ）を完了にする。
 */
export function completeMergedTask(run: TaskRun, taskId: string, now: Date): TaskRun {
  const task = getTask(run, taskId);
  if (task === undefined || task.pullRequest === undefined || isTaskDone(task)) {
    return run;
  }
  const at = now.toISOString();
  let next = endCurrentAttempt(task, at);
  for (const stage of TASK_STAGES) {
    const status = next.stages[stage].status;
    if (status !== 'done' && status !== 'skipped') {
      next = withStage(next, stage, {
        status: 'done',
        pendingDecision: undefined,
        completedAt: at,
      });
    }
  }
  return withTask(run, {
    ...next,
    reloadAttempts: undefined,
    attention: 'none',
    failure: undefined,
    haltCause: undefined,
    updatedAt: at,
  });
}

/**
 * 工程が止まったタスクを、mergeせずに完了にする（Issue #1851）。重複・取り下げのように、PRを
 * mergeしないと決めたタスクに使う。実行回（あれば）を閉じ、終わっていない工程を飛ばした扱いにする。
 * 完了したタスクとして依存先を満たし、runの終了判定にも数える。PR・ブランチ・worktreeには触れない。
 * 現在の工程が止まっていない・停止処理中・理由が空ならそのまま返す。
 */
export function closeTaskWithoutMerge(
  run: TaskRun,
  taskId: string,
  closure: { reason: string; by: ExternalStageDecider },
  now: Date,
): TaskRun {
  const task = getTask(run, taskId);
  const stage = task === undefined ? undefined : currentStage(task);
  if (
    task === undefined ||
    stage === undefined ||
    task.stages[stage].status !== 'halted' ||
    task.attention === 'stopping' ||
    closure.reason.trim() === ''
  ) {
    return run;
  }
  return withClosedTask(run, task, closure, now);
}

/**
 * 未着手のタスク（現在の工程が始まっていない）を、mergeせずに完了にする（Issue #2222）。着手条件の関門で
 * 「今回は外す」を選んだタスクに使う。依存先を満たし、runの終了判定にも数える点は`closeTaskWithoutMerge`と
 * 同じ。現在の工程が未着手でない・実行回がある・一時停止中・停止処理中・理由が空ならそのまま返す。
 */
export function closeTaskBeforeStart(
  run: TaskRun,
  taskId: string,
  closure: { reason: string; by: ExternalStageDecider },
  now: Date,
): TaskRun {
  const task = getTask(run, taskId);
  const stage = task === undefined ? undefined : currentStage(task);
  if (
    task === undefined ||
    stage === undefined ||
    task.stages[stage].status !== 'notStarted' ||
    task.currentAttemptId !== undefined ||
    task.pause !== undefined ||
    task.attention === 'stopping' ||
    closure.reason.trim() === ''
  ) {
    return run;
  }
  return withClosedTask(run, task, closure, now);
}

function withClosedTask(
  run: TaskRun,
  task: OrchestratedTask,
  closure: { reason: string; by: ExternalStageDecider },
  now: Date,
): TaskRun {
  const at = now.toISOString();
  let next = endCurrentAttempt(task, at);
  for (const s of TASK_STAGES) {
    const status = next.stages[s].status;
    if (status !== 'done' && status !== 'skipped') {
      // 完了時刻を残すのは、再開したrunの終了判定（`isReopenedWithoutProgress`）で進みとして数えるため
      next = withStage(next, s, { status: 'skipped', pendingDecision: undefined, completedAt: at });
    }
  }
  return withTask(run, {
    ...next,
    attention: 'none',
    failure: undefined,
    haltCause: undefined,
    pause: undefined,
    closedWithoutMerge: { reason: closure.reason, by: closure.by, at },
    updatedAt: at,
  });
}

/** 並列上限を変える。範囲外は例外にする。下げても実行中のセッションは止めない。 */
export function setTaskRunMaxParallel(run: TaskRun, maxParallel: number): TaskRun {
  if (!isValidMaxParallel(maxParallel)) {
    throw new Error(`並列上限は1〜${MAX_TASK_RUN_PARALLEL}の整数: ${String(maxParallel)}`);
  }
  return run.maxParallel === maxParallel ? run : { ...run, maxParallel };
}

export function setTaskRunHaltedByUser(run: TaskRun, halted: boolean): TaskRun {
  return run.haltedByUser === halted ? run : { ...run, haltedByUser: halted };
}

/**
 * 承認済みの計画のタスク（範囲外を除く）がすべて終わっていればrunを終える。再開したrunは、再開より後に終わった工程が
 * 無ければ終えない（Issue #1626）。
 */
export function finishTaskRunIfDone(run: TaskRun, now: Date): TaskRun {
  if (run.finishedAt !== undefined || run.planStatus !== 'approved') {
    return run;
  }
  const tasks = listTasksInScope(run);
  if (!tasks.every(isTaskDone) || (tasks.length === 0 && !isRoadmapScopeCompleted(run.roadmap))) {
    return run;
  }
  if (isReopenedWithoutProgress(run)) {
    return run;
  }
  const next: TaskRun = { ...run, finishedAt: now.toISOString() };
  delete next.reopenedAt;
  return next;
}

/** 範囲を絞った結果、初期計画から省いた完了済みの子Issueだけになった。 */
function isRoadmapScopeCompleted(roadmap: TaskRunRoadmap | undefined): boolean {
  if (roadmap?.scope === undefined || roadmap.scope.length === 0) {
    return false;
  }
  const completed = new Set(
    roadmap.snapshot.children.filter((child) => child.completed).map((child) => child.issueNumber),
  );
  return roadmap.scope.every((issueNumber) => completed.has(issueNumber));
}

/**
 * 再開した（`reopenedAt`がある）runで、再開より後に終わった工程がまだ無い（Issue #1626、#1684）。
 * 再開時はタスクの完了状態を残すため、全タスクが終わったままでも終了扱いにしない。
 * `finishTaskRunIfDone`（終了の確定）と`assessTaskRun`（進み具合の判定）が同じ条件で見る。
 */
export function isReopenedWithoutProgress(run: TaskRun): boolean {
  const { reopenedAt } = run;
  return (
    reopenedAt !== undefined &&
    !listTasks(run).some((task) => hasStageCompletedSince(task, reopenedAt))
  );
}

/** `since`（ISO8601）以後に終わった工程がある。 */
function hasStageCompletedSince(task: OrchestratedTask, since: string): boolean {
  const sinceMs = Date.parse(since);
  return TASK_STAGES.some((stage) => {
    const { completedAt } = task.stages[stage];
    return completedAt !== undefined && Date.parse(completedAt) >= sinceMs;
  });
}

/** 人がrunを終える。実行中の工程セッションは呼び出し側が先に止める前提。 */
export function finishTaskRun(run: TaskRun, now: Date): TaskRun {
  if (run.finishedAt !== undefined) {
    return run;
  }
  const next: TaskRun = { ...run, finishedAt: now.toISOString() };
  delete next.reopenedAt;
  return next;
}

/** 終わっておらず中断もしていない。同じフォルダで複数を並行して動かせる（Issue #1562）。 */
export function isTaskRunActive(run: TaskRun): boolean {
  return run.finishedAt === undefined && run.suspendedAt === undefined;
}

/** 人がrunを中断する。実行中の工程セッションは呼び出し側が先に止める前提。 */
export function suspendTaskRun(run: TaskRun, now: Date): TaskRun {
  return isTaskRunActive(run) ? { ...run, suspendedAt: now.toISOString() } : run;
}

/** 中断を外す。一時停止は呼び出し側が解く。 */
export function resumeTaskRun(run: TaskRun): TaskRun {
  if (run.suspendedAt === undefined) {
    return run;
  }
  const next = { ...run };
  delete next.suspendedAt;
  return next;
}

/**
 * 終わったrunか中断中のrunを動作中へ戻す（Issue #1620）。`finishedAt`と中断をともに外す（中断中に
 * 終えたrunは両方を持つ）。終わったrunには再開した時刻を残す（Issue #1626）。一時停止は呼び出し側が解く。
 */
export function reopenTaskRun(run: TaskRun, now: Date): TaskRun {
  if (isTaskRunActive(run)) {
    return run;
  }
  const resumed = resumeTaskRun(run);
  return run.finishedAt === undefined
    ? resumed
    : { ...resumed, finishedAt: undefined, reopenedAt: now.toISOString() };
}

/** 表示名を1行へ均し、上限で切り詰める。空白だけなら`undefined`（名前なし）。 */
export function normalizeTaskRunTitle(title: string | undefined): string | undefined {
  const trimmed = sanitizeInlineText(title ?? '', TASK_RUN_TITLE_MAX_LENGTH).trim();
  return trimmed === '' ? undefined : trimmed;
}

/**
 * 名前の入力欄（開始時とKanbanでの付け替え）の検証。保存時の`normalizeTaskRunTitle`が切り詰めるのと
 * 同じ条件（制御文字と不可視文字を均した後の長さ）で上限を測り、入力欄の判定と保存後の名前を揃える。
 */
export function validateTaskRunTitleInput(value: string): string | undefined {
  return stripControlChars(value).length > TASK_RUN_TITLE_MAX_LENGTH
    ? `${String(TASK_RUN_TITLE_MAX_LENGTH)}文字以内で入力してください`
    : undefined;
}

/**
 * 名前の入力欄の初期値にする文を、入力欄が受け付ける長さに収める。上限を超える文は、省略記号を
 * 含めて上限ちょうどになるよう切る。`sanitizeInlineText`は上限で切ってから省略記号を足すため、
 * そのまま初期値にすると`validateTaskRunTitleInput`が拒み、初期値のまま確定できない（Issue #2345）。
 */
export function fitTaskRunTitleInput(text: string): string {
  const stripped = stripControlChars(text);
  return stripped.length > TASK_RUN_TITLE_MAX_LENGTH
    ? `${stripped.slice(0, TASK_RUN_TITLE_MAX_LENGTH - 1)}…`
    : stripped;
}

const ENGINE_LABELS: Record<TaskRunEngine, string> = { codex: 'Codex', claude: 'Claude' };

/** 表示名に付ける短縮IDの長さ。タスクのブランチ名に入るrunIdの先頭と同じ桁数にする。 */
const SHORT_RUN_ID_LENGTH = 8;

/**
 * runの表示名。自由な指示のrunは、名前が無ければ開始時刻（UTC、分まで）とエンジン。
 *
 * ロードマップrunは題が既定でロードマップの題になり、同じロードマップのrunを区別できないため、
 * 番号と短縮IDを先頭に置く（Issue #2345）。名前は、人が付けた題、Kanbanで承認した成果、
 * ロードマップの題の順。
 *
 * 名前には外部由来の文が入り、通知にも出る。通知は`[文](command:…)`をリンクにするため、
 * `](`をゼロ幅スペースで切って文字のまま出す。
 */
export function taskRunLabel(run: TaskRun): string {
  return composeTaskRunLabel(run).replaceAll('](', ']\u200B(');
}

function composeTaskRunLabel(run: TaskRun): string {
  const title = normalizeTaskRunTitle(run.title);
  const { roadmap } = run;
  if (roadmap === undefined) {
    return title ?? `${run.startedAt.slice(0, 16).replace('T', ' ')} ${ENGINE_LABELS[run.engine]}`;
  }
  const customTitle = isAutoRoadmapRunTitle(title, roadmap.title) ? undefined : title;
  // 範囲（scope）が確定する前の提案は、まだ承認されていない
  const approved =
    roadmap.scope === undefined
      ? undefined
      : readTaskRunGoal({ goal: roadmap.selection?.proposal?.goal })?.objective;
  const name = customTitle ?? externalRunName(approved) ?? externalRunName(roadmap.title);
  const prefix = `#${String(roadmap.issueNumber)} ${run.runId.slice(0, SHORT_RUN_ID_LENGTH)}`;
  return name === undefined ? prefix : `${prefix} ${name}`;
}

/**
 * runの題が、ロードマップの題から自動で入れたものか。上限を超える題は入れ方で切り方が違うため、
 * チャットからの開始で入れる形（上限で切って省略記号を足す）と、開始時の入力欄の初期値
 * （`fitTaskRunTitleInput`）の両方を自動の題として扱う。
 */
function isAutoRoadmapRunTitle(
  title: string | undefined,
  roadmapTitle: string | undefined,
): boolean {
  return (
    title === normalizeTaskRunTitle(roadmapTitle) ||
    title === normalizeTaskRunTitle(fitTaskRunTitleInput(roadmapTitle ?? ''))
  );
}

/** 外部由来の文を表示名にする。途中で切れた認証情報が残らないよう、切り詰める前に伏せる。 */
function externalRunName(text: string | undefined): string | undefined {
  return text === undefined ? undefined : normalizeTaskRunTitle(redactCredentials(text).text);
}

/** 表示名を付け替える。空なら名前を外す。 */
export function setTaskRunTitle(run: TaskRun, title: string | undefined): TaskRun {
  const next = normalizeTaskRunTitle(title);
  if (next === run.title) {
    return run;
  }
  const updated = { ...run };
  if (next === undefined) {
    delete updated.title;
  } else {
    updated.title = next;
  }
  return updated;
}

/** Orchestratorセッションを開く前に世代を進める。 */
export function nextOrchestratorGeneration(run: TaskRun): TaskRun {
  return { ...run, orchestratorGeneration: run.orchestratorGeneration + 1 };
}

export function recordOrchestratorSession(run: TaskRun, sessionId: string): TaskRun {
  if (sessionId === '' || run.orchestratorSessionRefs.includes(sessionId)) {
    return run;
  }
  return { ...run, orchestratorSessionRefs: [...run.orchestratorSessionRefs, sessionId] };
}

/**
 * Orchestratorへ送ったイベント通知の数を保存する（Issue #2034）。保存値以下なら同じ`run`を返し、
 * 書き込みを起こさない（数は増えるだけで、遅れて届いた古い数で戻さない）。
 */
export function recordOrchestratorEventsSent(run: TaskRun, count: number): TaskRun {
  if (count <= (run.orchestratorEventsSent ?? 0)) {
    return run;
  }
  return { ...run, orchestratorEventsSent: count };
}

/** 自動引き継ぎで世代`generation`を起こしたことを記録する（Issue #1553）。 */
export function recordOrchestratorAutoHandoff(
  run: TaskRun,
  generation: number,
  now: Date,
): TaskRun {
  return {
    ...run,
    orchestratorAutoHandoffs: {
      count: (run.orchestratorAutoHandoffs?.count ?? 0) + 1,
      lastGeneration: generation,
      lastAt: now.toISOString(),
    },
  };
}

/** Reflex・オーケストレーターの判断の要約へ1行足す（Issue #1708）。 */
export function joinSummaries(first: string | undefined, second: string): string {
  return first === undefined ? second : `${first}\n${second}`;
}
