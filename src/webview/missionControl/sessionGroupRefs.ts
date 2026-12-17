/**
 * 会話のグループ（Issue #2398）の参照の扱い。画面の部品（`sessionGroups.tsx`）から切り出した
 * 純粋関数で、vscodeにもpreactにも依らない。
 */
import type { McHistoryItem, McSessionGroup } from './protocol';

/** 履歴の1件の参照。ピン留めのキーと同じ形。 */
export function historyRef(item: Pick<McHistoryItem, 'provider' | 'threadId'>): string {
  return `${item.provider}:${item.threadId}`;
}

export interface GroupMember {
  ref: string;
  /** 今の履歴の一覧にある会話。無ければ利用不可。 */
  item?: McHistoryItem | undefined;
}

/** グループの参照を履歴の一覧と突き合わせる（`members`は保存順、`missing`は一覧に無い参照）。 */
export function joinGroup(
  group: Pick<McSessionGroup, 'refs'>,
  items: readonly McHistoryItem[],
): { members: GroupMember[]; missing: string[] } {
  const byRef = new Map(items.map((item) => [historyRef(item), item]));
  const members = group.refs.map((ref) => ({ ref, item: byRef.get(ref) }));
  return {
    members,
    missing: members.filter((m) => m.item === undefined).map((m) => m.ref),
  };
}

/** `items`のうちグループに入っているものを、グループの順に並べる。 */
export function orderByGroup(
  group: Pick<McSessionGroup, 'refs'>,
  items: readonly McHistoryItem[],
): McHistoryItem[] {
  const byRef = new Map(items.map((item) => [historyRef(item), item]));
  return group.refs.flatMap((ref) => {
    const item = byRef.get(ref);
    return item === undefined ? [] : [item];
  });
}

/** `index`の参照を`delta`だけ動かした新しい配列。範囲外なら元のまま。 */
export function moveRef(refs: readonly string[], index: number, delta: number): string[] {
  const to = index + delta;
  if (index < 0 || index >= refs.length || to < 0 || to >= refs.length) return [...refs];
  const next = [...refs];
  const [ref] = next.splice(index, 1);
  if (ref !== undefined) next.splice(to, 0, ref);
  return next;
}
