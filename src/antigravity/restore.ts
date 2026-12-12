import { randomUUID } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { relative, resolve } from 'node:path';
import * as vscode from 'vscode';
import { hasGitSegment, isPathWithinRoot } from '../orchestrator/escalation';

export const MAX_EDIT_BYTES = 1024 * 1024;
export interface EditSnapshot {
  path: string;
  oldText: string;
  newText: string;
}

// ACPの差分は部分的な場合もある。現在のファイル全体と一致する差分だけ扱う。
export async function matchingFile(cwd: string, edit: EditSnapshot) {
  const path = resolve(cwd, edit.path);
  if (!isPathWithinRoot(path, cwd) || hasGitSegment(relative(cwd, path)) || path === cwd) return;
  const actual = await realpath(path);
  const root = await realpath(cwd);
  if (actual !== resolve(root, relative(cwd, path))) return;
  const stat = await lstat(path);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_EDIT_BYTES) return;
  if (!edit.oldText || !edit.newText || edit.oldText.includes('\0') || edit.newText.includes('\0'))
    return;
  if ((await readFile(path)).equals(Buffer.from(edit.newText))) return path;
}

export async function restoreEdit(cwd: string, edit: EditSnapshot, current: () => boolean) {
  const path = await matchingFile(cwd, edit);
  if (!path) throw new Error('変更後の全文が現在のファイルと一致する場合だけ戻せます。');
  const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(path));
  const version = doc.version;
  const unchanged = () =>
    current() &&
    !doc.isClosed &&
    !doc.isDirty &&
    doc.version === version &&
    doc.getText() === edit.newText;
  if (!unchanged()) throw new Error('編集中のファイルは戻せません。');
  const manualSave = () =>
    vscode.workspace.getConfiguration('files', doc.uri).get('autoSave', 'off') === 'off';
  if (!manualSave()) throw new Error('復元するにはVSCodeの自動保存をオフにしてください。');
  // 変更前の全文も外部由来。適用する前に読み取り専用の比較画面で確認できるようにする。
  const scheme = 'agy-restore-' + randomUUID();
  const preview = vscode.workspace.registerTextDocumentContentProvider(scheme, {
    provideTextDocumentContent: (uri) => (uri.path === '/current' ? edit.newText : edit.oldText),
  });
  try {
    await vscode.commands.executeCommand(
      'vscode.diff',
      vscode.Uri.parse(scheme + ':/current'),
      vscode.Uri.parse(scheme + ':/before'),
      '現在の内容 ↔ 復元候補　' + path,
    );
    const choice = await vscode.window.showWarningMessage(
      '差分の右側はCLIが提示した復元候補です。全文を確認後、エディタに反映しますか？　' + path,
      '変更を戻す',
    );
    if (choice !== '変更を戻す') return;
  } finally {
    preview.dispose();
  }
  if (!unchanged()) throw new Error('確認中に状態が変わったため中止しました。');
  const editor = await vscode.window.showTextDocument(doc, { preview: false });
  if (
    (await matchingFile(cwd, edit)) !== path ||
    !manualSave() ||
    !unchanged() ||
    editor.document !== doc
  )
    throw new Error('確認中に状態が変わったため中止しました。');
  const range = new vscode.Range(doc.positionAt(0), doc.positionAt(edit.newText.length));
  if (!(await editor.edit((builder) => builder.replace(range, edit.oldText))))
    throw new Error('ファイルを変更できませんでした。');
}
