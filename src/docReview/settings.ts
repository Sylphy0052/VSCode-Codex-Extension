/**
 * 文書レビュー（Issue #2623）の設定の読み取りと、観点ごとの担当の決定。`vscode`に依存しない。
 */

import { FALLBACK_EFFORTS, isEffortToken } from '../codex/modelCatalog';
import {
  acceptsEffort,
  FALLBACK_EFFORT,
  MODEL_RE,
  PROVIDER_LABEL,
  type DebateMember,
} from '../debate/members';
import type { Provider } from '../orchestrator/workflow';

import { DOC_REVIEW_ASPECT_IDS, isDocReviewAspectId, type DocReviewAspectId } from './aspects';

/** 観点を任された、プロバイダー・モデル・effortの組。 */
export type DocReviewAssignment = DebateMember;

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
    if (provider !== 'claude' && provider !== 'codex') {
      return fail(`${key}のproviderはclaudeかcodexです`);
    }
    if (typeof model !== 'string' || !MODEL_RE.test(model)) {
      return fail(`${key}のmodelにモデル名を指定してください`);
    }
    if (typeof effort !== 'string' || !acceptsEffort(provider, effort, isEffortToken)) {
      return fail(`${key}のeffortが${PROVIDER_LABEL[provider]}で使えない値です`);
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
 * 選んだ観点の担当を決める。CLIが見つからないプロバイダーの観点は、もう片方のプロバイダーへ
 * 置き換える。モデルは役割ごとの対応表の`deep`の段の値、effortは置き換え先で使える値ならそのまま、
 * 使えない値なら`high`にする。どちらのCLIも無ければ`undefined`。
 */
export function resolveAssignments(
  aspects: readonly DocReviewAspectId[],
  settings: Readonly<Pick<DocReviewSettings, 'assignments'>>,
  usable: ReadonlySet<Provider>,
  deepModels: Readonly<Record<Provider, string>>,
): ResolvedAssignments | undefined {
  const assigned = new Map<DocReviewAspectId, DocReviewAssignment>();
  const replacements: DocReviewReplacement[] = [];
  for (const aspect of aspects) {
    const from = settings.assignments[aspect];
    if (usable.has(from.provider)) {
      assigned.set(aspect, from);
      continue;
    }
    const provider: Provider = from.provider === 'claude' ? 'codex' : 'claude';
    if (!usable.has(provider)) return undefined;
    const effort = acceptsEffort(provider, from.effort, (e) => FALLBACK_EFFORTS.includes(e))
      ? from.effort
      : FALLBACK_EFFORT;
    const to: DocReviewAssignment = { provider, model: deepModels[provider], effort };
    assigned.set(aspect, to);
    replacements.push({
      aspect,
      from,
      to,
      reason: `${PROVIDER_LABEL[from.provider]}のCLIが見つからない`,
    });
  }
  return { assigned, replacements };
}
