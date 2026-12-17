/**
 * 履歴ダイアログの系列のツリー（Issue #2399）。行の「系列」から開き、会話を選ぶと一覧のその行へ
 * 移る。「系列へ戻る」で、たどり始めた会話ごとに展開状態とスクロール位置を戻す。
 */
import type { JSX } from 'preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { Bridge } from './bridge';
import { ancestorPath, conversationTree } from './conversationTree';
import type { McHistoryItem, McLineageEdge } from './protocol';

const PROVIDER_LABEL: Record<McHistoryItem['provider'], string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  antigravity: 'Antigravity',
};

const KIND_LABEL: Record<McLineageEdge['kind'], string> = { handoff: '引き継ぎ', fork: '分岐' };

/** たどり始めた会話ごとに残す画面の状態。 */
interface TreeViewState {
  expanded: string[];
  scrollTop: number;
}

/**
 * ツリーの開閉と、戻るときの状態。`open`でツリーを出し、`leave`で一覧へ移る（戻り先と画面の
 * 状態を覚える）。状態はダイアログを開いている間だけ持つ。
 */
export function useLineageNav(): {
  root: string | undefined;
  back: string | undefined;
  saved: (root: string) => TreeViewState | undefined;
  open: (root: string) => void;
  leave: (root: string, state: TreeViewState) => void;
  remember: (root: string, state: TreeViewState) => void;
} {
  const [root, setRoot] = useState<string | undefined>(undefined);
  const [back, setBack] = useState<string | undefined>(undefined);
  const states = useRef(new Map<string, TreeViewState>());
  return {
    root,
    back,
    saved: (r) => states.current.get(r),
    open: (r) => {
      setRoot(r);
      setBack(undefined);
    },
    leave: (r, state) => {
      states.current.set(r, state);
      setRoot(undefined);
      setBack(r);
    },
    remember: (r, state) => states.current.set(r, state),
  };
}

function label(ref: string, item: McHistoryItem | undefined): string {
  if (item !== undefined) return `${PROVIDER_LABEL[item.provider]} · ${item.title}`;
  const colon = ref.indexOf(':');
  const provider = (PROVIDER_LABEL as Record<string, string | undefined>)[ref.slice(0, colon)];
  return `${provider ?? ref.slice(0, colon)}の会話 ${ref.slice(colon + 1, colon + 9)}（未解決: 削除済みか履歴の一覧にありません）`;
}

type Loaded =
  | { status: 'loading' }
  | { status: 'error'; error: string }
  | { status: 'ok'; edges: McLineageEdge[]; truncated: boolean; partial: boolean };

