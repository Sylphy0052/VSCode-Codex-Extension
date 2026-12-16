import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { GitCommandRunner } from '../orchestrator/worktree';
import { nodeGitCommandRunner } from '../orchestrator/worktree';
import type {
  ArtifactEntry,
  ArtifactKind,
  ArtifactList,
  ArtifactResult,
  ArtifactSource,
} from '../webview/missionControl/artifactProtocol';
import {
  artifactKind,
  artifactLimit,
  decideMode,
  sandboxMarkdownHtml,
  sandboxSvgHtml,
} from './artifactPreview';
import { withSafeGitConfig } from './missionControlGit';
import { hash, regularFile, relativeIn } from './missionControlDocuments';
import { readWorkingChanges } from './missionControlReview';

const MAX_ENTRIES = 100;
const MAX_TOKENS = 300;
const PATH_TOKEN = /[^\s"'`()<>[\]{}|*?:;,]+\.(?:md|markdown|png|jpe?g|gif|webp|svg)(?![\w.])/giu;

export const MARKDOWN_VIEW_TYPE = 'vscode.markdown.preview.editor';
export const IMAGE_VIEW_TYPE = 'imagePreview.previewEditor';
export const SANDBOX_VIEW_TYPE = 'codexArtifactPreview';

export interface ArtifactSelection {
  watch: object;
  root: string;
  /** 会話本文の末尾。パスの候補を拾う。 */
  output: string;
}

interface Candidate {
  path: string;
  kind: ArtifactKind;
  version: string;
  sources: Set<ArtifactSource>;
}

interface Snapshot {
  root: string;
  id: string;
  entries: Candidate[];
}

const supported = (name: string): boolean => artifactKind(name) !== undefined;

/** ファイルを検査して読み、版を返す。md・svgは本文も返す。 */
export async function readArtifact(
  root: string,
  file: string,
  kind: ArtifactKind,
): Promise<{ version: string; text?: string; bytes?: Buffer }> {
  if (!(await regularFile(root, file, artifactLimit(kind)))) throw new Error('UNSUPPORTED');
  const bytes = await readFile(path.join(root, file));
  if (kind === 'markdown') {
    const text = bytes.toString('utf8');
    return { version: hash(text), text };
  }
  const version = createHash('sha256').update(bytes).digest('hex');
  return kind === 'svg' ? { version, text: bytes.toString('utf8'), bytes } : { version, bytes };
}

export function describeFailure(error: unknown, file: string): string {
  const code = error instanceof Error && 'code' in error ? String(error.code) : '';
  if (code === 'ENOENT')
    return `見つかりません（元の場所: ${file}）。削除または移動された可能性があります。`;
  if (error instanceof Error && error.message === 'UNSUPPORTED')
    return `開けません（元の場所: ${file}）。通常のファイルで、上限（Markdownとsvgは2MB、画像は20MB）以内のものだけ開けます。`;
  return `読み取れません（元の場所: ${file}）。読み取り権限を確認してください。`;
}

export class MissionControlArtifacts {
  private readonly snapshots = new WeakMap<object, Snapshot>();
  private readonly git: GitCommandRunner;

  constructor(git: GitCommandRunner = nodeGitCommandRunner) {
    this.git = withSafeGitConfig(git);
  }

  async run(
    resolve: () => ArtifactSelection | undefined,
    request: unknown,
  ): Promise<ArtifactResult> {
    const selection = resolve();
    if (!selection || !request || typeof request !== 'object' || !('op' in request))
      throw new Error('このウィンドウで作業フォルダーの会話に接続してください。');
    if (request.op === 'list') return { kind: 'list', list: await this.list(selection) };
    if (
      request.op === 'open' &&
      'snapshot' in request &&
      'index' in request &&
      typeof request.index === 'number' &&
      Number.isSafeInteger(request.index)
    ) {
      const last = this.snapshots.get(selection.watch);
      const entry = last?.entries[request.index];
      if (!last || !entry || last.root !== selection.root || last.id !== request.snapshot)
        return {
          kind: 'unavailable',
          path: '',
          reason: '一覧が古くなりました。更新してから選び直してください。',
          stale: true,
        };
      return this.open(selection, entry, resolve);
    }
    throw new Error('成果物の要求を解釈できません。');
  }

  private async list({ watch, root, output }: ArtifactSelection): Promise<ArtifactList> {
    const found = new Map<string, Set<ArtifactSource>>();
    const notes: string[] = [];
    const add = (uri: vscode.Uri, source: ArtifactSource) => {
      const name = relativeIn(root, uri, supported);
      if (name) found.set(name, (found.get(name) ?? new Set()).add(source));
    };

    try {
      const top = await this.git.run(['rev-parse', '--show-toplevel'], root);
      if (top.code !== 0 || !top.stdout.trim()) {
        notes.push('Git管理外のため、変更されたファイルの一覧は省きました。');
      } else {
        const changes = await readWorkingChanges(this.git, root, 'index');
        for (const file of [...changes.staged, ...changes.unstaged])
          add(vscode.Uri.file(path.join(top.stdout.trim(), file.path)), 'git');
      }
    } catch {
      notes.push('Gitの変更一覧を読めなかったため省きました。');
    }
    for (const doc of vscode.workspace.textDocuments) add(doc.uri, 'editor');
    let tokens = 0;
    for (const match of output.matchAll(PATH_TOKEN)) {
      if (++tokens > MAX_TOKENS) break;
      add(vscode.Uri.file(path.resolve(root, match[0])), 'conversation');
    }

    const entries: Candidate[] = [];
    for (const [name, sources] of [...found].sort(([a], [b]) => a.localeCompare(b))) {
      if (entries.length >= MAX_ENTRIES) {
        notes.push(`${MAX_ENTRIES}件を超える分は省きました。`);
        break;
      }
      const kind = artifactKind(name);
      if (!kind) continue;
      try {
        entries.push({
          path: name,
          kind,
          version: (await readArtifact(root, name, kind)).version,
          sources,
        });
      } catch {
        // 消えた・読めない・上限超過・リンクは一覧に出さない。
      }
    }
    const id = randomUUID();
    this.snapshots.set(watch, { root, id, entries });
    return {
      snapshot: id,
      entries: entries.map((e): ArtifactEntry => ({
        path: e.path,
        kind: e.kind,
        sources: [...e.sources],
      })),
      notes,
    };
  }

  private async open(
    selection: ArtifactSelection,
    entry: Candidate,
    resolve: () => ArtifactSelection | undefined,
  ): Promise<ArtifactResult> {
    const { root } = selection;
    let current: Awaited<ReturnType<typeof readArtifact>>;
    try {
      current = await readArtifact(root, entry.path, entry.kind);
    } catch (error) {
      return {
        kind: 'unavailable',
        path: entry.path,
        reason: describeFailure(error, entry.path),
        stale: false,
      };
    }
    if (current.version !== entry.version)
      return {
        kind: 'unavailable',
        path: entry.path,
        reason: `一覧を作ったあとに変わりました（元の場所: ${entry.path}）。一覧を更新してから選び直してください。`,
        stale: true,
      };
    const now = resolve();
    if (now?.watch !== selection.watch || now.root !== root)
      throw new Error('会話または作業場所が変わりました。');

    const full = path.join(root, entry.path);
    const mode = decideMode(entry.kind, current.text);
    const uri = vscode.Uri.file(full);
    let shown: 'standard' | 'sandbox' = mode;
    if (mode === 'standard') {
      try {
        await vscode.commands.executeCommand(
          'vscode.openWith',
          uri,
          entry.kind === 'markdown' ? MARKDOWN_VIEW_TYPE : IMAGE_VIEW_TYPE,
          { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
        );
      } catch {
        // 標準のビューで開けなかった形式は独自表示へ落とす（画像は対象外）。
        if (entry.kind === 'raster')
          return {
            kind: 'unavailable',
            path: entry.path,
            reason: `標準の画像ビューで開けませんでした（元の場所: ${entry.path}）。`,
            stale: false,
          };
        shown = 'sandbox';
      }
    }
    if (shown === 'sandbox') this.openSandbox(entry, current);
    return { kind: 'opened', editorRef: randomUUID(), path: entry.path, mode: shown };
  }

  protected openSandbox(
    entry: Candidate,
    content: { text?: string; bytes?: Buffer },
  ): vscode.WebviewPanel {
    const panel = vscode.window.createWebviewPanel(
      SANDBOX_VIEW_TYPE,
      path.basename(entry.path),
      { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
      {
        enableScripts: false,
        enableForms: false,
        enableCommandUris: false,
        localResourceRoots: [],
      },
    );
    panel.webview.html = this.sandboxHtml(entry, content);
    return panel;
  }

  protected sandboxHtml(entry: Candidate, content: { text?: string; bytes?: Buffer }): string {
    const nonce = randomBytes(16).toString('hex');
    const title = path.basename(entry.path);
    return entry.kind === 'markdown'
      ? sandboxMarkdownHtml(nonce, title, content.text ?? '')
      : sandboxSvgHtml(nonce, title, content.bytes ?? Buffer.alloc(0));
  }
}
