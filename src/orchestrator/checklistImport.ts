import MarkdownIt from 'markdown-it';
import type { PlanTaskInput } from './taskRunPlan';

/**
 * Markdownのチェックリストを計画へ取り込む（Issue #2423）。
 *
 * 構文木（markdown-it）からチェック項目を取り出すので、コードブロック内の`- [ ]`は項目にならない。
 * 項目には`C<n>`のIDを振り、前回の取込の対応表から引き継ぐ。番号は再利用しない。
 * 最上位の未完了項目を1タスクにし、子孫はF097（#2406）の共有要件`[REQ:<ID>]`付きの受入基準にする。
 * 文書中のコマンドは文字列として扱うだけで、ここでは何も実行しない。
 */

const markdown = new MarkdownIt('commonmark');

const CHECKBOX = /^\[([ xX])\][ \t]+(\S[\s\S]*)$/u;
/** 計画の上限（`taskRunPlan.ts`の`MAX_*`と同じ値）。超えたら取り込まずに理由を返す。 */
const MAX_TITLE = 200;
const MAX_CRITERIA = 20;
const MAX_CRITERION = 500;
const MAX_SUMMARY = 2000;
const ITEM_ID = /^C[0-9]+$/u;

export interface ChecklistItem {
  /** 区画内の出現順（0始まり）。 */
  index: number;
  title: string;
  checked: boolean;
  /** 最上位が1。チェック項目でない箇条書きは数えない。 */
  depth: number;
  /** 最も近い祖先のチェック項目の`index`。 */
  parent: number | undefined;
  /** 文書の行番号（1始まり）。 */
  line: number;
}

export interface ChecklistSection {
  /** 見出しの並び（` > `区切り）。同じ並びが2つ目以降なら` #2`のように番号を付ける。見出しの前は空文字。 */
  sectionId: string;
  label: string;
  items: ChecklistItem[];
}

export interface MappedChecklistItem {
  id: string;
  parentId: string | undefined;
  title: string;
  checked: boolean;
  /** 最上位の項目だけ。取り込んだ先のrunで採番されたtaskId。 */
  taskId?: string;
}

/** 前回の取込の対応表。文書と区画ごとに1つ。 */
export interface ChecklistMapping {
  documentUri: string;
  sectionId: string;
  documentVersion: string;
  runId?: string;
  nextSeq: number;
  items: MappedChecklistItem[];
}

export type ChecklistChange =
  | { kind: 'added'; id: string; title: string }
  | { kind: 'removed'; id: string; title: string }
  | { kind: 'completed'; id: string; title: string }
  | { kind: 'reopened'; id: string; title: string };

/** 同名の候補が複数あり、どれに当たるか決められない項目。利用者に選んでもらう。 */
export interface UnmappedChecklistItem {
  index: number;
  title: string;
  line: number;
  candidates: readonly { id: string; title: string; checked: boolean }[];
}

export interface ChecklistImportInput {
  documentUri: string;
  documentVersion: string;
  section: ChecklistSection;
  /** 計画の概要に書く元文書の表示名（ワークスペース相対パス）。 */
  sourceLabel: string;
  previous?: ChecklistMapping | undefined;
  /** 曖昧な項目への利用者の選択。項目の`index`→前回のIDか`'new'`。 */
  choices?: ReadonlyMap<number, string>;
  /** 再提案先のrunに今あるtaskId。対応表のtaskIdはここにあるものだけ使う。 */
  existingTaskIds?: ReadonlySet<string>;
}

export interface ChecklistImportResult {
  tasks: PlanTaskInput[];
  changes: ChecklistChange[];
  unmapped: UnmappedChecklistItem[];
  /** 完了済みのため計画に入れなかった最上位の項目。 */
  skippedCompleted: { id: string; title: string }[];
  /** 計画の上限を超えたなど、取り込めない理由。空でなければ`tasks`は空。 */
  errors: string[];
  /** 今回の対応表。taskIdは前回の値を引き継ぐ（提案後に呼び出し側が更新する）。 */
  mapping: ChecklistMapping;
  /** 各項目の`index`→ID。 */
  ids: string[];
}

function collapse(text: string): string {
  return text.replace(/\s+/gu, ' ').trim();
}

function matchKey(title: string): string {
  return collapse(title.normalize('NFKC'));
}

