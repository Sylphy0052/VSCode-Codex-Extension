import { applyOptimizeGateResolution } from './optimizeLoop';
import { isFailedWithoutDefect, reviewFailureReason, unconfirmedText } from './reviewWithoutDefect';
import { findQuestionDangers, type RoadmapAskArgs } from './roadmapQuestionMcp';
import { tallyPrunedGates } from './runMetrics';
import { formatUnsettledSceneLines } from './taskRunDigest';
import { normalizeFailureCause, previousStageFailures, STAGE_LABELS } from './taskStagePrompts';
import {
  closeTaskBeforeStart,
  closeTaskWithoutMerge,
  currentStage,
  getTask,
  haltStage,
  isTaskDone,
  isTaskOutOfScope,
  joinSummaries,
  listTasks,
  resetStageForRetry,
  type OptimizeGateReason,
  type OrchestratedTask,
  type StageDecider,
  type StageGate,
  type StageGateChoice,
  type StageGateKind,
  type StageReviewResult,
  type TaskRun,
  type TaskStage,
} from './taskRunState';
import { sanitizeInlineText } from './untrustedText';

/**
 * オーケストレータモード（Issue #1505）の判断の関門の状態遷移（純粋関数）。
 *
 * 工程が失敗・要対応で止まったとき（`stageFailed`）と、レビューが直さずに残した指摘を持って
 * 終わったとき（`reviewFindings`）に関門を開き、次の手が決まるまでそのタスクの工程を始めない。
 * 関門は`judging`（Reflexの判定中）で開き、Reflexが決めれば決着、決められなければ
 * `awaitingUser`（ユーザーの判断待ち）にする。ただし回答者判定（Issue #1708）でオーケストレーターが
 * 決めてよいとされたら`awaitingOrchestrator`にし、オーケストレーターが決着させるか、ユーザーへ回す。
 * 自動のやり直しには上限を設け、上限に達したら判定せずにユーザーへ回す。実装への差し戻しが上限に
 * 達した関門は、Reflexに選択肢を選ばせずに回答者判定へ回し、差し戻しはユーザーだけが選べる（Issue #1771）。
 */

/** レビュー後に実装へ差し戻す回数の上限。超えた後の差し戻しはユーザーだけが選べる（Issue #1771）。 */
export const MAX_REVIEW_ROUNDS = 3;

/** 1つの工程をReflexの判定でやり直す回数の上限。超えたらユーザーへ回す。 */
export const MAX_AUTO_RETRIES = 3;

/** 1タスクに残す関門の上限。古い決着済みの関門から捨てる。 */
export const MAX_GATES_PER_TASK = 30;

const MAX_DETAIL_ITEM_LENGTH = 300;
const MAX_DETAIL_ITEMS = 20;
/** 関門の詳細に載せる未実測の場面の文の長さの上限。 */
const MAX_DETAIL_SCENE_LENGTH = 100;

/** Reflexへ示す選択肢。全角の括弧を入れない（Reflexが半角へ書き換えて照合できなくなる）。 */
export const GATE_OPTION_SEND_BACK = '実装へ差し戻す';
/** 残るのは指摘とは限らない（未実測の場面だけのこともある。Issue #2822）。 */
export const GATE_OPTION_PROCEED = '残った点を承知で進める';
export const GATE_OPTION_RETRY = '同じ工程をやり直す';
export const GATE_OPTION_ASK_USER = 'ユーザーに判断を上げる';
/** Reflexへは示さない（取り消せない判断なので自動では選ばせない）。Issue #1851。 */
export const GATE_OPTION_CLOSE = 'mergeせずに完了にする';

/** 関門の種類ごとに受け付ける決着。 */
const ALLOWED_CHOICES: Record<StageGateKind, readonly StageGateChoice[]> = {
  reviewFindings: ['sendBack', 'proceed'],
  stageFailed: ['retry', 'close'],
  // 最適化の関門（Issue #2106）。人だけが決着できる
  optimization: ['proceed', 'sendBack', 'close'],
  // 着手条件の関門（Issue #2222）。人だけが決着できる。`proceed`は満たした、`close`は今回は外す
  startCondition: ['proceed', 'close'],
};

/**
 * 最適化・着手条件と、起票の確認の関門は人だけが決着できる。`resolve_gate`で拒むときの理由
 * （Issue #2106・#2222・#2339）。
 */
export const HUMAN_ONLY_GATE_MESSAGE =
  '最適化・着手条件・起票の確認の関門は人だけが決着できる。Orchestratorは決着させられないので、ユーザーがKanbanで決めるのを待つ（本文で確かめない）';

/**
 * 人だけが決着できる関門か（Issue #2222）。Reflexの判定・Orchestratorの`resolve_gate`・
 * Reflexの審査にかけない。
 */
export function isHumanOnlyGate(gate: Pick<StageGate, 'kind' | 'humanOnly'>): boolean {
  return gate.kind === 'optimization' || gate.kind === 'startCondition' || gate.humanOnly === true;
}

/**
 * 関門がその決着を受け付けるか。最適化の関門は、基準値の計測失敗のとき`proceed`が測り直しを意味し、
 * `sendBack`（最良の候補の木へ戻す）は選べない（Issue #2106）。
 */
export function isGateChoiceAllowed(
  kind: StageGateKind,
  choice: StageGateChoice,
  optimizeReason?: OptimizeGateReason,
): boolean {
  if (kind === 'optimization' && optimizeReason === 'baselineFailed' && choice === 'sendBack') {
    return false;
  }
  return ALLOWED_CHOICES[kind].includes(choice);
}

/**
 * レビューが通過しなかった（medium以上の指摘か、未実測の場面が残った）タスクか。この状態で
 * 進めることは、Reflex・オーケストレーター・ユーザーの誰でも選べる（Issue #1771）。Reflexへの推奨は、
 * 直していない不具合の有無で分ける（`buildGateQuestion`。Issue #2885）。
 */
export function isReviewFailed(task: OrchestratedTask): boolean {
  return task.review?.passed === false;
}

/**
 * 実装への差し戻しが上限（`MAX_REVIEW_ROUNDS`）に達したか。達した後の差し戻しはユーザーだけが
 * 選べる。Reflexとオーケストレーターが選べるのは、残った点を承知で進めるかユーザーへ回すかだけ（Issue #1771）。
 */
export function isReviewRoundsExhausted(task: OrchestratedTask): boolean {
  return (task.reviewRounds ?? 0) >= MAX_REVIEW_ROUNDS;
}

/** 直していない不具合が無い不合格で、差し戻しの上限前か。上限後は推奨・材料を変えない（Issue #2885）。 */
function isNoDefectGate(task: OrchestratedTask): boolean {
  return !isReviewRoundsExhausted(task) && isFailedWithoutDefect(task.review);
}

