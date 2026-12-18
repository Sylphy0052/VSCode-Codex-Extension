import {
  mergeRateLimitWindows,
  readRateLimitSnapshotWindows,
  readRateLimits,
  type RateLimitWindowInfo,
} from './usage';

/**
 * プロファイルごとの使用率（Issue #2427）。値はそのプロファイルの接続の
 * `account/rateLimits/read`と`account/rateLimits/updated`だけから作る。
 * ステータスバーと設定パネル（既定のアカウント）へは流さない。
 */

/** 状態欄に出すプロファイルの使用率。`failed`は取得に失敗した（古い値は出さない）。 */
export type CodexProfileUsageView =
  | {
      status: 'ok';
      fiveHourPct: number | undefined;
      weeklyPct: number | undefined;
      /** 5時間枠のリセット時刻（epochミリ秒）。 */
      resetsAt: number | undefined;
      readAt: number;
    }
  | { status: 'unavailable' }
  | { status: 'failed' };

interface Slot {
  windows: RateLimitWindowInfo[];
  readAt: number;
}

/** 5時間枠と週枠を分ける境目（分）。窓の名前（primary/secondary）では決めず長さで見る。 */
const SHORT_WINDOW_MAX_MINUTES = 360;
const WEEK_WINDOW_MIN_MINUTES = 7 * 24 * 60 - 60;

export class CodexProfileUsage {
  private readonly slots = new Map<string, Slot>();
  private readonly failed = new Set<string>();

  /** `account/rateLimits/read`の応答。読めなければ取得失敗として、古い値を捨てる。 */
  applyRead(profileId: string, result: unknown, now: number): void {
    const snapshot = readRateLimits(result, new Date(now).toISOString());
    if (snapshot === undefined) {
      this.markFailed(profileId);
      return;
    }
    this.failed.delete(profileId);
    this.slots.set(profileId, { windows: snapshot.windows, readAt: now });
  }

  /**
   * `account/rateLimits/updated`の疎な更新。まだ値が無ければ、通知の分だけを現在値とする。
   * 取得失敗の後でも、新しい通知は今の値なので採る。
   */
  applyUpdate(profileId: string, params: Record<string, unknown>, now: number): void {
    const incoming = readRateLimitSnapshotWindows(params['rateLimits']);
    if (incoming.length === 0) return;
    this.failed.delete(profileId);
    const known = this.slots.get(profileId)?.windows ?? [];
    this.slots.set(profileId, {
      windows: mergeRateLimitWindows(
        known,
        incoming.map((w) => ({ ...w, resetAtReported: w.resetsAt !== undefined })),
      ),
      readAt: now,
    });
  }

  /** 取得に失敗した。古い値を今の値として出さないよう捨てる。 */
  markFailed(profileId: string): void {
    this.slots.delete(profileId);
    this.failed.add(profileId);
  }

  /** 別のアカウントになりうるとき（再ログイン・接続の作り直し）は値を捨てる。 */
  clear(profileId: string): void {
    this.slots.delete(profileId);
    this.failed.delete(profileId);
  }

  view(profileId: string): CodexProfileUsageView {
    const slot = this.slots.get(profileId);
    if (slot === undefined) {
      return this.failed.has(profileId) ? { status: 'failed' } : { status: 'unavailable' };
    }
    const tightest = (pick: (w: RateLimitWindowInfo) => boolean): RateLimitWindowInfo | undefined =>
      slot.windows
        .filter(pick)
        .reduce<RateLimitWindowInfo | undefined>(
          (a, w) => (a === undefined || w.usedPercent > a.usedPercent ? w : a),
          undefined,
        );
    const short = tightest(
      (w) => w.windowMinutes !== undefined && w.windowMinutes <= SHORT_WINDOW_MAX_MINUTES,
    );
    const week = tightest(
      (w) => w.windowMinutes !== undefined && w.windowMinutes >= WEEK_WINDOW_MIN_MINUTES,
    );
    return {
      status: 'ok',
      fiveHourPct: short?.usedPercent,
      weeklyPct: week?.usedPercent,
      resetsAt: short?.resetsAt === undefined ? undefined : short.resetsAt * 1000,
      readAt: slot.readAt,
    };
  }
}
