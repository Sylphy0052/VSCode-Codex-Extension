import type { McProvider, McRequirement, McRequirementLink, McRun } from './protocol';

/** 変更前後の比較の結果（Issue #2425）。 */
export type EvidenceVerdict = '改善' | '悪化' | '不変' | '比較不能';

export interface EvidenceSide {
  runId: string;
  engine: McProvider;
  taskId: string;
  status: McRequirementLink['status'];
  model: string | undefined;
  effort: string | undefined;
  /** 合否を決めた実行回。未確定なら最後の記録の実行回。記録が無ければ無い。 */
  attemptId: string | undefined;
  pullRequestNumber: number | undefined;
  pullRequestUrl: string | undefined;
  evidence: string;
}

export interface EvidenceComparison {
  requirementId: string;
  verdict: EvidenceVerdict;
  reason: string;
  evidence: { before?: EvidenceSide; after?: EvidenceSide };
}

export interface RunComparison {
  items: EvidenceComparison[];
  counts: Record<EvidenceVerdict, number>;
}

interface Resolved {
  requirement: McRequirement;
  side: EvidenceSide;
  settled: '合格' | '不合格' | undefined;
  inputKey: string;
  modelKey: string;
  effortKey: string;
}

/** 同じIDが複数の版にあれば最新の版を使う。古い版は文言が違うので比べない。 */
function findRequirement(run: McRun, requirementId: string): McRequirement | undefined {
  let found: McRequirement | undefined;
  for (const item of run.requirements?.coverage ?? []) {
    if (item.requirementId !== requirementId) continue;
    if (!found || item.specRevision > found.specRevision) found = item;
  }
  return found;
}

/** 複数タスクの値を順序によらない1つの文字列にする。全タスクで同じ値の組なら一致する。 */
function keyOf(values: readonly (string | undefined)[]): string {
  return [...new Set(values.map((v) => v ?? ''))].sort().join('/');
}

function resolve(run: McRun | undefined, requirementId: string): Resolved | undefined {
  if (!run) return undefined;
  const requirement = findRequirement(run, requirementId);
  if (!requirement || requirement.links.length === 0) return undefined;
  const links = requirement.links;
  const settled = links.every((l) => l.status === '合格')
    ? '合格'
    : links.some((l) => l.status === '不合格')
      ? '不合格'
      : undefined;
  // 要件の合否を決めたタスクを根拠として見せるため、合格以外のタスクを優先する。
  const shown =
    links.find((l) => l.status === '不合格') ?? links.find((l) => l.status !== '合格') ?? links[0];
  if (!shown) return undefined;
  // 実行設定の比較に使うタスク。表示する1件（shown）とは別に、合否が確定したもの全部。
  const decided = links.filter((l) => l.status === '合格' || l.status === '不合格');
  // 根拠は合否を決めた実行回の記録。未確定なら決めた回が無いので最後の記録を見せる。
  const record =
    shown.records.find((r) => r.attemptId === shown.decidedAttemptId) ?? shown.records.at(-1);
  const task = run.requirements?.tasks.find((t) => t.taskId === shown.taskId);
  return {
    requirement,
    settled,
    inputKey: keyOf(links.map((l) => l.inputDigest)),
    modelKey: keyOf(decided.map((l) => l.model)),
    effortKey: keyOf(decided.map((l) => l.effort)),
    side: {
      runId: run.runId,
      engine: shown.engine,
      taskId: shown.taskId,
      status: shown.status,
      model: shown.model,
      effort: shown.effort,
      attemptId: record?.attemptId,
      pullRequestNumber: record?.pullRequestNumber,
      pullRequestUrl: task?.pullRequestUrl,
      evidence: record?.evidence ?? '',
    },
  };
}

export function compareEvidence(
  runs: readonly McRun[],
  beforeId: string,
  afterId: string,
  requirementId: string,
): EvidenceComparison {
  const before = resolve(
    runs.find((r) => r.runId === beforeId),
    requirementId,
  );
  const after = resolve(
    runs.find((r) => r.runId === afterId),
    requirementId,
  );
  const evidence: EvidenceComparison['evidence'] = {
    ...(before ? { before: before.side } : {}),
    ...(after ? { after: after.side } : {}),
  };
  const unable = (reason: string): EvidenceComparison => ({
    requirementId,
    verdict: '比較不能',
    reason,
    evidence,
  });
  if (!before || !after) {
    const side = !before && !after ? '両方' : !before ? '比べる前' : '比べた後';
    return unable(`欠測: ${side}のrunにこの要件の記録が無い`);
  }
  if (before.requirement.criterionDigest !== after.requirement.criterionDigest) {
    return unable('判定基準が違う: 要件の文言が変わっている');
  }
  if (before.inputKey !== after.inputKey) {
    return unable('入力が違う: タスクの題名・要約・受入基準が変わっている');
  }
  if (!before.settled || !after.settled) {
    return unable('欠測: 合格か不合格かが決まっていない');
  }
  if (before.modelKey !== after.modelKey) {
    return unable(`モデルが違う: ${before.modelKey || '不明'} と ${after.modelKey || '不明'}`);
  }
  if (before.effortKey !== after.effortKey) {
    return unable(`effortが違う: ${before.effortKey || '不明'} と ${after.effortKey || '不明'}`);
  }
  const verdict: EvidenceVerdict =
    before.settled === after.settled ? '不変' : after.settled === '合格' ? '改善' : '悪化';
  return {
    requirementId,
    verdict,
    reason: `${before.settled}から${after.settled}（モデルとeffortは同じ）`,
    evidence,
  };
}

export function compareRuns(
  runs: readonly McRun[],
  beforeId: string,
  afterId: string,
): RunComparison {
  const ids = new Set<string>();
  for (const id of [beforeId, afterId]) {
    for (const item of runs.find((r) => r.runId === id)?.requirements?.coverage ?? []) {
      ids.add(item.requirementId);
    }
  }
  const items = [...ids]
    .sort()
    .map((requirementId) => compareEvidence(runs, beforeId, afterId, requirementId));
  const counts: Record<EvidenceVerdict, number> = { 改善: 0, 悪化: 0, 不変: 0, 比較不能: 0 };
  for (const item of items) counts[item.verdict] += 1;
  return { items, counts };
}
