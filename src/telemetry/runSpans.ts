import type { ChatItem } from '../appserver/chatState';
import { isRunningStatus, ToolTimeline, type ToolTimelineState } from '../chat/toolTimeline';

/**
 * 会話の状態の変化から、1ターン分の処理の区間（実行・工程・呼び出し）を作る（Issue #2433）。
 *
 * - 実行: 応答の始まりから終わりまでの1ターン
 * - 工程: 時間の重なった呼び出しのまとまり。並行した呼び出しは同じ工程に入る
 * - 呼び出し: ツール1回。F162（#2412）の区間から、待機を除いた実行時間と待機時間を持つ
 *
 * ここから先へ渡す値は下の型にある数値と決まった語だけにする。本文・パス・コマンド・ツール名・
 * 会話IDは型に置き場所が無く、状態の語も`normalize*`を通した決まった値になる。
 */

export type SpanProvider = 'codex' | 'claude' | 'antigravity';

/** 呼び出しの種別。CLIの生の種類名は出さず、必ずこのどれかへ寄せる。 */
export type CallKind = 'command' | 'mcp' | 'read' | 'search' | 'fileChange' | 'agent' | 'other';

/** 実行の結果。`incomplete`は中断など、成功とも失敗とも言えない終わり方。 */
export type RunResult = 'ok' | 'error' | 'incomplete';

/** 呼び出しの結果。`background`は裏で続く形で戻ったもの、`unknown`は読み取れなかったもの。 */
export type CallResult = 'ok' | 'error' | 'declined' | 'cancelled' | 'background' | 'unknown';

export interface CallInterval {
  readonly kind: CallKind;
  readonly result: CallResult;
  readonly startAt: number;
  readonly endAt: number;
  readonly activeMs: number;
  readonly waitingMs: number;
}

export interface StageInterval {
  readonly startAt: number;
  readonly endAt: number;
  readonly calls: readonly CallInterval[];
}

export interface RunInterval {
  readonly provider: SpanProvider;
  readonly result: RunResult;
  readonly startAt: number;
  readonly endAt: number;
  readonly stages: readonly StageInterval[];
  /** 始まりか終わりを観測できず、時間を測れなかった呼び出しの数（間引きの間隔より短いものを含む） */
  readonly unmeasuredCalls: number;
}

const CALL_KINDS: ReadonlyMap<string, CallKind> = new Map<string, CallKind>([
  // Codex・Claude Codeの項目の種類
  ['commandExecution', 'command'],
  ['mcpToolCall', 'mcp'],
  ['fileRead', 'read'],
  ['webSearch', 'search'],
  ['fileChange', 'fileChange'],
  ['collabAgentToolCall', 'agent'],
  // ACP（Antigravity）のツールの種類
  ['execute', 'command'],
  ['read', 'read'],
  ['search', 'search'],
  ['fetch', 'search'],
  ['edit', 'fileChange'],
  ['delete', 'fileChange'],
  ['move', 'fileChange'],
]);

export function normalizeCallKind(kind: string): CallKind {
  return CALL_KINDS.get(kind) ?? 'other';
}

const CALL_RESULTS: ReadonlyMap<string, CallResult> = new Map<string, CallResult>([
  ['completed', 'ok'],
  ['exit 0', 'ok'],
  ['failed', 'error'],
  ['エラー', 'error'],
  ['declined', 'declined'],
  ['interrupted', 'cancelled'],
  ['cancelled', 'cancelled'],
  ['background', 'background'],
]);

export function normalizeCallResult(status: string | undefined): CallResult {
  if (status === undefined) return 'unknown';
  return CALL_RESULTS.get(status) ?? (/^exit -?\d+$/u.test(status) ? 'error' : 'unknown');
}

/** 時間の重なる呼び出しを1つの工程にまとめる。前の終わりと次の始まりが同時なら別の工程にする。 */
export function groupStages(calls: readonly CallInterval[]): StageInterval[] {
  const sorted = [...calls].sort((a, b) => a.startAt - b.startAt || a.endAt - b.endAt);
  const stages: StageInterval[] = [];
  for (const call of sorted) {
    const last = stages[stages.length - 1];
    if (last !== undefined && call.startAt < last.endAt) {
      stages[stages.length - 1] = {
        startAt: last.startAt,
        endAt: Math.max(last.endAt, call.endAt),
        calls: [...last.calls, call],
      };
    } else {
      stages.push({ startAt: call.startAt, endAt: call.endAt, calls: [call] });
    }
  }
  return stages;
}

export interface RunObservation extends ToolTimelineState {
  readonly items: readonly Pick<ChatItem, 'id' | 'kind' | 'status'>[];
  readonly busy: boolean;
  readonly turnFailed: boolean;
  /** 応答中のターンのID。CLIが出さなければ`undefined` */
  readonly turnId?: string | undefined;
  /** 終わったターンの通し番号と、最後に成功したターンの番号（`ChatState`と同じ意味） */
  readonly turnCompletionSeq: number;
  readonly successfulTurnSeq?: number | undefined;
}

interface OpenRun {
  readonly startAt: number;
  readonly completionSeq: number;
  readonly turnId?: string | undefined;
  /** 始まった時点で既にあった項目。これ以外のツールの項目を、このターンの呼び出しとして数える */
  readonly knownIds: ReadonlySet<string>;
  /** `busy`が落ちた時刻。ターンの結果が後から届くことがあるので、番号が進むまで待つ */
  readonly endAt?: number | undefined;
}

