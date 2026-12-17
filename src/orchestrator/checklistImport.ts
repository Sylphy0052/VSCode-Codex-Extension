import MarkdownIt from 'markdown-it';
import { stripControlChars } from './sanitize';
import {
  MAX_PLAN_CRITERIA as MAX_CRITERIA,
  MAX_PLAN_CRITERION_LENGTH as MAX_CRITERION,
  MAX_PLAN_SUMMARY_LENGTH as MAX_SUMMARY,
  MAX_PLAN_TITLE_LENGTH as MAX_TITLE,
  type PlanTaskInput,
} from './taskRunPlan';

/**
 * Markdownのチェックリストを計画へ取り込む（Issue #2423）。
 *
 * 構文木（markdown-it）からチェック項目を取り出すので、コードブロック内の`- [ ]`は項目にならない。
 * 項目には`C<n>`のIDを振り、前回の取込の対応表から引き継ぐ。番号は再利用しない。
 * 最上位の未完了項目を1タスクにし、子孫はF097（#2406）の共有要件`[REQ:<ID>]`付きの受入基準にする。
 * 文書中のコマンドは文字列として扱うだけで、ここでは何も実行しない。題名は制御文字・不可視文字を除く
 * （承認の画面で見える文と、工程のCLIが読む文を食い違わせないため）。
 * 親の題名を変えると子は新しいIDになる（照合キーが親のIDを含むため）。同名の別項目を親で見分けるための割り切り。
 */

const markdown = new MarkdownIt('commonmark');

const CHECKBOX = /^\[([ xX])\][ \t]+(\S[\s\S]*)$/u;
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
  | { kind: 'reopened'; id: string; title: string }
  /** 前回から残った項目の並び順が変わった。 */
  | { kind: 'reordered'; id: string; title: string };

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
  /** 最上位も子孫もすべて完了済みのため計画に入れなかった最上位の項目。 */
  skippedCompleted: { id: string; title: string }[];
  /** 計画の上限を超えたなど、取り込めない理由。空でなければ`tasks`は空。 */
  errors: string[];
  /** 今回の対応表。taskIdは前回の値を引き継ぐ（提案後に呼び出し側が更新する）。 */
  mapping: ChecklistMapping;
  /** 各項目の`index`→ID。曖昧で決まらない項目は`?<index>`。 */
  ids: string[];
}

/** 制御文字・不可視文字を除き、空白をつめる。 */
function cleanText(text: string): string {
  return stripControlChars(text).replace(/\s+/gu, ' ').trim();
}

/** 題名の中の`[REQ:`を全角括弧へ置き、共有要件のタグと見分けられるようにする。 */
function neutralizeReqTag(title: string): string {
  return title.replace(/\[(?=REQ:)/gu, '［');
}

/** 前回の項目と同名かを比べるための正規化（全角半角をそろえ、空白をつめる）。 */
function matchKey(title: string): string {
  return cleanText(title.normalize('NFKC'));
}

/** 箇条書きの項目の最初の段落の前に来てもよいトークン。これ以外が先に来た項目はチェック項目にしない。 */
const BEFORE_FIRST_INLINE = new Set(['paragraph_open', 'inline']);

/** 文書を見出しごとの区画に分け、チェック項目を出現順に集める。項目の無い区画は返さない。 */
export function parseChecklistSections(text: string): ChecklistSection[] {
  const tokens = markdown.parse(text, {});
  const sections: ChecklistSection[] = [];
  const seen = new Map<string, number>();
  const usedIds = new Set<string>();
  const headings: { level: number; title: string }[] = [];
  let current: ChecklistSection | undefined;
  const openSection = (): ChecklistSection => {
    if (current !== undefined) return current;
    const base = headings.map((h) => h.title).join(' > ');
    // 「A」が2回ある時の2つ目と見出し「A #2」が同じIDにならないよう、使用済みのIDを避けて番号を進める
    let n = seen.get(base) ?? 0;
    let sectionId: string;
    do {
      n++;
      sectionId = n === 1 ? base : `${base} #${String(n)}`;
    } while (usedIds.has(sectionId));
    seen.set(base, n);
    usedIds.add(sectionId);
    current = {
      sectionId,
      label: sectionId === '' ? '（見出しの前）' : sectionId,
      items: [],
    };
    sections.push(current);
    return current;
  };
  /** 開いている箇条書きの項目。チェック項目なら区画内の`index`を持つ。 */
  const stack: { index: number | undefined; awaiting: boolean }[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token.type === 'list_item_open') {
      stack.push({ index: undefined, awaiting: true });
      continue;
    }
    if (token.type === 'list_item_close') {
      stack.pop();
      continue;
    }
    const top = stack[stack.length - 1];
    // コードブロックや入れ子の箇条書きが先に来た項目は、後の段落をチェック項目と見なさない
    if (top !== undefined && !BEFORE_FIRST_INLINE.has(token.type)) top.awaiting = false;
    if (token.type === 'heading_open') {
      const level = Number(token.tag.slice(1));
      const title = cleanText(tokens[i + 1]?.content ?? '');
      while (headings.length > 0 && headings[headings.length - 1]!.level >= level) headings.pop();
      headings.push({ level, title });
      current = undefined;
      continue;
    }
    if (token.type !== 'inline' || top === undefined || !top.awaiting) continue;
    top.awaiting = false;
    const match = CHECKBOX.exec(token.content);
    const title = match === null ? '' : cleanText(match[2]!);
    if (match === null || title === '') continue;
    const section = openSection();
    const ancestors = stack.slice(0, -1).filter((s) => s.index !== undefined);
    const index = section.items.length;
    section.items.push({
      index,
      title,
      checked: match[1] !== ' ',
      depth: ancestors.length + 1,
      parent: ancestors[ancestors.length - 1]?.index,
      line: (token.map?.[0] ?? 0) + 1,
    });
    top.index = index;
  }
  return sections;
}

