import { useEffect, useState } from 'preact/hooks';
import {
  CLI_NAMES,
  type EndKind,
  type FlowBar,
  type FromTimeline,
  type Timeline,
  type TimelineFolder,
  type TimelineRow,
  type ToTimeline,
} from '../../shared/model';
import { duration, useNow } from '../common/ago';
import { STATES } from '../common/names';

export interface Saved {
  /** 選んだ日の始まりの時刻。今日を見ているときは無く、日が替わると次の日へ進む。 */
  day?: number;
}
export interface AppProps {
  saved: Saved;
  post(message: FromTimeline): void;
  save(state: Saved): void;
}

const ENDS: Record<EndKind, string> = {
  done: '✓ 終わった',
  interrupted: '× 中断した',
  failed: '× 止まった',
  lost: '× 途中で閉じた',
};
const TICK_HOURS = [0, 3, 6, 9, 12, 15, 18, 21];

/** その時刻がある日から、days日ずらした日の始まり。 */
function startOfDay(at: number, days = 0): number {
  const date = new Date(at);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days).getTime();
}
function hourOf(day: number, hour: number): number {
  const date = new Date(day);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate(), hour).getTime();
}
function clock(at: number): string {
  return new Date(at).toLocaleTimeString('ja-JP', { hour: 'numeric', minute: '2-digit' });
}

export function App({ saved, post, save }: AppProps) {
  const [day, setDay] = useState(typeof saved.day === 'number' ? saved.day : undefined);
  const [data, setData] = useState<ToTimeline | undefined>(undefined);
  const now = useNow();
  const today = startOfDay(now);
  const from = day ?? today;
  const to = startOfDay(from, 1);
  useEffect(() => {
    const receive = (event: MessageEvent<ToTimeline>): void => setData(event.data);
    window.addEventListener('message', receive);
    return () => window.removeEventListener('message', receive);
  }, []);
  useEffect(() => post({ type: 'show', from, to }), [from]);
  const go = (next: number): void => {
    const picked = next >= today ? undefined : next;
    setDay(picked);
    save(picked === undefined ? {} : { day: picked });
  };
  const timeline =
    data?.type === 'timeline' && data.timeline.from === from ? data.timeline : undefined;
  const attention = timeline?.attention ?? 0;
  return (
    <main class="timeline">
      <header>
        <div>
          <h1>全体</h1>
          <p aria-live="polite">
            {new Date(from).toLocaleDateString('ja-JP', { dateStyle: 'full' })}
            {timeline !== undefined && <span class="muted">{countOf(timeline)}</span>}
          </p>
        </div>
        <nav class="row" aria-label="日を替える">
          <button onClick={() => go(startOfDay(from, -1))}>前の日</button>
          <button disabled={from >= today} onClick={() => go(startOfDay(from, 1))}>
            次の日
          </button>
          <button disabled={from >= today} onClick={() => go(today)}>
            今日
          </button>
        </nav>
        {attention > 0 && (
          <button class="primary push" onClick={() => post({ type: 'openNow' })}>
            対応する（{attention}件）
          </button>
        )}
      </header>
      {data?.type === 'failed' ? (
        <p class="refused" role="alert">
          会話の一覧を読めない: {data.text}。5秒ごとに読み直す
        </p>
      ) : timeline === undefined ? (
        <p class="muted">読み込み中</p>
      ) : (
        <Day timeline={timeline} now={now} post={post} />
      )}
    </main>
  );
}

function countOf({ folders }: Timeline): string {
  if (folders.length === 0) return '';
  const count = folders.reduce((sum, { rows }) => sum + rows.length, 0);
  return ` ${folders.length}つのリポジトリ、${count}件の仕事`;
}

interface DayProps {
  timeline: Timeline;
  now: number;
  post(message: FromTimeline): void;
}
function Day({ timeline, now, post }: DayProps) {
  const { folders, hidden, unreadable } = timeline;
  return (
    <>
      {folders.length === 0 ? (
        // 読めない会話があるときは、仕事が無いとは言えない
        unreadable === 0 && <Empty timeline={timeline} post={post} />
      ) : (
        <>
          <Axis timeline={timeline} />
          {folders.map((folder) => (
            <Folder key={folder.path} folder={folder} timeline={timeline} now={now} post={post} />
          ))}
          <p class="small muted">
            塗った線は作業中、破線は返事待ち。端の「‹」は前の日から、「›」は次の日へ続く。押すと会話が開く
          </p>
        </>
      )}
      {hidden > 0 && (
        <p class="muted">VS Codeで開いていないリポジトリの仕事が、ほかに{hidden}件ある</p>
      )}
      {unreadable > 0 && (
        <p class="refused">
          記録が壊れていて読めない会話が{unreadable}件ある。この日の仕事が抜けているかもしれない
        </p>
      )}
    </>
  );
}

