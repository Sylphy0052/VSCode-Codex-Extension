import { createHash } from 'node:crypto';
import * as vscode from 'vscode';
import {
  forgetRun,
  importChecklist,
  parseChecklistSections,
  recordAssignedTasks,
  type ChecklistImportResult,
  type ChecklistMapping,
  type ChecklistSection,
  type UnmappedChecklistItem,
} from '../orchestrator/checklistImport';
import type {
  ProposePlanOptions,
  ProposePlanResult,
  StartTaskRunOutcome,
} from '../orchestrator/taskRunController';
import { parsePlanArgs } from '../orchestrator/taskRunPlan';
import { stripControlChars } from '../orchestrator/sanitize';
import {
  hasStarted,
  listTasks,
  type TaskRun,
  type TaskRunEngine,
} from '../orchestrator/taskRunState';
import type { RunSettings } from './taskRunRoadmapStart';

/** 対応表の保存先（workspaceState）。値は`文書URI#区画ID`→`ChecklistMapping`。 */
const STATE_KEY = 'agent.checklistImport.v1';
/** プレビューに並べる行の上限（モーダルの本文が長くなりすぎないように）。 */
const PREVIEW_LINES = 40;
/** 取込に使う文書のスキーム。他の拡張から仮想文書を渡されても読まない。 */
const DOCUMENT_SCHEMES = new Set(['file', 'vscode-remote', 'untitled']);

