/**
 * 会話の系列（Issue #2399）。1つの会話から、明示された記録だけをたどって親子の関係を集める。
 *
 * 記録は2つ: つながり記録（sessionLinks）の引き継ぎ・分岐と、Codexが報告した分岐元
 * （履歴の行の`forkedFrom`）。題名や時刻からは推定しない。参照は`<provider>:<会話ID>`で扱い、
 * 記録に書かれたproviderが会話のproviderと違えば結ばない（つながり記録のファイル名は
 * providerを含まず、別のCLIの同じIDの会話を取り違えうるため）。
 */
import type { McHistoryItem, McLineageEdge } from '../webview/missionControl/protocol';
import { groupRefOf, isGroupRef } from './missionControlGroups';
import { isValidSessionId, type RelationLink } from './sessionLinks';

/** 1回にたどる会話の上限。超えたら打ち切って`truncated`を返す。 */
export const MAX_LINEAGE_NODES = 200;

export interface LineageSources {
  /** つながり記録の親と子。claude・codexの会話だけ呼ばれる。 */
  relations: (sessionId: string) => Promise<{ parents: RelationLink[]; children: RelationLink[] }>;
  /** 直前に渡した履歴の一覧（Codexの分岐元を持つ）。 */
  items: readonly McHistoryItem[];
}

function splitRef(ref: string): { provider: string; id: string } {
  const colon = ref.indexOf(':');
  return { provider: ref.slice(0, colon), id: ref.slice(colon + 1) };
}

/** 履歴の一覧からCLIが報告した分岐元の関係を引く表を作る。 */
function forkIndex(items: readonly McHistoryItem[]): {
  parentOf: Map<string, string>;
  childrenOf: Map<string, string[]>;
} {
  const parentOf = new Map<string, string>();
  const childrenOf = new Map<string, string[]>();
  for (const item of items) {
    if (item.forkedFrom === undefined || !isValidSessionId(item.forkedFrom)) continue;
    const child = groupRefOf(item);
    const parent = groupRefOf({ provider: item.provider, threadId: item.forkedFrom });
    if (parent === child) continue;
    parentOf.set(child, parent);
    childrenOf.set(parent, [...(childrenOf.get(parent) ?? []), child]);
  }
  return { parentOf, childrenOf };
}

/**
 * `rootRef`から親・子の両方向へたどり、見つけた関係を返す。訪問済みの会話へは戻らない（循環で
 * 止まる）。同じ親子の同じ種類の関係は1件にする。`rootRef`が参照の形でなければ`undefined`。
 */
export async function collectLineage(
  rootRef: string,
  sources: LineageSources,
  max = MAX_LINEAGE_NODES,
): Promise<{ edges: McLineageEdge[]; truncated: boolean } | undefined> {
  if (!isGroupRef(rootRef)) return undefined;
  const forks = forkIndex(sources.items);
  const edges = new Map<string, McLineageEdge>();
  const visited = new Set([rootRef]);
  const queue = [rootRef];
  let truncated = false;
  const add = (parent: string, child: string, kind: McLineageEdge['kind']): string[] => {
    if (parent === child) return [];
    edges.set(`${kind}\n${parent}\n${child}`, { parent, child, kind });
    return [parent, child];
  };
  while (queue.length > 0) {
    const ref = queue.shift() as string;
    const { provider, id } = splitRef(ref);
    const next: string[] = [];
    if ((provider === 'claude' || provider === 'codex') && isValidSessionId(id)) {
      const links = await sources.relations(id);
      for (const link of links.parents) {
        if (link.provider !== provider || !isValidSessionId(link.peer)) continue;
        next.push(...add(`${provider}:${link.peer}`, ref, link.kind));
      }
      for (const link of links.children) {
        if (link.provider !== provider || !isValidSessionId(link.peer)) continue;
        next.push(...add(ref, `${provider}:${link.peer}`, link.kind));
      }
    }
    const forkParent = forks.parentOf.get(ref);
    if (forkParent !== undefined) next.push(...add(forkParent, ref, 'fork'));
    for (const child of forks.childrenOf.get(ref) ?? []) next.push(...add(ref, child, 'fork'));
    for (const peer of next) {
      if (visited.has(peer)) continue;
      if (visited.size >= max) {
        truncated = true;
        continue;
      }
      visited.add(peer);
      queue.push(peer);
    }
  }
  return { edges: [...edges.values()], truncated };
}
