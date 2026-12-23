import {
  REVIEW_PROVIDER_LABEL,
  type LocalReviewProvider,
  type ReviewFailureReason,
} from './localReview';

/** ローカルレビュー指摘の状態（Issue #1381）。 */
export type ReviewFeedbackState =
  'draft' | 'sending' | 'sent' | 'queued' | 'stale' | 'failed' | 'discarded';

/**
 * 許可する遷移。古い・失敗した指摘は下書きへ戻して見直し、そこからだけ送信へ進む
 * （古い状態から直接 `sending` へは進めない）。`sent` と `discarded` は終端。
 */
const ALLOWED: Readonly<Record<ReviewFeedbackState, readonly ReviewFeedbackState[]>> = {
  draft: ['sending', 'discarded'],
  sending: ['sent', 'queued', 'stale', 'failed'],
  queued: ['sent', 'failed', 'discarded'],
  stale: ['draft', 'discarded'],
  failed: ['draft', 'discarded'],
  sent: [],
  discarded: [],
};

export function canTransition(from: ReviewFeedbackState, to: ReviewFeedbackState): boolean {
  return ALLOWED[from].includes(to);
}

export interface ReviewFeedbackRecord {
  readonly id: string;
  readonly provider: LocalReviewProvider;
  readonly threadId: string;
  readonly file: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly comment: string;
  readonly payload: string;
  /** キュー待ちになったときの待ち行列の項目id。取り消しの照合に使う。旧データには無い。 */
  readonly queuedId?: string;
  /** 複数の下書きを1件にまとめて送ったときのまとまりのid（Issue #2407）。1件送信には無い。 */
  readonly batchId?: string;
  readonly state: ReviewFeedbackState;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export type NewReviewFeedback = Omit<
  ReviewFeedbackRecord,
  'id' | 'state' | 'createdAt' | 'updatedAt'
>;

/** 不正な遷移は元の指摘を変えずに例外で拒否する。 */
export function transitionRecord(
  record: ReviewFeedbackRecord,
  to: ReviewFeedbackState,
  now: number,
): ReviewFeedbackRecord {
  if (!canTransition(record.state, to)) {
    throw new Error(`レビュー指摘の状態を ${record.state} から ${to} へは変えられません`);
  }
  return { ...record, state: to, updatedAt: now };
}

export function failureState(reason: ReviewFailureReason): 'stale' | 'failed' {
  return reason === 'stale' ? 'stale' : 'failed';
}

/** 要対応一覧に出す指摘。失敗と古い指摘だけ。 */
export function needsAttention(record: ReviewFeedbackRecord): boolean {
  return record.state === 'failed' || record.state === 'stale';
}

/** 保存する件数の上限と、終端状態の指摘の保持期間。引用に秘密情報が含まれ得るため短く持つ。 */
export const MAX_STORED_FEEDBACK = 50;
export const TERMINAL_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/** 復元時の正規化。送信中のまま終了した指摘は失敗として扱う。壊れた要素は捨てる。 */
export function restoreRecords(raw: unknown, now: number): ReviewFeedbackRecord[] {
  if (!Array.isArray(raw)) return [];
  const result: ReviewFeedbackRecord[] = [];
  for (const item of raw as unknown[]) {
    if (!isRecord(item)) continue;
    result.push(item.state === 'sending' ? { ...item, state: 'failed', updatedAt: now } : item);
  }
  return prune(result, now);
}

function prune(records: ReviewFeedbackRecord[], now: number): ReviewFeedbackRecord[] {
  const kept = records.filter(
    (r) =>
      !(r.state === 'sent' || r.state === 'discarded') || now - r.updatedAt < TERMINAL_RETENTION_MS,
  );
  if (kept.length <= MAX_STORED_FEEDBACK) return kept;
  // 上限を超えたら、終端状態（sent/discarded）の古いものから先に捨てる。
  // 照合待ちのqueuedや要対応の指摘を件数上限で押し出さない。
  let excess = kept.length - MAX_STORED_FEEDBACK;
  const dropped = new Set<ReviewFeedbackRecord>();
  for (const terminal of [true, false]) {
    for (const r of kept) {
      if (excess === 0) break;
      const isTerminal = r.state === 'sent' || r.state === 'discarded';
      if (isTerminal === terminal) {
        dropped.add(r);
        excess--;
      }
    }
  }
  return kept.filter((r) => !dropped.has(r));
}

/** 照合に必要な会話状態の最小部分。 */
export interface ReconcileChatState {
  readonly queued: readonly { readonly id?: string; readonly text: string }[];
  readonly cancelledQueued: readonly { readonly id?: string; readonly text: string }[];
}

/** 指摘と待ち行列の項目が同じものか。idがあればidで、無ければ（旧データ）本文で見る。 */
function isSameMessage(
  r: ReviewFeedbackRecord,
  m: { readonly id?: string; readonly text: string },
): boolean {
  return r.queuedId === undefined ? m.text.includes(r.payload) : m.id === r.queuedId;
}

/**
 * キュー待ちの指摘の行き先を決める。会話が無ければ失敗。待ち行列に残っていれば据え置き。
 * 待ち行列から消えていたら、会話が記録した取り消しに当たるものだけ破棄し、それ以外は
 * 送信済みとする。会話の履歴からの推測はしない（履歴が上限で落ちても結果が変わらない）。
 * 限界: 取り消しの記録は直近の一定件数だけで、照合より前にそれを超えて取り消されると
 * 送信済み扱いになる。待ち行列から取り出した後に送信が失敗して積み直された場合も、
 * その間に照合が走ると送信済み扱いになる。
 * `getState`には控えた項目idも渡す。待ち行列が作り直された会話を、送信済みと取り違えずに
 * 「会話が無い」と返せるようにするためである（Issue #2718）。
 */
export function reconcileQueuedFeedback(
  records: readonly ReviewFeedbackRecord[],
  getState: (
    provider: LocalReviewProvider,
    threadId: string,
    queuedId: string | undefined,
  ) => ReconcileChatState | undefined,
): { id: string; to: 'sent' | 'failed' | 'discarded' }[] {
  const result: { id: string; to: 'sent' | 'failed' | 'discarded' }[] = [];
  for (const r of records) {
    if (r.state !== 'queued') continue;
    const state = getState(r.provider, r.threadId, r.queuedId);
    if (state === undefined) {
      result.push({ id: r.id, to: 'failed' });
    } else if (!state.queued.some((m) => isSameMessage(r, m))) {
      const cancelled = state.cancelledQueued.some((m) => isSameMessage(r, m));
      result.push({ id: r.id, to: cancelled ? 'discarded' : 'sent' });
    }
  }
  return result;
}

const STATES: readonly string[] = Object.keys(ALLOWED);

function isRecord(value: unknown): value is ReviewFeedbackRecord {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.id === 'string' &&
    typeof v.provider === 'string' &&
    Object.hasOwn(REVIEW_PROVIDER_LABEL, v.provider) &&
    typeof v.threadId === 'string' &&
    typeof v.file === 'string' &&
    typeof v.startLine === 'number' &&
    typeof v.endLine === 'number' &&
    typeof v.comment === 'string' &&
    typeof v.payload === 'string' &&
    (v.queuedId === undefined || typeof v.queuedId === 'string') &&
    (v.batchId === undefined || typeof v.batchId === 'string') &&
    typeof v.state === 'string' &&
    STATES.includes(v.state) &&
    typeof v.createdAt === 'number' &&
    typeof v.updatedAt === 'number'
  );
}

