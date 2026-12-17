/**
 * PRの差分と指摘を選んで新規会話の下書きにする流れ（Issue #2408）。
 *
 * 選択 → 送信先のCLI → 送信先と取り込む内容の確認 → 先端の取り直しと照合 → 入力欄へ下書き。
 * 先端が変わっていれば下書きを入れず、選び直しを促す。どのCLIでも送信はしない
 * （入れる側の`open`は入力欄へ入れるだけ）。画面の操作は`deps`で注入する。
 */
import {
  buildReviewPickItems,
  draftFromReview,
  type ReviewCitation,
  type ReviewPickItem,
} from './reviewDraft';
import type { ReviewHeadResult, ReviewSnapshotResult } from './reviewDraftFetch';
import { sanitizeForLog } from '../orchestrator/sanitize';

export type ReviewDraftProvider = 'codex' | 'claude' | 'antigravity';

export const REVIEW_DRAFT_PROVIDER_LABELS: Readonly<Record<ReviewDraftProvider, string>> = {
  codex: 'Codex',
  claude: 'Claude Code',
  antigravity: 'Antigravity',
};

export interface ReviewDraftConfirmation {
  message: string;
  detail: string;
}

export interface ReviewDraftFlowDeps {
  fetchSnapshot(): Promise<ReviewSnapshotResult>;
  fetchHead(): Promise<ReviewHeadResult>;
  /** 複数選択。取り消しは`undefined`。 */
  pickItems(
    items: readonly ReviewPickItem[],
    prNumber: number,
  ): Promise<readonly string[] | undefined>;
  pickProvider(): Promise<ReviewDraftProvider | undefined>;
  confirm(confirmation: ReviewDraftConfirmation): Promise<boolean>;
  /** 先端が変わったときの案内。選び直すなら`true`。 */
  askReselect(message: string): Promise<boolean>;
  warn(message: string): void;
  /** 新しい会話を開いて入力欄へ`draft`を入れる。送信はしない。入れられたら`true`。 */
  open(provider: ReviewDraftProvider, draft: string): Promise<boolean>;
}

export type ReviewDraftFlowOutcome =
  | { kind: 'opened'; provider: ReviewDraftProvider; citations: ReviewCitation[] }
  | { kind: 'cancelled' }
  | { kind: 'stale' }
  | { kind: 'failed'; message: string };

/** 選び直しの上限。PRが更新され続けるときに案内を繰り返さないため。 */
const MAX_RESELECT_ROUNDS = 5;

function buildConfirmation(
  provider: ReviewDraftProvider,
  prNumber: number,
  headSha: string,
  citations: readonly ReviewCitation[],
): ReviewDraftConfirmation {
  const hunks = citations.filter((c) => c.kind === 'hunk').length;
  const comments = citations.length - hunks;
  return {
    message: `PR #${String(prNumber)}（版 ${headSha.slice(0, 7)}）の差分${String(hunks)}件・指摘${String(comments)}件を、${REVIEW_DRAFT_PROVIDER_LABELS[provider]}の新しい会話の入力欄へ入れます。送信はしません。`,
    detail: citations.map((c) => `・${c.label}`).join('\n'),
  };
}

export async function runReviewDraftFlow(
  deps: ReviewDraftFlowDeps,
): Promise<ReviewDraftFlowOutcome> {
  try {
    return await runReviewDraftRounds(deps);
  } catch (error) {
    // 取得・画面・会話を開く処理の例外は、黙って捨てず利用者へ知らせる
    const message = `PRの差分と指摘を下書きにできませんでした（${sanitizeForLog(error instanceof Error ? error.message : String(error))}）`;
    deps.warn(message);
    return { kind: 'failed', message };
  }
}

async function runReviewDraftRounds(deps: ReviewDraftFlowDeps): Promise<ReviewDraftFlowOutcome> {
  let provider: ReviewDraftProvider | undefined;
  for (let round = 0; round < MAX_RESELECT_ROUNDS; round += 1) {
    const fetched = await deps.fetchSnapshot();
    if (!fetched.ok) {
      deps.warn(fetched.message);
      return { kind: 'failed', message: fetched.message };
    }
    const { snapshot } = fetched;
    const items = buildReviewPickItems(snapshot);
    if (items.length === 0) {
      const message = `PR #${String(snapshot.prNumber)}には選べる差分も行の指摘もありません。`;
      deps.warn(message);
      return { kind: 'failed', message };
    }
    const selectedIds = await deps.pickItems(items, snapshot.prNumber);
    if (selectedIds === undefined || selectedIds.length === 0) return { kind: 'cancelled' };
    provider ??= await deps.pickProvider();
    if (provider === undefined) return { kind: 'cancelled' };

    const request = {
      repoId: snapshot.repoId,
      prNumber: snapshot.prNumber,
      headSha: snapshot.headSha,
      selectedIds,
    };
    // 確認に出す内容を、選んだ時点の版で先に組み立てる（空・過大はここで止まる）
    const preview = draftFromReview(snapshot, request, request);
    if (!preview.ok) {
      deps.warn(preview.message);
      return { kind: 'failed', message: preview.message };
    }
    const confirmed = await deps.confirm(
      buildConfirmation(provider, snapshot.prNumber, snapshot.headSha, preview.citations),
    );
    if (!confirmed) return { kind: 'cancelled' };

    const head = await deps.fetchHead();
    if (!head.ok) {
      deps.warn(head.message);
      return { kind: 'failed', message: head.message };
    }
    const result = draftFromReview(snapshot, request, head);
    if (!result.ok) {
      if (result.reason === 'stale' && (await deps.askReselect(result.message))) continue;
      if (result.reason === 'stale') return { kind: 'stale' };
      deps.warn(result.message);
      return { kind: 'failed', message: result.message };
    }
    if (!(await deps.open(provider, result.draft))) {
      const message = `${REVIEW_DRAFT_PROVIDER_LABELS[provider]}の新しい会話へ下書きを入れられませんでした。`;
      deps.warn(message);
      return { kind: 'failed', message };
    }
    return { kind: 'opened', provider, citations: result.citations };
  }
  const message =
    'PRの更新が続いているため、下書きを作れませんでした。少し待ってから開き直してください。';
  deps.warn(message);
  return { kind: 'failed', message };
}
