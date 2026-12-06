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
const MAX_LINES = 12;
const MAX_CHARS = 2000;
const TEST_PATH =
  /(?:^|\/)(?:__tests__|tests?|specs?)(?:\/|$)|[._-](?:test|spec)[._-]|(?:^|\/)test_/u;

type Site = {
  uri: vscode.Uri;
  range: vscode.Range;
  anchor: vscode.Position;
};

type Candidate = vscode.QuickPickItem & { payload: string };

async function lookup<T>(command: string, uri: vscode.Uri, position: vscode.Position) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return (
      (await Promise.race([
        vscode.commands.executeCommand<readonly T[]>(command, uri, position),
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), LOOKUP_TIMEOUT_MS);
        }),
      ])) ?? []
    );
  } catch {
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

async function candidatesFor(
  sites: readonly Site[],
  source: vscode.TextDocument,
  root: string,
  realRoot: string,
  kind: '定義' | '関連テスト',
) {
  const candidates = new Map<string, Candidate & { site: Site }>();
  for (const site of sites) {
    const { uri, range } = site;
    if (uri.scheme !== 'file' || uri.fsPath === source.uri.fsPath) {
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
      const document = await vscode.workspace.openTextDocument(uri);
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
      lines.endLine = Math.min(lines.endLine, lines.startLine + MAX_LINES - 1);
      const first = document.lineAt(lines.startLine - 1).range.start;
      const start = document.offsetAt(first);
      const end = document.offsetAt(document.lineAt(lines.endLine - 1).range.end);
      const stop = document.positionAt(Math.min(end, start + MAX_CHARS));
      lines.endLine = computeSelectionLineRange(first.line, stop.line, stop.character).endLine;
      const snippet = document
        .getText(new vscode.Range(first, stop))
        .replace(/[\uD800-\uDBFF]$/u, '');
      if (snippet.trim() === '') {
        continue;
      }
      const displayPath = relative.replace(/[\r\n]/gu, ' ');
      const label = formatSelectionHeader(displayPath, lines);
      const key = formatSelectionHeader(relative, lines);
      candidates.set(key, {
        label,
        description: kind,
        payload: buildSelectionPayload(
          displayPath,
          lines,
          end > start + MAX_CHARS ? `${snippet}…` : snippet,
        ),
        site,
      });
      if (candidates.size === MAX_SITES) {
        break;
      }
    } catch {
      // 言語サービスの結果に、すでに削除されたファイルが含まれることがある。
    }
  }
  return [...candidates.values()];
}

export async function chooseRelatedContext(
  document: vscode.TextDocument,
  position: vscode.Position,
  folder: vscode.WorkspaceFolder,
  destination: string,
  isCurrent: () => boolean,
): Promise<readonly string[] | undefined> {
  const root = folder.uri.fsPath;
  const realRoot = await realpath(root).catch(() => undefined);
  if (realRoot === undefined) {
    return [];
  }
  const locations = await lookup<vscode.Location | vscode.LocationLink>(
    'vscode.executeDefinitionProvider',
    document.uri,
    position,
  );
  const sites = locations.map((location): Site => {
    if ('targetUri' in location) {
      return {
        uri: location.targetUri,
        range: location.targetRange,
        anchor: (location.targetSelectionRange ?? location.targetRange).start,
      };
    }
    return { uri: location.uri, range: location.range, anchor: location.range.start };
  });
  const definitions = await candidatesFor(sites, document, root, realRoot, '定義');
  // 同一ファイルの定義は候補に出さず、別ファイルのテストを探す起点には使う。
  const referenceSites = [
    ...definitions.map(({ site }) => site),
    ...sites
      .filter(({ uri }) => uri.scheme === 'file' && uri.fsPath === document.uri.fsPath)
      .slice(0, MAX_SITES),
  ];
  const references = await Promise.all(
    referenceSites.map((site) =>
      lookup<vscode.Location>('vscode.executeReferenceProvider', site.uri, site.anchor),
    ),
  );
  const tests = await candidatesFor(
    references.flat().map(({ uri, range }) => ({ uri, range, anchor: range.start })),
    document,
    root,
    realRoot,
    '関連テスト',
  );
  if (!isCurrent()) {
    return undefined;
  }
  const items = [...definitions, ...tests];
  if (items.length === 0) {
    return [];
  }
  const selected = await vscode.window.showQuickPick(items, {
    canPickMany: true,
    title: `添付先: ${destination}`,
    placeHolder: '添付する定義・関連テストの行範囲を選択',
  });
  return selected?.map((item) => item.payload);
}