function Empty({ timeline, post }: Pick<DayProps, 'timeline' | 'post'>) {
  const { hasFolder, hasConversations } = timeline;
  if (hasConversations) return <p class="empty">この日に動いた仕事は無い</p>;
  return (
    <div class="empty">
      <p>{hasFolder ? '会話はまだ無い' : 'フォルダーを開くと、会話を始められる'}</p>
      <button class="primary" onClick={() => post({ type: hasFolder ? 'newChat' : 'openFolder' })}>
        {hasFolder ? '新しい会話を始める' : 'フォルダーを開く'}
      </button>
    </div>
  );
}

/** 1日の中の位置。左端が0、右端が100。 */
function placeOf(at: number, { from, to }: Pick<Timeline, 'from' | 'to'>): number {
  return (Math.min(Math.max(at, from), to) - from) / ((to - from) / 100);
}

function Axis({ timeline }: Pick<DayProps, 'timeline'>) {
  return (
    <div class="line axis" aria-hidden="true">
      <div class="track">
        {TICK_HOURS.map((hour) => (
          <span key={hour} style={{ left: `${placeOf(hourOf(timeline.from, hour), timeline)}%` }}>
            {hour}時
          </span>
        ))}
      </div>
    </div>
  );
}

function Folder({ folder, timeline, now, post }: DayProps & { folder: TimelineFolder }) {
  const { name, isHere, rows } = folder;
  return (
    <section aria-label={name}>
      <h2>
        {name}
        {isHere && <span class="tag">このウィンドウ</span>}
      </h2>
      <ul>
        {rows.map((row) => (
          <Row key={row.conversationId} row={row} timeline={timeline} now={now} post={post} />
        ))}
      </ul>
    </section>
  );
}

function Row({ row, timeline, now, post }: DayProps & { row: TimelineRow }) {
  const { conversationId, title, cli, bars, isFromBefore, isToNext } = row;
  const [first] = bars;
  const last = bars.at(-1);
  if (first === undefined || last === undefined) return null;
  // 画面の時計は、記録より少し遅れることがある
  const endOf = ({ from, to }: FlowBar): number => Math.max(from, to ?? Math.min(now, timeline.to));
  const spent = (state: FlowBar['state']): string | undefined => {
    const all = bars.filter((bar) => bar.state === state);
    const length = all.reduce((sum, bar) => sum + endOf(bar) - bar.from, 0);
    return all.length === 0 ? undefined : `${STATES[state]} ${duration(length)}`;
  };
  const start = isFromBefore ? '前の日' : clock(first.from);
  const end = isToNext ? '次の日' : last.to === undefined ? '' : clock(last.to);
  const isStopped =
    row.state === 'stalled' ||
    row.state === 'failed' ||
    (last.how !== undefined && last.how !== 'done');
  return (
    <li>
      <button class="line" title={title} onClick={() => post({ type: 'open', conversationId })}>
        <span class="name">
          <b>{title}</b>
          <small class="muted">
            {[CLI_NAMES[cli], `${start}〜${end}`, spent('running'), spent('waiting')]
              .filter((part) => part !== undefined)
              .join(' · ')}
          </small>
        </span>
        <span class={`track ${cli}`} aria-hidden="true">
          {bars.map((bar) => {
            const left = placeOf(bar.from, timeline);
            const width = placeOf(endOf(bar), timeline) - left;
            return (
              <i
                key={bar.from}
                class={bar.state}
                style={{ left: `${left}%`, width: `${width}%` }}
                title={`${clock(bar.from)}〜${bar.to === undefined ? '' : clock(bar.to)} ${STATES[bar.state]}`}
              />
            );
          })}
          {isFromBefore && <span class="edge before">‹</span>}
          {isToNext && <span class="edge next">›</span>}
        </span>
        <span class={`state ${isStopped ? 'stopped' : ''}`}>{labelOf(row, last)}</span>
      </button>
    </li>
  );
}

function labelOf({ isToNext, state }: TimelineRow, { how }: FlowBar): string {
  if (isToNext) return '次の日へ続く';
  if (state !== undefined) return STATES[state];
  return ENDS[how ?? 'done'];
}
