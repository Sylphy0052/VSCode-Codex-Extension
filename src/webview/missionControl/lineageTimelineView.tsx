/**
 * 履歴ダイアログの系列の年表（Issue #2742、#2810。元は#2399のツリー）。1本の経路の会話を古い順に
 * 並べる。行には題名と最後の応答の抜粋だけを出し、依頼・契機・取得元は、選んだ会話の詳細に出す。
 * 詳細は、幅があれば一覧の右、無ければ行の下に置く。経路から分かれた会話は「別の続き」から切り替える。
 * 過去の会話の文は外部由来なので、文字列として描くだけにする。
 */
import type { ComponentChildren, JSX } from 'preact';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { Bridge } from './bridge';
import {
  LINEAGE_ROW_TEXT_MAX,
  type LineageBranch,
  type LineageGap,
  lineageRows,
  type LineageStep,
  lineageSteps,
  matchesLineageQuery,
  startsWithHandoffPrompt,
} from './lineageTimeline';
import type {
  McHistoryItem,
  McLineageEdge,
  McLineageEntry,
  McLineageTarget,
  McLineageText,
} from './protocol';
import { historyRef } from './sessionGroupRefs';
import { type LineageDetail, useLineageDetails, useVisibleRef } from './useLineageDetails';

const PROVIDER_LABEL: Record<McHistoryItem['provider'], string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  antigravity: 'Antigravity',
};

const SOURCE_LABEL: Record<McLineageText['source'], string> = {
  transcript: '会話記録',
  note: '申し送り',
  lineage: '系列ファイル',
  title: '履歴の題名',
  report: 'HTML報告',
};

const UNREAD = '読み込めませんでした';
const LOADING = '読み込み中…';

/** 一覧と詳細を左右に並べる、年表の幅の下限（px）。 */
const WIDE_MIN_PX = 900;

/** 矢印を押し続けて通り過ぎる会話の記録まで読まないための待ち（ms）。 */
const DETAIL_DELAY_MS = 120;

const GAP_LABEL: Record<LineageGap['place'], string> = {
  before: 'この前に',
  between: '間に',
  after: 'この後に',
};

/** たどり始めた会話ごとに残す画面の状態。 */
export interface TimelineViewState {
  /** 経路が必ず通る会話。「別の続き」を選ぶと変わる。 */
  through: string;
  /** 詳細を開いた会話。 */
  selected: string | undefined;
  query: string;
  scrollTop: number;
}

type LineageFocus = McLineageTarget['focus'];

/**
 * 年表の開閉と、戻るときの状態。`open`で年表を出し、`leave`で一覧へ移る（戻り先と画面の状態を
 * 覚える）。状態はダイアログを開いている間だけ持つ。
 */
export function useLineageNav(): {
  root: string | undefined;
  focus: LineageFocus;
  back: string | undefined;
  saved: (root: string) => TimelineViewState | undefined;
  open: (root: string, focus?: LineageFocus) => void;
  leave: (root: string, state: TimelineViewState) => void;
} {
  const [root, setRoot] = useState<string | undefined>(undefined);
  const [focus, setFocus] = useState<LineageFocus>('current');
  const [back, setBack] = useState<string | undefined>(undefined);
  const states = useRef(new Map<string, TimelineViewState>());
  return {
    root,
    focus,
    back,
    saved: (r) => states.current.get(r),
    open: (r, to = 'current') => {
      setRoot(r);
      setFocus(to);
      setBack(undefined);
    },
    leave: (r, state) => {
      states.current.set(r, state);
      setRoot(undefined);
      setBack(r);
    },
  };
}

function providerOf(ref: string): string {
  const id = ref.slice(0, ref.indexOf(':'));
  return (PROVIDER_LABEL as Record<string, string | undefined>)[id] ?? id;
}

function titleOf(ref: string, item: McHistoryItem | undefined): string {
  const id = ref.slice(ref.indexOf(':') + 1);
  return item?.title ?? `会話 ${id.slice(0, 8)}（未解決: 削除済みか履歴の一覧にありません）`;
}

