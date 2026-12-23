import { createHash } from 'node:crypto';
import {
  REVIEW_PROVIDER_LABEL,
  reviewCandidates,
  type LocalReviewProvider,
  type LocalReviewSession,
  type LocalReviewSource,
} from './localReview';
import {
  canTransition,
  type FeedbackMemento,
  type ReviewFeedbackRecord,
  type ReviewFeedbackStore,
} from './reviewFeedbackStore';

/**
 * 複数ファイルの差分の行へ書きためるレビュー指摘の下書き（Issue #2407）。
 * 下書きを作った時点のファイル内容のハッシュを差分の版として持ち、送る直前に
 * 全ファイルの版を読み直す。1件でも版が変わっていれば一部だけ送ることはしない。
 */
export interface ReviewDraft {
  readonly id: string;
  /** 差分を表示した会話。送信先の候補（同じworktreeの別会話）を決めるのに使う。 */
  readonly source: LocalReviewSource;
  /** 対象ファイルのURI（`vscode.Uri.toString()`）。 */
  readonly uri: string;
  /** 表示と依頼文に使うworkspaceからの相対パス。 */
  readonly file: string;
  /** 差分の変更前後のどちら側か。いまは変更後の側だけを扱う。 */
  readonly side: 'modified';
  /** 下書きを作った時点のファイル内容のハッシュ。 */
  readonly diffRevision: string;
  /** 1始まりの行範囲。 */
  readonly startLine: number;
  readonly endLine: number;
  readonly selected: string;
  readonly comment: string;
  /** 送信中・キュー待ちのまとまりのid。付いている間は別のまとまりに入れない。 */
  readonly batchId?: string;
  readonly createdAt: number;
}

export type NewReviewDraft = Omit<ReviewDraft, 'id' | 'batchId' | 'createdAt'>;

