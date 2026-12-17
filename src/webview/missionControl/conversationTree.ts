/**
 * 会話の系列のツリー（Issue #2399）。ホストが返した関係（記録に残ったものだけ）から、最上位の
 * 祖先を根にしたツリーの行を作る。訪問済みの会話へは戻らず、各会話は1回だけ出す。履歴の一覧に
 * 無い会話は「未解決」として出し、題名が同じ会話には結ばない（参照`<provider>:<会話ID>`だけで引く）。
 */
import type { McHistoryItem, McLineageEdge } from './protocol';
import { historyRef } from './sessionGroupRefs';

export interface ConversationTreeNode {
  ref: string;
  depth: number;
  /** 親との関係。最上位の会話には無い。 */
  kind?: McLineageEdge['kind'] | undefined;
  /** 履歴の一覧の行。無ければ未解決（削除済みか一覧の外）。 */
  item?: McHistoryItem | undefined;
  hasChildren: boolean;
  expanded: boolean;
  /** たどり始めた会話か。 */
  current: boolean;
}

export interface ConversationTree {
  nodes: ConversationTreeNode[];
  edges: McLineageEdge[];
  /** 履歴の一覧に無い会話の参照（関係に出てくる順）。 */
  unresolved: string[];
}

function index(edges: readonly McLineageEdge[]): {
  parentsOf: Map<string, McLineageEdge[]>;
  childrenOf: Map<string, McLineageEdge[]>;
} {
  const parentsOf = new Map<string, McLineageEdge[]>();
  const childrenOf = new Map<string, McLineageEdge[]>();
  for (const edge of edges) {
    if (edge.parent === edge.child) continue;
    parentsOf.set(edge.child, [...(parentsOf.get(edge.child) ?? []), edge]);
    childrenOf.set(edge.parent, [...(childrenOf.get(edge.parent) ?? []), edge]);
  }
  return { parentsOf, childrenOf };
}

/** `rootRef`から親をたどった道（最上位の祖先が先頭、`rootRef`が末尾）。循環したら止める。 */
export function ancestorPath(rootRef: string, edges: readonly McLineageEdge[]): string[] {
  const { parentsOf } = index(edges);
  const path = [rootRef];
  const seen = new Set(path);
  for (;;) {
    const parent = parentsOf.get(path[0] as string)?.[0]?.parent;
    if (parent === undefined || seen.has(parent)) return path;
    seen.add(parent);
    path.unshift(parent);
  }
}

/**
 * ツリーの行を作る。`expanded`に入った会話だけ子を出す。最初に開くときは`ancestorPath`の会話を
 * 展開済みにして渡すと、たどり始めた会話まで見える。
 */
export function conversationTree(
  rootRef: string,
  edges: readonly McLineageEdge[],
  items: readonly McHistoryItem[],
  expanded: ReadonlySet<string>,
): ConversationTree {
  const { childrenOf } = index(edges);
  const byRef = new Map(items.map((item) => [historyRef(item), item]));
  const top = ancestorPath(rootRef, edges)[0] as string;
  const nodes: ConversationTreeNode[] = [];
  const visited = new Set<string>();
  const visit = (ref: string, depth: number, kind: McLineageEdge['kind'] | undefined): void => {
    if (visited.has(ref)) return;
    visited.add(ref);
    const children = (childrenOf.get(ref) ?? []).filter((e) => !visited.has(e.child));
    const open = expanded.has(ref);
    nodes.push({
      ref,
      depth,
      kind,
      item: byRef.get(ref),
      hasChildren: children.length > 0,
      expanded: open,
      current: ref === rootRef,
    });
    if (!open) return;
    for (const edge of children) visit(edge.child, depth + 1, edge.kind);
  };
  visit(top, 0, undefined);
  const unresolved: string[] = [];
  for (const edge of edges) {
    for (const ref of [edge.parent, edge.child]) {
      if (!byRef.has(ref) && !unresolved.includes(ref)) unresolved.push(ref);
    }
  }
  return { nodes, edges: [...edges], unresolved };
}