/** 項目へIDを振り、変更点・曖昧な項目・計画案を作る。曖昧な項目が残る間は計画を作らない。 */
export function importChecklist(input: ChecklistImportInput): ChecklistImportResult {
  const assignment = assignIds(input);
  const { ids, unmapped } = assignment;
  const { items, changes } = diffItems(input, ids);
  const mapping: ChecklistMapping = {
    documentUri: input.documentUri,
    sectionId: input.section.sectionId,
    documentVersion: input.documentVersion,
    ...(input.previous?.runId === undefined ? {} : { runId: input.previous.runId }),
    nextSeq: assignment.nextSeq,
    items,
  };
  const base = { changes, unmapped, mapping, ids };
  if (unmapped.length > 0) return { ...base, tasks: [], skippedCompleted: [], errors: [] };
  const built = buildTasks(input, ids, items);
  return {
    ...base,
    ...built,
    tasks: built.errors.length > 0 ? [] : built.tasks,
  };
}

/** 前回の対応表から項目のIDを引き継ぎ、無ければ新しく振る。決められない項目は`unmapped`へ出す。 */
function assignIds(input: ChecklistImportInput): {
  ids: string[];
  unmapped: UnmappedChecklistItem[];
  nextSeq: number;
} {
  const { section } = input;
  const prevItems = input.previous?.items ?? [];
  let nextSeq = Math.max(input.previous?.nextSeq ?? 1, 1);
  const newId = (): string => `C${String(nextSeq++)}`;
  const keyOf = (parentId: string | undefined, title: string): string =>
    `${parentId ?? ''}\u0000${matchKey(title)}`;
  const taken = new Set<string>();
  const ids: string[] = [];
  const unmapped: UnmappedChecklistItem[] = [];
  for (const item of section.items) {
    const key = keyOf(item.parent === undefined ? undefined : ids[item.parent], item.title);
    const same = prevItems.filter((p) => keyOf(p.parentId, p.title) === key);
    const free = same.filter((p) => !taken.has(p.id));
    const choice = input.choices?.get(item.index);
    let id: string | undefined;
    if (choice === 'new') id = newId();
    else if (choice !== undefined && free.some((p) => p.id === choice)) id = choice;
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
          candidates: free.map((p) => ({
            id: p.id,
            title: p.title,
            checked: p.checked,
          })),
        });
        // 子を前回の項目へ誤って結び付けないよう、どれにも当たらない仮のIDにする
        ids.push(`?${String(item.index)}`);
        continue;
      }
    }
    taken.add(id);
    ids.push(id);
  }
  return { ids, unmapped, nextSeq };
}

