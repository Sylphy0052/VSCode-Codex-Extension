/** VS Codeの代わり。テストで使う分だけを、本物と同じ形で置く。 */
import { vi } from 'vitest';

export class Uri {
  private constructor(
    readonly scheme: string,
    readonly fsPath: string,
    readonly authority = '',
  ) {}
  static file(path: string): Uri {
    return new Uri('file', path);
  }
  static parse(text: string): Uri {
    const [, scheme = '', authority = ''] = /^([^:]*):(?:\/\/([^/]*))?/.exec(text) ?? [];
    return new Uri(scheme, text, authority);
  }
  static joinPath(base: Uri, ...parts: string[]): Uri {
    return new Uri(base.scheme, [base.fsPath, ...parts].join('/'));
  }
  toString(): string {
    return `${this.scheme}://${this.fsPath}`;
  }
}
export class Position {
  constructor(
    readonly line: number,
    readonly character: number,
  ) {}
}
export class Range {
  constructor(
    readonly start: Position,
    readonly end: Position,
  ) {}
}
export const ViewColumn = { Active: -1, Beside: -2, One: 1 } as const;

type Listener<T> = (value: T) => unknown;

/** 画面のタブ。`receive` で、画面から届いたことにする。 */
export class FakePanel {
  readonly posted: unknown[] = [];
  isDisposed = false;
  viewColumn: number | undefined;
  active = false;
  visible = true;
  reveal = vi.fn();
  private onMessage: Listener<unknown> = () => undefined;
  private onDispose: (() => unknown)[] = [];
  readonly webview = {
    html: '',
    options: {} as unknown,
    cspSource: 'https://webview.test',
    asWebviewUri: (uri: Uri) => ({ toString: () => `https://webview.test${uri.fsPath}` }),
    postMessage: (message: unknown) => {
      this.posted.push(structuredClone(message));
      return Promise.resolve(true);
    },
    onDidReceiveMessage: (listener: Listener<unknown>) => {
      this.onMessage = listener;
      return { dispose: () => undefined };
    },
  };
  constructor(
    readonly viewType: string,
    public title: string,
  ) {}
  onDidDispose(listener: () => unknown) {
    this.onDispose.push(listener);
    return { dispose: () => undefined };
  }
  receive(message: unknown): void {
    this.onMessage(message);
  }
  dispose(): void {
    this.isDisposed = true;
    for (const listener of this.onDispose) listener();
  }
}

export const panels: FakePanel[] = [];
export const serializers = new Map<
  string,
  { deserializeWebviewPanel(panel: FakePanel, state: unknown): Promise<void> }
>();

/** サイドバーの画面。 */
export class FakeView {
  readonly panel = new FakePanel('view', '');
  readonly webview = this.panel.webview;
  badge: { value: number; tooltip: string } | undefined;
  onDidDispose = (listener: () => unknown) => this.panel.onDidDispose(listener);
}
export const viewProviders = new Map<string, { resolveWebviewView(view: FakeView): void }>();
export const StatusBarAlignment = { Left: 1, Right: 2 } as const;
export class FakeStatusBarItem {
  name = '';
  text = '';
  tooltip = '';
  command = '';
  accessibilityInformation: { label: string } | undefined;
  isShown = false;
  show(): void {
    this.isShown = true;
  }
  dispose(): void {
    this.isShown = false;
  }
}
export const statusBarItems: FakeStatusBarItem[] = [];

/** ウィンドウごとの、前に出たことの受け手。開いた順。 */
export const focusListeners: Listener<{ focused: boolean }>[] = [];
/** 設定の値。 */
export const settings = new Map<string, unknown>();

export const window = {
  state: { focused: false },
  onDidChangeWindowState: (listener: Listener<{ focused: boolean }>) => {
    focusListeners.push(listener);
    return { dispose: () => undefined };
  },
  registerWebviewViewProvider: vi.fn((id: string, provider: never) => {
    viewProviders.set(id, provider);
    return { dispose: vi.fn() };
  }),
  createStatusBarItem: vi.fn((_id: string, _alignment?: number) => {
    const item = new FakeStatusBarItem();
    statusBarItems.push(item);
    return item;
  }),
  activeTextEditor: undefined,
  createWebviewPanel: vi.fn(
    (viewType: string, title: string, _column?: unknown, _options?: unknown) => {
      const panel = new FakePanel(viewType, title);
      panels.push(panel);
      return panel;
    },
  ),
  registerWebviewPanelSerializer: vi.fn((type: string, serializer: never) => {
    serializers.set(type, serializer);
    return { dispose: vi.fn() };
  }),
  showWarningMessage: vi.fn((_text: string, ..._more: unknown[]) =>
    Promise.resolve(undefined as string | undefined),
  ),
  showInformationMessage: vi.fn((_text: string, ..._more: unknown[]) =>
    Promise.resolve(undefined as string | undefined),
  ),
  showQuickPick: vi.fn((items: unknown[]) => Promise.resolve(items[0])),
  showOpenDialog: vi.fn((_options?: unknown) => Promise.resolve(undefined as Uri[] | undefined)),
  showTextDocument: vi.fn((_uri: Uri, _options?: unknown) => Promise.resolve(undefined)),
};
export const workspace = {
  workspaceFolders: undefined as { uri: Uri }[] | undefined,
  workspaceFile: undefined as Uri | undefined,
  onDidChangeWorkspaceFolders: vi.fn((_listener: () => void) => ({ dispose: vi.fn() })),
  getWorkspaceFolder: () => undefined,
  getConfiguration: () => ({ get: (name: string) => settings.get(name) }),
};
export const openExternal = vi.fn((_uri: Uri) => Promise.resolve(true));
export const env = {
  openExternal,
  clipboard: { writeText: vi.fn((_text: string) => Promise.resolve()) },
};
export const commands = {
  executeCommand: vi.fn((_name: string, ..._args: unknown[]) => Promise.resolve(undefined)),
  registerCommand: vi.fn((_name: string, _run: (...args: unknown[]) => unknown) => ({
    dispose: vi.fn(),
  })),
};
