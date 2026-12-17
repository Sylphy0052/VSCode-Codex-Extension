import { createHash } from 'node:crypto';
import * as vscode from 'vscode';
import {
  importChecklist,
  parseChecklistSections,
  recordAssignedTasks,
  type ChecklistImportResult,
  type ChecklistMapping,
  type ChecklistSection,
  type UnmappedChecklistItem,
  withoutTaskId,
} from '../orchestrator/checklistImport';
import type {
  ProposePlanOptions,
  ProposePlanResult,
  StartTaskRunOutcome,
} from '../orchestrator/taskRunController';
import { listTasks, type TaskRun, type TaskRunEngine } from '../orchestrator/taskRunState';
import type { RunSettings } from './taskRunRoadmapStart';

/** 対応表の保存先（workspaceState）。値は`文書URI#区画ID`→`ChecklistMapping`。 */
const STATE_KEY = 'agent.checklistImport.v1';
/** プレビューに並べる行の上限（モーダルの本文が長くなりすぎないように）。 */
const PREVIEW_LINES = 40;

export interface ChecklistImportDeps {
  state: vscode.Memento;
  find(runId: string): TaskRun | undefined;
  startRun(input: {
    workspaceRoot: string;
    engine: TaskRunEngine;
    maxParallel: number;
    title: string;
    parallel: true;
  }): Promise<StartTaskRunOutcome>;
  proposePlan(runId: string, raw: unknown, options: ProposePlanOptions): Promise<ProposePlanResult>;
  askSettings(defaultTitle: string): Promise<RunSettings | undefined>;
  /** Kanbanだけを出す。取込ではOrchestratorを開かない（承認前にCLIへ何も送らないため）。 */
  showKanban(runId: string): void;
  pickFolder(): Promise<string | undefined>;
}

/**
 * Markdownのチェックリストを選び、プレビューを確かめて承認待ちの計画として取り込む（Issue #2423）。
 * 計画はReflexで自動承認せず、Kanbanでの人の承認まで工程を始めない。
 */
export async function importChecklistCommand(
  deps: ChecklistImportDeps,
  target?: vscode.Uri,
): Promise<void> {
  const document = await pickDocument(target);
  if (document === undefined) return;
  const text = document.getText();
  const sections = parseChecklistSections(text);
  if (sections.length === 0) {
    void vscode.window.showInformationMessage(
      'この文書にはチェック項目（- [ ] / - [x]）がありません',
    );
    return;
  }
  const section = await pickSection(sections);
  if (section === undefined) return;

  const documentUri = document.uri.toString();
  const key = `${documentUri}#${section.sectionId}`;
  const store = deps.state.get<Record<string, ChecklistMapping>>(STATE_KEY) ?? {};
  const previous = store[key];
  const priorRun = previous?.runId === undefined ? undefined : deps.find(previous.runId);
  const reusableRun = priorRun?.finishedAt === undefined ? priorRun : undefined;
  const existingTaskIds = new Set(
    reusableRun === undefined ? [] : listTasks(reusableRun).map((t) => t.taskId),
  );
  const documentVersion = createHash('sha256').update(text).digest('hex').slice(0, 12);
  const sourceLabel = vscode.workspace.asRelativePath(document.uri, false);
  const choices = new Map<number, string>();
  let result: ChecklistImportResult;
  for (;;) {
    result = importChecklist({
      documentUri,
      documentVersion,
      section,
      sourceLabel,
      // 取込先のrunが無くなっていれば、対応表のtaskIdは使わない（IDだけ引き継ぐ）
      previous:
        previous === undefined || reusableRun !== undefined ? previous : forgetRun(previous),
      choices,
      existingTaskIds,
    });
    const first = result.unmapped[0];
    if (first === undefined) break;
    const choice = await askAmbiguous(first);
    if (choice === undefined) return;
    choices.set(first.index, choice);
  }
  if (result.errors.length > 0) {
    void vscode.window.showErrorMessage(`取り込めません: ${result.errors.join(' / ')}`);
    return;
  }
  if (reusableRun !== undefined && result.changes.length === 0) {
    void vscode.window.showInformationMessage(
      '前回の取込から変わった項目はありません。取り込んだrunのKanbanを開きます',
    );
    deps.showKanban(reusableRun.runId);
    return;
  }
  const confirmed = await vscode.window.showInformationMessage(
    reusableRun === undefined
      ? 'チェックリストを新しいrunの計画として取り込みます'
      : '変わった分を、前回取り込んだrunの計画へ反映します',
    { modal: true, detail: formatPreview(section, result) },
    '取り込む',
  );
  if (confirmed !== '取り込む') return;

  let runId: string;
  if (reusableRun !== undefined) {
    runId = reusableRun.runId;
  } else {
    const folder =
      vscode.workspace.getWorkspaceFolder(document.uri)?.uri.fsPath ?? (await deps.pickFolder());
    if (folder === undefined) return;
    const settings = await deps.askSettings(
      `チェックリスト: ${sourceLabel} ${section.label}`.slice(0, 80),
    );
    if (settings === undefined) return;
    const started = await deps.startRun({
      workspaceRoot: folder,
      engine: settings.engine,
      maxParallel: settings.maxParallel,
      title: settings.title,
      parallel: true,
    });
    if (!started.ok) {
      void vscode.window.showErrorMessage(`runを作れません: ${started.message}`);
      return;
    }
    runId = started.runId;
  }
  const proposed = await deps.proposePlan(runId, { tasks: result.tasks }, { manualApproval: true });
  if (!proposed.ok) {
    void vscode.window.showErrorMessage(`計画を受け付けられません: ${proposed.message}`);
    deps.showKanban(runId);
    return;
  }
  const mapping = recordAssignedTasks(
    result.mapping,
    result.tasks,
    proposed.assigned ?? new Map(),
    runId,
  );
  await deps.state.update(STATE_KEY, { ...store, [key]: mapping });
  deps.showKanban(runId);
  void vscode.window.showInformationMessage(
    `チェックリストから${String(result.tasks.length)}タスクの計画を取り込みました。Kanbanで承認するまで工程は始まりません`,
  );
}

