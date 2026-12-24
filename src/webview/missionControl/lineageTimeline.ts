/**
 * 会話の系列の年表（Issue #2742）。ホストが返した関係（記録に残ったものだけ）から、選んだ会話を
 * 必ず通る1本の経路と、経路から分かれた会話を求める。題名や時刻から親子を推定しない。
 */
import type { McLineageEdge } from './protocol';

/** 行に出す1項目の長さ。全文は詳細に出す。 */
export const LINEAGE_ROW_TEXT_MAX = 300;

/** 経路に入らない子の会話。選ぶと、その会話を通る経路に切り替える。 */
export interface LineageBranch {
  ref: string;
  kind: McLineageEdge['kind'];
  /** 作り直しで放棄した引き継ぎ先。 */
  abandoned: boolean;
}

export interface LineageStep {
  ref: string;
  /** 経路の1つ前の会話との関係。先頭の会話には無い。 */
  kind?: McLineageEdge['kind'] | undefined;
  /** 1つ前の会話から移った時刻（ms）。記録に無ければ無い。 */
  at?: number | undefined;
  branches: LineageBranch[];
}

/** 絞り込みで隠れた、続いた会話の区間。`place`は、一致した会話から見た位置。 */
export interface LineageGap {
  hidden: number;
  place: 'before' | 'between' | 'after';
}

/** 同じ親子に引き継ぎと分岐の両方があれば、引き継ぎを先に見る。 */
function byKind(a: McLineageEdge, b: McLineageEdge): number {
  return Number(a.kind === 'fork') - Number(b.kind === 'fork');
}

function groupEdges(
  edges: readonly McLineageEdge[],
  side: 'parent' | 'child',
): Map<string, McLineageEdge[]> {
  const groups = new Map<string, McLineageEdge[]>();
  for (const edge of edges) {
    if (edge.parent === edge.child) continue;
    groups.set(edge[side], [...(groups.get(edge[side]) ?? []), edge]);
  }
  return groups;
}

/** 作り直しで放棄されていない最後の引き継ぎ先。分岐の先へは進まない。 */
function nextHandoff(children: readonly McLineageEdge[]): McLineageEdge | undefined {
  return children
    .filter((edge) => edge.kind === 'handoff' && edge.abandoned !== true)
    .reduce<McLineageEdge | undefined>(
      (best, edge) => (best === undefined || (edge.at ?? 0) >= (best.at ?? 0) ? edge : best),
      undefined,
    );
}

/**
 * `through`を通る経路を古い順に返す。上は最初の会話まで親を、下は最後の引き継ぎ先をたどる。
 * 経路に入った会話へは戻らない（記録が循環していても止まる）。
 */
export function lineageSteps(through: string, edges: readonly McLineageEdge[]): LineageStep[] {
  const parentsOf = groupEdges(edges, 'child');
  const childrenOf = groupEdges(edges, 'parent');
  const path: { ref: string; via?: McLineageEdge | undefined }[] = [{ ref: through }];
  const seen = new Set([through]);
  for (;;) {
    const first = path[0];
    const via = first && [...(parentsOf.get(first.ref) ?? [])].sort(byKind)[0];
    if (first === undefined || via === undefined || seen.has(via.parent)) break;
    seen.add(via.parent);
    path[0] = { ref: first.ref, via };
    path.unshift({ ref: via.parent });
  }
  for (let ref = through; ;) {
    const via = nextHandoff((childrenOf.get(ref) ?? []).filter((edge) => !seen.has(edge.child)));
    if (via === undefined) break;
    seen.add(via.child);
    path.push({ ref: via.child, via });
    ref = via.child;
  }
  return path.map(({ ref, via }, i) => {
    const next = path[i + 1]?.ref;
    const branches = new Map<string, LineageBranch>();
    for (const edge of [...(childrenOf.get(ref) ?? [])].sort(byKind)) {
      if (edge.child === next || branches.has(edge.child)) continue;
      branches.set(edge.child, {
        ref: edge.child,
        kind: edge.kind,
        abandoned: edge.abandoned === true,
      });
    }
    return { ref, kind: via?.kind, at: via?.at, branches: [...branches.values()] };
  });
}

/** 絞り込みに一致した会話を経路の順に残し、隠れた区間を件数に置き換える。1件も一致しなければ空。 */
export function lineageRows(
  steps: readonly LineageStep[],
  matches: (step: LineageStep) => boolean,
): (LineageStep | LineageGap)[] {
  const rows: (LineageStep | LineageGap)[] = [];
  let hidden = 0;
  let found = false;
  for (const step of steps) {
    if (!matches(step)) {
      hidden += 1;
      continue;
    }
    if (hidden > 0) rows.push({ hidden, place: found ? 'between' : 'before' });
    rows.push(step);
    hidden = 0;
    found = true;
  }
  if (found && hidden > 0) rows.push({ hidden, place: 'after' });
  return rows;
}

const normalize = (text: string): string => text.normalize('NFKC').toLowerCase();

/** 空白で区切った語を、すべて含むか。大文字と小文字、全角と半角は区別しない。 */
export function matchesLineageQuery(
  query: string,
  texts: readonly (string | undefined)[],
): boolean {
  const target = normalize(texts.filter((text) => text !== undefined).join('\n'));
  return normalize(query)
    .split(/\s+/u)
    .every((word) => target.includes(word));
}

/**
 * 引き継ぎ用プロンプトの冒頭。コードブロックの最初の見出し「# 継続」に続けて目印がある文だけを見る。
 * 応答の途中に目印を引用した文は当てはまらない。
 */
const HANDOFF_PROMPT_HEAD = /^`{3,}markdown\s+# 継続 [^`]{0,200}?\sschema: handoff\/v1(?:\s|$)/u;

export function startsWithHandoffPrompt(text: string): boolean {
  return HANDOFF_PROMPT_HEAD.test(text);
}