/** 実装への差し戻しが上限に達した関門の要約（Issue #1771）。 */
export const REVIEW_ROUNDS_EXHAUSTED_SUMMARY = `実装への差し戻しが上限（${String(MAX_REVIEW_ROUNDS)}回）に達した`;

function isOpen(gate: StageGate): boolean {
  return (
    gate.status === 'judging' ||
    gate.status === 'awaitingOrchestrator' ||
    gate.status === 'awaitingUser'
  );
}

/** 条件に合う最後の関門（`findLast`はES2022のlibに無い）。 */
function lastGate(
  task: OrchestratedTask,
  predicate: (gate: StageGate) => boolean,
): StageGate | undefined {
  const gates = task.gates ?? [];
  for (let i = gates.length - 1; i >= 0; i--) {
    const gate = gates[i];
    if (gate !== undefined && predicate(gate)) {
      return gate;
    }
  }
  return undefined;
}

/** 決着していない関門。タスクが終わっていれば無い。 */
export function findOpenGate(task: OrchestratedTask): StageGate | undefined {
  return isTaskDone(task) ? undefined : lastGate(task, isOpen);
}

/** 最後に決着した関門（Kanbanに直前の判断として出す）。 */
export function findLastResolvedGate(task: OrchestratedTask): StageGate | undefined {
  return lastGate(task, (gate) => gate.status === 'resolved');
}

export function findStageGate(run: TaskRun, taskId: string, gateId: string): StageGate | undefined {
  return getTask(run, taskId)?.gates?.find((gate) => gate.gateId === gateId);
}

/**
 * 上限を超えた分を、決着した古い関門から捨てる。決着していない関門は捨てない。
 * 自動のやり直しに数える関門は最後まで残す。先に捨てると`countAutoRetries`が減り、
 * 上限（`MAX_AUTO_RETRIES`）に達した工程がまた自動でやり直せてしまう（Issue #1733）。
 */
function trimGates(gates: readonly StageGate[]): { kept: StageGate[]; pruned: StageGate[] } {
  const result = [...gates];
  const pruned: StageGate[] = [];
  while (result.length > MAX_GATES_PER_TASK) {
    const uncounted = result.findIndex((gate) => !isOpen(gate) && !isAutoRetry(gate));
    const index = uncounted >= 0 ? uncounted : result.findIndex((gate) => !isOpen(gate));
    if (index < 0) {
      break;
    }
    pruned.push(...result.splice(index, 1));
  }
  return { kept: result, pruned };
}

function withTaskUpdate(run: TaskRun, next: OrchestratedTask): TaskRun {
  return { ...run, tasks: { ...run.tasks, [next.taskId]: next } };
}

/** Reflexまたはオーケストレーターの判断で工程をやり直した関門か（ユーザーの判断は数えない）。 */
function isAutoRetry(gate: StageGate): boolean {
  return (
    gate.kind === 'stageFailed' &&
    gate.resolution !== undefined &&
    gate.resolution.by !== 'user' &&
    gate.resolution.choice === 'retry'
  );
}

/** その工程をReflexまたはオーケストレーターの判断でやり直した回数（ユーザーの判断は数えない）。 */
export function countAutoRetries(task: OrchestratedTask, stage: TaskStage): number {
  return (task.gates ?? []).filter((gate) => gate.stage === stage && isAutoRetry(gate)).length;
}

/** レビューの結果が関門を要するか（直さずに残した指摘がある、または通過しなかった）。 */
export function needsReviewGate(review: StageReviewResult | undefined): boolean {
  return review !== undefined && (!review.passed || review.remainingFindings.length > 0);
}

/**
 * 関門の詳細の1行目。レビューは指摘が無くても、台帳に未実測の場面が残れば通過しないので、
 * 通過しなかったことだけから「指摘が残っている」とは書かない（Issue #2822）。
 */
function reviewGateHeadline(review: StageReviewResult): string {
  if (review.passed) {
    return 'high・mediumの指摘は残っていない';
  }
  const digest = review.ledger?.kind === 'parsed' ? review.ledger.digest : undefined;
  const scenes = digest?.unsettledSceneCount ?? 0;
  const openFindings = digest?.openFindingCount ?? 0;
  const findings = review.remainingFindings.length;
  if (findings > 0) {
    return scenes > 0
      ? `直していない指摘が${String(findings)}件、未実測の場面が${String(scenes)}件残っている`
      : 'high・mediumの指摘が残っている';
  }
  if (openFindings > 0) {
    // 台帳の集計は指摘の文を持たないので、件数と読む場所だけを書く
    const sceneText = scenes > 0 ? `、未実測の場面が${String(scenes)}件` : '';
    return `台帳に未対応の指摘が${String(openFindings)}件${sceneText}残っている（指摘の内容はレビューの要約にある）`;
  }
  return scenes > 0
    ? `直していない指摘は無いが、未実測の場面が${String(scenes)}件残っている`
    : 'レビューは通過していないが、残った指摘も未実測の場面も報告されていない';
}

/**
 * 残った指摘と未実測の場面を関門の詳細にする。表示する側は長い詳細を後ろから切るので、
 * 数と長さに上限がある場面を、指摘より前に置く。直していない不具合が無い不合格では、通過しなかった
 * 理由と場面の根拠を添える（Issue #2885）。差し戻しの上限に達した後（`exhausted`）は添えない。
 */
export function reviewGateDetail(review: StageReviewResult, exhausted = false): string {
  const noDefect = !exhausted && isFailedWithoutDefect(review);
  // 理由は場面より前に置く。Orchestratorへの通知は詳細を後ろから切る
  const reason = noDefect ? reviewFailureReason(review) : '';
  const findings = review.remainingFindings
    .slice(0, MAX_DETAIL_ITEMS)
    .map((f) => `- ${sanitizeInlineText(f, MAX_DETAIL_ITEM_LENGTH)}`);
  const omitted = review.remainingFindings.length - findings.length;
  return [
    reviewGateHeadline(review),
    ...(reason === '' ? [] : [`- レビューの説明: ${reason}`]),
    ...(review.passed
      ? []
      : formatUnsettledSceneLines(review, '- 未実測の場面: ', MAX_DETAIL_SCENE_LENGTH, {
          evidence: noDefect,
        })),
    ...findings,
    ...(omitted > 0 ? [`（ほか${String(omitted)}件）`] : []),
  ].join('\n');
}

/**
 * 自動のやり直しが上限に達しているなら、その理由。Reflexに判定させずにユーザーへ回す。
 * 実装への差し戻しの上限は、ここでは扱わない（回答者判定へ回す。`isReviewRoundsExhausted`）。
 */
