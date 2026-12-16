/**
 * 会話の状態を前回と比べ、ツール呼び出しの開始・終了と承認・回答待ちの始まり・終わりを
 * 観測時刻付きのイベントとして記録する (#2412)。
 *
 * CLIごとの通知の受け口ではなく、Codex・Claude Codeで共通の状態変化を見るので、
 * 開始・終了・待機をどのCLIでも同じ定義で区別できる。状態の通知は間引かれるため、
 * 時刻はその間隔ぶんずれ、間隔より短い呼び出しは開始を見落とす (記録しない)。
 */

import type { ChatItem, PendingApproval } from '../appserver/chatState';
import type { PendingPrompt } from '../provider/prompt';
import {
  aggregateIntervals,
  toolIntervals,
  type ToolEvent,
  type ToolIntervalResult,
  type ToolIntervalSummary,
} from './toolIntervals';

/** 記録する呼び出しの上限。超えたら古い呼び出しから捨てる */
export const MAX_TRACKED_TOOL_CALLS = 500;

/** 実行中を表す項目の状態 (Codexは`inProgress`、Claude Codeは`running`) */
export function isRunningStatus(status: string | undefined): boolean {
  return status === 'inProgress' || status === 'running';
}

export interface ToolTimelineState {
  readonly items: readonly Pick<ChatItem, 'id' | 'kind' | 'status'>[];
  readonly approvals: readonly Pick<PendingApproval, 'requestId' | 'itemId' | 'toolItemId'>[];
  readonly prompts: readonly Pick<PendingPrompt, 'requestId' | 'blocking'>[];
}

interface OpenWait {
  readonly callId: string | undefined;
  readonly startAt: number;
  /** 初回の観測で既にあった待機。始まりが分からないので数えない */
  readonly ignored: boolean;
}

export interface ToolTimelineSummary extends ToolIntervalSummary {
  /** どの呼び出しにも結び付けられなかった待機の合計 */
  readonly unattributedWaitingMs: number;
}

export class ToolTimeline {
  private readonly events = new Map<string, ToolEvent[]>();
  private readonly running = new Set<string>();
  private seen = new Set<string>();
  private primed = false;
  private readonly openWaits = new Map<string, OpenWait>();
  private unattributedClosedMs = 0;
  /** 前回見た項目の配列。状態は作り直されるので、同じ参照なら項目に変化は無い */
  private lastItems: ToolTimelineState['items'] | undefined;

  /**
   * @param isTool 記録する項目か。発言・思考など、ツール呼び出しでない項目が実行中の状態を持つと、
   *   「実行中が1つだけ」の帰属で待機を奪うため、画面にツールとして出す種類だけに絞る
   */
  constructor(private readonly isTool: (item: Pick<ChatItem, 'kind'>) => boolean = () => true) {}

  /**
   * 状態を観測し、前回からの変化をイベントとして記録する。
   * 初回の観測は基準にするだけで、その時点で実行中の呼び出しは記録しない (開始時刻が分からないため)。
   */
  observe(state: ToolTimelineState, now: number): void {
    if (state.items !== this.lastItems) {
      this.observeItems(state.items, now);
      this.lastItems = state.items;
    }
    this.observeWaits(state, now);
    this.primed = true;
  }

  private observeItems(items: ToolTimelineState['items'], now: number): void {
    const present = new Set<string>();
    for (const item of items) {
      if (item.id === '' || !this.isTool(item)) continue;
      present.add(item.id);
      const isRunning = isRunningStatus(item.status);
      if (isRunning && !this.running.has(item.id)) {
        // 前回の観測に無かった項目だけを開始とする。初めから終わっていた項目
        // (履歴の読み込み・間引きで見落とした短い呼び出し) は記録しない
        if (this.primed && !this.seen.has(item.id)) {
          // 同じidが別の呼び出しに使い回されたときは、前の記録を捨てて混ぜない
          this.events.delete(item.id);
          this.running.add(item.id);
          this.push(item.id, { kind: 'start', at: now, callId: item.id });
        }
      } else if (!isRunning && this.running.has(item.id)) {
        this.running.delete(item.id);
        this.push(item.id, { kind: 'end', at: now, callId: item.id });
      }
    }
    // 消えた項目 (会話の消去など) は実行中から外す。終了は記録しないので未確定になる
    for (const id of [...this.running]) {
      if (!present.has(id)) this.running.delete(id);
    }
    this.seen = present;
  }

  private observeWaits(state: ToolTimelineState, now: number): void {
    const current = new Map<string, string | undefined>();
    for (const a of state.approvals) {
      current.set(`a:${String(a.requestId)}`, a.toolItemId ?? a.itemId);
    }
    for (const p of state.prompts) {
      if (p.blocking) current.set(`p:${String(p.requestId)}`, undefined);
    }
    for (const [key, hint] of current) {
      if (this.openWaits.has(key)) continue;
      if (!this.primed) {
        this.openWaits.set(key, { callId: undefined, startAt: now, ignored: true });
        continue;
      }
      const callId = this.attribute(hint);
      this.openWaits.set(key, { callId, startAt: now, ignored: false });
      if (callId !== undefined) {
        this.push(callId, { kind: 'waitStart', at: now, callId, waitId: key });
      }
    }
    for (const [key, wait] of [...this.openWaits]) {
      if (current.has(key)) continue;
      this.openWaits.delete(key);
      if (wait.ignored) continue;
      if (wait.callId !== undefined) {
        // 上限で記録を捨てた呼び出しには、終わりだけの記録を作り直さない
        if (!this.events.has(wait.callId)) continue;
        this.push(wait.callId, { kind: 'waitEnd', at: now, callId: wait.callId, waitId: key });
      } else {
        this.unattributedClosedMs += Math.max(0, now - wait.startAt);
      }
    }
  }

  /**
   * 待機を呼び出しへ結び付ける。手掛かりが無いときだけ、実行中が1つならそれへ。
   * 手掛かりの呼び出しを記録していない (開始を見落とした) ときは、別の呼び出しへ付けず帰属不明にする
   */
  private attribute(hint: string | undefined): string | undefined {
    if (hint !== undefined) return this.events.has(hint) ? hint : undefined;
    if (this.running.size === 1) return [...this.running][0];
    return undefined;
  }

  private push(callId: string, event: ToolEvent): void {
    const list = this.events.get(callId);
    if (list) {
      list.push(event);
      return;
    }
    this.events.set(callId, [event]);
    while (this.events.size > MAX_TRACKED_TOOL_CALLS) {
      const oldest = this.events.keys().next().value;
      if (oldest === undefined) break;
      this.events.delete(oldest);
      this.running.delete(oldest);
    }
  }

  /** 記録している呼び出しの結果。記録が無ければ undefined */
  timingFor(callId: string, now: number): ToolIntervalResult | undefined {
    const list = this.events.get(callId);
    if (!list) return undefined;
    return toolIntervals(callId, list, now);
  }

  /** 記録している全呼び出しの集計 */
  summary(now: number): ToolTimelineSummary {
    const results = [...this.events.entries()].map(([id, list]) => toolIntervals(id, list, now));
    let unattributedWaitingMs = this.unattributedClosedMs;
    for (const w of this.openWaits.values()) {
      if (w.callId === undefined && !w.ignored)
        unattributedWaitingMs += Math.max(0, now - w.startAt);
    }
    return { ...aggregateIntervals(results), unattributedWaitingMs };
  }
}
