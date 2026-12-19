/**
 * 文書レビュー（Issue #2623）の設定の読み取りと、観点ごとの担当の決定。`vscode`に依存しない。
 */

import { FALLBACK_EFFORTS, isEffortToken } from '../codex/modelCatalog';
import { acceptsEffort, FALLBACK_EFFORT, MODEL_RE, PROVIDER_LABEL } from '../debate/members';
import type { Provider } from '../orchestrator/workflow';

import { DOC_REVIEW_ASPECT_IDS, isDocReviewAspectId, type DocReviewAspectId } from './aspects';

/**
 * 観点を任せられるプロバイダー。オーケストレータと共用の`Provider`には足さない
 * （計画や工程でも選べる状態になるため。Issue #2636）。
 */
export type DocReviewProvider = Provider | 'antigravity';

/** 観点を任された、プロバイダー・モデル・effortの組。 */
export interface DocReviewAssignment {
  provider: DocReviewProvider;
  /** Antigravityでは、段階を除いた名前（`gemini-helium`など）。 */
  model: string;
  effort: string;
}

export const DOC_REVIEW_PROVIDER_LABEL: Readonly<Record<DocReviewProvider, string>> = {
  ...PROVIDER_LABEL,
  antigravity: 'Antigravity',
};

/** Antigravityの会話に渡すモデルのID。段階が名前の末尾に付く。 */
export function antigravityModelId(
  assignment: Readonly<Pick<DocReviewAssignment, 'model' | 'effort'>>,
): string {
  return `${assignment.model}-${assignment.effort}`;
}

/** 設定の段階。実在する組かは、会話を作ったときの一覧で確かめる。 */
const ANTIGRAVITY_EFFORT_RE = /^[a-z]{1,20}$/u;

export interface DocReviewSettings {
  assignments: Readonly<Record<DocReviewAspectId, DocReviewAssignment>>;
  maxParallel: number;
  timeoutSeconds: number;
}

export const DOC_REVIEW_MIN_PARALLEL = 1;
export const DOC_REVIEW_MAX_PARALLEL = 7;
const DEFAULT_PARALLEL = 3;
const MIN_TIMEOUT_SECONDS = 60;
const MAX_TIMEOUT_SECONDS = 1800;
const DEFAULT_TIMEOUT_SECONDS = 600;

/** 計測で決めた担当（Issue #2631、`docs/doc-review-eval.md`）。`package.json`の既定と揃える。 */
export const DEFAULT_DOC_REVIEW_ASSIGNMENTS: Readonly<
  Record<DocReviewAspectId, DocReviewAssignment>
> = {
  author: { provider: 'codex', model: 'gpt-6.1-sol', effort: 'medium' },
  reader: { provider: 'codex', model: 'gpt-6.1-sol', effort: 'medium' },
  editor: { provider: 'codex', model: 'gpt-6.1-sol', effort: 'medium' },
  manager: { provider: 'codex', model: 'gpt-6.1-sol', effort: 'medium' },
  engineer: { provider: 'codex', model: 'gpt-6.1-sol', effort: 'high' },
  novice: { provider: 'codex', model: 'gpt-6.1-sol', effort: 'medium' },
  aiSmell: { provider: 'codex', model: 'gpt-6-luna', effort: 'medium' },
};

type Parsed<T> = { ok: true; value: T } | { ok: false; reason: string };