function limitReached(
  task: OrchestratedTask,
  kind: StageGateKind,
  stage: TaskStage,
): string | undefined {
  if (kind === 'reviewFindings') {
    return undefined;
  }
  return countAutoRetries(task, stage) >= MAX_AUTO_RETRIES
    ? `自動のやり直しが上限（${String(MAX_AUTO_RETRIES)}回）に達した`
    : undefined;
}

/**
 * 同じ工程の直前の失敗（今の関門を除く）と原因が同じか。同じなら自動のやり直しを選ばせず、
 * オーケストレーターの判断（方式を変える指示、計画の出し直し）へ回す。
 */
export function isRepeatedFailure(task: OrchestratedTask, gate: StageGate): boolean {
  if (gate.kind !== 'stageFailed') {
    return false;
  }
  const prior = (task.gates ?? []).filter(
    (g) => g.kind === 'stageFailed' && g.stage === gate.stage && g.gateId !== gate.gateId,
  );
  const last = prior.at(-1);
  return (
    last !== undefined && normalizeFailureCause(last.detail) === normalizeFailureCause(gate.detail)
  );
}

/** 同じ原因の失敗でReflexの判定を飛ばすときの要約。 */
export const REPEATED_FAILURE_SUMMARY =
  '前回と同じ原因で失敗した。自動のやり直しにせず、方式を変える指示か計画の出し直しを判断する';

/** 直していない不具合が無い不合格で、差し戻すか進むかを選ぶ基準（Issue #2885）。 */
const NO_DEFECT_CRITERIA =
  '選び方: 確認を工程の環境で実行できるなら差し戻す。実行できない理由がある、または後の工程や別のタスクで確認すると' +
  '決まっているなら、残った点を承知で進める。確認できていない点がセキュリティ・データの消失・取り消せない操作に関わるとき、' +
  'どちらか分からないときは、ユーザーに判断を上げる。';

/**
 * 直していない不具合が無い不合格を、Reflexの判定だけでは進めない理由（Issue #2885）。推奨を外した分、
 * 取り返しのつかない操作に関わる未確認を見落とさないよう、判定の外で確かめる。進めてよければ`undefined`。
 */
export function proceedBlockedReason(task: OrchestratedTask, gate: StageGate): string | undefined {
  const review = task.review;
  if (gate.kind !== 'reviewFindings' || review === undefined || !isNoDefectGate(task)) {
    return undefined;
  }
  const { userOnly } = findQuestionDangers({
    question: '',
    reason: '',
    options: [],
    // 関門の詳細は場面の文を切ってあるので、切る前の行を調べる
    evidence: unconfirmedText(review),
  });
  if (userOnly.length > 0) {
    return `未確認の点が取り返しのつかない操作に関わる語を含むため、自動では進めない: ${userOnly.join('、')}`;
  }
  const digest = review.ledger?.kind === 'parsed' ? review.ledger.digest : undefined;
  const hidden = (digest?.unsettledSceneCount ?? 0) - (digest?.unsettledScenes.length ?? 0);
  return hidden > 0
    ? `未実測の場面のうち${String(hidden)}件の内容が判定に渡っていないため、自動では進めない`
    : undefined;
}

/**
 * 回答者判定でオーケストレーターが決めてよいとされたとき、オーケストレーターが選べる範囲の補足
 * （Issue #1771）。判断の材料とオーケストレーターへの通知に使う。制約が無ければ`undefined`。
 */
export function orchestratorGateScope(task: OrchestratedTask, gate: StageGate): string | undefined {
  if (gate.kind !== 'reviewFindings') {
    return undefined;
  }
  if (isReviewRoundsExhausted(task)) {
    return `${REVIEW_ROUNDS_EXHAUSTED_SUMMARY}ため、実装へ差し戻せるのはユーザーだけ。オーケストレーターが選べるのは、残った点を承知で進めるかユーザーへ回すか`;
  }
  if (isFailedWithoutDefect(task.review)) {
    return `レビューは通過していないが、直していない不具合の指摘は無い。${NO_DEFECT_CRITERIA}未確認のまま進むことは残件に記録され、受入基準を下げる判断には当たらない`;
  }
  return isReviewFailed(task)
    ? 'レビューが通過していない。オーケストレーターは実装への差し戻しのほか、残った点を承知で進めることも選べる'
    : undefined;
}

/**
 * 関門を開く。`reviewFindings`はレビューを終えて「mergeとcleanup」が未着手のとき、
 * `stageFailed`は現在の工程が止まっているときだけ開く。決着していない関門が既にあれば
 * そのまま返す。自動のやり直しが上限に達していれば、判定中を飛ばしてユーザーの判断待ちで開く。
 */
export function openStageGate(
  run: TaskRun,
  taskId: string,
  input: {
    gateId: string;
    kind: 'reviewFindings' | 'stageFailed';
    detail: string;
    humanOnly?: true;
  },
  now: Date,
): TaskRun {
  const task = getTask(run, taskId);
  const stage = task === undefined ? undefined : currentStage(task);
  if (task === undefined || stage === undefined || findOpenGate(task) !== undefined) {
    return run;
  }
  const gateStage: TaskStage = input.kind === 'reviewFindings' ? 'review' : stage;
  const expected =
    input.kind === 'reviewFindings'
      ? stage === 'mergeCleanup' && task.stages.mergeCleanup.status === 'notStarted'
      : task.stages[stage].status === 'halted' && task.attention !== 'stopped';
  if (!expected) {
    return run;
  }
  const at = now.toISOString();
  const limit = limitReached(task, input.kind, gateStage);
  const exhausted = input.kind === 'reviewFindings' && isReviewRoundsExhausted(task);
  const gate: StageGate = {
    gateId: input.gateId,
    kind: input.kind,
    stage: gateStage,
    status: limit === undefined && input.humanOnly !== true ? 'judging' : 'awaitingUser',
    detail: input.detail,
    ...(input.humanOnly === true ? { humanOnly: true as const } : {}),
    reflexSummary: limit ?? (exhausted ? REVIEW_ROUNDS_EXHAUSTED_SUMMARY : undefined),
    resolution: undefined,
    openedAt: at,
  };
  // 判断待ちで開くのは`stageFailed`だけ。その注意は止めたときの要対応・失敗のまま
  // 刈る前に決着者別の件数を指標へ足す（Issue #2081）。刈った後では数え落とす
  const { kept, pruned } = trimGates([...(task.gates ?? []), gate]);
  return withTaskUpdate(run, {
    ...task,
    gates: kept,
    ...(pruned.length === 0 ? {} : { metricsTally: tallyPrunedGates(task, pruned) }),
    updatedAt: at,
  });
}

/**
 * 最適化の関門を開く（Issue #2106）。最適化の仕様を持つタスクの現在の工程に、人の判断待ち
 * （`awaitingUser`）で開く。`judging`を通さないので、Reflexの判定にかからない。決着していない関門が
 * 既にあれば何もしない。立てる契機（基準値の計測失敗・PRの木の不一致・review後の悪化・merge前の
 * 計測失敗）は呼び出し側（#2111）が決める。
 */
