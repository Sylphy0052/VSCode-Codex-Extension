/**
 * 履歴ダイアログの系列の年表（Issue #2742。元は#2399のツリー）。1本の経路の会話を古い順に並べ、
 * 行を選ぶと依頼と最後の応答をその場に出す。経路から分かれた会話は「別の続き」から切り替える。
 * 過去の会話の文は外部由来なので、文字列として描くだけにする。
 */
import type { ComponentChildren, JSX } from 'preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { Bridge } from './bridge';
import {
  LINEAGE_ROW_TEXT_MAX,
  type LineageBranch,
  lineageSections,
  type LineageStep,
  lineageSteps,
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

/** たどり始めた会話ごとに残す画面の状態。 */
export interface TimelineViewState {
  /** 経路が必ず通る会話。「別の続き」を選ぶと変わる。 */
  through: string;
  /** 詳細を開いた会話。 */
  opened: string[];
  /** 畳んだ区切り（先頭の会話の参照）。 */
  folded: string[];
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

function formatTime(ms: number): string {
  return new Date(ms).toLocaleString('ja-JP', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

/** 会話が始まった日時。最初の会話は始まりの記録が無いので、終わり（引き継いだ日時）を出す。 */
function timeLabel(
  step: LineageStep,
  entry: McLineageEntry | undefined,
  item: McHistoryItem | undefined,
): string {
  const started = step.at ?? entry?.startedAt;
  if (started) return formatTime(started);
  const ended = entry?.endedAt ?? item?.updatedAt;
  return ended ? `〜${formatTime(ended)}` : '日時の記録なし';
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

/** 項目の文の出し方。`waiting`は、まだ記録なしと決められないとき。 */
function ItemText(props: {
  name: string;
  value: McLineageText | undefined;
  waiting: string | undefined;
  full: boolean;
}): JSX.Element {
  const { name, value, waiting, full } = props;
  const cut = !full && value !== undefined && value.text.length > LINEAGE_ROW_TEXT_MAX;
  return (
    <span class="lineage-item">
      <span class="lineage-name">{name}</span>
      {value === undefined ? (
        <span class="lineage-none">{waiting ?? '記録なし'}</span>
      ) : (
        <>
          <span class="lineage-text">
            {cut ? `${value.text.slice(0, LINEAGE_ROW_TEXT_MAX)}…` : value.text}
          </span>
          <span class="lineage-source">
            {SOURCE_LABEL[value.source]}
            {value.clipped ? '・抜粋' : ''}
          </span>
        </>
      )}
    </span>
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

function TimelineRow(props: {
  step: LineageStep;
  /** たどり始めた会話に付ける印。 */
  mark: string | undefined;
  item: McHistoryItem | undefined;
  entry: McLineageEntry | undefined;
  entriesFailed: boolean;
  detail: LineageDetail | undefined;
  opened: boolean;
  onToggle: () => void;
  onVisible: () => void;
  actions: ComponentChildren;
  branches: ComponentChildren;
}): JSX.Element {
  const { step, item, entry, detail, opened } = props;
  const lazy = needsTranscript(entry);
  const rowRef = useVisibleRef<HTMLLIElement>(lazy && detail === undefined, props.onVisible);
  const failed = props.entriesFailed || detail?.status === 'error';
  const unread = detail?.status === 'ok' ? detail.entry.unread : entry?.unread;
  const waiting = failed
    ? UNREAD
    : entry === undefined || (lazy && detail?.status !== 'ok')
      ? '読み込み中…'
      : unread
        ? UNREAD
        : undefined;
  const row = rowTexts(entry, detail);
  const full = detailTexts(entry, detail);
  const detailWaiting =
    detail?.status === 'error' || (detail?.status === 'ok' && unread)
      ? UNREAD
      : detail?.status === 'ok'
        ? undefined
        : '読み込み中…';
  // ほかの記録で埋まった項目だけを見ても失敗に気付けないので、詳細の下に出す
  const trouble =
    detail?.status === 'error'
      ? detail.error
      : detail?.status === 'ok' && unread
        ? '読み込めない記録がありました'
        : undefined;
  return (
    <li
      ref={rowRef}
      data-lineage={step.ref}
      aria-current={props.mark === undefined ? undefined : 'true'}
      class={item === undefined ? 'unresolved' : undefined}
    >
      <button
        type="button"
        class="lineage-row"
        data-lineage-nav="row"
        data-no-akey
        aria-expanded={opened}
        onClick={props.onToggle}
      >
        <span class="lineage-head">
          <span class="lineage-time">{timeLabel(step, entry, item)}</span>
          <span class="lineage-tag">{providerOf(step.ref)}</span>
          {step.kind === 'fork' ? <span class="lineage-tag">分岐</span> : null}
          {props.mark === undefined ? null : <span class="lineage-tag current">{props.mark}</span>}
          <span class="lineage-title">{titleOf(step.ref, item)}</span>
        </span>
        <ItemText name="依頼" value={row.request} waiting={waiting} full={false} />
        <ItemText name="最後の応答" value={row.answer} waiting={waiting} full={false} />
        {entry?.trigger === undefined ? null : (
          <span class="lineage-item">
            <span class="lineage-name">引き継いだ契機</span>
            <span class="lineage-text">{entry.trigger}</span>
          </span>
        )}
      </button>
      {opened ? (
        <div class="lineage-detail" role="group" aria-label={`${titleOf(step.ref, item)}の詳細`}>
          <ItemText name="依頼" value={full.request} waiting={detailWaiting} full />
          <ItemText name="最後の応答" value={full.answer} waiting={detailWaiting} full />
          {trouble === undefined ? null : (
            <p class="notice">{`${trouble}。閉じて開き直すと読み直します。`}</p>
          )}
          <div class="lineage-actions">{props.actions}</div>
        </div>
      ) : null}
      {props.branches}
    </li>
  );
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
  const [opened, setOpened] = useState<ReadonlySet<string>>(new Set(saved?.opened));
  const [folded, setFolded] = useState<ReadonlySet<string>>(new Set(saved?.folded));
  const [branching, setBranching] = useState<ReadonlySet<string>>(new Set());
  const [entries, setEntries] = useState<ReadonlyMap<string, McLineageEntry>>(new Map());
  const [entriesError, setEntriesError] = useState<string | undefined>(undefined);
  /** 項目の応答が届いた経路。届くまで年表を出さない（区切りが後から変わり、フォーカスが外れるため）。 */
  const [settled, setSettled] = useState<readonly LineageStep[] | undefined>(undefined);
  /** 描いた後にフォーカスを移す会話。 */
  const [target, setTarget] = useState<string | undefined>(undefined);
  const { details, request } = useLineageDetails(bridge);
  const listRef = useRef<HTMLOListElement | null>(null);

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
        if (first !== undefined) setOpened(new Set([first]));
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
  const sections = useMemo(
    () =>
      lineageSections(
        (steps ?? []).map((step) => step.ref),
        (ref) => entries.get(ref)?.issue,
      ),
    [steps, entries],
  );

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

  useEffect(() => {
    for (const ref of opened) request(ref, true);
  }, [opened]);

  // 戻ったときは、離れたときのスクロール位置へ。最初に描いたときだけ戻す
  useEffect(() => {
    if (!ready || saved === undefined || listRef.current === null) return;
    listRef.current.scrollTop = saved.scrollTop;
    listRef.current.querySelector<HTMLElement>('[data-lineage-nav]')?.focus({
      preventScroll: true,
    });
  }, [ready]);

  const navButtons = (): HTMLElement[] => [
    ...(listRef.current?.querySelectorAll<HTMLElement>('[data-lineage-nav]') ?? []),
  ];
  useEffect(() => {
    if (target === undefined || !ready) return;
    // 行き先が畳んだ区切りの中なら、開いて描き直してから移る
    const hidden = sections.find(({ refs }) => refs.includes(target))?.refs[0];
    if (hidden !== undefined && folded.has(hidden)) {
      flip(setFolded, hidden);
      return;
    }
    const row = navButtons().find(
      (button) =>
        button.dataset['lineageNav'] === 'row' &&
        button.closest<HTMLElement>('[data-lineage]')?.dataset['lineage'] === target,
    );
    row?.focus({ preventScroll: true });
    row?.scrollIntoView?.({ block: 'center' });
    setTarget(undefined);
  }, [target, ready, folded]);

  const state = (): TimelineViewState => ({
    through,
    opened: [...opened],
    folded: [...folded],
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
      closeRef.current();
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, []);

  /**
   * 上下の矢印とHome・Endで、行・区切り・「別の続き」のボタンを順に移る。長い系列で英字の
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

  const flip = (
    set: (update: (prev: ReadonlySet<string>) => ReadonlySet<string>) => void,
    ref: string,
  ): void =>
    set((prev) =>
      prev.has(ref) ? new Set([...prev].filter((r) => r !== ref)) : new Set([...prev, ref]),
    );

  const switchTo = (ref: string): void => {
    setThrough(ref);
    setBranching(new Set());
    setTarget(ref);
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
          onClick={() => flip(setBranching, step.ref)}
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

  const rowOf = (step: LineageStep): JSX.Element => (
    <TimelineRow
      key={step.ref}
      step={step}
      mark={step.ref === root ? rootLabel : undefined}
      item={byRef.get(step.ref)}
      entry={entries.get(step.ref)}
      entriesFailed={entriesError !== undefined && !entries.has(step.ref)}
      detail={details.get(step.ref)}
      opened={opened.has(step.ref)}
      onToggle={() => flip(setOpened, step.ref)}
      onVisible={() => request(step.ref, false)}
      actions={actionsOf(step.ref)}
      branches={branchesOf(step)}
    />
  );

  const stepOf = new Map((steps ?? []).map((step) => [step.ref, step]));
  const rowsOf = (refs: readonly string[]): JSX.Element[] =>
    refs.flatMap((ref) => {
      const step = stepOf.get(ref);
      return step === undefined ? [] : [rowOf(step)];
    });
  const unresolved = (steps ?? []).filter((step) => !byRef.has(step.ref)).length;
  const noRelation = loaded.status === 'ok' && loaded.edges.length === 0;
  const plain = sections.length === 1 && sections[0]?.issue === undefined;

  return (
    <div class="history-tree" aria-label="会話の系列">
      <div class="history-tree-bar">
        <button type="button" class="btn" onClick={() => props.onClose(state())}>
          一覧へ戻る
        </button>
        {through === root ? null : (
          <button type="button" class="btn" onClick={() => switchTo(root)}>
            {`${rootLabel}の経路へ戻る`}
          </button>
        )}
      </div>
      {loaded.status === 'loading' || (steps !== undefined && !ready) ? (
        <p class="notice">系列を読み込み中…</p>
      ) : null}
      {loaded.status === 'error' ? <p class="error">{loaded.error}</p> : null}
      {entriesError === undefined ? null : <p class="error">{entriesError}</p>}
      {noRelation ? (
        <p class="notice">
          この会話の親子・分岐の記録はありません。記録に残った関係だけを表示します。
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
      {!ready ? null : (
        <ol
          class="lineage-timeline"
          ref={listRef}
          aria-label="系列の年表（古い順）"
          onKeyDown={onKeyDown}
        >
          {plain
            ? rowsOf(sections[0]?.refs ?? [])
            : sections.map(({ issue, refs }) => {
                const key = refs[0] ?? '';
                const open = !folded.has(key);
                return (
                  <li key={key} class="lineage-section">
                    <button
                      type="button"
                      class="btn lineage-section-head"
                      data-lineage-nav="section"
                      data-no-akey
                      aria-expanded={open}
                      onClick={() => flip(setFolded, key)}
                    >
                      {`${open ? '▾' : '▸'} ${issue === undefined ? 'Issueの記録なし' : `Issue #${String(issue)}`}（${String(refs.length)}件）`}
                    </button>
                    {open ? <ol>{rowsOf(refs)}</ol> : null}
                  </li>
                );
              })}
        </ol>
      )}
    </div>
  );
}