function formatTime(ms: number, withYear = true): string {
  return new Date(ms).toLocaleString('ja-JP', {
    ...(withYear ? { year: 'numeric' as const } : {}),
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

/** 行に出す日時。今年なら年を省く。 */
function formatShortTime(ms: number): string {
  return formatTime(ms, new Date(ms).getFullYear() !== new Date().getFullYear());
}

/** 会話が始まった日時。最初の会話は始まりの記録が無いので、終わり（引き継いだ日時）を出す。 */
function timeLabel(
  step: LineageStep,
  entry: McLineageEntry | undefined,
  item: McHistoryItem | undefined,
): string {
  const started = step.at ?? entry?.startedAt;
  if (started) return formatShortTime(started);
  const ended = entry?.endedAt ?? item?.updatedAt;
  return ended ? `〜${formatShortTime(ended)}` : '日時の記録なし';
}

/** 詳細に出す期間。無い側は出さない。 */
function periodLabel(step: LineageStep, entry: McLineageEntry | undefined): string | undefined {
  const started = step.at ?? entry?.startedAt;
  const ended = entry?.endedAt;
  if (!started && !ended) return undefined;
  if (!started || !ended)
    return `${started ? formatTime(started) : ''}〜${ended ? formatTime(ended) : ''}`;
  const sameDay = new Date(started).toDateString() === new Date(ended).toDateString();
  const end = sameDay
    ? new Date(ended).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' })
    : formatTime(ended);
  return `${formatTime(started)}〜${end}`;
}

function branchKind(branch: LineageBranch): string {
  if (branch.kind === 'fork') return '分岐';
  return branch.abandoned ? '作り直し前' : '引き継ぎ';
}

type Loaded =
  | { status: 'loading' }
  | { status: 'error'; error: string }
  | {
      status: 'ok';
      edges: McLineageEdge[];
      truncated: boolean;
      partial: boolean;
      forksUnread: boolean;
    };

/** 詳細の1項目。`waiting`は、まだ記録なしと決められないとき。 */
function DetailText(props: {
  name: string;
  value: McLineageText | undefined;
  waiting: string | undefined;
}): JSX.Element {
  const { name, value, waiting } = props;
  return (
    <div class="lineage-item">
      <div class="lineage-name">
        {name}
        {value === undefined ? null : (
          <span class="lineage-source">
            {`（${SOURCE_LABEL[value.source]}${value.clipped ? '・抜粋' : ''}）`}
          </span>
        )}
      </div>
      {value === undefined ? (
        <div class="lineage-none">{waiting ?? '記録なし'}</div>
      ) : (
        <div class="lineage-text">{value.text}</div>
      )}
    </div>
  );
}

/** 小さい記録に無い項目だけ、会話記録から読んだ分で補う。題名は、ほかに依頼が無いときだけ使う。 */
function rowTexts(
  entry: McLineageEntry | undefined,
  detail: LineageDetail | undefined,
): Pick<McLineageEntry, 'request' | 'answer'> {
  const read = detail?.status === 'ok' ? detail.entry : undefined;
  const own = entry?.request;
  return {
    request: own === undefined || own.source === 'title' ? (read?.request ?? own) : own,
    answer: entry?.answer ?? read?.answer,
  };
}

function detailTexts(
  entry: McLineageEntry | undefined,
  detail: LineageDetail | undefined,
): Pick<McLineageEntry, 'request' | 'answer'> {
  const read = detail?.status === 'ok' ? detail.entry : undefined;
  const found = read?.request;
  return {
    request: found === undefined || found.source === 'title' ? (entry?.request ?? found) : found,
    answer: read?.answer ?? entry?.answer,
  };
}

/** 申し送りが無いか、そこに応答が無い会話は、行が見えたときに会話記録から読む。 */
function needsTranscript(entry: McLineageEntry | undefined): boolean {
  return (
    entry !== undefined &&
    !entry.ref.startsWith('antigravity:') &&
    (entry.note === undefined || entry.answer === undefined)
  );
}

/** 項目が空のときに出す文。記録が無いと決められるときは`undefined`。 */
function waitingLabel(
  entry: McLineageEntry | undefined,
  detail: LineageDetail | undefined,
  entriesFailed: boolean,
): string | undefined {
  if (entriesFailed || detail?.status === 'error') return UNREAD;
  if (entry === undefined || (needsTranscript(entry) && detail?.status !== 'ok')) {
    return LOADING;
  }
  return (detail?.status === 'ok' ? detail.entry.unread : entry.unread) ? UNREAD : undefined;
}

/** 選んだ会話の詳細。 */
function StepDetail(props: {
  step: LineageStep;
  item: McHistoryItem | undefined;
  entry: McLineageEntry | undefined;
  detail: LineageDetail | undefined;
  /** 題名も出す。行のすぐ下に出すときは、題名が重なるので出さない。 */
  titled: boolean;
  actions: ComponentChildren;
}): JSX.Element {
  const { step, item, entry, detail } = props;
  const title = titleOf(step.ref, item);
  const full = detailTexts(entry, detail);
  const unread = detail?.status === 'ok' && detail.entry.unread;
  const waiting =
    detail?.status === 'error' || unread ? UNREAD : detail?.status === 'ok' ? undefined : LOADING;
  // ほかの記録で埋まった項目だけを見ても失敗に気付けないので、詳細にも出す
  const trouble =
    detail?.status === 'error' ? detail.error : unread ? '読み込めない記録がありました' : undefined;
  const facts = [
    periodLabel(step, entry),
    providerOf(step.ref),
    entry?.issue === undefined ? undefined : `Issue #${String(entry.issue)}`,
    entry?.trigger === undefined ? undefined : `引き継いだ契機: ${entry.trigger}`,
  ].filter((fact) => fact !== undefined);
  return (
    <div class="lineage-detail" role="group" aria-label={`${title}の詳細`}>
      {props.titled ? <h3 class="lineage-detail-title">{title}</h3> : null}
      <p class="lineage-facts">{facts.join(' · ')}</p>
      <div class="lineage-actions">{props.actions}</div>
      {trouble === undefined ? null : (
        <p class="notice">{`${trouble}。別の会話を選んでから選び直すと読み直します。`}</p>
      )}
      <DetailText name="依頼" value={full.request} waiting={waiting} />
      <DetailText name="最後の応答" value={full.answer} waiting={waiting} />
    </div>
  );
}

function TimelineRow(props: {
  step: LineageStep;
  /** たどり始めた会話に付ける印。 */
  mark: string | undefined;
  /** 経路に違うCLIが混ざるときだけ出すCLI名。 */
  provider: string | undefined;
  item: McHistoryItem | undefined;
  entry: McLineageEntry | undefined;
  entriesFailed: boolean;
  detail: LineageDetail | undefined;
  selected: boolean;
  /** 詳細を一覧の右に出しているか。 */
  wide: boolean;
  /** 前後の行が、経路の上でも隣か。隣なら線でつなぐ。 */
  joined: { before: boolean; after: boolean };
  /** Tabで入れる行か。右に詳細があるときは、行を1つだけTabの順に入れる。 */
  tabbable: boolean;
  onToggle: () => void;
  onFocus: () => void;
  onVisible: () => void;
  /** 行の下に出す詳細。 */
  below: ComponentChildren;
  branches: ComponentChildren;
}): JSX.Element {
  const { step, item, entry, detail, selected, wide, joined } = props;
  const rowRef = useVisibleRef<HTMLLIElement>(
    needsTranscript(entry) && detail === undefined,
    props.onVisible,
  );
  const answer = rowTexts(entry, detail).answer;
  const text = answer?.text ?? '';
  const names = [
    'lineage-step',
    ...(item === undefined ? ['unresolved'] : []),
    ...(selected ? ['selected'] : []),
    ...(joined.before ? ['joined-before'] : []),
    ...(joined.after ? ['joined-after'] : []),
  ];
  return (
    <li
      ref={rowRef}
      data-lineage={step.ref}
      aria-current={props.mark === undefined ? undefined : 'true'}
      class={names.join(' ')}
    >
      <button
        type="button"
        class="lineage-row"
        data-lineage-nav="row"
        data-no-akey
        tabIndex={props.tabbable ? 0 : -1}
        {...(wide ? { 'aria-pressed': selected } : { 'aria-expanded': selected })}
        onClick={props.onToggle}
        onFocus={props.onFocus}
      >
        <span class="lineage-head">
          <span class="lineage-time">{timeLabel(step, entry, item)}</span>
          {props.provider === undefined ? null : <span class="lineage-tag">{props.provider}</span>}
          {step.kind === 'fork' ? <span class="lineage-tag">分岐</span> : null}
          {props.mark === undefined ? null : <span class="lineage-tag current">{props.mark}</span>}
          {startsWithHandoffPrompt(text) ? (
            <span class="lineage-tag">引き継ぎ用プロンプトの目印あり</span>
          ) : null}
        </span>
        <span class="lineage-title">{titleOf(step.ref, item)}</span>
        {/* 行の下に詳細を出している間は、同じ応答を2回出さない */}
        {selected && !wide ? null : (
          <span class="lineage-excerpt">
            {answer === undefined ? null : <span class="lineage-sr">最後の応答: </span>}
            {answer === undefined ? (
              <span class="lineage-none">
                {`最後の応答: ${waitingLabel(entry, detail, props.entriesFailed) ?? '記録なし'}`}
              </span>
            ) : text.length > LINEAGE_ROW_TEXT_MAX ? (
              `${text.slice(0, LINEAGE_ROW_TEXT_MAX)}…`
            ) : (
              text
            )}
          </span>
        )}
      </button>
      {props.below}
      {props.branches}
    </li>
  );
}

/** 要素の幅が下限以上か。幅を測れない環境では、1列のままにする。 */
function useWide<T extends Element>(min: number): [{ current: T | null }, boolean] {
  const ref = useRef<T | null>(null);
  const [wide, setWide] = useState(false);
  useLayoutEffect(() => {
    if (ref.current === null || typeof ResizeObserver === 'undefined') return undefined;
    setWide(ref.current.getBoundingClientRect().width >= min);
    const observer = new ResizeObserver(([entry]) => {
      if (entry !== undefined) setWide(entry.contentRect.width >= min);
    });
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, [min]);
  return [ref, wide];
}

/** 系列の年表。`onSelect`は一覧の行へ移るとき、`onOpen`は会話を開くとき。 */
export function LineageTimelineView(props: {
  bridge: Bridge;
  root: string;
  /** 会話画面から来たときの、その会話。履歴の行から開いた会話は「今の会話」と呼ばない。 */
  chat: string | undefined;
  focus: LineageFocus;
  items: readonly McHistoryItem[];
  /** 履歴の一覧から省いた件数。CLIが残した分岐元は一覧の行から引くため、省いた行の関係は出ない。 */
  omitted: number;
  saved: TimelineViewState | undefined;
  onSelect: (ref: string, state: TimelineViewState) => void;
  onOpen: (item: McHistoryItem, state: TimelineViewState) => void;
  onError: (error: string) => void;
  /** 一覧へ戻る。今の画面の状態を添える。 */
  onClose: (state: TimelineViewState) => void;
}): JSX.Element {
  const { bridge, root, items, saved } = props;
  const rootLabel = root === props.chat ? '今の会話' : '選んだ会話';
  const [loaded, setLoaded] = useState<Loaded>({ status: 'loading' });
  const [through, setThrough] = useState(saved?.through ?? root);
  const [selected, setSelected] = useState(saved?.selected);
  const [query, setQuery] = useState(saved?.query ?? '');
  const [bodyRef, wide] = useWide<HTMLDivElement>(WIDE_MIN_PX);
  const [branching, setBranching] = useState<ReadonlySet<string>>(new Set());
  const [entries, setEntries] = useState<ReadonlyMap<string, McLineageEntry>>(new Map());
  const [entriesError, setEntriesError] = useState<string | undefined>(undefined);
  /** 項目の応答が届いた経路。届くまで年表を出さない（行の高さが後から変わり、位置がずれるため）。 */
  const [settled, setSettled] = useState<readonly LineageStep[] | undefined>(undefined);
  /** 描いた後にフォーカスを移す会話。 */
  const [target, setTarget] = useState<string | undefined>(undefined);
  const { details, request } = useLineageDetails(bridge);
  const listRef = useRef<HTMLOListElement | null>(null);
  const queryRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    let alive = true;
    void bridge
      .historyLineage(root)
      .catch(() => ({ ok: false as const, error: undefined }))
      .then((result) => {
        if (!alive) return;
        if (!result.ok || result.lineage === undefined) {
          setLoaded({ status: 'error', error: result.error ?? '系列を読み込めませんでした' });
          return;
        }
        const { edges, truncated, partial = false, forksUnread = false } = result.lineage;
        setLoaded({ status: 'ok', edges, truncated, partial, forksUnread });
        if (saved !== undefined) return;
        const path = lineageSteps(root, edges);
        const before = path[path.findIndex((step) => step.ref === root) - 1]?.ref;
        const first = props.focus === 'parent' ? before : undefined;
        if (first !== undefined) setSelected(first);
        setTarget(first ?? root);
      });
    return () => {
      alive = false;
    };
    // 開いた会話が変われば、呼び出し側が`key`で作り直す
  }, [bridge, root]);

  const steps = useMemo(
    () => (loaded.status === 'ok' ? lineageSteps(through, loaded.edges) : undefined),
    [loaded, through],
  );
  const ready = steps !== undefined && settled === steps;
  const byRef = useMemo(() => new Map(items.map((item) => [historyRef(item), item])), [items]);
  const all = steps ?? [];
  const textsOf = (step: LineageStep): (string | undefined)[] => {
    const entry = entries.get(step.ref);
    const { request: asked, answer } = rowTexts(entry, details.get(step.ref));
    const issue = entry?.issue === undefined ? undefined : `#${String(entry.issue)}`;
    return [byRef.get(step.ref)?.title, asked?.text, answer?.text, issue];
  };
  const filtering = query.trim() !== '';
  const rows = lineageRows(
    all,
    (step) => !filtering || matchesLineageQuery(query.trim(), textsOf(step)),
  );
  const visible = rows.filter((row): row is LineageStep => 'ref' in row);
  // 応答をまだ読めていない会話は、一致しないと決められない。隠した件数を分けて示す
  const undecided = filtering
    ? all
        .filter((step) => !visible.includes(step))
        .map((step) => {
          const entry = entries.get(step.ref);
          const entriesFailed = entriesError !== undefined && entry === undefined;
          return waitingLabel(entry, details.get(step.ref), entriesFailed);
        })
    : [];
  const loadingCount = undecided.filter((label) => label === LOADING).length;
  const unreadCount = undecided.filter((label) => label === UNREAD).length;
  // 選んだ会話が絞り込みで隠れている間は、詳細を出さない
  const shown = visible.find((step) => step.ref === selected);

  useEffect(() => {
    if (steps === undefined) return undefined;
    let alive = true;
    setEntriesError(undefined);
    void bridge
      .lineageEntries(steps.map((step) => step.ref))
      .catch(() => ({ ok: false as const, error: undefined }))
      .then((result) => {
        if (!alive) return;
        setSettled(steps);
        const found = result.ok ? result.lineageEntries : undefined;
        if (found === undefined) {
          setEntriesError(result.error ?? '各会話の項目を読み込めませんでした');
          return;
        }
        setEntries((prev) => new Map([...prev, ...found.map((e) => [e.ref, e] as const)]));
      });
    return () => {
      alive = false;
    };
  }, [bridge, steps]);

  const shownRef = shown?.ref;
  useEffect(() => {
    if (shownRef === undefined) return undefined;
    const timer = setTimeout(() => request(shownRef, true), wide ? DETAIL_DELAY_MS : 0);
    return () => clearTimeout(timer);
  }, [shownRef]);

  // まだ見えていない行の応答も、絞り込みの対象に入れる
  useEffect(() => {
    if (!filtering) return;
    for (const step of all) {
      if (needsTranscript(entries.get(step.ref)) && !details.has(step.ref)) {
        request(step.ref, false);
      }
    }
  }, [filtering, steps, entries]);

  const navButtons = (): HTMLElement[] => [
    ...(listRef.current?.querySelectorAll<HTMLElement>('[data-lineage-nav]') ?? []),
  ];
  const rowButton = (ref: string): HTMLElement | undefined =>
    navButtons().find(
      (button) =>
        button.dataset['lineageNav'] === 'row' &&
        button.closest<HTMLElement>('[data-lineage]')?.dataset['lineage'] === ref,
    );

  // 読めた応答で行が伸びたときと、絞り込みを外したときに、選んだ行が枠の外へ出ることがある
  const shownStatus = shownRef === undefined ? undefined : details.get(shownRef)?.status;
  useEffect(() => {
    if (!wide || shownRef === undefined || shownStatus !== 'ok') return;
    rowButton(shownRef)?.scrollIntoView?.({ block: 'nearest' });
  }, [shownStatus, filtering]);

  // 戻ったときは、離れたときのスクロール位置へ。最初に描いたときだけ戻す
  // 絞り込み中は、応答が届くたびに一致する行が増えるので、読み終えるまで戻し直す。その間に
  // 利用者が操作したら、そこでやめる
  const restoring = useRef<{ focused: Element | null } | 'done' | undefined>(undefined);
  const stopRestoring = (): void => {
    if (restoring.current !== undefined) restoring.current = 'done';
  };
  useEffect(() => {
    if (!ready || saved === undefined || listRef.current === null) return;
    if (restoring.current === 'done') return;
    const last = restoring.current;
    if (last !== undefined && (query !== saved.query || document.activeElement !== last.focused)) {
      restoring.current = 'done';
      return;
    }
    listRef.current.scrollTop = saved.scrollTop;
    const row = saved.selected === undefined ? undefined : rowButton(saved.selected);
    // 選んだ会話が絞り込みで隠れているときに別の行へ置くと、選択がその行へ変わってしまう
    const other = saved.query.trim() === '' ? navButtons()[0] : queryRef.current;
    (row ?? other)?.focus({ preventScroll: true });
    restoring.current = loadingCount > 0 ? { focused: document.activeElement } : 'done';
  }, [ready, loadingCount]);

  useEffect(() => {
    if (target === undefined || !ready) return;
    const row = rowButton(target);
    row?.focus({ preventScroll: true });
    row?.scrollIntoView?.({ block: 'center' });
    if (wide) setSelected(target);
    setTarget(undefined);
  }, [target, ready]);

  const state = (): TimelineViewState => ({
    through,
    selected,
    query,
    scrollTop: listRef.current?.scrollTop ?? 0,
  });

  // Escはダイアログを閉じずに一覧へ戻る。フォーカスが年表の外（ダイアログの枠など）にあっても効くよう、
  // 文書の捕捉段階で受けてAppの全体のキー操作より先に止める
  const closeRef = useRef(() => props.onClose(state()));
  closeRef.current = () => props.onClose(state());
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape' || e.isComposing) return;
      e.preventDefault();
      e.stopPropagation();
      // 絞り込みの欄では、先に絞り込みを外す
      const input = e.target instanceof HTMLInputElement ? e.target : undefined;
      if (input?.classList.contains('lineage-query') && input.value !== '') setQuery('');
      else closeRef.current();
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, []);

  /**
   * 上下の矢印とHome・Endで、行と「別の続き」のボタンを順に移る。長い系列で英字の
   * アクセスキーを使い切らないよう、これらのボタンには割り当てない（`data-no-akey`）。
   */
  const onKeyDown = (e: KeyboardEvent): void => {
    const buttons = navButtons();
    const at = buttons.indexOf(document.activeElement as HTMLElement);
    const moves: Record<string, number | undefined> = {
      ArrowDown: at + 1,
      ArrowUp: at - 1,
      Home: 0,
      End: buttons.length - 1,
    };
    const to = moves[e.key];
    if (to === undefined || at < 0) return;
    e.preventDefault();
    e.stopPropagation();
    buttons[Math.max(0, Math.min(to, buttons.length - 1))]?.focus();
  };

  const toggleBranches = (ref: string): void =>
    setBranching((prev) =>
      prev.has(ref) ? new Set([...prev].filter((r) => r !== ref)) : new Set([...prev, ref]),
    );

  const moveTo = (ref: string): void => {
    setQuery('');
    setTarget(ref);
  };

  const switchTo = (ref: string): void => {
    setThrough(ref);
    setBranching(new Set());
    moveTo(ref);
  };

  const openNote = (name: string): void => {
    void bridge
      .handoffOpen(name)
      .catch(() => ({ ok: false as const, error: undefined }))
      .then((result) => {
        if (!result.ok) props.onError(result.error ?? '申し送りを開けませんでした');
      });
  };

  const actionsOf = (ref: string): JSX.Element => {
    const item = byRef.get(ref);
    const note = entries.get(ref)?.note;
    return (
      <>
        {item === undefined ? null : (
          <>
            <button type="button" class="btn" onClick={() => props.onOpen(item, state())}>
              会話を開く
            </button>
            <button type="button" class="btn" onClick={() => props.onSelect(ref, state())}>
              履歴の行へ移る
            </button>
          </>
        )}
        {/* 申し送りはVS Codeのエディタで開くので、ブラウザーでは出さない */}
        {note === undefined || bridge.browser === true ? null : (
          <button type="button" class="btn" onClick={() => openNote(note)}>
            申し送りを開く
          </button>
        )}
      </>
    );
  };

  const branchesOf = (step: LineageStep): JSX.Element | null =>
    step.branches.length === 0 ? null : (
      <div class="lineage-branches">
        <button
          type="button"
          class="btn"
          data-lineage-nav="branches"
          data-no-akey
          aria-expanded={branching.has(step.ref)}
          onClick={() => toggleBranches(step.ref)}
        >
          {`別の続き${String(step.branches.length)}件`}
        </button>
        {branching.has(step.ref)
          ? step.branches.map((branch) => (
              <button
                key={branch.ref}
                type="button"
                class="btn lineage-branch"
                data-lineage-nav="branch"
                data-no-akey
                onClick={() => switchTo(branch.ref)}
              >
                {`${branchKind(branch)} · ${titleOf(branch.ref, byRef.get(branch.ref))}`}
              </button>
            ))
          : null}
      </div>
    );

  const detailOf = (step: LineageStep): JSX.Element => (
    <StepDetail
      key={step.ref}
      step={step}
      item={byRef.get(step.ref)}
      entry={entries.get(step.ref)}
      detail={details.get(step.ref)}
      titled={wide}
      actions={actionsOf(step.ref)}
    />
  );

  const mixed = new Set(all.map((step) => providerOf(step.ref))).size > 1;
  const entry = shownRef ?? visible[0]?.ref;
  const rowOf = (step: LineageStep, i: number): JSX.Element => (
    <TimelineRow
      key={step.ref}
      step={step}
      mark={step.ref === root ? rootLabel : undefined}
      provider={mixed ? providerOf(step.ref) : undefined}
      item={byRef.get(step.ref)}
      entry={entries.get(step.ref)}
      entriesFailed={entriesError !== undefined && !entries.has(step.ref)}
      detail={details.get(step.ref)}
      selected={step === shown}
      wide={wide}
      joined={{
        before: i > 0 && 'ref' in (rows[i - 1] ?? {}),
        after: 'ref' in (rows[i + 1] ?? {}),
      }}
      tabbable={!wide || step.ref === entry}
      onToggle={() => setSelected(step === shown && !wide ? undefined : step.ref)}
      onFocus={() => {
        // 右に詳細があるときは、矢印で移るだけで中身を読める
        if (wide) setSelected(step.ref);
      }}
      onVisible={() => request(step.ref, false)}
      below={step === shown && !wide ? detailOf(step) : null}
      branches={branchesOf(step)}
    />
  );

  const unresolved = all.filter((step) => !byRef.has(step.ref)).length;
  const noRelation = loaded.status === 'ok' && loaded.edges.length === 0;

  return (
    <div
      class="history-tree"
      aria-label="会話の系列"
      onWheel={stopRestoring}
      onPointerDown={stopRestoring}
      onKeyDownCapture={stopRestoring}
    >
      <div class="history-tree-bar">
        <button type="button" class="btn" onClick={() => props.onClose(state())}>
          一覧へ戻る（Esc）
        </button>
        {through === root ? (
          <button type="button" class="btn" disabled={!ready} onClick={() => moveTo(root)}>
            {`${rootLabel}へ`}
          </button>
        ) : (
          <button type="button" class="btn" onClick={() => switchTo(root)}>
            {`${rootLabel}の経路へ戻る`}
          </button>
        )}
        {/* アクセスキーの印は囲みに付く。囲まないと、件数の横に離れて出る */}
        <label class="lineage-query-box">
          <input
            ref={queryRef}
            class="text-input lineage-query"
            type="search"
            aria-label="系列の中を絞り込む"
            placeholder="題名・依頼・最後の応答の抜粋・#番号で絞り込む"
            value={query}
            onInput={(e) => setQuery(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key !== 'ArrowDown' || e.isComposing) return;
              e.preventDefault();
              navButtons()[0]?.focus();
            }}
          />
        </label>
        <span class="lineage-count" role="status">
          {!ready
            ? ''
            : filtering
              ? `一致${String(visible.length)}件 / 全${String(all.length)}件`
              : `${String(all.length)}件（古い順）`}
        </span>
        {ready && loadingCount > 0 ? (
          <span class="lineage-undecided">{`応答を読み込み中${String(loadingCount)}件`}</span>
        ) : null}
        {ready && unreadCount > 0 ? (
          <span class="lineage-undecided">
            {`応答を読めず、一致を確かめられない会話${String(unreadCount)}件`}
          </span>
        ) : null}
      </div>
      {loaded.status === 'loading' || (steps !== undefined && !ready) ? (
        <p class="notice">系列を読み込み中…</p>
      ) : null}
      {loaded.status === 'error' ? <p class="error">{loaded.error}</p> : null}
      {entriesError === undefined ? null : <p class="error">{entriesError}</p>}
      {noRelation ? (
        <p class="notice">
          {loaded.status === 'ok' && (loaded.partial || loaded.forksUnread || props.omitted > 0)
            ? '読めた範囲に、この会話の親子・分岐の記録はありません。'
            : 'この会話の親子・分岐の記録はありません。記録に残った関係だけを表示します。'}
        </p>
      ) : null}
      {unresolved > 0 ? (
        <p class="notice">
          {`履歴の一覧に無い会話が${String(unresolved)}件あります（削除済みか一覧の外）。題名の似た会話には結び付けません。`}
        </p>
      ) : null}
      {steps !== undefined && props.omitted > 0 ? (
        <p class="notice">
          {`履歴の一覧から${String(props.omitted)}件を省いているため、CodexとAntigravityの分岐の一部が出ないことがあります。`}
        </p>
      ) : null}
      {loaded.status === 'ok' && loaded.truncated ? (
        <p class="notice">関係が多いため、途中までたどって打ち切りました。</p>
      ) : null}
      {loaded.status === 'ok' && loaded.partial ? (
        <p class="notice">記録が大きい会話があり、古い関係を読めていません。</p>
      ) : null}
      {loaded.status === 'ok' && loaded.forksUnread ? (
        <p class="notice">
          Antigravityの記録に読めないものがあるため、拡張機能の外で作った分岐の一部が出ないことがあります。
        </p>
      ) : null}
      <div ref={bodyRef} class={wide ? 'lineage-body wide' : 'lineage-body'}>
        {!ready ? null : (
          <ol
            class="lineage-timeline"
            ref={listRef}
            aria-label="系列の年表（古い順）"
            onKeyDown={onKeyDown}
          >
            {rows.map((row, i) =>
              'ref' in row ? (
                rowOf(row, i)
              ) : (
                <li key={`gap-${String(i)}`} class="lineage-gap">
                  {`${GAP_LABEL[row.place]}${String(row.hidden)}件（絞り込みで非表示）`}
                </li>
              ),
            )}
            {rows.length === 0 ? (
              <li class="lineage-gap">
                {loadingCount > 0
                  ? '一致する会話を探しています…'
                  : unreadCount > 0
                    ? '読めた範囲に、一致する会話はありません'
                    : '一致する会話はありません'}
              </li>
            ) : null}
          </ol>
        )}
        {ready && wide ? (
          <section class="lineage-pane" aria-label="選んだ会話" tabIndex={0}>
            {shown === undefined ? (
              <p class="notice">会話を選ぶと、依頼と最後の応答をここに出します。</p>
            ) : (
              detailOf(shown)
            )}
          </section>
        ) : null}
      </div>
    </div>
  );
}
