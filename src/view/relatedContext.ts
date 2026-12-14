import { realpath } from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import {
  buildSelectionPayload,
  computeSelectionLineRange,
  formatSelectionHeader,
} from '../util/editorSelection';

const LOOKUP_TIMEOUT_MS = 1500;
const MAX_SITES = 3;
const PATH_BATCH_SIZE = 8;
const MAX_LINES = 12;
const MAX_SNIPPET_CHARS = 2000;
const MAX_IMPORT_LINES = 200;
const MAX_IMPORT_LINE_CHARS = 2000;
const IMPORT_LANGUAGES = new Set([
  'typescript',
  'typescriptreact',
  'javascript',
  'javascriptreact',
]);
// 別の文やコメントを巻き込まないよう、相対パスから1つの名前だけを取り込む行に限る。
const NAMED_IMPORT =
  /^\s*import\s*\{\s*([\w$]+)(?:\s+as\s+([\w$]+))?\s*(?:,\s*)?\}\s*from\s*(['"])(\.{1,2}\/[^'"\\\s]+)\3\s*(?:;\s*)?$/u;
const TEST_PATH =
  /(?:^|\/)(?:__tests__|tests?|specs?)(?:\/|$)|[._-](?:test|spec)[._-]|(?:^|\/)test_/u;

type Site = {
  uri: vscode.Uri;
  range: vscode.Range;
  anchor: vscode.Position;
  selectionEnd?: vscode.Position;
};

type Candidate = vscode.QuickPickItem & {
  payload: string;
  document: vscode.TextDocument;
  version: number;
  path: string;
  resolved: string;
};

export type RelatedSelection = readonly Candidate[];

export async function selectionIsCurrent(items: RelatedSelection): Promise<boolean> {
  const paths = await Promise.all(items.map(({ path }) => realpath(path).catch(() => undefined)));
  // パスの照合中に加わった編集も含め、選択した資料だけをまとめて確認する。
  if (
    items.every(
      ({ document, version, resolved }, i) =>
        paths[i] === resolved && !document.isClosed && document.version === version,
    )
  ) {
    return true;
  }
  void vscode.window.showInformationMessage('関連資料が変更されたため、候補を選び直してください。');
  return false;
}

async function lookup<T>(
  command: string,
  uri: vscode.Uri,
  position: vscode.Position,
  onFailure: () => void,
): Promise<readonly T[]> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      vscode.commands.executeCommand<readonly T[]>(command, uri, position),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), LOOKUP_TIMEOUT_MS);
      }),
    ]);
    if (result === null) {
      onFailure();
    }
    return result ?? [];
  } catch {
    onFailure();
    return [];
  } finally {
    clearTimeout(timer);
  }
}

function relativeWorkspacePath(root: string, file: string): string | undefined {
  const relative = path.relative(root, file);
  if (
    relative === '' ||
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    return undefined;
  }
  return relative.split(path.sep).join('/');
}

// 定義候補の上限後も、別名のリンク経由で呼び出し元を指す定義はテスト検索に使う。
// 同じパスを繰り返し解決せず、プロバイダーの返却順で採用する。
async function findSourceSites(
  sites: readonly Site[],
  root: string,
  sourcePath: string,
  limit: number,
  onReadError: (error: unknown) => void,
): Promise<Site[]> {
  const matches = new Map<string, Promise<boolean>>();
  const result: Site[] = [];
  for (let i = 0; i < sites.length; i += PATH_BATCH_SIZE) {
    const batch = sites
      .slice(i, i + PATH_BATCH_SIZE)
      .filter(
        ({ uri }) => uri.scheme === 'file' && relativeWorkspacePath(root, uri.fsPath) !== undefined,
      );
    const same = await Promise.all(
      batch.map(({ uri }) => {
        const file = uri.fsPath;
        let match = matches.get(file);
        if (!match) {
          match = realpath(file).then(
            (resolved) => resolved === sourcePath,
            (error) => {
              onReadError(error);
              return false;
            },
          );
          matches.set(file, match);
        }
        return match;
      }),
    );
    result.push(...batch.filter((_, j) => same[j]));
    if (result.length >= limit) {
      break;
    }
  }
  return result.slice(0, limit);
}

