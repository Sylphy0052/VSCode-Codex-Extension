import type { JSX } from 'preact';
import { summarizeTimings } from '../../chat/toolIntervals';
import type { McTurn } from './protocol';
import { formatDuration, longestTools } from './toolTimingFormat';

/** 会話詳細の上に出す、ツールの時間の集計と長い処理 (#2412) */
export function ToolTimingSummary(props: {
  turns: readonly McTurn[];
  onJump: (index: number) => void;
}): JSX.Element | null {
  const timings = props.turns.flatMap((t) => (t.timing === undefined ? [] : [t.timing]));
  if (timings.length === 0) {
    return null;
  }
  const recorded = timings.filter((t) => t.state !== 'unrecorded');
  const unrecordedCount = timings.length - recorded.length;
  const summary = summarizeTimings(recorded);
  const longest = longestTools(props.turns);
  return (
    <div class="tool-timing-summary" data-no-akey>
      <p class="notice tool-timing-total">
        ツールの時間（表示中の{timings.length}件）:{' '}
        {recorded.length > 0
          ? `経過 ${formatDuration(summary.elapsedMs)}・延べ ${formatDuration(summary.totalMs)}・待機 ${formatDuration(summary.waitingMs)}`
          : '記録なし'}
        {summary.unresolved > 0 ? `（計測中・未確定 ${summary.unresolved}件は除く）` : ''}
      </p>
      {unrecordedCount > 0 ? (
        <p class="notice tool-timing-unrecorded">
          記録なし {unrecordedCount}件: VS
          Codeの再起動や再読み込みの前の操作と、開始を捉えられなかった操作
        </p>
      ) : null}
      {longest.length > 0 ? (
        <ol class="tool-timing-longest">
          {longest.map((tool) => (
            <li key={String(tool.index)}>
              <button
                type="button"
                class="tool-timing-jump"
                onClick={() => props.onJump(tool.index)}
              >
                <span class="turn-title">{tool.title === '' ? '（名前なし）' : tool.title}</span>{' '}
                {formatDuration(tool.activeMs)}
              </button>
            </li>
          ))}
        </ol>
      ) : null}
    </div>
  );
}