/** 会話1つにつき1つ作り、状態が変わるたびに`observe`する。無効の間は呼び出しを記録しない。 */
export class RunSpanRecorder {
  private timeline: ToolTimeline | undefined;
  private run: OpenRun | undefined;
  private wasBusy: boolean | undefined;
  private generation: number | undefined;

  constructor(
    private readonly provider: SpanProvider,
    private readonly isTool: (item: Pick<ChatItem, 'kind'>) => boolean,
    private readonly emit: (run: RunInterval) => void,
  ) {}

  /**
   * 記録の失敗で会話の処理を止めないよう、例外は投げない。失敗したターンは捨てる。
   * @param generation 有効な設定の世代。無効なら`undefined`
   */
  observe(state: RunObservation, now: number, generation: number | undefined): void {
    const wasBusy = this.wasBusy;
    this.wasBusy = state.busy;
    // 無効の間に状態が変わらなくても、前の設定で始まったターンを次の送信先へ渡さない
    if (generation === undefined || generation !== this.generation) this.reset();
    this.generation = generation;
    if (generation === undefined) return;
    try {
      this.record(state, now, wasBusy);
    } catch {
      this.reset();
    }
  }

  private reset(): void {
    this.timeline = undefined;
    this.run = undefined;
  }

  private record(state: RunObservation, now: number, wasBusy: boolean | undefined): void {
    // 新しい会話は、最初に見たときに応答が始まっていることがある。ツールがまだ無ければ始まりとみなす
    const isStart =
      state.busy && (wasBusy === undefined ? !state.items.some((i) => this.isTool(i)) : !wasBusy);
    const timeline = (this.timeline ??= this.startTimeline(state, now, isStart));
    timeline.observe(state, now);

    if (this.run !== undefined && state.busy) this.run = continueRun(this.run, state);
    const run = this.run;
    const hasCompleted = run !== undefined && state.turnCompletionSeq !== run.completionSeq;
    if (run !== undefined && hasCompleted) {
      this.finish(run, run.endAt ?? now, state, runResultOf(state), now);
    } else if (run?.endAt !== undefined && isStart) {
      // 結果が届かないまま次が始まったターンは、成否が分からないので未完了として出す
      this.finish(run, run.endAt, state, 'incomplete', now);
    } else if (run !== undefined && run.endAt === undefined && !state.busy) {
      this.run = { ...run, endAt: now };
    }
    // 間引きの間に次のターンが始まると、応答中のまま番号だけが進む
    if (state.busy && this.run === undefined && (isStart || hasCompleted)) {
      this.run = {
        startAt: now,
        turnId: state.turnId,
        completionSeq: state.turnCompletionSeq,
        knownIds: new Set(
          state.items.filter((i) => !isRunningStatus(i.status)).map((item) => item.id),
        ),
      };
    }
  }

  /** 最初の観測は基準になるだけなので、始まったばかりのターンは実行中の項目を除いた状態を基準にする */
  private startTimeline(state: RunObservation, now: number, isStart: boolean): ToolTimeline {
    const timeline = new ToolTimeline(this.isTool);
    if (isStart) {
      const items = state.items.filter((i) => !isRunningStatus(i.status));
      timeline.observe({ items, approvals: [], prompts: [] }, now);
    }
    return timeline;
  }

  private finish(
    run: OpenRun,
    endAt: number,
    state: RunObservation,
    result: RunResult,
    now: number,
  ): void {
    this.run = undefined;
    const calls: CallInterval[] = [];
    let unmeasuredCalls = 0;
    for (const item of state.items) {
      if (!this.isTool(item) || run.knownIds.has(item.id)) continue;
      const timing = this.timeline?.timingFor(item.id, now);
      // 終わりと同時か後に始まった呼び出しは、次のターンのもの
      if (timing?.startAt !== undefined && timing.startAt >= endAt) continue;
      if (
        timing === undefined ||
        timing.partial ||
        timing.startAt === undefined ||
        timing.endAt === undefined ||
        timing.activeMs === undefined
      ) {
        unmeasuredCalls++;
        continue;
      }
      calls.push({
        kind: normalizeCallKind(item.kind),
        result: normalizeCallResult(item.status),
        startAt: timing.startAt,
        endAt: timing.endAt,
        activeMs: timing.activeMs,
        waitingMs: timing.waitingMs ?? 0,
      });
    }
    this.emit({
      provider: this.provider,
      result,
      startAt: run.startAt,
      endAt: calls.reduce((max, call) => Math.max(max, call.endAt), endAt),
      stages: groupStages(calls),
      unmeasuredCalls,
    });
  }
}

/**
 * 応答中の状態を見たターンを続ける。Codexは`turn/completed`の前に`active`以外の状態を挟みうるので、
 * 同じターンのまま応答中へ戻ったら、落ちていた`endAt`を取り消す。
 */
function continueRun(run: OpenRun, state: RunObservation): OpenRun {
  if (state.turnId === undefined || state.turnCompletionSeq !== run.completionSeq) return run;
  if (run.endAt === undefined) return { ...run, turnId: state.turnId };
  return run.turnId === state.turnId ? { ...run, endAt: undefined } : run;
}

function runResultOf(state: RunObservation): RunResult {
  if (state.turnFailed) return 'error';
  return state.successfulTurnSeq !== undefined &&
    state.successfulTurnSeq === state.turnCompletionSeq
    ? 'ok'
    : 'incomplete';
}