/** `vscode.Memento` の必要部分。 */
export interface FeedbackMemento {
  get(key: string): unknown;
  update(key: string, value: unknown): PromiseLike<void>;
}

export const REVIEW_FEEDBACK_KEY = 'agent.localReview.feedback';

export class ReviewFeedbackStore {
  private records: ReviewFeedbackRecord[];
  private seq = 0;

  constructor(
    private readonly memento: FeedbackMemento,
    private readonly now: () => number = Date.now,
  ) {
    this.records = restoreRecords(memento.get(REVIEW_FEEDBACK_KEY), this.now());
    void this.persist();
  }

  list(): readonly ReviewFeedbackRecord[] {
    return this.records;
  }

  get(id: string): ReviewFeedbackRecord | undefined {
    return this.records.find((r) => r.id === id);
  }

  attention(): readonly ReviewFeedbackRecord[] {
    return this.records.filter(needsAttention);
  }

  add(input: NewReviewFeedback): ReviewFeedbackRecord {
    const now = this.now();
    const record: ReviewFeedbackRecord = {
      ...input,
      id: `${now.toString(36)}-${(this.seq++).toString(36)}`,
      state: 'draft',
      createdAt: now,
      updatedAt: now,
    };
    this.records = prune([...this.records, record], now);
    void this.persist();
    return record;
  }

  /** 状態を遷移させる。不正な遷移・未知のidは例外。同じ指摘の二重送信は `draft` 以外から `sending` へ進めないことで防ぐ。 */
  transition(id: string, to: ReviewFeedbackState, queuedId?: string): ReviewFeedbackRecord {
    const current = this.get(id);
    if (current === undefined) throw new Error(`レビュー指摘が見つかりません: ${id}`);
    const moved = transitionRecord(current, to, this.now());
    const next = queuedId === undefined ? moved : { ...moved, queuedId };
    this.records = prune(
      this.records.map((r) => (r.id === id ? next : r)),
      next.updatedAt,
    );
    void this.persist();
    return next;
  }

  private persist(): PromiseLike<void> {
    return this.memento.update(REVIEW_FEEDBACK_KEY, this.records);
  }
}
