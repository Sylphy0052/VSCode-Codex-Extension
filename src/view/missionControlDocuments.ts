import { createHash, randomUUID } from 'node:crypto';
import { lstat, readFile, readdir, realpath } from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { DocumentScreen } from '../webview/missionControl/documentProtocol';
import { DocumentIndex, excludedFolder, markdownFile } from './documentLinks';

const stale = '会話または文書が変わりました。文書を選び直してください。';
const maxBytes = 2 * 1024 * 1024;
// VS Codeは開いたときにBOMを外し、改行を統一する。
export const hash = (text: string) =>
  createHash('sha256')
    .update(text.replace(/^\uFEFF/u, '').replace(/\r\n?/gu, '\n'))
    .digest('hex');

export function relativeIn(
  root: string,
  uri: vscode.Uri,
  accept: (name: string) => boolean = (name) => markdownFile.test(name),
): string | undefined {
  if (uri.scheme !== 'file') return;
  const name = path.relative(root, uri.fsPath);
  const parts = name.split(path.sep);
  if (
    path.isAbsolute(name) ||
    parts[0] === '..' ||
    parts.some((p) => excludedFolder.has(p)) ||
    !accept(name)
  )
    return;
  return parts.join('/');
}

const relative = (root: string, uri: vscode.Uri) => relativeIn(root, uri);

// 画面からファイル名を受け取らない。探索時も移動直前もリンクをたどらない。
// 作業ルート自体がリンク配下でも使えるよう、ルートの実体を基準に比べる。
export async function regularFile(root: string, file: string, limit = maxBytes) {
  const full = path.join(root, file);
  const stat = await lstat(full);
  if (
    !stat.isFile() ||
    stat.size > limit ||
    (await realpath(full)) !== path.join(await realpath(root), file)
  )
    return;
  return stat;
}

async function scan(root: string, current: string, check: () => void) {
  const snapshot = randomUUID();
  const index = new DocumentIndex(snapshot);
  const versions = new Map<string, string>();
  const realRoot = await realpath(root);
  const open = new Map(vscode.workspace.textDocuments.map((doc) => [relative(root, doc.uri), doc]));
  let text: string | undefined;
  let remaining = 64 * 1024 * 1024;

  async function visit(dir: string): Promise<void> {
    check();
    const full = path.join(root, dir);
    const entries = await readdir(full, { withFileTypes: true }).catch((error: unknown) => {
      if (!dir) throw error;
      index.skipped.add(dir);
      return [];
    });
    for (const entry of entries) {
      const name = path.posix.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        index.skipped.add(name);
        continue;
      }
      if (entry.isDirectory()) {
        if (!excludedFolder.has(entry.name)) {
          const child = path.join(root, name);
          if ((await realpath(child)) === path.join(realRoot, name)) await visit(name);
          else index.skipped.add(name);
        }
        continue;
      }
      if (!markdownFile.test(name)) continue;
      check();
      try {
        const stat = await regularFile(root, name);
        if (!stat || (remaining < stat.size && name !== current)) {
          index.skipped.add(name);
          continue;
        }
        const content =
          open.get(name)?.getText() ?? (await readFile(path.join(root, name), 'utf8'));
        if (content.length > maxBytes || content.includes('\0')) {
          index.skipped.add(name);
          continue;
        }
        remaining -= Math.max(stat.size, Buffer.byteLength(content));
        index.add(name, content);
        versions.set(name, hash(content));
        if (name === current) text = content;
      } catch (error) {
        if (!(error instanceof Error && 'code' in error)) throw error;
        index.skipped.add(name);
      }
    }
  }
  await visit('');
  check();
  if (text === undefined) throw new Error('作業場所内の2MB以下のMarkdownを選んでください。');
  const screen: DocumentScreen = {
    current,
    snapshot,
    text,
    incomplete: index.skipped.hasEntries,
    ...index.documentLinks(current, snapshot, 'both'),
  };
  return { screen, versions };
}

interface Selection {
  watch: object;
  root: string;
}

export class MissionControlDocuments {
  private readonly snapshots = new WeakMap<
    object,
    { root: string } & Awaited<ReturnType<typeof scan>>
  >();
  private sequence = 0;

  async run(
    resolve: () => Selection | undefined,
    request: unknown,
  ): Promise<DocumentScreen | undefined> {
    const selection = resolve();
    if (!selection || !request || typeof request !== 'object' || !('op' in request))
      throw new Error('このウィンドウで作業フォルダーの会話に接続してください。');
    const sequence = ++this.sequence;
    const { watch, root } = selection;
    const check = () => {
      const now = resolve();
      if (sequence !== this.sequence || now?.watch !== watch || now.root !== root)
        throw new Error(stale);
    };
    let current: string;
    if (request.op === 'pick') {
      const choices = vscode.workspace.textDocuments.flatMap((doc) => {
        const name = relative(root, doc.uri);
        return name ? [name] : [];
      });
      if (!choices.length)
        throw new Error('作業フォルダーのMarkdownをエディターで開いてください。');
      const chosen =
        choices.length === 1
          ? choices[0]
          : await vscode.window.showQuickPick(choices, { title: 'プレビューするMarkdown' });
      if (!chosen) return;
      current = chosen;
    } else {
      const last = this.snapshots.get(watch);
      if (
        !last ||
        last.root !== root ||
        !('snapshot' in request) ||
        request.snapshot !== last.screen.snapshot
      )
        throw new Error(stale);
      current = last.screen.current;
      if (
        request.op === 'open' &&
        'edge' in request &&
        typeof request.edge === 'number' &&
        Number.isSafeInteger(request.edge) &&
        'side' in request &&
        (request.side === 'from' || request.side === 'to')
      ) {
        const edge = last.screen.edges[request.edge];
        if (!edge || (request.side === 'from' ? edge.to : edge.from) !== current)
          throw new Error(stale);
        current = edge[request.side];
        const line = request.side === 'from' ? edge.sourceLine : edge.targetLine;
        const result = await scan(root, current, check);
        for (const name of [edge.from, edge.to]) {
          if (last.versions.get(name) !== result.versions.get(name)) throw new Error(stale);
        }
        if (!(await regularFile(root, current))) throw new Error(stale);
        check();
        const doc = await vscode.workspace.openTextDocument(
          vscode.Uri.file(path.join(root, current)),
        );
        check();
        if (hash(doc.getText()) !== result.versions.get(current)) throw new Error(stale);
        await vscode.window.showTextDocument(doc, {
          viewColumn: vscode.ViewColumn.Beside,
          preserveFocus: true,
          selection: doc.lineAt(line).range,
        });
        check();
        this.snapshots.set(watch, { root, ...result });
        return result.screen;
      }
      if (request.op !== 'refresh') throw new Error(stale);
    }
    check();
    const result = await scan(root, current, check);
    this.snapshots.set(watch, { root, ...result });
    return result.screen;
  }
}
