import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExtensionContext } from 'vscode';
import { registerDiagnosticDraft } from '../../src/view/diagnosticDraft';
import type { ChatViewManager } from '../../src/view/chatView';

const api = vi.hoisted(() => ({
  registerCodeActionsProvider: vi.fn(),
  getDiagnostics: vi.fn(),
  registerCommand: vi.fn(),
  executeCommand: vi.fn(),
  getWorkspaceFolder: vi.fn(),
  showInformationMessage: vi.fn(),
  textDocuments: [] as unknown[],
}));

const { Position, Range } = vi.hoisted(() => {
  class Position {
    constructor(
      readonly line: number,
      readonly character: number,
    ) {}

    isBefore(other: Position): boolean {
      return (
        this.line < other.line || (this.line === other.line && this.character < other.character)
      );
    }
  }

  class Range {
    constructor(
      readonly start: Position,
      readonly end: Position,
    ) {}
  }

  return { Position, Range };
});

vi.mock('vscode', () => ({
  Position,
  Range,
  CodeAction: class {},
  CodeActionKind: { QuickFix: 'quickfix' },
  languages: api,
  commands: api,
  window: api,
  workspace: { ...api, asRelativePath: () => 'example.ts' },
}));

function file(fsPath: string) {
  return { scheme: 'file', fsPath };
}

function location(fsPath: string, line: number) {
  const start = new Position(line, 0);
  return { uri: file(fsPath), range: new Range(start, start) };
}

const source = 'const value = missing;';
const uri = file('/repo/example.ts');
const range = new Range(new Position(0, 14), new Position(0, 21));
const diagnostic = { range, message: 'missingが定義されていません', severity: 0 };
const document = {
  uri,
  isClosed: false,
  version: 1,
  validateRange: (value: InstanceType<typeof Range>) => value,
  lineAt: () => ({ range: { end: new Position(0, source.length) } }),
  offsetAt: (position: InstanceType<typeof Position>) => position.character,
  positionAt: (offset: number) => new Position(0, offset),
  getText: () => source,
};

const insert = vi.fn(() => true);
const chat = {
  getActiveComposerDraftTarget: vi.fn(() => insert),
  openNew: vi.fn(),
};

function quickFix() {
  registerDiagnosticDraft(
    { subscriptions: [] } as unknown as ExtensionContext,
    chat as unknown as ChatViewManager,
  );
  const provider = api.registerCodeActionsProvider.mock.lastCall?.[1];
  const [action] = provider.provideCodeActions(document, range, { diagnostics: [diagnostic] });
  const command = api.registerCommand.mock.lastCall?.[1];
  return () => command(...action.command.arguments);
}

describe('診断の下書き', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    api.textDocuments.splice(0, api.textDocuments.length, document);
    api.getWorkspaceFolder.mockImplementation((candidate) => ({
      uri: file(candidate.fsPath.startsWith('/repo/pkg/') ? '/repo/pkg' : '/repo'),
    }));
    api.getDiagnostics.mockReturnValue([diagnostic]);
  });

  it('作業フォルダ配下の定義先を最大3件、検索開始時の下書きに追記する', async () => {
    const laterInsert = vi.fn(() => true);
    api.executeCommand.mockImplementation(async () => {
      chat.getActiveComposerDraftTarget.mockReturnValue(laterInsert);
      return [
        location('/repo-other/outside.ts', 0),
        location('/repo/pkg/one.ts', 4),
        location('/repo/pkg/one.ts', 4),
        {
          targetUri: file('/repo/two.ts'),
          targetRange: location('/repo/two.ts', 9).range,
          targetSelectionRange: location('/repo/two.ts', 11).range,
        },
        location('/repo/three.ts', 0),
        location('/repo/four.ts', 0),
      ];
    });

    await quickFix()();

    expect(api.executeCommand).toHaveBeenCalledWith(
      'vscode.executeDefinitionProvider',
      uri,
      range.start,
    );
    expect(chat.getActiveComposerDraftTarget).toHaveBeenCalledExactlyOnceWith('/repo');
    expect(insert).toHaveBeenCalledExactlyOnceWith(
      `example.ts:1-1\n診断: ${diagnostic.message}\n定義先:\npkg/one.ts:5\ntwo.ts:12\nthree.ts:1\n該当コード:\n${source}`,
    );
    expect(laterInsert).not.toHaveBeenCalled();
    expect(chat.openNew).not.toHaveBeenCalled();
  });

  it('定義の検索が失敗しても診断とコードを追記する', async () => {
    api.executeCommand.mockRejectedValue(new Error('provider failed'));

    await quickFix()();

    expect(insert).toHaveBeenCalledExactlyOnceWith(
      `example.ts:1-1\n診断: ${diagnostic.message}\n該当コード:\n${source}`,
    );
  });

  it('定義の検索中に診断が更新されたら下書きを追記しない', async () => {
    api.executeCommand.mockImplementation(async () => {
      api.getDiagnostics.mockReturnValue([]);
      return [location('/repo/definition.ts', 0)];
    });

    await quickFix()();

    expect(api.showInformationMessage).toHaveBeenCalledWith(
      '診断が更新されました。クイックフィックスを開き直してください',
    );
    expect(insert).not.toHaveBeenCalled();
    expect(chat.openNew).not.toHaveBeenCalled();
  });
});