function isIntegerBetween(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

/** 設定の値を読む。直せない値は既定へ黙って変えず、理由を返す。 */
export function parseDocReviewSettings(raw: {
  assignments?: unknown;
  maxParallel?: unknown;
  timeoutSeconds?: unknown;
}): Parsed<DocReviewSettings> {
  const assignments = parseAssignments(raw.assignments);
  if (!assignments.ok) return assignments;
  const maxParallel = raw.maxParallel ?? DEFAULT_PARALLEL;
  if (!isIntegerBetween(maxParallel, DOC_REVIEW_MIN_PARALLEL, DOC_REVIEW_MAX_PARALLEL)) {
    return {
      ok: false,
      reason: `設定agent.docReview.maxParallelは${DOC_REVIEW_MIN_PARALLEL}〜${DOC_REVIEW_MAX_PARALLEL}の整数にしてください`,
    };
  }
  const timeoutSeconds = raw.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS;
  if (!isIntegerBetween(timeoutSeconds, MIN_TIMEOUT_SECONDS, MAX_TIMEOUT_SECONDS)) {
    return {
      ok: false,
      reason: `設定agent.docReview.timeoutSecondsは${MIN_TIMEOUT_SECONDS}〜${MAX_TIMEOUT_SECONDS}の整数にしてください`,
    };
  }
  return { ok: true, value: { assignments: assignments.value, maxParallel, timeoutSeconds } };
}

/** 観点のIDをキーにした指定を、既定の担当へ重ねる。指定しなかった観点は既定のまま。 */
function parseAssignments(
  value: unknown,
): Parsed<Readonly<Record<DocReviewAspectId, DocReviewAssignment>>> {
  if (value === undefined) return { ok: true, value: DEFAULT_DOC_REVIEW_ASSIGNMENTS };
  const fail = (detail: string): { ok: false; reason: string } => ({
    ok: false,
    reason: `設定agent.docReview.assignmentsが正しくありません（${detail}）`,
  });
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return fail('観点のIDをキーにしたオブジェクトで指定してください');
  }
  const result: Record<DocReviewAspectId, DocReviewAssignment> = {
    ...DEFAULT_DOC_REVIEW_ASSIGNMENTS,
  };
  for (const [key, item] of Object.entries(value)) {
    if (!isDocReviewAspectId(key)) {
      return fail(
        `${key}は観点のIDではありません。${DOC_REVIEW_ASPECT_IDS.join('・')}のどれかです`,
      );
    }
    const entry = (typeof item === 'object' && item !== null ? item : {}) as Record<
      string,
      unknown
    >;
    const { provider, model, effort } = entry;
    if (provider !== 'claude' && provider !== 'codex' && provider !== 'antigravity') {
      return fail(`${key}のproviderはclaude・codex・antigravityのどれかです`);
    }
    if (typeof model !== 'string' || !MODEL_RE.test(model)) {
      return fail(`${key}のmodelにモデル名を指定してください`);
    }
    const accepted =
      typeof effort === 'string' &&
      (provider === 'antigravity'
        ? ANTIGRAVITY_EFFORT_RE.test(effort)
        : acceptsEffort(provider, effort, isEffortToken));
    if (!accepted) {
      return fail(`${key}のeffortが${DOC_REVIEW_PROVIDER_LABEL[provider]}で使えない値です`);
    }
    result[key] = { provider, model, effort };
  }
  return { ok: true, value: result };
}

export interface DocReviewReplacement {
  aspect: DocReviewAspectId;
  from: DocReviewAssignment;
  to: DocReviewAssignment;
  reason: string;
}

export interface ResolvedAssignments {
  assigned: ReadonlyMap<DocReviewAspectId, DocReviewAssignment>;
  replacements: readonly DocReviewReplacement[];
}

/**
 * 使えない担当の置き換え先を決める。置き換えるのはClaude CodeとCodexの間と、Antigravityから
 * この2つへ（Codexが先）。モデルは役割ごとの対応表の`deep`の段の値、effortは置き換え先で使える値なら
 * そのまま、使えない値なら`high`にする。置き換え先のCLIも無ければ`undefined`。
 */
export function replaceAssignment(
  from: DocReviewAssignment,
  usable: ReadonlySet<Provider>,
  deepModels: Readonly<Record<Provider, string>>,
): DocReviewAssignment | undefined {
  const order: readonly Provider[] = ['codex', 'claude'];
  const provider = order.find((p) => p !== from.provider && usable.has(p));
  if (provider === undefined) return undefined;
  const effort = acceptsEffort(provider, from.effort, (e) => FALLBACK_EFFORTS.includes(e))
    ? from.effort
    : FALLBACK_EFFORT;
  return { provider, model: deepModels[provider], effort };
}

/**
 * 選んだ観点の担当を決める。使えないプロバイダーの観点は{@link replaceAssignment}で置き換える。
 * 置き換え先も無ければ`undefined`。`antigravityProblem`はAntigravityを使えない理由で、使えるなら
 * `null`。確かめていないときは使えないものとして扱う。
 */
export function resolveAssignments(
  aspects: readonly DocReviewAspectId[],
  settings: Readonly<Pick<DocReviewSettings, 'assignments'>>,
  usable: ReadonlySet<Provider>,
  deepModels: Readonly<Record<Provider, string>>,
  antigravityProblem: string | null = 'Antigravityを使えるか確かめていない',
): ResolvedAssignments | undefined {
  const assigned = new Map<DocReviewAspectId, DocReviewAssignment>();
  const replacements: DocReviewReplacement[] = [];
  for (const aspect of aspects) {
    const from = settings.assignments[aspect];
    const problem =
      from.provider === 'antigravity'
        ? antigravityProblem
        : usable.has(from.provider)
          ? null
          : `${PROVIDER_LABEL[from.provider]}のCLIが見つからない`;
    if (problem === null) {
      assigned.set(aspect, from);
      continue;
    }
    const to = replaceAssignment(from, usable, deepModels);
    if (to === undefined) return undefined;
    assigned.set(aspect, to);
    replacements.push({ aspect, from, to, reason: problem });
  }
  return { assigned, replacements };
}