/** 系列のツリー。`onSelect`は一覧にある会話を選んだとき（今の展開状態とスクロール位置を添える）。 */
export function ConversationTreeView(props: {
  bridge: Bridge;
  root: string;
  items: readonly McHistoryItem[];
  /** 履歴の一覧から省いた件数。Codexの分岐元は一覧の行から引くため、省いた行の関係は出ない。 */
  omitted: number;
  saved: TreeViewState | undefined;
  onSelect: (ref: string, state: TreeViewState) => void;
  onRemember: (state: TreeViewState) => void;
  /** 一覧へ戻る。今の展開状態とスクロール位置を添える。 */
  onClose: (state: TreeViewState) => void;
}): JSX.Element {
  const { bridge, root, items } = props;
  const [loaded, setLoaded] = useState<Loaded>({ status: 'loading' });
  const [expanded, setExpanded] = useState<Set<string> | undefined>(
    props.saved === undefined ? undefined : new Set(props.saved.expanded),
  );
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
        const { edges, truncated, partial = false } = result.lineage;
        setLoaded({ status: 'ok', edges, truncated, partial });
        // 初めて開く会話は、たどり始めた会話まで展開する
        setExpanded((prev) => prev ?? new Set(ancestorPath(root, edges)));
      });
    return () => {
      alive = false;
    };
  }, [bridge, root]);

  const tree = useMemo(
    () =>
      loaded.status === 'ok' && expanded !== undefined
        ? conversationTree(root, loaded.edges, items, expanded)
        : undefined,
    [loaded, expanded, items, root],
  );

  // 戻ったときは、離れたときのスクロール位置へ
  useEffect(() => {
    if (tree !== undefined && props.saved !== undefined && listRef.current !== null) {
      listRef.current.scrollTop = props.saved.scrollTop;
    }
    // 最初に描いたときだけ戻す
  }, [tree === undefined]);

  const snapshot = (next = expanded): TreeViewState => ({
    expanded: [...(next ?? [])],
    scrollTop: listRef.current?.scrollTop ?? 0,
  });

  // Escはダイアログを閉じずに一覧へ戻る。フォーカスがツリーの外（ダイアログの枠など）にあっても効くよう、
  // 文書の捕捉段階で受けてAppの全体のキー操作より先に止める
  const closeRef = useRef(() => props.onClose(snapshot()));
  closeRef.current = () => props.onClose(snapshot());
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

  const toggle = (ref: string): void => {
    const next = new Set(expanded);
    if (next.has(ref)) next.delete(ref);
    else next.add(ref);
    setExpanded(next);
    props.onRemember(snapshot(next));
  };

  return (
    <div class="history-tree" aria-label="会話の系列">
      <div class="history-tree-bar">
        <button type="button" class="btn" onClick={() => props.onClose(snapshot())}>
          一覧へ戻る
        </button>
      </div>
      {loaded.status === 'loading' ? <p class="notice">系列を読み込み中…</p> : null}
      {loaded.status === 'error' ? <p class="error">{loaded.error}</p> : null}
      {tree !== undefined && tree.edges.length === 0 ? (
        <p class="notice">
          {root.startsWith('antigravity:')
            ? 'Antigravityの会話は親子・分岐を記録しないため、独立した会話として表示します。'
            : 'この会話の親子・分岐の記録はありません。記録に残った関係だけを表示します。'}
        </p>
      ) : null}
      {tree !== undefined && tree.unresolved.length > 0 ? (
        <p class="notice">
          {`履歴の一覧に無い会話が${String(tree.unresolved.length)}件あります（削除済みか一覧の外）。題名の似た会話には結び付けません。`}
        </p>
      ) : null}
      {tree !== undefined && props.omitted > 0 ? (
        <p class="notice">
          {`履歴の一覧から${String(props.omitted)}件を省いているため、Codexの分岐の一部が出ないことがあります。`}
        </p>
      ) : null}
      {tree === undefined ? null : (
        <ol class="history-tree-nodes" ref={listRef} aria-label="系列のツリー">
          {tree.nodes.map((node) => (
            <li
              key={`${node.parent ?? ''}>${node.ref}`}
              aria-current={node.current ? 'true' : undefined}
              class={node.item === undefined ? 'unresolved' : undefined}
              style={{ paddingLeft: `${String(node.depth * 16)}px` }}
            >
              {node.hasChildren ? (
                <button
                  type="button"
                  class="btn tree-toggle"
                  aria-label={node.expanded ? '畳む' : '展開する'}
                  aria-expanded={node.expanded}
                  onClick={() => toggle(node.ref)}
                >
                  {node.expanded ? '▾' : '▸'}
                </button>
              ) : (
                <span class="tree-toggle" />
              )}
              {node.kinds.length === 0 ? null : (
                <span class="tree-kind">{node.kinds.map((k) => KIND_LABEL[k]).join('・')}</span>
              )}
              {node.item === undefined ? (
                <span class="tree-title">{label(node.ref, undefined)}</span>
              ) : (
                <button
                  type="button"
                  class="btn tree-title"
                  onClick={() => props.onSelect(node.ref, snapshot())}
                >
                  {label(node.ref, node.item)}
                </button>
              )}
              {node.elsewhere ? <span class="tree-kind">（別の場所に表示済み）</span> : null}
            </li>
          ))}
        </ol>
      )}
      {loaded.status === 'ok' && loaded.truncated ? (
        <p class="notice">関係が多いため、途中までたどって打ち切りました。</p>
      ) : null}
      {loaded.status === 'ok' && loaded.partial ? (
        <p class="notice">記録が大きい会話があり、古い関係を読めていません。</p>
      ) : null}
    </div>
  );
}
