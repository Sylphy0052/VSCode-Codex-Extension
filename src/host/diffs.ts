/** 変更前と後を、VS Codeの差分画面で開く。 */
import { statSync } from 'node:fs';
import { basename, relative } from 'node:path';
import * as vscode from 'vscode';
import { readBase } from '../core/snapshot';
import type { ConversationStore } from '../core/store';
import type { ChangedFile } from '../shared/model';

export const DIFF_SCHEME = 'agent-sessions-diff';

/** 差分の片側の中身のありか。開き直しても読めるように、URIに入れる。 */
type Source =
  /** 許可の要求に残した、変更前か後。 */
  | { from: 'edit'; id: string; itemId: string; index: number; side: 'before' | 'after' }
  /** 会話の始めの控え。pathは、リポジトリの一番上から。 */
  | { from: 'base'; id: string; path: string }
  | { from: 'nothing' };

const uriOf = (name: string, source: Source): vscode.Uri =>
  vscode.Uri.from({
    scheme: DIFF_SCHEME,
    path: `/${name.replace(/^\/+/, '')}`,
    query: JSON.stringify(source),
  });

export class Diffs implements vscode.TextDocumentContentProvider {
  constructor(private readonly store: ConversationStore) {}

  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    try {
      return await this.read(JSON.parse(uri.query) as Source);
    } catch (error) {
      // 投げると、並べたほかのファイルの差分まで開けなくなる
      return `（中身を出せない: ${error instanceof Error ? error.message : String(error)}）\n`;
    }
  }

  private async read(source: Source): Promise<string> {
    if (source.from === 'nothing') return '';
    if (source.from === 'edit') {
      const file = this.store.edits.read(source.id, source.itemId, source.index);
      if (file === undefined) throw new Error('記録が残っていない');
      return file[source.side] ?? '';
    }
    const base = this.store.readMeta(source.id)?.base;
    if (base === undefined || 'problem' in base) throw new Error('会話の始めの控えが無い');
    return readBase(base, source.path);
  }

  /** 許可の要求にある変更を開く。開けなければ理由を返す。 */
  async openEdit(id: string, itemId: string, index: number): Promise<string | undefined> {
    const file = this.store.edits.read(id, itemId, index);
    if (file === undefined) return '変更前と後の記録が残っていない';
    if (file.problem !== undefined) return `差分を出せない: ${file.problem}`;
    const { path, before, after } = file;
    const side = (name: 'before' | 'after'): vscode.Uri =>
      uriOf(path, { from: 'edit', id, itemId, index, side: name });
    const what = before === undefined ? '新しく作る' : after === undefined ? '消す' : '変更の案';
    const title = `${basename(path)}（${what}）`;
    await vscode.commands.executeCommand('vscode.diff', side('before'), side('after'), title);
    return undefined;
  }

  /** 会話の始めからの変更を開く。1つなら1つの差分、複数なら並べて開く。 */
  async openChanges(id: string, title: string, files: readonly ChangedFile[]): Promise<void> {
    const [only] = files;
    if (files.length === 1 && only !== undefined) {
      if (!only.canDiff) {
        const isFolder = statSync(only.path, { throwIfNoEntry: false })?.isDirectory() === true;
        const command = isFolder ? 'revealInExplorer' : 'vscode.open';
        await vscode.commands.executeCommand(command, vscode.Uri.file(only.path));
        return;
      }
      const [before, after] = this.sides(id, only);
      const nothing = uriOf(only.path, { from: 'nothing' });
      const name = `${basename(only.path)}（会話の始め ↔ 今）`;
      await vscode.commands.executeCommand(
        'vscode.diff',
        before ?? nothing,
        after ?? nothing,
        name,
      );
      return;
    }
    const rows = files
      .filter(({ canDiff }) => canDiff)
      .map((file) => [vscode.Uri.file(file.path), ...this.sides(id, file)]);
    await vscode.commands.executeCommand('vscode.changes', title, rows);
  }

  private sides(id: string, file: ChangedFile): [vscode.Uri | undefined, vscode.Uri | undefined] {
    const base = this.store.readMeta(id)?.base;
    if (base === undefined || 'problem' in base) throw new Error('会話の始めの控えが無い');
    const { path, kind } = file;
    const from = file.from?.path ?? path;
    const inRoot = relative(base.root, from).replaceAll('\\', '/');
    return [
      kind === 'added' ? undefined : uriOf(from, { from: 'base', id, path: inRoot }),
      kind === 'deleted' ? undefined : vscode.Uri.file(path),
    ];
  }
}
