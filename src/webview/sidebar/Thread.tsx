import type { AttentionKind, WorkState } from '../../shared/model';

type Shape = 'run' | 'wait' | 'done' | 'stop';
const SHAPES: Record<AttentionKind | WorkState, Shape> = {
  permission: 'wait',
  question: 'wait',
  plan: 'wait',
  waiting: 'wait',
  stopped: 'stop',
  stalled: 'stop',
  failed: 'stop',
  running: 'run',
  long: 'run',
  idle: 'done',
};

/** 仕事の状態を示す線。同じ意味を必ず文字でも出すので、読み上げからは外す。 */
export function Thread({ state }: { state: AttentionKind | WorkState }) {
  const shape = SHAPES[state];
  return (
    <svg class={`thread ${shape}`} viewBox="0 0 28 16" aria-hidden="true">
      {shape === 'run' && (
        <>
          <path d="M2 8H26" />
          <circle class="travel" cx="3" cy="8" r="3" />
        </>
      )}
      {shape === 'wait' && (
        <>
          <path d="M2 8H15" />
          <circle cx="22" cy="8" r="3.5" />
          <circle class="ring" cx="22" cy="8" r="3.5" />
        </>
      )}
      {shape === 'done' && <path d="M2 8H14M17 8l3 3.5L26 4" />}
      {shape === 'stop' && <path d="M2 8H14M18 4l8 8M26 4l-8 8" />}
    </svg>
  );
}
