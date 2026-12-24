/**
 * 会話の系列（Issue #2399）。1つの会話から、明示された記録だけをたどって親子の関係を集める。
 *
 * 記録は2つ: つながり記録（sessionLinks）の引き継ぎ・分岐と、CLIが残した分岐元
 * （Codexは履歴の行の`forkedFrom`、Antigravityは会話のDB）。題名や時刻からは推定しない。参照は`<provider>:<会話ID>`で扱い、
 * 記録に書かれたproviderが会話のproviderと違えば結ばない（つながり記録のファイル名は
 * providerを含まず、別のCLIの同じIDの会話を取り違えうるため）。
 */
import type { McHistoryItem, McLineageEdge } from '../webview/missionControl/protocol';
import { groupRefOf, isGroupRef } from './missionControlGroups';
import { isValidSessionId, type RelationLink } from './sessionLinks';

/** 1回にたどる会話の上限。超えたら打ち切って`truncated`を返す。 */
export const MAX_LINEAGE_NODES = 200;
/** 返す関係の上限。1つの記録に大量の分岐が並んでも返事を膨らませない。 */
export const MAX_LINEAGE_EDGES = 1000;
/** 1つの会話から読む親・子それぞれの上限。 */
export const MAX_LINKS_PER_NODE = 100;

export interface LineageSources {
  /** つながり記録の親と子。`partial`は古い記録を読めなかったとき。 */
  relations: (
    sessionId: string,
  ) => Promise<{ parents: RelationLink[]; children: RelationLink[]; partial?: boolean }>;
  /** 直前に渡した履歴の一覧（CLIが残した分岐元を持つ）。 */
  items: readonly McHistoryItem[];
  /** 一覧の行とは別に読んだ分岐元（子の参照 → 親の参照）。一覧に無い会話も含む。 */
  forkParents?: ReadonlyMap<string, string>;
}

function splitRef(ref: string): { provider: string; id: string } {
  const colon = ref.indexOf(':');
  return { provider: ref.slice(0, colon), id: ref.slice(colon + 1) };
}

/** CLIが残した分岐元の関係を引く表を作る。 */
function forkIndex({ items, forkParents }: LineageSources): {
  parentOf: Map<string, string>;
  childrenOf: Map<string, string[]>;
} {
  const parentOf = new Map<string, string>();
  const childrenOf = new Map<string, string[]>();
  const add = (child: string, parent: string): void => {
    if (parent === child) return;
    parentOf.set(child, parent);
    childrenOf.set(parent, [...(childrenOf.get(parent) ?? []), child]);
  };
  for (const item of items) {
    if (item.forkedFrom === undefined || !isValidSessionId(item.forkedFrom)) continue;
    add(groupRefOf(item), groupRefOf({ provider: item.provider, threadId: item.forkedFrom }));
  }
  for (const [child, parent] of forkParents ?? []) add(child, parent);
  return { parentOf, childrenOf };
}

/**
 * `rootRef`から親・子の両方向へたどり、見つけた関係を返す。訪問済みの会話へは戻らない（循環で
 * 止まる）。同じ親子の同じ種類の関係は1件にする。`rootRef`が参照の形でなければ`undefined`。
 *
 * 会話が`max`件に達したら新しい会話へは進まないが、訪問済みの会話から出る関係は返す（相手は
 * 経路の端として出る）。関係が`maxEdges`件に達したとき、1つの会話の親・子が
 * `MAX_LINKS_PER_NODE`件を超えたときも`truncated`を立てる。古い記録を読めなかったときは`partial`。
 */
export async function collectLineage(
  rootRef: string,
  sources: LineageSources,
  max = MAX_LINEAGE_NODES,
  maxEdges = MAX_LINEAGE_EDGES,
): Promise<{ edges: McLineageEdge[]; truncated: boolean; partial: boolean } | undefined> {
  if (!isGroupRef(rootRef)) return undefined;
  const forks = forkIndex(sources);
  const edges = new Map<string, McLineageEdge>();
  const visited = new Set([rootRef]);
  const queue = [rootRef];
  let truncated = false;
  /** 古い記録を読めなかった会話があったか。 */
  let partial = false;
  /**
   * 関係を登録し、`peer`をたどり先に積む。自分自身への関係は捨てる。関係が上限に達したら
   * 新しい関係は足さず、打ち切ったことにする。同じ関係は親と子の両方の記録から来るので、片方にしか
   * 無い項目（作り直しの印は親だけ）を足し合わせる。
   */
  const link = (edge: McLineageEdge, peer: string, next: string[]): void => {
    if (edge.parent === edge.child) return;
    const key = `${edge.kind}\n${edge.parent}\n${edge.child}`;
    const known = edges.get(key);
    if (known === undefined && edges.size >= maxEdges) {
      truncated = true;
      return;
    }
    const at = edge.at ?? known?.at;
    const abandoned = edge.abandoned ?? known?.abandoned;
    edges.set(key, {
      parent: edge.parent,
      child: edge.child,
      kind: edge.kind,
      ...(at === undefined ? {} : { at }),
      ...(abandoned === undefined ? {} : { abandoned }),
    });
    next.push(peer);
  };
  /** 1つの会話から読む関係を上限で切る。 */
  const capped = (links: RelationLink[]): RelationLink[] => {
    if (links.length <= MAX_LINKS_PER_NODE) return links;
    truncated = true;
    return links.slice(0, MAX_LINKS_PER_NODE);
  };
  for (let ref = queue.shift(); ref !== undefined; ref = queue.shift()) {
    const { provider, id } = splitRef(ref);
    const next: string[] = [];
    if (isValidSessionId(id)) {
      const links = await sources.relations(id);
      if (links.partial === true) partial = true;
      for (const { provider: by, peer, kind, at } of capped(links.parents)) {
        if (by !== provider || !isValidSessionId(peer)) continue;
        const parent = `${provider}:${peer}`;
        link({ parent, child: ref, kind, at }, parent, next);
      }
      for (const { provider: by, peer, kind, at, abandoned } of capped(links.children)) {
        if (by !== provider || !isValidSessionId(peer)) continue;
        const child = `${provider}:${peer}`;
        link({ parent: ref, child, kind, at, abandoned }, child, next);
      }
    }
    const forkParent = forks.parentOf.get(ref);
    if (forkParent !== undefined) {
      link({ parent: forkParent, child: ref, kind: 'fork' }, forkParent, next);
    }
    for (const child of forks.childrenOf.get(ref) ?? []) {
      link({ parent: ref, child, kind: 'fork' }, child, next);
    }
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
  return { edges: [...edges.values()], truncated, partial };
}
