import { randomUUID } from 'node:crypto';
import type { ChatState } from '../appserver/chatState';
import type { MementoLike } from '../util/memento';
import { stoppedByUsageLimit } from './chatShared';

const GRACE_MS = 30_000;
const RETRY_MS = 60_000;
const FALLBACK_MS = 30 * 60_000;
// Nodeはこれより長い遅延を1msとして扱う。
const MAX_TIMER_MS = 2 ** 31 - 1;

interface SavedResume {
  at: number;
  inputId: string;
}

interface Reservation {
  at: number;
  confirmed: boolean;
  resetAt?: number;
  saved?: SavedResume;
  restored?: boolean;
  retry?: boolean;
}

interface LimitAutoResumePort {
  enabled: () => boolean;
  state: () => ChatState;
  post: () => void;
  prepare?: () => Promise<void>;
  send: () => void | Promise<void>;
  reportError: (error: unknown) => void;
  store?: MementoLike | undefined;
  storeKey: () => string | undefined;
}

function latestInputId(state: ChatState): string | undefined {
  for (let index = state.items.length - 1; index >= 0; index -= 1) {
    const item = state.items[index];
    if (item?.kind === 'userMessage') return item.id;
  }
  return undefined;
}

export class LimitAutoResume {
  // 同じ会話を別ウィンドウで開いても、予約は通知を受けたパネルだけが復元する。
  private id: string = randomUUID();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private reservation: Reservation | undefined;
  private preparing = false;
  private attempt: Reservation | undefined;
  suppressed = false;

  constructor(private readonly port: LimitAutoResumePort) {}

  get pending(): boolean {
    return this.reservation !== undefined;
  }

  status(enabled: boolean) {
    return {
      id: this.port.store === undefined ? undefined : this.id,
      enabled,
      scheduledAt: this.reservation?.at,
      awaitingResult: this.attempt !== undefined,
      suppressed: this.suppressed,
    };
  }

  cancel(preserveForReload = false): void {
    const saved = this.reservation?.saved;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    this.reservation = undefined;
    this.attempt = undefined;
    if (saved !== undefined) {
      if (!preserveForReload) this.save(undefined);
      // 保存先から消費を確認している間に終了した場合は、まだ送っていない予約を戻す。
      else if (this.preparing) this.save(saved);
    }
  }