export function diffRevisionOf(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

/** 1回の依頼に含める上限。依頼文が長くなりすぎないようにする。 */
export const MAX_BATCH_DRAFTS = 20;
export const MAX_STORED_DRAFTS = 50;

export type ReviewBatchState = 'ready' | 'stale' | 'empty';

export interface ReviewBatchPlan {
  readonly batchId: string;
  /** 版が変わった、または読めなくなったファイルの相対パス（重複なし）。 */
  readonly stalePaths: readonly string[];
  readonly staleDraftIds: readonly string[];
  readonly state: ReviewBatchState;
  readonly payload?: string;
  readonly confirmation?: string;
}

/**
 * 下書きを1件の依頼にまとめる。`currentRevisions` は送る直前に読み直した各ファイルの版
 * （未保存の変更がある・読めないものは `undefined`）。1件でも版が合わなければ `stale` を
 * 返し、依頼文を作らない。
 */
export function submitReview(
  currentRevisions: ReadonlyMap<string, string | undefined>,
  comments: readonly ReviewDraft[],
  destination: { readonly provider: LocalReviewProvider },
  batchId: string,
): ReviewBatchPlan {
  if (comments.length === 0) {
    return { batchId, stalePaths: [], staleDraftIds: [], state: 'empty' };
  }
  const stale = comments.filter((d) => currentRevisions.get(d.uri) !== d.diffRevision);
  if (stale.length > 0) {
    return {
      batchId,
      stalePaths: [...new Set(stale.map((d) => d.file))],
      staleDraftIds: stale.map((d) => d.id),
      state: 'stale',
    };
  }
  return {
    batchId,
    stalePaths: [],
    staleDraftIds: [],
    state: 'ready',
    ...reviewBatchMessages(destination.provider, comments),
  };
}

/** 引用の中の連続したバッククォートより長い囲みを選ぶ。 */
function fenceFor(text: string): string {
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  return '`'.repeat(Math.max(3, longest + 1));
}

function orderedDrafts(drafts: readonly ReviewDraft[]): ReviewDraft[] {
  return [...drafts].sort((a, b) =>
    a.file === b.file ? a.startLine - b.startLine : a.file < b.file ? -1 : 1,
  );
}

export function reviewBatchMessages(
  provider: LocalReviewProvider,
  drafts: readonly ReviewDraft[],
): { payload: string; confirmation: string } {
  const ordered = orderedDrafts(drafts);
  const fileCount = new Set(ordered.map((d) => d.file)).size;
  const summary = `${fileCount}ファイル、${ordered.length}件`;
  const details = ordered.map(
    (d) => `ファイル: ${d.file}\n行: ${d.startLine}-${d.endLine}\n指摘: ${d.comment}`,
  );
  const payload = [
    `レビュー指摘です（${summary}）。次の変更後の範囲をまとめて確認してください。`,
    ...ordered.map((d, i) => {
      const fence = fenceFor(d.selected);
      return [`## ${i + 1}`, details[i], fence, d.selected, fence].join('\n');
    }),
  ].join('\n\n');
  const confirmation = [
    `${REVIEW_PROVIDER_LABEL[provider]}の会話へ次のレビュー指摘を1件の依頼として送信しますか？（${summary}）`,
    ...ordered.map((d, i) => `${i + 1}. ${d.file}:${d.startLine}-${d.endLine}  ${d.comment}`),
  ].join('\n');
  return { payload, confirmation };
}

/** 送信結果の記録に載せる代表のファイル表示。 */
export function batchFileLabel(drafts: readonly ReviewDraft[]): string {
  const ordered = orderedDrafts(drafts);
  const files = [...new Set(ordered.map((d) => d.file))];
  return files.length <= 1 ? (files[0] ?? '') : `${files[0]} ほか${files.length - 1}ファイル`;
}

/**
 * 送信結果の記録とまとめた下書きを突き合わせる。送信済みになったまとまりの下書きは消し、
 * 届かなかったと分かっている（破棄・古い・下書き・記録なし）まとまりは下書きへ戻す。
 * 送信中・キュー待ちは据え置く。`failed` は送信中のまま終了して復元されたもので、会話へ
 * 届いたかが分からないため自動では戻さず `uncertain` として返す（送信時の失敗は呼出し側が
 * その場で `discarded` にする）。
 * 何度呼んでも結果は同じなので、送信成功の通知が重なっても下書きは一度だけ消える。
 */
export function settleDraftBatches(
  drafts: readonly ReviewDraft[],
  records: readonly ReviewFeedbackRecord[],
): {
  readonly completed: readonly string[];
  readonly released: readonly string[];
  readonly uncertain: readonly string[];
} {
  const completed: string[] = [];
  const released: string[] = [];
  const uncertain: string[] = [];
  for (const batchId of new Set(
    drafts.flatMap((d) => (d.batchId === undefined ? [] : [d.batchId])),
  )) {
    const state = records.find((r) => r.batchId === batchId)?.state;
    if (state === 'sent') completed.push(batchId);
    else if (state === 'failed') uncertain.push(batchId);
    else if (state !== 'sending' && state !== 'queued') released.push(batchId);
  }
  return { completed, released, uncertain };
}

/** 要対応一覧・保存一覧に出す指摘の場所。まとめて送った記録は代表のファイル表示だけにする。 */
export function feedbackLocation(record: ReviewFeedbackRecord): string {
  return record.batchId !== undefined
    ? record.file
    : `${record.file}:${record.startLine}-${record.endLine}`;
}

function isDraft(value: unknown): value is ReviewDraft {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  const source = v.source as Record<string, unknown> | null | undefined;
  return (
    typeof v.id === 'string' &&
    typeof source === 'object' &&
    source !== null &&
    (source.provider === 'codex' || source.provider === 'claude') &&
    typeof source.threadId === 'string' &&
    (source.cwd === undefined || typeof source.cwd === 'string') &&
    typeof v.uri === 'string' &&
    typeof v.file === 'string' &&
    v.side === 'modified' &&
    typeof v.diffRevision === 'string' &&
    typeof v.startLine === 'number' &&
    typeof v.endLine === 'number' &&
    typeof v.selected === 'string' &&
    typeof v.comment === 'string' &&
    (v.batchId === undefined || typeof v.batchId === 'string') &&
    typeof v.createdAt === 'number'
  );
}

export function restoreDrafts(raw: unknown): ReviewDraft[] {
  if (!Array.isArray(raw)) return [];
  // 件数の上限は追加時に守る。復元では古い下書きを黙って捨てない
  return (raw as unknown[]).filter(isDraft);
}

/**
 * まとめて送る先の候補。各下書きの差分元と同じworktreeで動いている別会話のうち、
 * 全件に共通するものだけを返す（1件でも外れる会話へは送らない）。
 */
export function commonReviewCandidates(
  sessions: readonly LocalReviewSession[],
  drafts: readonly ReviewDraft[],
  workspaceRoots: readonly string[],
  toFsPath: (uri: string) => string,
): LocalReviewSession[] {
  const lists = drafts.map((d) =>
    reviewCandidates(sessions, d.source, workspaceRoots, toFsPath(d.uri)),
  );
  return (lists[0] ?? []).filter((c) =>
    lists.every((l) => l.some((x) => x.provider === c.provider && x.threadId === c.threadId)),
  );
}

export const REVIEW_BATCH_RESTORE_ACTION = '下書きへ戻す';
export const REVIEW_BATCH_DROP_ACTION = '下書きごと破棄';

/**
 * 送信中に終了して届いたかが分からないまとまりを、利用者の選択で片付ける。記録は破棄にし、
 * 下書きは戻すか消す。選択が無い（通知を閉じた）場合は何もせず false。
 */
export function resolveUncertainBatch(
  feedback: Pick<ReviewFeedbackStore, 'list' | 'transition'>,
  drafts: Pick<ReviewDraftStore, 'settle'>,
  batchId: string,
  choice: string | undefined,
): boolean {
  if (choice !== REVIEW_BATCH_RESTORE_ACTION && choice !== REVIEW_BATCH_DROP_ACTION) return false;
  const record = feedback.list().find((r) => r.batchId === batchId);
  if (record !== undefined && canTransition(record.state, 'discarded')) {
    feedback.transition(record.id, 'discarded');
  }
  drafts.settle(
    choice === REVIEW_BATCH_DROP_ACTION
      ? { completed: [batchId], released: [] }
      : { completed: [], released: [batchId] },
  );
  return true;
}

export const REVIEW_DRAFTS_KEY = 'agent.localReview.drafts';

/** 下書きの保存先。引用に秘密情報が含まれ得るため件数に上限を設ける。 */
export class ReviewDraftStore {
  private drafts: ReviewDraft[];
  private seq = 0;

  constructor(
    private readonly memento: FeedbackMemento,
    private readonly now: () => number = Date.now,
  ) {
    this.drafts = restoreDrafts(memento.get(REVIEW_DRAFTS_KEY));
  }

  list(): readonly ReviewDraft[] {
    return this.drafts;
  }

  /** まとまりに入っていない下書き。 */
  available(): readonly ReviewDraft[] {
    return this.drafts.filter((d) => d.batchId === undefined);
  }

  get(id: string): ReviewDraft | undefined {
    return this.drafts.find((d) => d.id === id);
  }

  /** 上限を超える場合は追加しない（古い下書きを黙って捨てない）。 */
  add(input: NewReviewDraft): ReviewDraft | undefined {
    if (this.drafts.length >= MAX_STORED_DRAFTS) return undefined;
    const now = this.now();
    const draft: ReviewDraft = {
      ...input,
      id: `d${now.toString(36)}-${(this.seq++).toString(36)}`,
      createdAt: now,
    };
    this.drafts = [...this.drafts, draft];
    void this.persist();
    return draft;
  }

  remove(ids: readonly string[]): void {
    const set = new Set(ids);
    const next = this.drafts.filter((d) => !set.has(d.id) || d.batchId !== undefined);
    if (next.length === this.drafts.length) return;
    this.drafts = next;
    void this.persist();
  }

  /** 下書きをまとまりに入れる。1件でも見つからない・既にまとまりに入っていれば何もせず false。 */
  lock(ids: readonly string[], batchId: string): boolean {
    const set = new Set(ids);
    const targets = this.drafts.filter((d) => set.has(d.id));
    if (targets.length !== set.size || targets.some((d) => d.batchId !== undefined)) return false;
    this.drafts = this.drafts.map((d) => (set.has(d.id) ? { ...d, batchId } : d));
    void this.persist();
    return true;
  }

  /** `settleDraftBatches` の結果を反映する。消えた件数と戻した件数を返す。 */
  settle(result: Pick<ReturnType<typeof settleDraftBatches>, 'completed' | 'released'>): {
    removed: number;
    released: number;
  } {
    const completed = new Set(result.completed);
    const released = new Set(result.released);
    let removed = 0;
    let back = 0;
    const next: ReviewDraft[] = [];
    for (const d of this.drafts) {
      if (d.batchId !== undefined && completed.has(d.batchId)) {
        removed++;
      } else if (d.batchId !== undefined && released.has(d.batchId)) {
        back++;
        const { batchId, ...rest } = d;
        void batchId;
        next.push(rest);
      } else {
        next.push(d);
      }
    }
    if (removed === 0 && back === 0) return { removed, released: back };
    this.drafts = next;
    void this.persist();
    return { removed, released: back };
  }

  private persist(): PromiseLike<void> {
    return this.memento.update(REVIEW_DRAFTS_KEY, this.drafts);
  }
}