/** 文書を見出しごとの区画に分け、チェック項目を出現順に集める。項目の無い区画は返さない。 */
export function parseChecklistSections(text: string): ChecklistSection[] {
  const tokens = markdown.parse(text, {});
  const sections: ChecklistSection[] = [];
  const seen = new Map<string, number>();
  const headings: { level: number; title: string }[] = [];
  let current: ChecklistSection | undefined;
  const openSection = (): ChecklistSection => {
    if (current !== undefined) return current;
    const base = headings.map((h) => h.title).join(' > ');
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    const sectionId = n === 1 ? base : `${base} #${String(n)}`;
    current = { sectionId, label: sectionId === '' ? '（見出しの前）' : sectionId, items: [] };
    sections.push(current);
    return current;
  };
  /** 開いている箇条書きの項目。チェック項目なら区画内の`index`を持つ。 */
  const stack: { index: number | undefined; awaiting: boolean }[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token.type === 'heading_open') {
      const level = Number(token.tag.slice(1));
      const title = collapse(tokens[i + 1]?.content ?? '');
      while (headings.length > 0 && headings[headings.length - 1]!.level >= level) headings.pop();
      headings.push({ level, title });
      current = undefined;
      continue;
    }
    if (token.type === 'list_item_open') {
      stack.push({ index: undefined, awaiting: true });
      continue;
    }
    if (token.type === 'list_item_close') {
      stack.pop();
      continue;
    }
    if (token.type !== 'inline') continue;
    const top = stack[stack.length - 1];
    if (top === undefined || !top.awaiting) continue;
    top.awaiting = false;
    const match = CHECKBOX.exec(token.content);
    if (match === null) continue;
    const section = openSection();
    const ancestors = stack.slice(0, -1).filter((s) => s.index !== undefined);
    const parent = ancestors[ancestors.length - 1]?.index;
    const index = section.items.length;
    section.items.push({
      index,
      title: collapse(match[2]!),
      checked: match[1] !== ' ',
      depth: ancestors.length + 1,
      parent,
      line: (token.map?.[0] ?? 0) + 1,
    });
    top.index = index;
  }
  return sections;
}