  restore(panelState: unknown): void {
    if (typeof panelState !== 'object' || panelState === null) return;
    const id = (panelState as Record<string, unknown>)['limitAutoResumeId'];
    if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/.test(id)) return;
    this.id = id;
    const key = this.storeKey();
    if (key === undefined) return;
    const saved = this.port.store?.get<SavedResume | undefined>(key, undefined);
    if (saved === undefined || !Number.isFinite(saved.at) || typeof saved.inputId !== 'string') {
      return;
    }
    if (!this.port.enabled()) {
      this.save(undefined);
      return;
    }
    this.arm({ at: saved.at, confirmed: true, saved, restored: true });
  }

  observe(state: ChatState, turnFinished: boolean): void {
    if (!this.port.enabled() || this.suppressed) {
      this.cancel();
      return;
    }
    if (this.preparing) return;
    let retry = this.reservation?.retry === true;
    if (this.attempt !== undefined) {
      if (!turnFinished) return;
      this.attempt = undefined;
      retry = true;
    }
    const current = this.reservation;
    if (current?.restored && !state.busy && !turnFinished) {
      if (state.restore === undefined && latestInputId(state) !== current.saved?.inputId) {
        this.cancel();
      } else if (this.timer === undefined && state.restore?.state !== 'loading') {
        this.arm(current);
      }
      return;
    }
    const stopped = stoppedByUsageLimit(state);
    if (state.busy || (!stopped && (turnFinished || (!current?.confirmed && !current?.retry)))) {
      this.cancel();
      return;
    }
    const resetAt = state.usage?.blockingResetAt;
    const now = Date.now();
    const resetTime = (resetAt ?? 0) * 1000;
    if (
      (stopped || current?.retry) &&
      resetAt !== undefined &&
      Number.isFinite(resetTime) &&
      (!retry || resetTime + GRACE_MS > now)
    ) {
      if (current?.resetAt === resetAt) return;
      const at = Math.max(resetTime, now) + GRACE_MS;
      const inputId = latestInputId(state);
      const saved = inputId ? { at, inputId } : undefined;
      if (saved !== undefined) this.save(saved);
      this.arm({ at, confirmed: true, resetAt, ...(saved === undefined ? {} : { saved }) });
    } else if (current === undefined) {
      this.arm({ at: now + (retry ? RETRY_MS : FALLBACK_MS), confirmed: false, retry });
    }
  }

  private arm(reservation: Reservation): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.reservation = reservation;
    this.timer = setTimeout(
      () => {
        this.timer = undefined;
        void this.fire(reservation);
      },
      Math.min(MAX_TIMER_MS, Math.max(0, reservation.at - Date.now())),
    );
    this.port.post();
  }

  private canSend(): boolean {
    const state = this.port.state();
    return (
      this.port.enabled() &&
      !this.suppressed &&
      !state.busy &&
      state.approvals.length === 0 &&
      state.prompts.length === 0 &&
      state.queued.length === 0 &&
      state.held.length === 0
    );
  }

  private waitForUpdatedReset(reservation: Reservation): boolean {
    const resetAt = this.port.state().usage?.blockingResetAt;
    if (!reservation.confirmed || resetAt === undefined) return false;
    const at = resetAt * 1000 + GRACE_MS;
    if (!Number.isFinite(at) || at <= Math.max(Date.now(), reservation.at)) return false;
    const saved = reservation.saved === undefined ? undefined : { ...reservation.saved, at };
    if (saved !== undefined) this.save(saved);
    this.arm({ ...reservation, at, resetAt, ...(saved === undefined ? {} : { saved }) });
    return true;
  }

  private async fire(reservation: Reservation): Promise<void> {
    if (this.reservation !== reservation) return;
    if (reservation.at > Date.now()) {
      this.arm(reservation);
      return;
    }
    if (reservation.restored && this.port.state().restore?.state === 'loading') return;
    if (!this.canSend()) {
      this.cancel();
      this.port.post();
      return;
    }
    const key = this.storeKey();
    const store = this.port.store;
    this.preparing = true;
    try {
      if (reservation.restored) await this.port.prepare?.();
      if (this.reservation !== reservation) return;
      const state = this.port.state();
      if (
        !this.canSend() ||
        state.restore !== undefined ||
        (reservation.saved !== undefined && latestInputId(state) !== reservation.saved.inputId)
      ) {
        this.cancel();
        this.port.post();
        return;
      }
      if (this.waitForUpdatedReset(reservation)) return;
      // 消費を保存してから送る。同じ予約を次の拡張ホストで再送しない。
      if (reservation.saved !== undefined && store !== undefined && key !== undefined) {
        await store.update(key, undefined);
        if (this.reservation !== reservation) return;
        if (!this.canSend() || latestInputId(this.port.state()) !== reservation.saved.inputId) {
          this.cancel();
          this.port.post();
          return;
        }
        if (this.waitForUpdatedReset(reservation)) return;
      }
    } catch (error) {
      this.port.reportError(error);
      if (this.reservation === reservation) {
        this.arm({ ...reservation, at: Date.now() + RETRY_MS });
      }
      return;
    } finally {
      this.preparing = false;
    }
    this.reservation = undefined;
    this.attempt = reservation;
    this.port.post();
    try {
      await this.port.send();
    } catch (error) {
      this.port.reportError(error);
      if (this.attempt === reservation) {
        this.attempt = undefined;
        if (this.port.enabled()) {
          this.arm({ at: Date.now() + RETRY_MS, confirmed: false, retry: true });
        }
      }
    }
  }

  private save(value: SavedResume | undefined): void {
    const key = this.storeKey();
    if (this.port.store !== undefined && key !== undefined) {
      void Promise.resolve(this.port.store.update(key, value)).catch(this.port.reportError);
    }
  }

  private storeKey(): string | undefined {
    const key = this.port.storeKey();
    return key === undefined ? undefined : `${key}.${this.id}`;
  }
}
