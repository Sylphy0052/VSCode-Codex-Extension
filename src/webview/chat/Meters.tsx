/** 会話の残量と、アカウントの利用枠。 */
import { useEffect, useState } from 'preact/hooks';
import type { ContextUse, Usage } from '../../shared/model';
import { isStale } from '../../shared/usage';
import type { UsageState } from './state';

/** 残りがこれ以下なら、目立たせる。 */
const LOW_PERCENT = 10;
const TICK_MS = 60_000;

/** 1万以上は「3.1万」の形にする。 */
const tokens = (count: number): string =>
  count >= 10_000 ? `${(count / 10_000).toFixed(1)}万` : count.toLocaleString('ja-JP');
/** 残りを多く見せないよう、端数は切り捨てる。 */
const restOf = (usedPercent: number): number => Math.max(0, Math.floor(100 - usedPercent));
const timeOf = (at: string, options: Intl.DateTimeFormatOptions): string =>
  new Date(at).toLocaleString('ja-JP', { hour: 'numeric', minute: '2-digit', ...options });

function Rest({ percent }: { percent: number }) {
  return <b class={percent <= LOW_PERCENT ? 'low' : undefined}>残り{percent}%</b>;
}

export function ContextMeter({ context }: { context: ContextUse | undefined }) {
  if (context === undefined) {
    return <p class="small muted">会話の残量: 次の応答が終わると出る</p>;
  }
  const { used, compactAt, max } = context;
  const limit = compactAt ?? max;
  if (limit === undefined) {
    return <p class="small muted">会話の残量: {tokens(used)}トークンを使用。上限は分からない</p>;
  }
  return (
    <p class="small muted">
      会話の残量: <Rest percent={restOf((used / limit) * 100)} />（{tokens(used)} / {tokens(limit)}
      トークン）。
      {compactAt === undefined
        ? '上限は、モデルが1度に読める量'
        : `上限に届くと、自動で要約する${max === undefined ? '' : `（モデルが読める量は${tokens(max)}）`}`}
    </p>
  );
}

interface UsageMeterProps {
  /** まだ届いていなければundefined。 */
  state: UsageState | undefined;
  onReload(): void;
}

export function UsageMeter({ state, onReload }: UsageMeterProps) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), TICK_MS);
    return () => clearInterval(timer);
  }, [state]);

  if (state === undefined) return <p class="small muted">利用枠を読んでいる</p>;
  const { usage, problem } = state;
  return (
    <p class="small muted usage">
      <span>利用枠: {usage === undefined ? '読めない' : <Windows {...{ usage, now }} />}</span>
      {problem !== undefined && <span class="refused">読み直せない: {problem}</span>}
      <button onClick={onReload}>利用枠を読み直す</button>
    </p>
  );
}

function Windows({ usage, now }: { usage: Usage; now: number }) {
  const { windows, missing, readAt } = usage;
  const read = timeOf(readAt, {});
  return (
    <>
      {windows.length === 0 && missing}
      {windows.map(({ name, usedPercent, resetsAt }, index) => (
        <span key={name} class="window">
          {index > 0 && ' · '}
          {name} <Rest percent={restOf(usedPercent)} />
          {resetsAt !== undefined &&
            `（${timeOf(resetsAt, { month: 'numeric', day: 'numeric' })}に戻る）`}
        </span>
      ))}
      {isStale(usage, now) ? <b class="low">。{read}に読んだ古い値</b> : `。${read}に読んだ`}
    </>
  );
}