export function openOptimizeGate(
  run: TaskRun,
  taskId: string,
  input: { gateId: string; reason: OptimizeGateReason; detail: string },
  now: Date,
): TaskRun {
  const task = getTask(run, taskId);
  const stage = task === undefined ? undefined : currentStage(task);
  if (
    task === undefined ||
    stage === undefined ||
    task.optimization === undefined ||
    findOpenGate(task) !== undefined
  ) {
    return run;
  }
  return withHumanOnlyGate(run, task, stage, {
    gateId: input.gateId,
    kind: 'optimization',
    detail: input.detail,
    optimizeReason: input.reason,
    now,
  });
}

/**
 * 人だけが決着できる関門（最適化・着手条件）を、人の判断待ち（`awaitingUser`）で足す。`judging`を通さない
 * ので、Reflexの判定にかからない。タスクの注意が無ければユーザーの判断待ちにする。
 */
function withHumanOnlyGate(
  run: TaskRun,
  task: OrchestratedTask,
  stage: TaskStage,
  input: {
    gateId: string;
    kind: 'optimization' | 'startCondition';
    detail: string;
    optimizeReason?: OptimizeGateReason;
    startConditionIssue?: number;
    excludedDependencies?: readonly string[];
    startConditionUnreadable?: boolean;
    now: Date;
  },
): TaskRun {
  const at = input.now.toISOString();
  const gate: StageGate = {
    gateId: input.gateId,
    kind: input.kind,
    stage,
    status: 'awaitingUser',
    detail: input.detail,
    ...(input.optimizeReason === undefined ? {} : { optimizeReason: input.optimizeReason }),
    ...(input.startConditionIssue === undefined
      ? {}
      : { startConditionIssue: input.startConditionIssue }),
    ...(input.excludedDependencies === undefined
      ? {}
      : { excludedDependencies: input.excludedDependencies }),
    ...(input.startConditionUnreadable === true ? { startConditionUnreadable: true } : {}),
    reflexSummary: undefined,
    resolution: undefined,
    openedAt: at,
  };
  const { kept, pruned } = trimGates([...(task.gates ?? []), gate]);
  return withTaskUpdate(run, {
    ...task,
    gates: kept,
    ...(pruned.length === 0 ? {} : { metricsTally: tallyPrunedGates(task, pruned) }),
    attention: task.attention === 'none' ? 'awaitingUser' : task.attention,
    updatedAt: at,
  });
}

/** 着手条件の関門の内容（`StageGate.detail`）の上限。外部由来の文を1行にしてから切る。 */
export const MAX_START_CONDITION_DETAIL_LENGTH = 600;

/**
 * 着手条件の関門を開く（Issue #2222）。「実装とPR作成」が未着手のタスクの現在の工程に、人の判断待ちで開く。
 * 終わったタスクと、決着していない関門が既にあるタスクには開かない。`issueNumber`はIssueの着手条件で
 * 立てたときだけ渡す（「満たした」と決着させたらrunに記録し、計画を出し直しても立て直さない）。
 */
export function openStartConditionGate(
  run: TaskRun,
  taskId: string,
  input: {
    gateId: string;
    detail: string;
    issueNumber?: number;
    excludedDependencies?: readonly string[];
    unreadable?: boolean;
  },
  now: Date,
): TaskRun {
  const task = getTask(run, taskId);
  const stage = task === undefined ? undefined : currentStage(task);
  if (
    task === undefined ||
    stage === undefined ||
    task.stages.implement.status !== 'notStarted' ||
    findOpenGate(task) !== undefined
  ) {
    return run;
  }
  return withHumanOnlyGate(run, task, stage, {
    gateId: input.gateId,
    kind: 'startCondition',
    detail: sanitizeInlineText(input.detail, MAX_START_CONDITION_DETAIL_LENGTH),
    ...(input.issueNumber === undefined ? {} : { startConditionIssue: input.issueNumber }),
    ...(input.excludedDependencies === undefined
      ? {}
      : { excludedDependencies: input.excludedDependencies }),
    ...(input.unreadable === true ? { startConditionUnreadable: true } : {}),
    now,
  });
}

/**
 * 本文を取得できずに立てた着手条件の関門を、読み直した結果で書き換える（Issue #2226）。決着は人に残し、
 * 内容と`startConditionUnreadable`だけを直す。内容が変われば関門の識別子を振り直し、古い内容を見て
 * 下した決着を受け付けない。依存先を外した文は残す。
 */
export function refreshUnreadableStartConditionGate(
  run: TaskRun,
  taskId: string,
  input: { gateId: string; detail: string; unreadable: boolean },
  now: Date,
): TaskRun {
  const task = getTask(run, taskId);
  const open = task === undefined ? undefined : findOpenGate(task);
  if (task === undefined || open?.startConditionUnreadable !== true) {
    return run;
  }
  const excluded = (open.excludedDependencies ?? []).flatMap((id) => {
    const dep = getTask(run, id);
    return dep === undefined ? [] : [dep];
  });
  const notes = excluded.sort(compareExcludedDependencies).map(exclusionNote);
  const detail = sanitizeInlineText(
    [...notes, input.detail].join(' / '),
    MAX_START_CONDITION_DETAIL_LENGTH,
  );
  if (detail === open.detail) {
    return run;
  }
  const refreshed: StageGate = { ...open, gateId: input.gateId, detail };
  if (!input.unreadable) {
    delete refreshed.startConditionUnreadable;
  }
  return withTaskUpdate(run, {
    ...task,
    gates: (task.gates ?? []).map((g) => (g.gateId === open.gateId ? refreshed : g)),
    updatedAt: now.toISOString(),
  });
}

/**
 * 着手条件で外したタスクに依存するタスクへ、同じ種類の関門を立てる（Issue #2222）。外したタスクは完了扱いで
 * 依存先を満たすが、条件を前提にした作業を人の判断なしに走らせない。着手条件の関門が既に開いていれば、
 * その内容に外したことを書き足す（どちらの理由も同じ1回の判断で決める）。範囲外のタスクは始めないので立てない。
 */
function gateDependentsOfExcluded(
  run: TaskRun,
  excludedTaskId: string,
  sourceGateId: string,
  now: Date,
): TaskRun {
  let next = run;
  for (const dependent of listTasks(run)) {
    if (!dependent.dependsOn.includes(excludedTaskId) || isTaskOutOfScope(run, dependent)) {
      continue;
    }
    next = gateForExcludedDependency(
      next,
      dependent.taskId,
      excludedTaskId,
      `${sourceGateId}-${dependent.taskId}`,
      now,
    );
  }
  return next;
}