async function candidatesFor(
  sites: readonly Site[],
  sourcePath: string,
  root: string,
  realRoot: string,
  kind: '定義' | '関連テスト',
  onReadError: (error: unknown) => void,
) {
  const sameSourceSites: Site[] = [];
  const candidates = new Map<string, Candidate & { site: Site }>();
  for (const [index, site] of sites.entries()) {
    const { uri, range } = site;
    if (candidates.size === MAX_SITES) {
      if (kind === '定義' && sameSourceSites.length < MAX_SITES) {
        const remaining = await findSourceSites(
          sites.slice(index),
          root,
          sourcePath,
          MAX_SITES - sameSourceSites.length,
          onReadError,
        );
        sameSourceSites.push(...remaining);
      }
      break;
    }
    if (uri.scheme !== 'file') {
      continue;
    }
    const relative = relativeWorkspacePath(root, uri.fsPath);
    if (relative === undefined || (kind === '関連テスト' && !TEST_PATH.test(relative))) {
      continue;
    }
    try {
      const resolved = await realpath(uri.fsPath);
      if (relativeWorkspacePath(realRoot, resolved) === undefined) {
        continue;
      }
      if (resolved === sourcePath) {
        if (kind === '定義' && sameSourceSites.length < MAX_SITES) {
          sameSourceSites.push(site);
        }
        continue;
      }
      // 検査したリンクが差し替わっても、開くのは検査時点の実体に限る。
      const target = resolved === uri.fsPath ? uri : vscode.Uri.file(resolved);
      const document = await vscode.workspace.openTextDocument(target);
      if ((await realpath(target.fsPath)) !== resolved) {
        onReadError(new Error('参照先の変更'));
        continue;
      }
      const version = document.version;
      const valid = document.validateRange(range);
      const lines = computeSelectionLineRange(
        valid.start.line,
        valid.end.line,
        valid.end.character,
      );
      if (kind === '関連テスト') {
        // 参照行の前後にあるテスト名やアサーションも候補範囲に含める。
        lines.startLine = Math.max(1, lines.startLine - 3);
        lines.endLine = Math.min(document.lineCount, lines.endLine + 3);
      }
      // 前置きが長い場合は定義名・参照行から取り直す。対象自体が入らない候補は出さない。
      const anchor = site.anchor;
      const focusEnd =
        site.selectionEnd ?? (range.start.line === range.end.line ? range.end : anchor);
      const requiredEnd = Math.max(document.offsetAt(anchor) + 1, document.offsetAt(focusEnd));
      if (
        anchor.line + 1 > lines.startLine + MAX_LINES - 1 ||
        requiredEnd >
          document.offsetAt(document.lineAt(lines.startLine - 1).range.start) + MAX_SNIPPET_CHARS
      ) {
        lines.startLine = anchor.line + 1;
      }
      if (lines.startLine > lines.endLine || anchor.line < lines.startLine - 1) {
        continue;
      }
      lines.endLine = Math.min(lines.endLine, lines.startLine + MAX_LINES - 1);
      const first = document.lineAt(lines.startLine - 1).range.start;
      const start = document.offsetAt(first);
      const end = document.offsetAt(document.lineAt(lines.endLine - 1).range.end);
      const stop = document.positionAt(Math.min(end, start + MAX_SNIPPET_CHARS));
      lines.endLine = computeSelectionLineRange(first.line, stop.line, stop.character).endLine;
      const snippet = document
        .getText(new vscode.Range(first, stop))
        .replace(/[\uD800-\uDBFF]$/u, '');
      if (snippet.trim() === '' || start + snippet.length < requiredEnd) {
        continue;
      }
      const displayPath = relative.replace(/[\r\n]/gu, ' ');
      const label = formatSelectionHeader(displayPath, lines);
      const key = formatSelectionHeader(relative, lines);
      // 末尾の改行だけが範囲外なら全行を含む。文字数制限で行の途中までの場合は除く。
      const reachesEnd =
        lines.endLine === document.lineCount ||
        (lines.endLine + 1 === document.lineCount && document.lineAt(lines.endLine).range.isEmpty);
      const allLines = start === 0 && snippet.length === end && reachesEnd;
      const coverage = allLines ? '（全行）' : '';
      candidates.set(key, {
        document,
        version,
        path: uri.fsPath,
        resolved,
        label,
        description: kind + coverage,
        payload: `${label}${coverage}\n${snippet}${end > start + MAX_SNIPPET_CHARS ? '…' : ''}`,
        site,
      });
    } catch (error) {
      onReadError(error);
    }
  }
  return { items: [...candidates.values()], sameSourceSites };
}

// 定義プロバイダーが返したファイルだけを対象に、相対importの表記と照合する。
function matchesImport(target: string, file: string): boolean {
  if (file === target) {
    return true;
  }
  const stem = file.replace(/\.(?:[cm]?[jt]s|[jt]sx)$/u, '');
  if (stem === target || stem === path.join(target, 'index')) {
    return true;
  }
  // TypeScriptでは出力後の拡張子でソースを参照することがある。
  return file.replace(/\.([cm]?)tsx?$/u, '.$1js') === target;
}

