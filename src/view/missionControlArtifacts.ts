import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { nodeGitCommandRunner, type GitCommandRunner } from '../orchestrator/worktree';
import type {
  ArtifactEntry,
  ArtifactKind,
  ArtifactList,
  ArtifactResult,
  ArtifactSource,
  ArtifactUpdate,
} from '../webview/missionControl/artifactProtocol';
import {
  artifactKind,
  artifactLimit,
  decideMode,
  sandboxMarkdownHtml,
  sandboxSvgHtml,
} from './artifactPreview';
import { hash, regularFile, relativeIn } from './missionControlDocuments';
import { withSafeGitConfig } from './missionControlGit';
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

interface Ref {
  editorRef: string;
  watch: object;
  root: string;
  path: string;
  kind: ArtifactKind;
  full: string;
  /** 表示した版。 */
  shown: string;
  viewType: string;
  /** 独自パネルのときだけ。 */
  panel?: vscode.WebviewPanel;
  /** `panel.onDidDispose` の購読。解放時に捨てる。 */
  panelListener?: vscode.Disposable;
  /** 画面へ通知済みの状態。版が戻ったときに回復を知らせるために持つ。 */
  flag?: 'stale' | 'missing' | 'unreadable' | undefined;
}

interface Subscription {
  watcher: vscode.FileSystemWatcher;
  listeners: vscode.Disposable[];
}

interface Snapshot {
  root: string;
  id: string;
  entries: Candidate[];
}

const supported = (name: string): boolean => artifactKind(name) !== undefined;

interface ArtifactContent {
  version: string;
  text?: string;
  bytes?: Buffer;
}

/**
 * ファイルを検査して版を返す。md・svgは本文も返す。版は一覧・開く・監視で同じ関数から取る。
 * 画像は読み込まず `size:mtimeMs` を版にする。md・svgはfdで開いてfstatと読み取りを同じ実体に
 * 対して行う（独自表示に渡す内容のTOCTOUを減らす）。標準のエディタはVS Codeが開き直して読むので、
 * その読み取りまでは保証しない。
 */
export async function readArtifact(
  root: string,
  file: string,
  kind: ArtifactKind,
): Promise<ArtifactContent> {
  const limit = artifactLimit(kind);
  const stat = await regularFile(root, file, limit);
  if (!stat) throw new Error('UNSUPPORTED');
  // lstatの後にFIFOへ差し替えられても待ち続けないよう、O_NONBLOCKで開く（通常のファイルには影響しない）。
  const handle = await open(
    path.join(root, file),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  if (kind === 'raster') {
    // 拡張子だけで標準ビューへ渡さない。先頭の数バイトが形式と合うかを確かめる。
    try {
      if (!(await handle.stat()).isFile()) throw new Error('UNSUPPORTED');
      const head = Buffer.alloc(12);
      const { bytesRead } = await handle.read(head, 0, 12, 0);
      if (!matchesRaster(file, head.subarray(0, bytesRead))) throw new Error('UNSUPPORTED');
    } finally {
      await handle.close();
    }
    return { version: `${String(stat.size)}:${String(stat.mtimeMs)}` };
  }
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.size > limit) throw new Error('UNSUPPORTED');
    const bytes = await handle.readFile();
    if (bytes.length > limit) throw new Error('UNSUPPORTED');
    if (kind === 'markdown') {
      const text = bytes.toString('utf8');
      return { version: hash(text), text };
    }
    const version = createHash('sha256').update(bytes).digest('hex');
    return { version, text: bytes.toString('utf8'), bytes };
  } finally {
    await handle.close();
  }
}

const startsWith = (head: Buffer, bytes: readonly number[], offset = 0): boolean =>
  head.length >= offset + bytes.length && bytes.every((b, i) => head[offset + i] === b);
const ascii = (text: string): number[] => [...text].map((c) => c.charCodeAt(0));