/** 依存先を外したことを、関門の内容に書く文。 */
function exclusionNote(dep: OrchestratedTask): string {
  const label =
    dep.issueNumber === undefined ? dep.taskId : `${dep.taskId}（#${String(dep.issueNumber)}）`;
  return `依存先${label}を着手条件の関門で今回は外した`;
}

/** 依存先を外した文を並べる順。Issue番号順で、番号の無いタスクは後ろに置く。 */
function compareExcludedDependencies(a: OrchestratedTask, b: OrchestratedTask): number {
  const byIssue =
    (a.issueNumber ?? Number.MAX_SAFE_INTEGER) - (b.issueNumber ?? Number.MAX_SAFE_INTEGER);
  return byIssue !== 0 ? byIssue : a.taskId.localeCompare(b.taskId, 'en', { numeric: true });
}

/**
 * 内容の先頭に並ぶ、扱い済みの依存先（`covered`）の文へ`added`の文を加えて、決まった順に並べ直す。順を
 * 固定し、本文の読み直し（`refreshUnreadableStartConditionGate`）で並びだけが変わって関門の識別子が
 * 振り直されないようにする。
 */
function prependExclusionNote(
  detail: string,
  covered: readonly OrchestratedTask[],
  added: OrchestratedTask,
): string {
  let rest = detail;
  let remaining = covered;
  const leading = [added];
  for (;;) {
    const found = remaining.find((dep) => rest.startsWith(`${exclusionNote(dep)} / `));
    if (found === undefined) {
      break;
    }
    leading.push(found);
    remaining = remaining.filter((dep) => dep !== found);
    rest = rest.slice(`${exclusionNote(found)} / `.length);
  }
  return [...leading.sort(compareExcludedDependencies).map(exclusionNote), rest].join(' / ');
}

/**
 * 依存先`excludedTaskId`を外したことを理由に、タスクへ着手条件の関門を立てる。着手条件の関門が既に
 * 開いていれば、その内容に外したことを書き足す（既に扱っていれば足さない）。書き足す文は、長い内容の
 * 切り詰めで落ちないように先頭へ置く。
 */
function gateForExcludedDependency(
  run: TaskRun,
  taskId: string,
  excludedTaskId: string,
  gateId: string,
  now: Date,
): TaskRun {
  const dependent = getTask(run, taskId);
  const excluded = getTask(run, excludedTaskId);
  if (dependent === undefined || excluded === undefined) {
    return run;
  }
  const note = exclusionNote(excluded);
  const open = findOpenGate(dependent);
  if (open?.kind === 'startCondition') {
    // 旧版の関門が内容の文で扱っている依存先は、一覧を作るときに引き継ぐ
    const covered = dependent.dependsOn.flatMap((id) => {
      const dep = getTask(run, id);
      return dep !== undefined && coversExclusion(open, dep) ? [dep] : [];
    });
    return covered.some((dep) => dep.taskId === excludedTaskId)
      ? run
      : withTaskUpdate(run, {
          ...dependent,
          gates: replaceGate(dependent, {
            ...open,
            excludedDependencies: [...covered.map((dep) => dep.taskId), excludedTaskId],
            detail: open.detail.includes(note)
              ? open.detail
              : sanitizeInlineText(
                  prependExclusionNote(open.detail, covered, excluded),
                  MAX_START_CONDITION_DETAIL_LENGTH,
                ),
          }),
          updatedAt: now.toISOString(),
        });
  }
  return openStartConditionGate(
    run,
    taskId,
    {
      gateId,
      detail: `${note}。外したタスクの条件を前提にした作業になりうるので、進めるか今回は外すかを決める`,
      excludedDependencies: [excludedTaskId],
    },
    now,
  );
}

/** 着手条件の関門で「今回は外す」と決着させて閉じたタスクか（Issue #2222）。 */
function isExcludedByStartCondition(task: OrchestratedTask): boolean {
  return (
    isTaskDone(task) &&
    (task.gates ?? []).some((g) => g.kind === 'startCondition' && g.resolution?.choice === 'close')
  );
}

/** Issueの着手条件の関門の内容（`gateDetail`）の末尾の文。 */
export const START_CONDITION_DETAIL_SUFFIX = '「今回は外す」を選ぶ';

/**
 * Issue #2226より前の版が、Issueの着手条件の関門の内容の末尾へ` / `で書き足した文。末尾の固定の文より
 * 後ろだけを見る（それより前は外部由来の文を含む）。切り詰めた内容（「…」で終わる）は固定の文が落ちて
 * 外部由来の文の中の同じ文を末尾と取り違えうるので、何も拾わない。途中に完結した書き足し文があっても、
 * 長い本文だけで同じ内容を作れて区別できないので認めない（依存の関門がもう1回立つ安全側）。
 */
function appendedNotes(detail: string): string[] {
  const at = detail.lastIndexOf(START_CONDITION_DETAIL_SUFFIX);
  if (at < 0 || detail.endsWith('…')) {
    return [];
  }
  const [head, ...notes] = detail.slice(at + START_CONDITION_DETAIL_SUFFIX.length).split(' / ');
  return head === '' ? notes : [];
}

/**
 * 関門が、依存先`dep`を外したことを扱っているか。`excludedDependencies`のほか、Issue #2226より前に
 * 立てた関門は内容の文で見る。Issueの着手条件の関門（`startConditionIssue`あり）は内容に外部由来の文を
 * 含むので、末尾へ書き足した文だけを照らす。
 */
function coversExclusion(gate: StageGate, dep: OrchestratedTask): boolean {
  if (gate.excludedDependencies?.includes(dep.taskId) === true) {
    return true;
  }
  const note = exclusionNote(dep);
  return gate.startConditionIssue === undefined
    ? gate.excludedDependencies === undefined && gate.detail.includes(note)
    : appendedNotes(gate.detail).includes(note);
}

/**
 * 依存先`dep`が着手条件の関門で外したタスクで、`task`の側で人がまだ「進める」と決めていないか
 * （Issue #2226）。外したタスクは完了扱いだが、「実装とPR作成」の開始の判定ではこの依存先を未完了として
 * 扱い、関門を経ずに工程が始まる経路を残さない。「進める」の決着は、その関門が扱った依存先にだけ効く。
 */
export function isUnsettledExcludedDependency(
  task: OrchestratedTask,
  dep: OrchestratedTask,
): boolean {
  return (
    isExcludedByStartCondition(dep) &&
    !(task.gates ?? []).some(
      (g) =>
        g.kind === 'startCondition' &&
        g.resolution?.choice === 'proceed' &&
        coversExclusion(g, dep),
    )
  );
}

/** `task`に開いている着手条件の関門が、依存先`dep`を外したことの決着を待っているか。 */
export function isAwaitingExclusionDecision(
  task: OrchestratedTask,
  dep: OrchestratedTask,
): boolean {
  const open = findOpenGate(task);
  return open?.kind === 'startCondition' && coversExclusion(open, dep);
}

