/**
 * 会話ごとの自動圧縮のしきい値（Issue #2417、F179）。
 *
 * CLIのネイティブ設定（Claude Codeの`CLAUDE_AUTOCOMPACT_PCT_OVERRIDE`、Codexの
 * `model_auto_compact_token_limit`）は書き換えない。Claude Codeの方は環境変数でしか
 * 渡せず起動時にしか効かない。Codexの方はトークン数で指定する設定でCodex全体に効く。
 * どちらも「この会話だけ」にできないため、拡張がターン後に使用率を見て圧縮を要求する
 * 方式に統一する（ネイティブと拡張の両方で要求しない）。
 *
 * 判定は純粋関数に閉じ、呼び出し側（各CLIのビュー）は結果の`latch`を控えて次回へ渡す。
 */

import { modelWindowOf, type ContextUsage } from '../appserver/chatState';

/** しきい値として受け付ける使用率（%）の範囲。0%と100%は意味を成さないので外す。 */
export const MIN_COMPACT_THRESHOLD_PERCENT = 1;
export const MAX_COMPACT_THRESHOLD_PERCENT = 99;

/** しきい値として受け付けられる値か。1〜99の整数だけを通す。 */
export function isCompactThresholdPercent(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= MIN_COMPACT_THRESHOLD_PERCENT &&
    value <= MAX_COMPACT_THRESHOLD_PERCENT
  );
}

/**
 * どこが圧縮を担うか。
 *
 * - `default`: しきい値が未設定。拡張は要求せず、CLIの既定に任せる
 * - `extension`: 拡張がしきい値を見て要求する
 * - `native`: しきい値がCLIの自動圧縮の発火点以上なので、CLIが先に圧縮する。拡張は要求しない
 * - `unavailable`: 使用量かモデルの上限が判らず、使用率を出せない（適用不能）
 */
export type CompactEffective = 'default' | 'extension' | 'native' | 'unavailable';

/** 一度発火した後の抑止状態。使用率がしきい値未満に下がるまで持ち越す。 */
export interface CompactLatch {
  /** 発火したターンの連番。 */
  firedTurn: number;
  /** 発火時のしきい値。しきい値が変わったら抑止をやめる。 */
  thresholdPercent: number;
}

export interface CompactDecisionInput {
  /** 会話ごとのしきい値（使用率%）。`undefined`はCLIの既定。 */
  thresholdPercent: number | undefined;
  /** いまの使用量。 */
  usage: ContextUsage | undefined;
  /** 完了したターンの連番（`ChatState.turnCompletionSeq`）。 */
  turnId: number;
  /** 前回までの抑止状態。 */
  latch: CompactLatch | undefined;
  /** ターン実行中か。実行中は要求しない。 */
  busy: boolean;
  /** バックグラウンドのプロセスが走っているか。走っている間は要求しない。 */
  backgroundRunning: boolean;
  /** 自動引き継ぎが始まっているか。始まっていれば要求しない。 */
  handoffStarted: boolean;
}

export interface CompactDecision {
  effective: CompactEffective;
  /** 使用率（%、0-100の整数）。出せなければ`undefined`。 */
  usedPercent: number | undefined;
  /** CLIの自動圧縮が発火する使用率（%）。判らなければ`undefined`。 */
  nativePercent: number | undefined;
  /** いま圧縮を要求するか。 */
  triggered: boolean;
  /** 判定の理由（ログ用）。 */
  reason: string;
  /** 次回へ渡す抑止状態。 */
  latch: CompactLatch | undefined;
}

/**
 * 使用率（%）を出す。分母はモデル本来の上限で、残量（`remainingPercent`）の分母
 * （auto-compactの上限のことがある）とは混ぜない。
 */
export function usedPercentOf(usage: ContextUsage | undefined): number | undefined {
  const window = modelWindowFor(usage);
  if (usage === undefined || window === undefined) {
    return undefined;
  }
  return clampPercent((usage.usedTokens / window) * 100);
}

/** CLIの自動圧縮が発火する使用率（%）。上限が判っているときだけ出す。 */
export function nativeCompactPercentOf(usage: ContextUsage | undefined): number | undefined {
  const window = modelWindowFor(usage);
  if (usage?.autoCompact !== true || usage.contextWindow === undefined || window === undefined) {
    return undefined;
  }
  return clampPercent((usage.contextWindow / window) * 100);
}

/**
 * 圧縮を要求するかを決める（Issue #2417）。
 *
 * - しきい値を初めて越えたターンで1回だけ要求する。発火後は使用率がしきい値未満へ
 *   下がるまで要求しない（同じ通知の再送、圧縮の失敗でも繰り返さない）
 * - しきい値を外したら抑止も消し、以後は要求しない
 */