/** 今回の対応表の項目と、前回からの変更を求める。 */
function diffItems(
  input: ChecklistImportInput,
  ids: readonly string[],
): { items: MappedChecklistItem[]; changes: ChecklistChange[] } {
  const prevItems = input.previous?.items ?? [];
  const prevById = new Map(prevItems.map((p) => [p.id, p]));
  const changes: ChecklistChange[] = [];
  const items: MappedChecklistItem[] = [];
  input.section.items.forEach((item, i) => {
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
  const kept = new Set(items.map((m) => m.id));
  for (const p of prevItems) {
    if (!kept.has(p.id)) changes.push({ kind: 'removed', id: p.id, title: p.title });
  }
  // 前回から残った項目の並びが変わったら、最初にずれた項目を1件示す
  const prevOrder = prevItems.filter((p) => kept.has(p.id)).map((p) => p.id);
  const nowOrder = items.filter((m) => prevById.has(m.id));
  const moved = nowOrder.find((m, k) => prevOrder[k] !== m.id);
  if (moved !== undefined) changes.push({ kind: 'reordered', id: moved.id, title: moved.title });
  return { items, changes };
}

/**
 * 最上位の項目ごとに1タスクを作る。最上位も子孫もすべて完了済みなら計画に入れない（完了済みの親の下に
 * 未完了の子があれば入れる）。子孫は`[REQ:<ID>]`付きの受入基準にする。
 */
function buildTasks(
  input: ChecklistImportInput,
  ids: readonly string[],
  items: readonly MappedChecklistItem[],
): Pick<ChecklistImportResult, 'tasks' | 'skippedCompleted' | 'errors'> {
  const all = input.section.items;
  const taskIdOf = new Map(items.map((m) => [m.id, m.taskId]));
  const errors: string[] = [];
  const tasks: PlanTaskInput[] = [];
  const skippedCompleted: { id: string; title: string }[] = [];
  for (const item of all) {
    if (item.parent !== undefined) continue;
    const id = ids[item.index]!;
    const descendants = all.filter((d) => isDescendant(all, d, item.index));
    if (item.checked && descendants.every((d) => d.checked)) {
      skippedCompleted.push({ id, title: item.title });
      continue;
    }
    const criteria =
      descendants.length === 0
        ? [`[REQ:${id}] ${neutralizeReqTag(item.title)}`]
        : descendants.map((d) => {
            const parentNote =
              d.parent !== undefined && d.parent !== item.index ? `（${ids[d.parent]!}の下）` : '';
            return `[REQ:${ids[d.index]!}] ${d.checked ? '（完了）' : ''}${neutralizeReqTag(d.title)}${parentNote}`;
          });
    errors.push(...limitErrors(id, item, criteria));
    const taskId = taskIdOf.get(id);
    const summary = [
      'Markdownのチェックリストから取り込んだ計画。',
      `元文書: ${cleanText(input.sourceLabel)}`,
      `見出し: ${input.section.label}`,
      `項目: ${id}（${String(item.line)}行目${item.checked ? '、親の項目は完了済み' : ''}）`,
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
  }
  if (tasks.length === 0 && errors.length === 0) {
    errors.push(
      '未完了のチェック項目が無いため、取り込む計画がありません。取り込んだrunに残るタスクはKanbanで外してください',
    );
  }
  return { tasks, skippedCompleted, errors };
}

function limitErrors(id: string, item: ChecklistItem, criteria: readonly string[]): string[] {
  const at = `${id}（${String(item.line)}行目）`;
  const errors: string[] = [];
  if ([...item.title].length > MAX_TITLE) {
    errors.push(`${at}の題名が${String(MAX_TITLE)}字を超えている`);
  }
  if (criteria.length > MAX_CRITERIA) {
    errors.push(
      `${at}の子項目が${String(criteria.length)}件で、上限${String(MAX_CRITERIA)}件を超えている`,
    );
  }
  if (criteria.some((c) => [...c].length > MAX_CRITERION)) {
    errors.push(`${at}の配下に${String(MAX_CRITERION)}字を超える項目がある`);
  }
  return errors;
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
    if (ITEM_ID.test(task.id) && assignedId !== undefined) taskIdOf.set(task.id, assignedId);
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

/** 取込先のrunを忘れた対応表（runが無くなった・終わったとき）。項目のIDと番号は引き継ぐ。 */
export function forgetRun(mapping: ChecklistMapping): ChecklistMapping {
  return {
    documentUri: mapping.documentUri,
    sectionId: mapping.sectionId,
    documentVersion: mapping.documentVersion,
    nextSeq: mapping.nextSeq,
    items: mapping.items.map(withoutTaskId),
  };
}

/** 項目からtaskIdを外した写し。 */
function withoutTaskId(item: MappedChecklistItem): MappedChecklistItem {
  return {
    id: item.id,
    parentId: item.parentId,
    title: item.title,
    checked: item.checked,
  };
}