/**
 * 着手条件で外したタスクに依存する、未着手のタスクへ関門を立てる（Issue #2222）。決着の時点では
 * `gateDependentsOfExcluded`が立てるが、その後に計画を出し直して依存を足した・タスクを作り直した・範囲へ
 * 入ったタスクはそこを通らないため、計画と範囲を変えるたびと、関門を決着させるたび（別の関門が開いていて
 * 立てられなかったタスクのため。Issue #2226）に確かめ直す。範囲外・着手済み・完了のタスクと、外した
 * 依存先すべてを人が既に進めたタスクには立てない。
 */
export function gateTasksDependingOnExcluded(
  run: TaskRun,
  newId: () => string,
  now: Date,
): TaskRun {
  let next = run;
  for (const task of listTasks(run)) {
    const excluded = task.dependsOn.filter((id) => {
      const dep = getTask(run, id);
      return dep !== undefined && isUnsettledExcludedDependency(task, dep);
    });
    if (
      excluded.length === 0 ||
      isTaskDone(task) ||
      task.stages.implement.status !== 'notStarted' ||
      isTaskOutOfScope(run, task)
    ) {
      continue;
    }
    const gateId = newId();
    for (const excludedTaskId of excluded) {
      next = gateForExcludedDependency(next, task.taskId, excludedTaskId, gateId, now);
    }
  }
  return next;
}

/**
 * 着手条件の関門の決着（Issue #2222）。人だけが決着できる。`proceed`（満たした）は関門を閉じて工程を
 * 始められる状態へ戻し、Issueの着手条件ならrunに記録する。`close`（今回は外す）は理由を要し、未着手の
 * タスクを`closeTaskBeforeStart`で、止まったタスクを`closeTaskWithoutMerge`で完了にしてから、依存する
 * タスクに同じ種類の関門を立てる。工程が動いている間の`close`は受け付けない。
 */
function resolveStartConditionGate(
  run: TaskRun,
  taskId: string,
  gateId: string,
  resolution: { choice: StageGateChoice; by: StageDecider; closeReason?: string | undefined },
  now: Date,
): TaskRun {
  const task = getTask(run, taskId);
  const gate = task === undefined ? undefined : findOpenGate(task);
  if (
    task === undefined ||
    gate?.gateId !== gateId ||
    resolution.by !== 'user' ||
    task.attention === 'stopping' ||
    !isGateChoiceAllowed('startCondition', resolution.choice)
  ) {
    return run;
  }
  const at = now.toISOString();
  const resolved: StageGate = {
    ...gate,
    status: 'resolved',
    resolution: { choice: resolution.choice, by: 'user', at },
  };
  const updated = withTaskUpdate(run, {
    ...task,
    gates: replaceGate(task, resolved),
    attention: task.attention === 'awaitingUser' ? 'none' : task.attention,
    updatedAt: at,
  });
  if (resolution.choice === 'proceed') {
    const issue = gate.startConditionIssue;
    const met = run.startConditionsMet ?? [];
    return issue === undefined || met.includes(issue)
      ? updated
      : { ...updated, startConditionsMet: [...met, issue] };
  }
  const stage = currentStage(task);
  const status = stage === undefined ? undefined : task.stages[stage].status;
  const closure = { reason: resolution.closeReason ?? '', by: 'user' as const };
  const closed =
    status === 'halted'
      ? closeTaskWithoutMerge(updated, taskId, closure, now)
      : status === 'notStarted'
        ? closeTaskBeforeStart(updated, taskId, closure, now)
        : updated;
  return closed === updated ? run : gateDependentsOfExcluded(closed, taskId, gateId, now);
}

function updateGate(
  run: TaskRun,
  taskId: string,
  gateId: string,
  update: (task: OrchestratedTask, gate: StageGate) => OrchestratedTask | undefined,
): TaskRun {
  const task = getTask(run, taskId);
  const gate = task?.gates?.find((g) => g.gateId === gateId);
  if (task === undefined || gate === undefined || findOpenGate(task)?.gateId !== gateId) {
    return run;
  }
  const next = update(task, gate);
  return next === undefined ? run : withTaskUpdate(run, next);
}

function replaceGate(task: OrchestratedTask, next: StageGate): readonly StageGate[] {
  return (task.gates ?? []).map((g) => (g.gateId === next.gateId ? next : g));
}

/**
 * Reflexの判定中・オーケストレーターの判断待ちの関門をユーザーの判断待ちにする。
 * `reviewFindings`はタスクの注意もユーザー判断待ちにする（`stageFailed`は止めたときの
 * 要対応・失敗のまま）。
 */
export function escalateStageGate(
  run: TaskRun,
  taskId: string,
  gateId: string,
  reflexSummary: string | undefined,
  now: Date,
): TaskRun {
  return updateGate(run, taskId, gateId, (task, gate) => {
    if (gate.status !== 'judging' && gate.status !== 'awaitingOrchestrator') {
      return undefined;
    }
    const at = now.toISOString();
    return {
      ...task,
      gates: replaceGate(task, { ...gate, status: 'awaitingUser', reflexSummary }),
      attention:
        gate.kind === 'reviewFindings' && task.attention === 'none'
          ? 'awaitingUser'
          : task.attention,
      updatedAt: at,
    };
  });
}

/** Reflexの判定中の関門をオーケストレーターの判断待ちにする（Issue #1708）。 */
export function markGateAwaitingOrchestrator(
  run: TaskRun,
  taskId: string,
  gateId: string,
  reflexSummary: string,
  now: Date,
): TaskRun {
  return updateGate(run, taskId, gateId, (task, gate) =>
    gate.status === 'judging'
      ? {
          ...task,
          gates: replaceGate(task, { ...gate, status: 'awaitingOrchestrator', reflexSummary }),
          updatedAt: now.toISOString(),
        }
      : undefined,
  );
}

/**
 * 最適化の関門を、工程を止めてから開く（Issue #2111）。工程のセッションが動いている（`running`）
 * ときは止めずに関門だけ開く（merge直前の計測の失敗。mergeは承認経路が拒み続ける）。
 */
export function openOptimizeGateHalting(
  run: TaskRun,
  taskId: string,
  input: { gateId: string; reason: OptimizeGateReason; detail: string },
  now: Date,
): TaskRun {
  const task = getTask(run, taskId);
  const stage = task === undefined ? undefined : currentStage(task);
  if (task === undefined || stage === undefined || task.optimization === undefined) {
    return run;
  }
  const halted =
    task.stages[stage].status === 'running'
      ? run
      : haltStage(run, taskId, 'awaitingUser', input.detail, now);
  return openOptimizeGate(halted, taskId, input, now);
}