async function importCandidate(
  source: vscode.TextDocument,
  position: vscode.Position,
  root: string,
  realRoot: string,
  definitions: readonly Site[],
  onReadError: (error: unknown) => void,
): Promise<Candidate | undefined> {
  if (
    definitions.length === 0 ||
    !IMPORT_LANGUAGES.has(source.languageId) ||
    source.uri.scheme !== 'file'
  ) {
    return undefined;
  }
  const file = source.uri.fsPath;
  const relative = relativeWorkspacePath(root, file);
  const word = source.getWordRangeAtPosition(position);
  if (!relative || !word) {
    return undefined;
  }
  const name = source.getText(word);
  const limit = Math.min(position.line, MAX_IMPORT_LINES);
  for (let line = 0; line < limit; line++) {
    const text = source.lineAt(line).text;
    // 先頭のimport群だけを見る。コメントや文字列内の例を候補にしない。
    if (text.length > MAX_IMPORT_LINE_CHARS) {
      break;
    }
    if (text.trim() === '' || text.trimStart().startsWith('//')) {
      continue;
    }
    const match = NAMED_IMPORT.exec(text);
    if (!match) {
      break;
    }
    if ((match[2] ?? match[1]) !== name) {
      continue;
    }
    const target = path.resolve(path.dirname(file), match[4]!);
    if (!definitions.some(({ uri }) => matchesImport(target, uri.fsPath))) {
      continue;
    }
    const resolved = await realpath(file).catch((error: unknown) => {
      onReadError(error);
      return undefined;
    });
    if (!resolved || !relativeWorkspacePath(realRoot, resolved)) {
      return undefined;
    }
    const displayPath = relative.replace(/[\r\n]/gu, ' ');
    const lines = { startLine: line + 1, endLine: line + 1 };
    return {
      document: source,
      version: source.version,
      path: file,
      resolved,
      label: formatSelectionHeader(displayPath, lines),
      description: '呼び出し元のimport',
      detail: text,
      payload: buildSelectionPayload(displayPath, lines, text),
    };
  }
  return undefined;
}

export async function chooseRelatedContext(
  document: vscode.TextDocument,
  position: vscode.Position,
  folder: vscode.WorkspaceFolder,
  destination: string,
  isCurrent: () => boolean,
  emptyMessage?: string,
): Promise<RelatedSelection | undefined> {
  const root = folder.uri.fsPath;
  let lookupFailed = false;
  const onLookupFailure = () => {
    lookupFailed = true;
  };
  let readFailed = false;
  const onReadError = (error: unknown) => {
    // 定義検索の直後に削除されたファイルだけは、従来どおり候補から外す。
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code !== 'ENOENT' && code !== 'FileNotFound') {
      readFailed = true;
    }
  };
  const [realRoot, sourcePath] = await Promise.all([
    realpath(root).catch(() => undefined),
    realpath(document.uri.fsPath).catch(() => undefined),
  ]);
  if (!realRoot || !sourcePath || !relativeWorkspacePath(realRoot, sourcePath)) {
    void vscode.window.showInformationMessage(
      '作業フォルダー内のファイルを確認できず、関連資料を取得できませんでした。',
    );
    return [];
  }
  const locations = await lookup<vscode.Location | vscode.LocationLink>(
    'vscode.executeDefinitionProvider',
    document.uri,
    position,
    onLookupFailure,
  );
  const sites = locations.map((location): Site => {
    if ('targetUri' in location) {
      return {
        uri: location.targetUri,
        range: location.targetRange,
        anchor: (location.targetSelectionRange ?? location.targetRange).start,
        ...(location.targetSelectionRange && { selectionEnd: location.targetSelectionRange.end }),
      };
    }
    return { uri: location.uri, range: location.range, anchor: location.range.start };
  });
  const { items: definitions, sameSourceSites } = await candidatesFor(
    sites,
    sourcePath,
    root,
    realRoot,
    '定義',
    onReadError,
  );
  // 同じ実体を指す定義は候補に出さず、テストを探す起点には使う。
  const referenceSites = [...definitions.map(({ site }) => site), ...sameSourceSites];
  const references = await Promise.all(
    referenceSites.map((site) =>
      lookup<vscode.Location>(
        'vscode.executeReferenceProvider',
        site.uri,
        site.anchor,
        onLookupFailure,
      ),
    ),
  );
  const { items: tests } = await candidatesFor(
    references
      .flat()
      .map(({ uri, range }) => ({ uri, range, anchor: range.start, selectionEnd: range.end })),
    sourcePath,
    root,
    realRoot,
    '関連テスト',
    onReadError,
  );
  if (!isCurrent()) {
    return undefined;
  }
  const imported = await importCandidate(
    document,
    position,
    root,
    realRoot,
    definitions.map(({ site }) => site),
    onReadError,
  );
  if (!isCurrent()) {
    return undefined;
  }
  if (lookupFailed) {
    void vscode.window.showInformationMessage(
      '定義または参照の検索を完了できませんでした。時間をおいて再試行してください。',
    );
  }
  if (readFailed) {
    void vscode.window.showInformationMessage(
      '一部の関連資料を読み込めませんでした。ファイルの状態と読み取り権限を確認してください。',
    );
  }
  const items: Candidate[] = [...definitions, ...tests];
  if (imported) {
    items.push(imported);
  }
  if (items.length === 0) {
    if (!lookupFailed && !readFailed && emptyMessage) {
      void vscode.window.showInformationMessage(emptyMessage);
    }
    return [];
  }
  const selected = await vscode.window.showQuickPick(items, {
    canPickMany: true,
    title: `添付先: ${destination}`,
    placeHolder: '添付する行範囲を選択',
  });
  return selected && (await selectionIsCurrent(selected)) ? selected : undefined;
}
