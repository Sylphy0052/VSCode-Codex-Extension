import { lstat, readFile, realpath } from 'node:fs/promises';
import { relative, resolve } from 'node:path';
import * as vscode from 'vscode';
import { hasGitSegment, isPathWithinRoot } from '../orchestrator/escalation';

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
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024) return;
  if (edit.oldText.includes('\0') || edit.newText.includes('\0')) return;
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
  const editor = await vscode.window.showTextDocument(doc, { preview: false });
  const choice = await vscode.window.showWarningMessage(
    'このファイルをCLIの差分にある変更前の内容に戻しますか？',
    {
      modal: true,
      detail:
        path +
        '\nエディタの全文を置き換えます。VSCodeの自動保存設定が適用されます。\n\n変更前の先頭\n' +
        edit.oldText.slice(0, 800),
    },
    '変更を戻す',
  );
  if (!choice) return;
  if ((await matchingFile(cwd, edit)) !== path || !unchanged() || editor.document !== doc)
    throw new Error('確認中に状態が変わったため中止しました。');
  const range = new vscode.Range(doc.positionAt(0), doc.positionAt(edit.newText.length));
  if (!(await editor.edit((builder) => builder.replace(range, edit.oldText))))
    throw new Error('ファイルを変更できませんでした。');
}