/**
 * 最適化の関門の決着（Issue #2111）。ループの状態を`applyOptimizeGateResolution`で進め、
 * 止めた工程を未着手へ戻す。`sendBack`は「実装とPR作成」から（作業ツリーを最良の木へ戻して）
 * やり直す。`close`は止まった工程だけを、mergeせずに完了にする。
 */
function resolveOptimizeGate(
  run: TaskRun,
  closed: OrchestratedTask,
  gate: StageGate,
  resolution: { choice: StageGateChoice; closeReason?: string | undefined },
  status: OrchestratedTask['stages'][TaskStage]['status'],
  now: Date,
): OrchestratedTask | undefined {
  const applied =
    closed.optimizeLoop === undefined || gate.optimizeReason === undefined
      ? undefined
      : applyOptimizeGateResolution(closed.optimizeLoop, gate.optimizeReason, resolution.choice);
  const base: OrchestratedTask = {
    ...closed,
    ...(applied === undefined ? {} : { optimizeLoop: applied.state }),
  };
  if (resolution.choice === 'close') {
    return status === 'halted'
      ? getTask(
          closeTaskWithoutMerge(
            withTaskUpdate(run, base),
            closed.taskId,
            { reason: resolution.closeReason ?? '', by: 'user' },
            now,
          ),
          closed.taskId,
        )
      : undefined;
  }
  if (status !== 'halted') {
    return { ...base, attention: base.attention === 'awaitingUser' ? 'none' : base.attention };
  }
  if (resolution.choice === 'sendBack') {
    const reset = {
      status: 'notStarted' as const,
      pendingDecision: undefined,
      completedAt: undefined,
    };
    return {
      ...base,
      stages: {
        ...base.stages,
        implement: { ...base.stages.implement, ...reset },
        review: { ...base.stages.review, ...reset },
        mergeCleanup: { ...base.stages.mergeCleanup, ...reset },
      },
      attention: 'none',
      failure: undefined,
      haltCause: undefined,
      updatedAt: now.toISOString(),
    };
  }
  return getTask(resetStageForRetry(withTaskUpdate(run, base), closed.taskId, now), closed.taskId);
}

/** 「実装とPR作成」と「レビュー」を未着手へ戻す（差し戻し）。 */
function sendBackToImplement(task: OrchestratedTask): OrchestratedTask {
  const reset = {
    status: 'notStarted' as const,
    pendingDecision: undefined,
    completedAt: undefined,
  };
  return {
    ...task,
    stages: {
      ...task.stages,
      implement: { ...task.stages.implement, ...reset },
      review: { ...task.stages.review, ...reset },
    },
    reviewRounds: (task.reviewRounds ?? 0) + 1,
  };
}

/**
 * 関門を決着させる。Reflexは判定中の関門に、オーケストレーターは自分の判断待ちの関門
 * （判断をReflexが妥当と判定した`reflexApproved`なら、ユーザーの判断待ちの関門にも。Issue #1787）に、
 * ユーザーはどの開いた関門にも決着を付けられる（ユーザーの判断を優先し、遅れて届いたReflexや
 * オーケストレーターの判断は捨てる）。関門の種類に合わない決着と、
 * タスクが関門を開いたときの状態から動いているときはそのまま返す（呼び出し側は戻り値が元の
 * runかどうかで受理を判定する）。
 * - `sendBack`: 「実装とPR作成」から やり直す（同じworktree・ブランチ・PRを使う）
 * - `proceed`: 残った点を承知で「mergeとcleanup」へ進む。レビューが通過しなかったタスクでも
 *   Reflex・オーケストレーター・ユーザーの誰でも選べる（Issue #1771）
 * - `sendBack`は、差し戻しが上限に達した後はユーザーの決着だけ受け付ける（Issue #1771）
 * - `retry`: 止まった工程を未着手へ戻す（`resetStageForRetry`）
 * - `close`: mergeせずに完了にする（`closeTaskWithoutMerge`。Issue #1851）。理由（`closeReason`）が要り、
 *   Reflexの決着は受け付けない
 */
export function resolveStageGate(
  run: TaskRun,
  taskId: string,
  gateId: string,
  resolution: {
    choice: StageGateChoice;
    by: StageDecider;
    reflexSummary?: string;
    reflexApproved?: boolean;
    closeReason?: string | undefined;
  },
  now: Date,
): TaskRun {
  const resolved =
    findStageGate(run, taskId, gateId)?.kind === 'startCondition'
      ? resolveStartConditionGate(run, taskId, gateId, resolution, now)
      : resolveOtherStageGate(run, taskId, gateId, resolution, now);
  if (resolved === run) {
    return run;
  }
  // 決着で関門が無くなったタスクへ、外した依存先の着手条件の関門を立て直す（Issue #2226）。
  // 関門の識別子は決着させた関門から導く（同じ決着の中で一意になればよい）
  let seq = 0;
  return gateTasksDependingOnExcluded(
    resolved,
    () => {
      seq += 1;
      return `${gateId}-excluded-${String(seq)}`;
    },
    now,
  );
}

function resolveOtherStageGate(
  run: TaskRun,
  taskId: string,
  gateId: string,
  resolution: {
    choice: StageGateChoice;
    by: StageDecider;
    reflexSummary?: string;
    reflexApproved?: boolean;
    closeReason?: string | undefined;
  },
  now: Date,
): TaskRun {
  const at = now.toISOString();
  return updateGate(run, taskId, gateId, (task, gate) => {
    if (resolution.by === 'reflex' && gate.status !== 'judging') {
      return undefined;
    }
    if (isHumanOnlyGate(gate) && resolution.by !== 'user') {
      return undefined;
    }
    if (
      resolution.choice === 'close' &&
      (resolution.by === 'reflex' || (resolution.closeReason ?? '').trim() === '')
    ) {
      return undefined;
    }
    if (
      resolution.by === 'orchestrator' &&
      gate.status !== 'awaitingOrchestrator' &&
      !(resolution.reflexApproved === true && gate.status === 'awaitingUser')
    ) {
      return undefined;
    }
    if (!isGateChoiceAllowed(gate.kind, resolution.choice, gate.optimizeReason)) {
      return undefined;
    }
    if (
      resolution.by !== 'user' &&
      resolution.choice === 'sendBack' &&
      isReviewRoundsExhausted(task)
    ) {
      return undefined;
    }
    const resolved: StageGate = {
      ...gate,
      status: 'resolved',
      reflexSummary: resolution.reflexSummary ?? gate.reflexSummary,
      resolution: { choice: resolution.choice, by: resolution.by, at },
    };
    const closed: OrchestratedTask = { ...task, gates: replaceGate(task, resolved), updatedAt: at };
    const stage = currentStage(task);
    if (stage === undefined || task.attention === 'stopping') {
      return undefined;
    }
    const status = task.stages[stage].status;
    if (gate.kind === 'optimization') {
      return resolveOptimizeGate(run, closed, gate, resolution, status, now);
    }
    if (gate.kind === 'reviewFindings') {
      // 関門を開いた後に再読み込みで「mergeとcleanup」が止まった（PRが閉じられた等）場合も決着させる
      if (stage !== 'mergeCleanup' || (status !== 'notStarted' && status !== 'halted')) {
        return undefined;
      }
      if (status === 'halted' && resolution.choice === 'proceed') {
        // 止まった理由は関門と別の外部要因なので消さない。ユーザーが理由を見てやり直す
        return closed;
      }
      const reset = getTask(resetStageForRetry(withTaskUpdate(run, closed), taskId, now), taskId);
      const base: OrchestratedTask = {
        ...(reset ?? closed),
        attention: 'none',
        failure: undefined,
      };
      return resolution.choice === 'sendBack' ? sendBackToImplement(base) : base;
    }
    if (status !== 'halted') {
      return undefined;
    }
    if (resolution.choice === 'close' && resolution.by !== 'reflex') {
      const reason = resolution.closeReason ?? '';
      return getTask(
        closeTaskWithoutMerge(
          withTaskUpdate(run, closed),
          taskId,
          { reason, by: resolution.by },
          now,
        ),
        taskId,
      );
    }
    return getTask(resetStageForRetry(withTaskUpdate(run, closed), taskId, now), taskId);
  });
}