export interface ChecklistImportDeps {
  state: Pick<vscode.Memento, 'get' | 'update'>;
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

/** 取込の対象の文書。 */
export interface ChecklistDocument {
  uri: string;
  text: string;
  /** ワークスペース相対パス。 */
  sourceLabel: string;
  /** 文書を含むワークスペースフォルダ。無ければ新しいrunを作るときに尋ねる。 */
  folder: string | undefined;
}

/** 利用者への問いかけ。テストでは差し替える。 */
export interface ChecklistImportUi {
  pickSection(sections: readonly ChecklistSection[]): Promise<ChecklistSection | undefined>;
  askAmbiguous(item: UnmappedChecklistItem): Promise<string | undefined>;
  /** プレビューを示し、取り込むならtrue。 */
  confirm(message: string, detail: string): Promise<boolean>;
  info(message: string): void;
  error(message: string): void;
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
  await runChecklistImport(
    deps,
    {
      uri: document.uri.toString(),
      text: document.getText(),
      // ファイル名は改行を含められるため、計画の説明やrun名へ出す前に1行へつめる
      sourceLabel: stripControlChars(vscode.workspace.asRelativePath(document.uri, false))
        .replace(/\s+/gu, ' ')
        .trim(),
      folder: vscode.workspace.getWorkspaceFolder(document.uri)?.uri.fsPath,
    },
    vscodeUi,
  );
}

/** 取込の本体。文書の読み込みと画面の部品から切り離してある。 */
export async function runChecklistImport(
  deps: ChecklistImportDeps,
  doc: ChecklistDocument,
  ui: ChecklistImportUi,
): Promise<void> {
  const sections = parseChecklistSections(doc.text);
  if (sections.length === 0) {
    ui.info('この文書にはチェック項目（- [ ] / - [x]）がありません');
    return;
  }
  const section = sections.length === 1 ? sections[0] : await ui.pickSection(sections);
  if (section === undefined) return;

  const key = `${doc.uri}#${section.sectionId}`;
  const store = deps.state.get<Record<string, ChecklistMapping>>(STATE_KEY) ?? {};
  const stored = store[key];
  const priorRun = stored?.runId === undefined ? undefined : deps.find(stored.runId);
  const reusableRun = priorRun?.finishedAt === undefined ? priorRun : undefined;
  // 取込先のrunが無くなった・終わったなら、taskIdは使わずIDだけ引き継ぐ
  const previous = stored === undefined || reusableRun !== undefined ? stored : forgetRun(stored);
  const result = await resolveImport(
    {
      documentUri: doc.uri,
      documentVersion: createHash('sha256').update(doc.text).digest('hex').slice(0, 12),
      section,
      sourceLabel: doc.sourceLabel,
      previous,
      existingTaskIds: new Set(
        reusableRun === undefined ? [] : listTasks(reusableRun).map((t) => t.taskId),
      ),
    },
    ui,
  );
  if (result === undefined) return;
  if (result.errors.length > 0) {
    ui.error(`取り込めません: ${result.errors.join(' / ')}`);
    return;
  }
  // 計画の形は提案の前に確かめる（新しいrunを作ってから断られ、空のrunを残さないため）
  const checked = parsePlanArgs({ tasks: result.tasks });
  if (!checked.ok) {
    ui.error(`取り込めません: ${checked.message}`);
    return;
  }
  // 前回の提案が断られていれば、変更が無くてもrunにタスクが無いので提案し直す
  const registered = new Set(
    reusableRun === undefined ? [] : listTasks(reusableRun).map((t) => t.taskId),
  );
  if (
    reusableRun !== undefined &&
    result.changes.length === 0 &&
    result.tasks.every((t) => registered.has(t.id))
  ) {
    ui.info('前回の取込から変わった項目はありません。取り込んだrunのKanbanを開きます');
    deps.showKanban(reusableRun.runId);
    return;
  }
  if (!(await ui.confirm(confirmMessage(reusableRun), formatPreview(section, result)))) return;

  const runId = reusableRun?.runId ?? (await startNewRun(deps, doc, section, ui));
  if (runId === undefined) return;
  const proposed = await deps.proposePlan(runId, { tasks: result.tasks }, { manualApproval: true });
  const mapping = proposed.ok
    ? recordAssignedTasks(result.mapping, result.tasks, proposed.assigned ?? new Map(), runId)
    : // 断られても取込先のrunは覚えておき、次の取込で同じrunを使う（空のrunを増やさない）。
      // 登録済みのタスクのtaskIdは残す（消すと次の取込で同じ項目を別タスクとして二重に登録する）
      { ...result.mapping, runId };
  const saved = await saveMapping(deps, key, mapping);
  deps.showKanban(runId);
  if (!proposed.ok) {
    ui.error(
      `計画を受け付けられません: ${proposed.message}` +
        (reusableRun === undefined
          ? ''
          : '。着手済みのタスクは外せず内容も変えられません。文書を直すか、Kanbanでこのrunを終えてから取り込み直してください'),
    );
    return;
  }
  ui.info(
    `チェックリストから${String(result.tasks.length)}タスクの計画を取り込みました。Kanbanで承認するまで工程は始まりません` +
      (saved ? '' : '。ただし対応表を保存できなかったため、次の取込では新しい項目として扱われます'),
  );
}

async function startNewRun(
  deps: ChecklistImportDeps,
  doc: ChecklistDocument,
  section: ChecklistSection,
  ui: ChecklistImportUi,
): Promise<string | undefined> {
  const folder = doc.folder ?? (await deps.pickFolder());
  if (folder === undefined) return undefined;
  const settings = await deps.askSettings(
    `チェックリスト: ${doc.sourceLabel} ${section.label}`.slice(0, 80),
  );
  if (settings === undefined) return undefined;
  const started = await deps.startRun({
    workspaceRoot: folder,
    engine: settings.engine,
    maxParallel: settings.maxParallel,
    title: settings.title,
    parallel: true,
  });
  if (!started.ok) {
    ui.error(`runを作れません: ${started.message}`);
    return undefined;
  }
  return started.runId;
}

/** 曖昧な項目を1件ずつ利用者に選んでもらい、決まったら結果を返す。やめたら`undefined`。 */
async function resolveImport(
  input: Omit<Parameters<typeof importChecklist>[0], 'choices'>,
  ui: ChecklistImportUi,
): Promise<ChecklistImportResult | undefined> {
  const choices = new Map<number, string>();
  for (;;) {
    const result = importChecklist({ ...input, choices });
    const first = result.unmapped[0];
    if (first === undefined) return result;
    // 選んだのにまた同じ項目が残るなら、選択が効いていない。尋ね続けずにやめる
    if (choices.has(first.index)) {
      ui.error(`${String(first.line)}行目「${first.title}」の対応を決められませんでした`);
      return undefined;
    }
    const choice = await ui.askAmbiguous(first);
    if (choice === undefined) return undefined;
    choices.set(first.index, choice);
  }
}

async function saveMapping(
  deps: ChecklistImportDeps,
  key: string,
  mapping: ChecklistMapping,
): Promise<boolean> {
  // 確認ダイアログの間に別の取込が保存した分を消さないよう、保存の直前に読み直す
  const store = deps.state.get<Record<string, ChecklistMapping>>(STATE_KEY) ?? {};
  try {
    await deps.state.update(STATE_KEY, { ...store, [key]: mapping });
    return true;
  } catch {
    return false;
  }
}

function confirmMessage(run: TaskRun | undefined): string {
  if (run === undefined) return 'チェックリストを新しいrunの計画として取り込みます';
  const started = listTasks(run).some((t) => hasStarted(t));
  return started
    ? '変わった分を、前回取り込んだrunの計画へ反映します。着手済みのタスクは変えられず、計画はもう一度Kanbanでの承認が要ります'
    : '変わった分を、前回取り込んだrunの計画へ反映します。計画はもう一度Kanbanでの承認が要ります';
}

async function pickDocument(
  target: vscode.Uri | undefined,
): Promise<vscode.TextDocument | undefined> {
  if (target !== undefined) {
    if (!DOCUMENT_SCHEMES.has(target.scheme)) {
      void vscode.window.showErrorMessage(`この場所の文書は取り込めません: ${target.scheme}`);
      return undefined;
    }
    return vscode.workspace.openTextDocument(target);
  }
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

const vscodeUi: ChecklistImportUi = {
  async pickSection(sections) {
    const picked = await vscode.window.showQuickPick(
      sections.map((s) => ({
        label: s.label,
        description: `${String(s.items.length)}項目`,
        section: s,
      })),
      { title: '取り込むチェックリストの見出しを選ぶ' },
    );
    return picked?.section;
  },
  async askAmbiguous(item) {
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
  },
  async confirm(message, detail) {
    const answer = await vscode.window.showInformationMessage(
      message,
      { modal: true, detail },
      '取り込む',
    );
    return answer === '取り込む';
  },
  info(message) {
    void vscode.window.showInformationMessage(message);
  },
  error(message) {
    void vscode.window.showErrorMessage(message);
  },
};

const CHANGE_LABEL = {
  added: '追加',
  removed: '削除',
  completed: '完了',
  reopened: '未完了へ戻した',
  reordered: '並び順の変更',
} as const;

function formatPreview(section: ChecklistSection, result: ChecklistImportResult): string {
  const lines = [`見出し: ${section.label}`, ''];
  // 削除・並び替えは承認の判断に効くので、行数で切られないよう先に出す
  if (result.changes.length > 0) {
    lines.push('前回からの変更:');
    for (const c of result.changes) lines.push(`- ${CHANGE_LABEL[c.kind]} ${c.id} ${c.title}`);
    lines.push('');
  }
  lines.push(`計画（${String(result.tasks.length)}タスク）:`);
  for (const task of result.tasks) {
    lines.push(`- ${task.title}`);
    for (const c of task.acceptanceCriteria) lines.push(`    ${c}`);
  }
  if (result.skippedCompleted.length > 0) {
    lines.push('', '完了済みのため入れない項目:');
    for (const s of result.skippedCompleted) lines.push(`- ${s.id} ${s.title}`);
  }
  if (lines.length <= PREVIEW_LINES) return lines.join('\n');
  return [...lines.slice(0, PREVIEW_LINES), `…ほか${String(lines.length - PREVIEW_LINES)}行`].join(
    '\n',
  );
}
