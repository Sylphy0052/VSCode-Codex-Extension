import * as path from 'node:path';
import * as vscode from 'vscode';
import { buildSelectionPayload, computeSelectionLineRange } from '../util/editorSelection';
import type { ChatViewManager } from './chatView';

const INSERT_DIAGNOSTIC = 'codex.insertDiagnosticDraft';
const MAX_CODE_LINES = 12;
const MAX_CODE_CHARS = 4000;
const MAX_MESSAGE_CHARS = 1600;
const MAX_DEFINITION_SITES = 3;
const DEFINITION_TIMEOUT_MS = 1500;

export function registerDiagnosticDraft(
  context: vscode.ExtensionContext,
  chat: ChatViewManager,
): void {
  // 同じURIを開き直して文書バージョンが一致しても、元のクイックフィックスは使わせない。
  const documentIds = new WeakMap<vscode.TextDocument, number>();
  let nextDocumentId = 0;
  context.subscriptions.push(
    vscode.languages.registerCodeActionsProvider(
      { scheme: 'file' },
      {
        provideCodeActions(document, _range, actionContext) {
          if (
            actionContext.diagnostics.length === 0 ||
            vscode.workspace.getWorkspaceFolder(document.uri) === undefined
          ) {
            return [];
          }
          const documentId = documentIds.get(document) ?? ++nextDocumentId;
          documentIds.set(document, documentId);
          return actionContext.diagnostics.map((diagnostic) => {
            const title = `Codexの入力欄に追加: ${excerpt(diagnostic.message.replace(/\s+/gu, ' '), 80)}`;
            const action = new vscode.CodeAction(title, vscode.CodeActionKind.QuickFix);
            action.diagnostics = [diagnostic];
            action.command = {
              command: INSERT_DIAGNOSTIC,
              title,
              arguments: [documentId, document.version, diagnosticKey(diagnostic)],
            };
            return action;
          });
        },
      },
      { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix] },
    ),
    vscode.commands.registerCommand(
      INSERT_DIAGNOSTIC,
      async (documentId: unknown, version: unknown, key: unknown) => {
        if (
          typeof documentId !== 'number' ||
          typeof version !== 'number' ||
          typeof key !== 'string'
        ) {
          return;
        }
        // 診断を取得した時点で開いていた文書だけを対象にする。
        const document = vscode.workspace.textDocuments.find(
          (candidate) => documentIds.get(candidate) === documentId,
        );
        const folder =
          document === undefined ? undefined : vscode.workspace.getWorkspaceFolder(document.uri);
        if (document === undefined || folder === undefined) {
          return;
        }
        const findDiagnostic = () => {
          const diagnostic =
            !document.isClosed && document.version === version
              ? vscode.languages
                  .getDiagnostics(document.uri)
                  .find((item) => diagnosticKey(item) === key)
              : undefined;
          if (diagnostic === undefined) {
            void vscode.window.showInformationMessage(
              '診断が更新されました。クイックフィックスを開き直してください',
            );
          }
          return diagnostic;
        };
        const diagnostic = findDiagnostic();
        if (diagnostic === undefined) {
          return;
        }

        const cwd = folder.uri.fsPath;
        const insertInActiveChat = chat.getActiveComposerDraftTarget(cwd);
        const definitions = await findDefinitionSites(document, diagnostic.range, folder);
        const current = findDiagnostic();
        if (current === undefined) {
          return;
        }
        const draft = buildDraft(document, current, definitions);
        if (insertInActiveChat?.(draft)) {
          return;
        }
        const threadId = await chat.openNew(cwd);
        if (threadId === undefined) {
          return;
        }
        if (findDiagnostic() !== undefined && !chat.insertComposerDraft(threadId, draft)) {
          void vscode.window.showInformationMessage('Codexの入力欄に診断を追加できませんでした');
        }
      },
    ),
  );
}

function diagnosticKey(diagnostic: vscode.Diagnostic): string {
  const { range, message, source, severity, code } = diagnostic;
  return JSON.stringify([
    range.start.line,
    range.start.character,
    range.end.line,
    range.end.character,
    message,
    source,
    severity,
    typeof code === 'object' ? code.value : code,
  ]);
}

async function findDefinitionSites(
  document: vscode.TextDocument,
  range: vscode.Range,
  folder: vscode.WorkspaceFolder,
): Promise<string[]> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let definitions: readonly (vscode.Location | vscode.LocationLink)[] | undefined;
  try {
    definitions = await Promise.race([
      vscode.commands.executeCommand<readonly (vscode.Location | vscode.LocationLink)[]>(
        'vscode.executeDefinitionProvider',
        document.uri,
        document.validateRange(range).start,
      ),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), DEFINITION_TIMEOUT_MS);
      }),
    ]);
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }

  const paths = new Set<string>();
  for (const definition of definitions ?? []) {
    const isLink = 'targetUri' in definition;
    const uri = isLink ? definition.targetUri : definition.uri;
    if (uri.scheme !== 'file') {
      continue;
    }
    const relative = path.relative(folder.uri.fsPath, uri.fsPath);
    if (
      relative === '' ||
      relative === '..' ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative)
    ) {
      continue;
    }
    const target = isLink
      ? (definition.targetSelectionRange ?? definition.targetRange)
      : definition.range;
    const displayPath = relative
      .split(path.sep)
      .join('/')
      .replace(/[\r\n]/gu, ' ');
    paths.add(`${displayPath}:${target.start.line + 1}`);
    if (paths.size === MAX_DEFINITION_SITES) {
      break;
    }
  }
  return [...paths];
}

function buildDraft(
  document: vscode.TextDocument,
  diagnostic: vscode.Diagnostic,
  definitions: readonly string[],
): string {
  const { start, end } = document.validateRange(diagnostic.range);
  const lines = computeSelectionLineRange(start.line, end.line, end.character);
  const lastLine = Math.min(lines.endLine, lines.startLine + MAX_CODE_LINES - 1);
  const first = new vscode.Position(start.line, 0);
  const last = document.lineAt(lastLine - 1).range.end;
  const firstOffset = document.offsetAt(first);
  const diagnosticOffset = document.offsetAt(start);
  const startOffset = Math.max(firstOffset, diagnosticOffset - Math.floor(MAX_CODE_CHARS / 2));
  const endOffset = Math.min(document.offsetAt(last), startOffset + MAX_CODE_CHARS);
  const codeRange = new vscode.Range(
    document.positionAt(startOffset),
    document.positionAt(endOffset),
  );
  const snippet = document.getText(codeRange).replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/gu, '');
  const prefix = startOffset > firstOffset ? '（冒頭のコードを省略）\n' : '';
  const suffix =
    codeRange.end.isBefore(last) || lastLine < lines.endLine ? '\n（以降のコードを省略）' : '';
  const message = excerpt(diagnostic.message, MAX_MESSAGE_CHARS);
  const definitionList = definitions.length ? `\n定義先:\n${definitions.join('\n')}` : '';
  return buildSelectionPayload(
    vscode.workspace.asRelativePath(document.uri, false),
    lines,
    `診断: ${message}${definitionList}\n該当コード:\n${prefix}${snippet}${suffix}`,
  );
}

function excerpt(text: string, maxChars: number): string {
  return text.length <= maxChars
    ? text
    : `${text.slice(0, maxChars).replace(/[\uD800-\uDBFF]$/u, '')}…`;
}