function forgetRun(mapping: ChecklistMapping): ChecklistMapping {
  return {
    documentUri: mapping.documentUri,
    sectionId: mapping.sectionId,
    documentVersion: mapping.documentVersion,
    nextSeq: mapping.nextSeq,
    items: mapping.items.map(withoutTaskId),
  };
}

async function pickDocument(
  target: vscode.Uri | undefined,
): Promise<vscode.TextDocument | undefined> {
  if (target !== undefined) return vscode.workspace.openTextDocument(target);
  const active = vscode.window.activeTextEditor?.document;
  if (active?.languageId === 'markdown') return active;
  const picked = await vscode.window.showOpenDialog({
    canSelectMany: false,
    filters: { Markdown: ['md', 'markdown'] },
    title: '計画へ取り込むMarkdownを選ぶ',
  });
  const uri = picked?.[0];
  return uri === undefined ? undefined : vscode.workspace.openTextDocument(uri);
}

async function pickSection(
  sections: readonly ChecklistSection[],
): Promise<ChecklistSection | undefined> {
  if (sections.length === 1) return sections[0];
  const picked = await vscode.window.showQuickPick(
    sections.map((s) => ({
      label: s.label,
      description: `${String(s.items.length)}項目`,
      section: s,
    })),
    { title: '取り込むチェックリストの見出しを選ぶ' },
  );
  return picked?.section;
}

async function askAmbiguous(item: UnmappedChecklistItem): Promise<string | undefined> {
  const picked = await vscode.window.showQuickPick(
    [
      ...item.candidates.map((c) => ({
        label: `${c.id}: ${c.title}`,
        description: c.checked ? '前回は完了' : '前回は未完了',
        value: c.id,
      })),
      { label: '新しい項目として扱う', description: '', value: 'new' },
    ],
    {
      title: `${String(item.line)}行目「${item.title}」は前回の同名の項目のどれに当たりますか`,
      ignoreFocusOut: true,
    },
  );
  return picked?.value;
}

const CHANGE_LABEL = {
  added: '追加',
  removed: '削除',
  completed: '完了',
  reopened: '未完了へ戻した',
} as const;

function formatPreview(section: ChecklistSection, result: ChecklistImportResult): string {
  const lines = [`見出し: ${section.label}`, ''];
  lines.push(`計画（${String(result.tasks.length)}タスク）:`);
  for (const task of result.tasks) {
    lines.push(`- ${task.title}`);
    for (const c of task.acceptanceCriteria) lines.push(`    ${c}`);
  }
  if (result.skippedCompleted.length > 0) {
    lines.push('', '完了済みのため入れない項目:');
    for (const s of result.skippedCompleted) lines.push(`- ${s.id} ${s.title}`);
  }
  if (result.changes.length > 0) {
    lines.push('', '前回からの変更:');
    for (const c of result.changes) lines.push(`- ${CHANGE_LABEL[c.kind]} ${c.id} ${c.title}`);
  }
  if (lines.length <= PREVIEW_LINES) return lines.join('\n');
  return [...lines.slice(0, PREVIEW_LINES), `…ほか${String(lines.length - PREVIEW_LINES)}行`].join(
    '\n',
  );
}