export function configureCompaction(input: CompactDecisionInput): CompactDecision {
  const usedPercent = usedPercentOf(input.usage);
  const nativePercent = nativeCompactPercentOf(input.usage);
  const base = { usedPercent, nativePercent, triggered: false };
  const threshold = input.thresholdPercent;
  if (threshold === undefined) {
    return { ...base, effective: 'default', reason: 'しきい値は未設定', latch: undefined };
  }
  if (usedPercent === undefined) {
    return {
      ...base,
      effective: 'unavailable',
      reason: '使用量かモデルの上限が判らない',
      latch: input.latch,
    };
  }
  if (nativePercent !== undefined && threshold >= nativePercent) {
    return {
      ...base,
      effective: 'native',
      reason: `CLIが${nativePercent}%で先に圧縮する`,
      latch: input.latch,
    };
  }
  // しきい値が変わった、または使用率が下がったら抑止をやめる
  const latch =
    input.latch !== undefined &&
    input.latch.thresholdPercent === threshold &&
    usedPercent >= threshold
      ? input.latch
      : undefined;
  const effective = 'extension';
  if (usedPercent < threshold) {
    return { ...base, effective, reason: `使用率${usedPercent}%はしきい値未満`, latch };
  }
  if (latch !== undefined) {
    return {
      ...base,
      effective,
      reason: `ターン${latch.firedTurn}で要求済み`,
      latch,
    };
  }
  if (input.busy || input.backgroundRunning || input.handoffStarted) {
    return { ...base, effective, reason: '安全な区切りを待つ', latch };
  }
  return {
    ...base,
    effective,
    triggered: true,
    reason: `使用率${usedPercent}%がしきい値${threshold}%以上`,
    latch: { firedTurn: input.turnId, thresholdPercent: threshold },
  };
}

function modelWindowFor(usage: ContextUsage | undefined): number | undefined {
  const window = modelWindowOf(usage);
  return window !== undefined && Number.isFinite(window) && window > 0 ? window : undefined;
}

function clampPercent(value: number): number | undefined {
  if (!Number.isFinite(value)) {
    return undefined;
  }
  return Math.max(0, Math.min(100, Math.round(value)));
}

/**
 * タブ（entry）ごとに持つ圧縮の状態（Issue #2417）。タブのメモリ上だけに置き、
 * 再読込で既定へ戻す（自動引き継ぎのON/OFFと同じ扱い）。
 */
export interface PanelCompaction {
  /** しきい値（使用率%）。`undefined`はCLIの既定。 */
  thresholdPercent: number | undefined;
  latch: CompactLatch | undefined;
  /** 最後に見た完了ターンの連番（`ChatState.turnCompletionSeq`）。 */
  completedTurns: number;
  /**
   * 拡張が要求した圧縮の項目を待つ期限（完了ターンの数）。自動引き継ぎの「自動圧縮が
   * 走った」契機に、拡張が要求した圧縮を数えないために使う。圧縮のターンが終わった後の
   * 待機中に項目が届くこともあるため、次のターンが終わるまで待つ。それを過ぎたら
   * 届かなかったとみなして捨てる（残すと後のCLI自身の自動圧縮を打ち消してしまう）。
   */
  pendingUntilTurn: number | undefined;
  /** 直前の要求が失敗した理由。設定パネルに出す。次の要求・しきい値の変更で消す。 */
  lastFailure: string | undefined;
}

export function initialPanelCompaction(): PanelCompaction {
  return {
    thresholdPercent: undefined,
    latch: undefined,
    completedTurns: 0,
    pendingUntilTurn: undefined,
    lastFailure: undefined,
  };
}

/** しきい値を変える。外したとき・変えたときは抑止と失敗の表示も消す。 */
export function withThreshold(
  state: PanelCompaction,
  thresholdPercent: number | undefined,
): PanelCompaction {
  return { ...state, thresholdPercent, latch: undefined, lastFailure: undefined };
}

/**
 * 完了ターンの連番（`ChatState.turnCompletionSeq`、単調増加）を取り込み、期限切れの待ちを捨てる。
 */
export function observeTurn(state: PanelCompaction, turnCompletionSeq: number): PanelCompaction {
  const expired =
    state.pendingUntilTurn !== undefined && turnCompletionSeq > state.pendingUntilTurn;
  return {
    ...state,
    completedTurns: turnCompletionSeq,
    pendingUntilTurn: expired ? undefined : state.pendingUntilTurn,
  };
}

/** 「自動圧縮が走った」を、拡張が要求した圧縮の1回分だけ打ち消す。 */
export function absorbRequested(
  state: PanelCompaction,
  compacted: boolean,
): { compacted: boolean; state: PanelCompaction } {
  if (!compacted || state.pendingUntilTurn === undefined) {
    return { compacted, state };
  }
  return { compacted: false, state: { ...state, pendingUntilTurn: undefined } };
}

/** 判定の結果を取り込む。要求したら項目を待ち始め、前の失敗の表示を消す。 */
export function applyDecision(state: PanelCompaction, decision: CompactDecision): PanelCompaction {
  return decision.triggered
    ? {
        ...state,
        latch: decision.latch,
        pendingUntilTurn: state.completedTurns + 1,
        lastFailure: undefined,
      }
    : { ...state, latch: decision.latch };
}

/**
 * 要求の失敗を取り込む。抑止は残し（繰り返し要求しない）、届かない項目は待たない。
 * `requestedUntil`は失敗した要求の待ちの期限。そのあと別の要求が出ていれば、古い失敗として捨てる。
 */
export function markFailed(
  state: PanelCompaction,
  reason: string,
  requestedUntil: number,
): PanelCompaction {
  if (state.pendingUntilTurn !== undefined && state.pendingUntilTurn !== requestedUntil) {
    return state;
  }
  return { ...state, pendingUntilTurn: undefined, lastFailure: reason };
}
