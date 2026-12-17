/**
 * 会話の系列のツリー（Issue #2399）。ホストが返した関係（記録に残ったものだけ）から、最上位の
 * 祖先を根にしたツリーの行を作る。訪問済みの会話へは戻らず、各会話の子は1か所にだけ出す。親が
 * 2つ以上ある会話は、2つ目以降の親の下に「別の場所に表示済み」の行として出し、関係を落とさない。
 * 履歴の一覧に無い会話は「未解決」として出し、題名が同じ会話には結ばない（参照
 * `<provider>:<会話ID>`だけで引く）。
 */
import type { McHistoryItem, McLineageEdge } from './protocol';
import { historyRef } from './sessionGroupRefs';

export interface ConversationTreeNode {
  ref: string;
  depth: number;
  /** 親との関係の種類（引き継ぎと分岐の両方が残っていれば両方）。最上位の会話では空。 */
  kinds: McLineageEdge['kind'][];
  /** 履歴の一覧の行。無ければ未解決（削除済みか一覧の外）。 */
  item?: McHistoryItem | undefined;
  hasChildren: boolean;
  expanded: boolean;
  /** たどり始めた会話か。 */
  current: boolean;
  /** 親の参照。最上位の会話には無い。 */
  parent?: string | undefined;
  /** 別の親の下に表示済みの会話を、この親との関係として出した行。子は出さない。 */
  elsewhere: boolean;
}

export interface ConversationTree {
  nodes: ConversationTreeNode[];
  edges: McLineageEdge[];
  /** 履歴の一覧に無い会話の参照（関係に出てくる順。畳まれて行に出ていないものも含む）。 */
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
    // 同じ親子に引き継ぎと分岐の両方が残っていても、子の行は1つにする（種類は行で併記する）
    const siblings = childrenOf.get(edge.parent) ?? [];
    if (!siblings.some((e) => e.child === edge.child)) {
      childrenOf.set(edge.parent, [...siblings, edge]);
    }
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
 * ツリーの根にする会話。`rootRef`の最上位の祖先を先頭に、親の無い会話を関係に出てくる順に並べる。
 * それでも届かない会話（循環だけでつながる会話）は、関係に出てくる順に根へ足す。展開状態に
 * かかわらず、全部の会話がどれかの根から届くようにする。
 */
function topsOf(
  rootRef: string,
  edges: readonly McLineageEdge[],
  parentsOf: ReadonlyMap<string, McLineageEdge[]>,
  childrenOf: ReadonlyMap<string, McLineageEdge[]>,
): string[] {
  const refs = [rootRef, ...edges.flatMap((e) => [e.parent, e.child])];
  const tops: string[] = [];
  const reached = new Set<string>();
  const reach = (top: string): void => {
    tops.push(top);
    const stack = [top];
    for (let ref = stack.pop(); ref !== undefined; ref = stack.pop()) {
      if (reached.has(ref)) continue;
      reached.add(ref);
      for (const edge of childrenOf.get(ref) ?? []) stack.push(edge.child);
    }
  };
  reach(ancestorPath(rootRef, edges)[0] as string);
  for (const ref of refs) {
    if (!reached.has(ref) && (parentsOf.get(ref) ?? []).length === 0) reach(ref);
  }
  for (const ref of refs) {
    if (!reached.has(ref)) reach(ref);
  }
  return tops;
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
  const { parentsOf, childrenOf } = index(edges);
  const byRef = new Map(items.map((item) => [historyRef(item), item]));
  const tops = topsOf(rootRef, edges, parentsOf, childrenOf);
  const nodes: ConversationTreeNode[] = [];
  const visited = new Set<string>();
  /** 親子の関係の種類。同じ親子の別の種類の関係も拾う。 */
  const kindsOf = (via: McLineageEdge | undefined): McLineageEdge['kind'][] =>
    via === undefined
      ? []
      : [
          ...new Set(
            (parentsOf.get(via.child) ?? [])
              .filter((e) => e.parent === via.parent)
              .map((e) => e.kind),
          ),
        ];
  const visit = (ref: string, depth: number, via: McLineageEdge | undefined): void => {
    if (visited.has(ref)) {
      // 別の親の下に表示済み。この親との関係だけを1行で出す
      nodes.push({
        ref,
        depth,
        kinds: kindsOf(via),
        item: byRef.get(ref),
        hasChildren: false,
        expanded: false,
        current: false,
        parent: via?.parent,
        elsewhere: true,
      });
      return;
    }
    visited.add(ref);
    const children = childrenOf.get(ref) ?? [];
    const open = expanded.has(ref);
    nodes.push({
      ref,
      depth,
      kinds: kindsOf(via),
      item: byRef.get(ref),
      hasChildren: children.length > 0,
      expanded: open,
      current: ref === rootRef,
      parent: via?.parent,
      elsewhere: false,
    });
    if (!open) return;
    for (const edge of children) visit(edge.child, depth + 1, edge);
  };
  for (const top of tops) {
    if (!visited.has(top)) visit(top, 0, undefined);
  }
  const unresolved: string[] = [];
  for (const edge of edges) {
    for (const ref of [edge.parent, edge.child]) {
      if (!byRef.has(ref) && !unresolved.includes(ref)) unresolved.push(ref);
    }
  }
  return { nodes, edges: [...edges], unresolved };
}