/** 画像の先頭バイトが拡張子の形式と合うか。 */
function matchesRaster(file: string, head: Buffer): boolean {
  switch (path.extname(file).toLowerCase()) {
    case '.png':
      return startsWith(head, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    case '.jpg':
    case '.jpeg':
      return startsWith(head, [0xff, 0xd8, 0xff]);
    case '.gif':
      return startsWith(head, ascii('GIF87a')) || startsWith(head, ascii('GIF89a'));
    case '.webp':
      return startsWith(head, ascii('RIFF')) && startsWith(head, ascii('WEBP'), 8);
    default:
      return false;
  }
}

export function describeFailure(error: unknown, file: string): string {
  const code = error instanceof Error && 'code' in error ? String(error.code) : '';
  if (code === 'ENOENT')
    return `見つかりません（元の場所: ${file}）。削除または移動された可能性があります。`;
  if (code === 'ELOOP' || (error instanceof Error && error.message === 'UNSUPPORTED'))
    return `開けません（元の場所: ${file}）。通常のファイルで、上限（Markdownとsvgは2MB、画像は20MB）以内のものだけ開けます。画像は中身の形式が拡張子と合わないものも開けません。`;
  return `読み取れません（元の場所: ${file}）。読み取り権限を確認してください。`;
}

export class MissionControlArtifacts {
  private readonly snapshots = new WeakMap<object, Snapshot>();
  private readonly git: GitCommandRunner;
  private readonly refs = new Map<string, Ref & { key: string }>();
  private readonly subs = new Map<string, Subscription>();
  private notifier: ((update: ArtifactUpdate) => void) | undefined;
  private tabListener: vscode.Disposable | undefined;
  /** disposeAllで増やす。開く途中でパネルが閉じられたかを見分ける。 */
  private generation = 0;
  /** 実行中の確認。値は実行中にもう一度要求が来たか。 */
  private readonly rechecking = new Map<string, boolean>();

  constructor(git: GitCommandRunner = nodeGitCommandRunner) {
    this.git = withSafeGitConfig(git);
  }

  async run(
    resolve: () => ArtifactSelection | undefined,
    request: unknown,
    /** 選べない理由が接続以外にあるときの文言。 */
    why?: () => string | undefined,
  ): Promise<ArtifactResult> {
    const selection = resolve();
    if (!selection || !request || typeof request !== 'object' || !('op' in request))
      throw new Error(why?.() ?? 'このウィンドウで作業フォルダーの会話に接続してください。');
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
    if (request.op === 'reload' && 'editorRef' in request && typeof request.editorRef === 'string')
      return this.reload(selection, request.editorRef);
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
    const generation = this.generation;
    const unavailable = (reason: string, stale = false): ArtifactResult => ({
      kind: 'unavailable',
      path: entry.path,
      reason,
      stale,
    });
    let current: ArtifactContent;
    try {
      current = await readArtifact(root, entry.path, entry.kind);
    } catch (error) {
      return unavailable(describeFailure(error, entry.path));
    }
    if (current.version !== entry.version)
      return unavailable(
        `一覧を作ったあとに変わりました（元の場所: ${entry.path}）。一覧を更新してから選び直してください。`,
        true,
      );
    const now = resolve();
    if (now?.watch !== selection.watch || now.root !== root)
      throw new Error('会話または作業場所が変わりました。');

    // 開く前に実体のパスを確かめる。開いたあとで失敗して孤児のタブができるのを防ぐ。
    const full = path.join(root, entry.path);
    let real: string;
    try {
      real = await realpath(full);
      const rel = path.relative(await realpath(root), real);
      if (rel === '' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel))
        return unavailable(describeFailure(new Error('UNSUPPORTED'), entry.path));
    } catch (error) {
      return unavailable(describeFailure(error, entry.path));
    }
    const valid = () => {
      const latest = resolve();
      return (
        generation === this.generation && latest?.watch === selection.watch && latest.root === root
      );
    };
    const closedMessage = '会話または作業場所が変わったため、プレビューを開き直してください。';
    if (!valid()) return unavailable(closedMessage, true);

    const viewType = entry.kind === 'markdown' ? MARKDOWN_VIEW_TYPE : IMAGE_VIEW_TYPE;
    let shown: 'standard' | 'sandbox' = decideMode(entry.kind, current.text);
    if (shown === 'standard') {
      try {
        await vscode.commands.executeCommand('vscode.openWith', vscode.Uri.file(real), viewType, {
          viewColumn: vscode.ViewColumn.Beside,
          preserveFocus: true,
        });
      } catch {
        // 標準のビューで開けなかった形式は独自表示へ落とす（画像は対象外）。
        if (entry.kind === 'raster')
          return unavailable(`標準の画像ビューで開けませんでした（元の場所: ${entry.path}）。`);
        shown = 'sandbox';
      }
    }
    let panel: vscode.WebviewPanel | undefined;
    if (shown === 'sandbox') {
      try {
        panel = this.openSandbox(entry, current);
      } catch {
        return unavailable(`安全な表示を開けませんでした（元の場所: ${entry.path}）。`);
      }
    }
    // 検査から標準のビューが読むまでの間に差し替えられていないか、開いた後にもう一度確かめる。
    let changed = false;
    if (shown === 'standard') {
      try {
        changed = (await readArtifact(root, entry.path, entry.kind)).version !== current.version;
      } catch {
        changed = true;
      }
    }
    // await後にパネルが閉じられた・会話が変わった・中身が変わったときは、購読を作らない。
    const stillValid = valid();
    if (!stillValid || changed) {
      panel?.dispose();
      const uri = vscode.Uri.file(real).toString();
      // 別の会話の参照が同じタブを使っていれば残す（その参照の監視が中身の変化を扱う）。
      const shared = [...this.refs.values()].some(
        (r) => !r.panel && r.key === uri && r.viewType === viewType,
      );
      if (shown === 'standard' && !shared) await this.closeTabs(viewType, [uri]);
      return stillValid
        ? unavailable(
            `開く途中で中身が変わったため閉じました（元の場所: ${entry.path}）。一覧を更新してから選び直してください。`,
            true,
          )
        : unavailable(closedMessage, true);
    }
    const editorRef = randomUUID();
    this.subscribe(
      {
        editorRef,
        watch: selection.watch,
        root,
        path: entry.path,
        kind: entry.kind,
        full,
        shown: current.version,
        viewType,
        ...(panel ? { panel } : {}),
      },
      vscode.Uri.file(real).toString(),
      real,
    );
    return { kind: 'opened', editorRef, path: entry.path, mode: shown };
  }

  /** 更新の通知先。Mission Controlのパネルごとに差し替える。 */
  setNotifier(notify: ((update: ArtifactUpdate) => void) | undefined): void {
    this.notifier = notify;
  }

  private subscribe(ref: Ref, key: string, real: string): void {
    const stored = { ...ref, key };
    this.refs.set(ref.editorRef, stored);
    if (!this.subs.has(key)) {
      // ファイル名にglobの特殊文字があっても一致するよう、ディレクトリ全体を見て通知側で絞る。
      const watcher = vscode.workspace.createFileSystemWatcher(
        new vscode.RelativePattern(path.dirname(real), '*'),
      );
      const check = (uri: vscode.Uri) => {
        if (vscode.Uri.file(uri.fsPath).toString() === key) void this.recheck(key);
      };
      this.subs.set(key, {
        watcher,
        listeners: [
          watcher.onDidChange(check),
          watcher.onDidDelete(check),
          watcher.onDidCreate(check),
        ],
      });
    }
    this.tabListener ??= vscode.window.tabGroups.onDidChangeTabs((event) =>
      this.tabsClosed(event.closed),
    );
    if (ref.panel)
      stored.panelListener = ref.panel.onDidDispose(() => this.release(ref.editorRef, true));
  }

  /** 閉じたタブのうち、同じファイル・同じビューのタブがもう残っていないものの参照を外す。 */
  private tabsClosed(tabs: readonly vscode.Tab[]): void {
    for (const tab of tabs) {
      const input = tab.input;
      if (!(input instanceof vscode.TabInputCustom)) continue;
      const uri = input.uri.toString();
      const remains = vscode.window.tabGroups.all.some((group) =>
        group.tabs.some(
          (t) =>
            t.input instanceof vscode.TabInputCustom &&
            t.input.viewType === input.viewType &&
            t.input.uri.toString() === uri,
        ),
      );
      if (remains) continue;
      for (const ref of [...this.refs.values()]) {
        // 親ディレクトリがリンクだとkey（実体）と開いた順のURIが一致しないため、両方で照合する。
        if (
          !ref.panel &&
          ref.viewType === input.viewType &&
          (ref.key === uri || vscode.Uri.file(ref.full).toString() === uri)
        )
          this.release(ref.editorRef, true);
      }
    }
  }

  /** 参照を外し、参照が無くなった監視を捨てる。`notify`なら画面へ閉じたことを知らせる。 */
  private release(editorRef: string, notify = false): void {
    const ref = this.refs.get(editorRef);
    if (!ref) return;
    this.refs.delete(editorRef);
    ref.panelListener?.dispose();
    if (notify) this.notifier?.({ editorRef, path: ref.path, state: 'closed' });
    if ([...this.refs.values()].some((r) => r.key === ref.key)) return;
    const sub = this.subs.get(ref.key);
    this.subs.delete(ref.key);
    for (const l of sub?.listeners ?? []) l.dispose();
    sub?.watcher.dispose();
  }

  /** 実体のURI文字列に一致する標準タブを閉じる。 */
  private async closeTabs(viewType: string, uris: readonly string[]): Promise<void> {
    const tabs = vscode.window.tabGroups.all.flatMap((group) =>
      group.tabs.filter(
        (t) =>
          t.input instanceof vscode.TabInputCustom &&
          t.input.viewType === viewType &&
          uris.includes(t.input.uri.toString()),
      ),
    );
    if (tabs.length === 0) return;
    try {
      await vscode.window.tabGroups.close(tabs, true);
    } catch {
      // 閉じられなくても、参照は外してあるので更新は追わない。
    }
  }

  private async closeStandard(ref: Ref & { key: string }): Promise<void> {
    await this.closeTabs(ref.viewType, [ref.key, vscode.Uri.file(ref.full).toString()]);
  }

  private sandboxReason(file: string): string {
    return `外部参照や埋め込みコードを含むようになったため、標準の表示を閉じました（元の場所: ${file}）。一覧から開き直してください。`;
  }

  /** キーごとに実行中の確認を1本にまとめる。実行中に来た分は終了後に1回だけ回す。 */
  private recheck(key: string): Promise<void> {
    if (this.rechecking.has(key)) {
      this.rechecking.set(key, true);
      return Promise.resolve();
    }
    this.rechecking.set(key, false);
    return this.recheckOnce(key).finally(() => {
      const again = this.rechecking.get(key) === true;
      this.rechecking.delete(key);
      if (again) void this.recheck(key);
    });
  }

  /** 変更・削除を受けて版を取り直し、変わった参照にだけ通知する。 */
  private async recheckOnce(key: string): Promise<void> {
    // 読む前の表示版を控え、読んでいる間に再読込などで変わった参照には通知しない。
    const targets = [...this.refs.values()]
      .filter((r) => r.key === key)
      .map((r) => ({ ref: r, shown: r.shown }));
    const first = targets[0]?.ref;
    if (!first) return;
    let content: ArtifactContent | undefined;
    let failure: unknown;
    try {
      content = await readArtifact(first.root, first.path, first.kind);
    } catch (error) {
      failure = error;
    }
    // 消失以外で読めなくなった（途中のディレクトリを含むsymlinkへの差し替え・形式違い・上限超え・権限）。
    // こちらは中身を検査できないが、標準の表示は読み直して再描画しうるので閉じる。
    const failureCode =
      failure instanceof Error && 'code' in failure ? String(failure.code) : undefined;
    const replaced = failure !== undefined && failureCode !== 'ENOENT';
    for (const { ref: r, shown } of targets) {
      if (this.refs.get(r.editorRef) !== r || r.shown !== shown) continue;
      // 同じ実体を表示する標準のタブは、利用者が自分で開いたものも含めて閉じる（外部の取得を止めるため）。
      if (!r.panel && content === undefined && replaced) {
        const reason = describeFailure(failure, r.path);
        this.release(r.editorRef);
        await this.closeStandard(r);
        this.notifier?.({ editorRef: r.editorRef, path: r.path, state: 'closed', reason });
      } else if (content === undefined) {
        const code = failure instanceof Error && 'code' in failure ? String(failure.code) : '';
        r.flag = code === 'ENOENT' ? 'missing' : 'unreadable';
        this.notifier?.({
          editorRef: r.editorRef,
          path: r.path,
          state: r.flag,
          reason: describeFailure(failure, r.path),
        });
      } else if (!r.panel && decideMode(r.kind, content.text) === 'sandbox') {
        // 標準の表示は書き換え後に自動で再描画し、外部の取得が走る。タブを閉じて追跡をやめる。
        const reason = this.sandboxReason(r.path);
        this.release(r.editorRef);
        await this.closeStandard(r);
        this.notifier?.({ editorRef: r.editorRef, path: r.path, state: 'closed', reason });
      } else if (content.version !== r.shown) {
        r.flag = 'stale';
        this.notifier?.({ editorRef: r.editorRef, path: r.path, state: 'stale' });
      } else if (r.flag) {
        r.flag = undefined;
        this.notifier?.({ editorRef: r.editorRef, path: r.path, state: 'ok' });
      }
    }
  }

  /** Mission Controlのパネルを閉じたとき・画面を再読込したとき、全ての購読を解除する。 */
  disposeAll(): void {
    this.generation += 1;
    for (const ref of [...this.refs.values()]) {
      this.release(ref.editorRef);
      ref.panel?.dispose();
    }
    this.tabListener?.dispose();
    this.tabListener = undefined;
    this.notifier = undefined;
  }

  private async reload(selection: ArtifactSelection, editorRef: string): Promise<ArtifactResult> {
    const closed = (path: string): ArtifactResult => ({
      kind: 'unavailable',
      path,
      reason: 'このプレビューはすでに閉じられています。',
      stale: true,
      closed: true,
    });
    const ref = this.refs.get(editorRef);
    if (!ref || ref.watch !== selection.watch || ref.root !== selection.root)
      return closed(ref?.path ?? '');
    let current: ArtifactContent;
    try {
      current = await readArtifact(ref.root, ref.path, ref.kind);
    } catch (error) {
      return {
        kind: 'unavailable',
        path: ref.path,
        reason: describeFailure(error, ref.path),
        stale: false,
      };
    }
    // 読んでいる間にタブやパネルが閉じられたら、閉じたパネルへは書かない。
    if (!this.refs.has(editorRef)) return closed(ref.path);
    if (ref.panel) {
      ref.panel.webview.html = this.sandboxHtml({ path: ref.path, kind: ref.kind }, current);
    } else if (decideMode(ref.kind, current.text) === 'sandbox') {
      this.release(editorRef);
      await this.closeStandard(ref);
      return {
        kind: 'unavailable',
        path: ref.path,
        reason: this.sandboxReason(ref.path),
        stale: false,
        closed: true,
      };
    }
    ref.shown = current.version;
    ref.flag = undefined;
    return { kind: 'reloaded', editorRef, path: ref.path };
  }

  protected openSandbox(
    entry: Pick<Candidate, 'path' | 'kind'>,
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

  protected sandboxHtml(
    entry: Pick<Candidate, 'path' | 'kind'>,
    content: { text?: string; bytes?: Buffer },
  ): string {
    const nonce = randomBytes(16).toString('hex');
    const title = path.basename(entry.path);
    return entry.kind === 'markdown'
      ? sandboxMarkdownHtml(nonce, title, content.text ?? '')
      : sandboxSvgHtml(nonce, title, content.bytes ?? Buffer.alloc(0));
  }
}