/**
 * オーケストレーターの判断待ちの関門をユーザーの判断待ちへ回す（オーケストレーターが自分では
 * 決められないとした）。`reason`はReflexの要約に添えて残す。判断待ちでなければそのまま返す。
 */
export function escalateGateToUser(
  run: TaskRun,
  taskId: string,
  gateId: string,
  reason: string,
  now: Date,
): TaskRun {
  const gate = findStageGate(run, taskId, gateId);
  if (gate?.status !== 'awaitingOrchestrator') {
    return run;
  }
  return escalateStageGate(
    run,
    taskId,
    gateId,
    joinSummaries(gate.reflexSummary, `オーケストレーターがユーザーへ回した: ${reason}`),
    now,
  );
}

/**
 * 再読み込みでReflexの判定・オーケストレーターの判断が途切れた関門をユーザーの判断待ちにする
 * （判定し直さない。再読み込み後のオーケストレーターは判断を頼まれたことを知らない）。
 */
export function escalateJudgingGatesOnReload(run: TaskRun, now: Date): TaskRun {
  let next = run;
  for (const task of Object.values(run.tasks)) {
    const gate = findOpenGate(task);
    if (gate?.status === 'judging') {
      next = escalateStageGate(
        next,
        task.taskId,
        gate.gateId,
        '再読み込みでReflexの判定が途切れた',
        now,
      );
    } else if (gate?.status === 'awaitingOrchestrator') {
      next = escalateStageGate(
        next,
        task.taskId,
        gate.gateId,
        joinSummaries(gate.reflexSummary, '再読み込みでオーケストレーターの判断が途切れた'),
        now,
      );
    }
  }
  return next;
}

export type GateJudgeQuestion = Pick<
  RoadmapAskArgs,
  'question' | 'reason' | 'options' | 'recommended' | 'evidence'
>;

/** Reflexへ渡す関門の問い。 */
export function buildGateQuestion(task: OrchestratedTask, gate: StageGate): GateJudgeQuestion {
  if (gate.kind === 'reviewFindings') {
    const rounds = task.reviewRounds ?? 0;
    const failed = isReviewFailed(task);
    const exhausted = isReviewRoundsExhausted(task);
    // 不具合が無ければ差し戻しを推奨にしない。実行できない確認は、差し戻しても終わらない（Issue #2885）
    const noDefect = isNoDefectGate(task);
    return {
      question: `${task.taskId}のレビューの後に残った点がある。次にどうするか。`,
      reason:
        `レビューを終えたが、${noDefect ? '通過しなかった' : '直していない指摘か未実測の場面が残った'}。実装への差し戻しはこれまで${String(rounds)}回` +
        `（上限${String(MAX_REVIEW_ROUNDS)}回）。差し戻すと同じPRへ追加の修正をしてからレビューし直す。` +
        (noDefect
          ? `直していない不具合の指摘は無く、残ったのは確認できていない点か、効果を示せていない点だけ。${NO_DEFECT_CRITERIA}`
          : ''),
      options: [
        ...(exhausted ? [] : [GATE_OPTION_SEND_BACK]),
        GATE_OPTION_PROCEED,
        GATE_OPTION_ASK_USER,
      ],
      recommended: exhausted
        ? failed
          ? GATE_OPTION_ASK_USER
          : GATE_OPTION_PROCEED
        : noDefect
          ? undefined
          : failed
            ? GATE_OPTION_SEND_BACK
            : GATE_OPTION_PROCEED,
      evidence: `レビューの結果:\n${gate.detail}`,
    };
  }
  const retries = countAutoRetries(task, gate.stage);
  const past = previousStageFailures(task, gate.stage, gate.gateId);
  return {
    question: `${task.taskId}の「${STAGE_LABELS[gate.stage]}」が止まった。次にどうするか。`,
    reason:
      `工程が失敗または要対応で止まった。自動のやり直しはこれまで${String(retries)}回` +
      `（上限${String(MAX_AUTO_RETRIES)}回）。一時的な失敗ならやり直し、同じ原因で繰り返しそうならユーザーに上げる。`,
    options: [GATE_OPTION_RETRY, GATE_OPTION_ASK_USER],
    recommended: undefined,
    evidence: [
      `止まった理由: ${gate.detail}`,
      ...(past.length > 0
        ? [`この工程の過去の失敗:\n${past.map((f) => `- ${f}`).join('\n')}`]
        : []),
    ].join('\n'),
  };
}

/** Reflexが選んだ選択肢を決着へ写す。ユーザーへ回す選択肢と未知の選択肢は`undefined`。 */
export function gateChoiceFromAnswer(
  kind: StageGateKind,
  answer: string,
): StageGateChoice | undefined {
  const choice: StageGateChoice | undefined =
    answer === GATE_OPTION_SEND_BACK
      ? 'sendBack'
      : answer === GATE_OPTION_PROCEED
        ? 'proceed'
        : answer === GATE_OPTION_RETRY
          ? 'retry'
          : undefined;
  return choice !== undefined && isGateChoiceAllowed(kind, choice) ? choice : undefined;
}

/** 決着の表示名。 */
export const GATE_CHOICE_LABELS: Record<StageGateChoice, string> = {
  sendBack: GATE_OPTION_SEND_BACK,
  proceed: GATE_OPTION_PROCEED,
  retry: GATE_OPTION_RETRY,
  close: GATE_OPTION_CLOSE,
};
