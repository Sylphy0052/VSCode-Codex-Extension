import type { ToolTiming } from '../../chat/toolIntervals';
import type { McTurn } from './protocol';

/** Mission Controlの会話詳細に出すツールの時間の文言 (#2412)。画面の部品から切り離して試せるようにする */

/** 長い処理として上に出す件数 */
export const LONGEST_TOOL_COUNT = 3;

/** ミリ秒を「7.0秒」「2分05秒」の形にする */
export function formatDuration(ms: number): string {
  const safe = Number.isFinite(ms) && ms > 0 ? ms : 0;
  // 0.1秒単位へ丸めてから分ける (59.95秒を「60.0秒」と出さない)
  const tenths = Math.round(safe / 100);
  if (tenths < 600) {
    return `${(tenths / 10).toFixed(1)}秒`;
  }
  const totalSeconds = Math.round(safe / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}分${String(seconds).padStart(2, '0')}秒`;
}

function activeAndWaiting(timing: ToolTiming): string {
  const parts: string[] = [];
  if (timing.activeMs !== undefined) parts.push(`実行 ${formatDuration(timing.activeMs)}`);
  if (timing.waitingMs !== undefined && timing.waitingMs > 0) {
    parts.push(`待機 ${formatDuration(timing.waitingMs)}`);
  }
  return parts.join('・');
}

/** ツールの行に添える時間の表示 (#2412) */
export function timingLabel(timing: ToolTiming): string {
  if (timing.state === 'unrecorded') {
    return '記録なし';
  }
  const detail = activeAndWaiting(timing);
  if (timing.state === 'running') {
    return detail === '' ? '計測中' : `計測中（${detail}）`;
  }
  if (timing.state === 'partial') {
    return detail === '' ? '未確定' : `未確定（${detail}）`;
  }
  return detail === '' ? `実行 ${formatDuration(0)}` : detail;
}

export interface LongestTool {
  /** 表示中の一覧での添字 */
  readonly index: number;
  readonly title: string;
  readonly activeMs: number;
}

/** 実行時間の長い順に上位を選ぶ。実行時間の求まらない行は除く */
export function longestTools(turns: readonly McTurn[], count = LONGEST_TOOL_COUNT): LongestTool[] {
  const candidates: LongestTool[] = [];
  turns.forEach((turn, index) => {
    const activeMs = turn.timing?.activeMs;
    if (activeMs === undefined) return;
    candidates.push({ index, title: turn.title ?? '', activeMs });
  });
  return candidates.sort((a, b) => b.activeMs - a.activeMs || a.index - b.index).slice(0, count);
}
