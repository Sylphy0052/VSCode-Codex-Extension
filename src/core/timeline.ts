/** 1日の仕事を、時間の線で並べる。 */
import type {
  DaySpan,
  FlowBar,
  Timeline,
  TimelineFolder,
  TimelineRow,
  WorkState,
} from '../shared/model';
import { shownIn } from './board';
import type { Overview, SeenConversation } from './overview';
import type { ConversationStore } from './store';

export interface TimelinePlace {
  /** このウィンドウで開いているフォルダー。 */
  folders: string[];
  /** このウィンドウが動かしているか。フォルダーが違っても、このウィンドウの仕事に入れる。 */
  isHere(owner: string | undefined): boolean;
  stateOf(conversation: SeenConversation): WorkState;
  now: number;
}

export function makeTimeline(
  store: ConversationStore,
  overview: Overview,
  day: DaySpan,
  place: TimelinePlace,
): Omit<Timeline, 'attention'> {
  const { shown, nameOf } = shownIn(overview, place.folders);
  const visible = new Set(shown);
  const folders = new Map<string, TimelineFolder>();
  let hidden = 0;
  let unreadable = overview.unreadable.length;
  for (const conversation of overview.conversations) {
    let row: TimelineRow | undefined;
    try {
      row = rowOf(store, conversation, day, place);
    } catch {
      // 1件が壊れていても、ほかの会話は出す
      unreadable += 1;
      continue;
    }
    if (row === undefined) continue;
    if (!visible.has(conversation)) {
      hidden += 1;
      continue;
    }
    const { cwd: path, owner } = conversation;
    const isHere = place.folders.includes(path) || place.isHere(owner);
    const folder = folders.get(path) ?? { path, name: nameOf(path), isHere, rows: [] };
    folders.set(path, {
      ...folder,
      isHere: folder.isHere || isHere,
      rows: [...folder.rows, row],
    });
  }
  return {
    ...day,
    folders: [...folders.values()]
      .map((folder) => ({ ...folder, rows: folder.rows.sort((a, b) => startOf(a) - startOf(b)) }))
      .sort((a, b) => Number(b.isHere) - Number(a.isHere) || a.name.localeCompare(b.name)),
    hidden,
    unreadable,
    hasFolder: place.folders.length > 0,
    hasConversations: overview.conversations.length > 0,
  };
}

function startOf({ bars }: TimelineRow): number {
  return bars[0]?.from ?? 0;
}

/** この日に掛かる線が無ければundefined。 */
function rowOf(
  store: ConversationStore,
  conversation: SeenConversation,
  day: DaySpan,
  place: TimelinePlace,
): TimelineRow | undefined {
  const all = closeLost(store, conversation).filter((bar) => {
    const end = bar.to ?? place.now;
    // 始まってすぐ終わった線は、始まった日にだけ出す
    return bar.from < day.to && (end > day.from || bar.from >= day.from);
  });
  const [first] = all;
  const last = all.at(-1);
  if (first === undefined || last === undefined) return undefined;
  const isToNext = (last.to ?? place.now) > day.to;
  const { id, title, cli } = conversation;
  return {
    conversationId: id,
    title,
    cli,
    bars: all.map((bar) => clip(bar, day, place.now)),
    isFromBefore: first.from < day.from,
    isToNext,
    ...(last.to === undefined && !isToNext ? { state: place.stateOf(conversation) } : {}),
  };
}

function clip({ state, from, to, how }: FlowBar, day: DaySpan, now: number): FlowBar {
  const start = Math.max(from, day.from);
  // 終わりは次の日の出来事なので、終わり方も出さない
  if ((to ?? now) > day.to) return { state, from: start, to: day.to };
  return {
    state,
    from: start,
    ...(to === undefined ? {} : { to }),
    ...(how === undefined ? {} : { how }),
  };
}

/** 動かすウィンドウがもう無いのに終わりが残っていない線を、最後に生きていた時刻で閉じる。 */
function closeLost(store: ConversationStore, conversation: SeenConversation): FlowBar[] {
  const { id, owner, status, lastActiveAt } = conversation;
  const bars = store.flow.bars(id);
  const last = bars.at(-1);
  const isGoing = owner !== undefined || status === 'waiting';
  if (last === undefined || last.to !== undefined || isGoing) return bars;
  const lostAt = Date.parse(store.abandonedAt(id) ?? lastActiveAt);
  return [...bars.slice(0, -1), { ...last, to: Math.max(last.from, lostAt), how: 'lost' }];
}