/** 項目へIDを振り、変更点・曖昧な項目・計画案を作る。曖昧な項目が残る間は計画を作らない。 */
export function importChecklist(input: ChecklistImportInput): ChecklistImportResult {
  const { section, previous } = input;
  const prevItems = previous?.items ?? [];
  let nextSeq = Math.max(previous?.nextSeq ?? 1, 1);
  const taken = new Set<string>();
  const ids: string[] = [];
  const unmapped: UnmappedChecklistItem[] = [];
  const prevKey = (item: MappedChecklistItem): string =>
    `${item.parentId ?? ''}\u0000${matchKey(item.title)}`;
  const newId = (): string => `C${String(nextSeq++)}`;

  for (const item of section.items) {
    const parentId = item.parent === undefined ? undefined : ids[item.parent];
    const key = `${parentId ?? ''}\u0000${matchKey(item.title)}`;
    const same = prevItems.filter((p) => prevKey(p) === key);
    const free = same.filter((p) => !taken.has(p.id));
    const choice = input.choices?.get(item.index);
    let id: string | undefined;
    if (choice !== undefined) {
      if (choice === 'new') id = newId();
      else if (free.some((p) => p.id === choice)) id = choice;
    }
    if (id === undefined) {
      const siblings = section.items.filter(
        (s) => s.parent === item.parent && matchKey(s.title) === matchKey(item.title),
      ).length;
      if (free.length === 0) {
        id = newId();
      } else if (same.length === siblings) {
        // 前回と同名の項目の数が同じなら、出現順で対応させる
        id = free[0]!.id;
      } else {
        unmapped.push({
          index: item.index,
          title: item.title,
          line: item.line,
          candidates: free.map((p) => ({ id: p.id, title: p.title, checked: p.checked })),
        });
        // 子を前回の項目へ誤って結び付けないよう、どれにも当たらない仮のIDにする
        ids.push(`?${String(item.index)}`);
        continue;
      }
    }
    taken.add(id);
    ids.push(id);
  }

  const changes: ChecklistChange[] = [];
  const prevById = new Map(prevItems.map((p) => [p.id, p]));
  const items: MappedChecklistItem[] = [];
  section.items.forEach((item, i) => {
    const id = ids[i]!;
    if (!ITEM_ID.test(id)) return;
    const before = prevById.get(id);
    const parentId = item.parent === undefined ? undefined : ids[item.parent];
    if (before === undefined) changes.push({ kind: 'added', id, title: item.title });
    else if (!before.checked && item.checked)
      changes.push({ kind: 'completed', id, title: item.title });
    else if (before.checked && !item.checked)
      changes.push({ kind: 'reopened', id, title: item.title });
    items.push({
      id,
      parentId: parentId !== undefined && ITEM_ID.test(parentId) ? parentId : undefined,
      title: item.title,
      checked: item.checked,
      ...(before?.taskId === undefined ? {} : { taskId: before.taskId }),
    });
  });
  for (const p of prevItems) {
    if (!taken.has(p.id)) changes.push({ kind: 'removed', id: p.id, title: p.title });
  }

  const mapping: ChecklistMapping = {
    documentUri: input.documentUri,
    sectionId: section.sectionId,
    documentVersion: input.documentVersion,
    ...(previous?.runId === undefined ? {} : { runId: previous.runId }),
    nextSeq,
    items,
  };
  const empty = { tasks: [], changes, unmapped, skippedCompleted: [], mapping, ids };
  if (unmapped.length > 0) return { ...empty, errors: [] };

  const errors: string[] = [];
  const tasks: PlanTaskInput[] = [];
  const skippedCompleted: { id: string; title: string }[] = [];
  const byId = new Map(items.map((m) => [m.id, m]));
  section.items.forEach((item, i) => {
    if (item.parent !== undefined) return;
    const id = ids[i]!;
    if (item.checked) {
      skippedCompleted.push({ id, title: item.title });
      return;
    }
    const descendants = section.items.filter((d) => isDescendant(section.items, d, item.index));
    const criteria =
      descendants.length === 0
        ? [`[REQ:${id}] ${item.title}`]
        : descendants.map((d) => {
            const did = ids[d.index]!;
            const parentNote =
              d.parent !== undefined && d.parent !== item.index ? `（${ids[d.parent]!}の下）` : '';
            return `[REQ:${did}] ${d.checked ? '（完了）' : ''}${d.title}${parentNote}`;
          });
    if ([...item.title].length > MAX_TITLE) {
      errors.push(`${id}（${String(item.line)}行目）の題名が${String(MAX_TITLE)}字を超えている`);
    }
    if (criteria.length > MAX_CRITERIA) {
      errors.push(
        `${id}（${String(item.line)}行目）の子項目が${String(criteria.length)}件で、上限${String(MAX_CRITERIA)}件を超えている`,
      );
    }
    const long = criteria.find((c) => [...c].length > MAX_CRITERION);
    if (long !== undefined) {
      errors.push(
        `${id}の配下に${String(MAX_CRITERION)}字を超える項目がある: ${long.slice(0, 40)}…`,
      );
    }
    const taskId = byId.get(id)?.taskId;
    const summary = [
      'Markdownのチェックリストから取り込んだ計画。',
      `元文書: ${input.sourceLabel}`,
      `見出し: ${section.label}`,
      `項目: ${id}（${String(item.line)}行目）`,
      `文書の版: ${input.documentVersion}`,
    ]
      .join('\n')
      .slice(0, MAX_SUMMARY);
    tasks.push({
      id: taskId !== undefined && input.existingTaskIds?.has(taskId) === true ? taskId : id,
      title: item.title,
      summary,
      acceptanceCriteria: criteria,
      dependsOn: [],
      existingIssueNumber: undefined,
    });
  });
  if (tasks.length === 0 && errors.length === 0) {
    errors.push('未完了の最上位のチェック項目が無い');
  }
  if (errors.length > 0) return { ...empty, skippedCompleted, errors };
  return { tasks, changes, unmapped, skippedCompleted, errors, mapping, ids };
}

function isDescendant(
  items: readonly ChecklistItem[],
  item: ChecklistItem,
  ancestor: number,
): boolean {
  let parent = item.parent;
  while (parent !== undefined) {
    if (parent === ancestor) return true;
    parent = items[parent]?.parent;
  }
  return false;
}

/** 提案後、採番されたtaskIdを最上位の項目へ書き込み、取込先のrunを記録する。 */
export function recordAssignedTasks(
  mapping: ChecklistMapping,
  tasks: readonly PlanTaskInput[],
  assigned: ReadonlyMap<string, string>,
  runId: string,
): ChecklistMapping {
  const taskIdOf = new Map<string, string>();
  for (const task of tasks) {
    const assignedId = assigned.get(task.id);
    const itemId = ITEM_ID.test(task.id) ? task.id : undefined;
    if (itemId !== undefined && assignedId !== undefined) taskIdOf.set(itemId, assignedId);
  }
  // 同じrunへ再提案して既存のtaskIdをそのまま使ったものは、対応表の値を残す
  const sameRun = mapping.runId === runId;
  return {
    ...mapping,
    runId,
    items: mapping.items.map((item) => {
      const next = taskIdOf.get(item.id) ?? (sameRun ? item.taskId : undefined);
      const rest = withoutTaskId(item);
      return next === undefined ? rest : { ...rest, taskId: next };
    }),
  };
}

/** 項目からtaskIdを外した写し。 */
export function withoutTaskId(item: MappedChecklistItem): MappedChecklistItem {
  return {
    id: item.id,
    parentId: item.parentId,
    title: item.title,
    checked: item.checked,
  };
}
