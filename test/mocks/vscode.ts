/** VS Codeの代わり。テストで使う分だけを、本物と同じ形で置く。 */
import { vi } from 'vitest';

export class Uri {
  private constructor(
    readonly scheme: string,
    readonly fsPath: string,
    readonly authority = '',
    readonly query = '',
  ) {}
  static from(parts: { scheme: string; path: string; query: string }): Uri {
    return new Uri(parts.scheme, parts.path, '', parts.query);
  }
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
export class RelativePattern {
  constructor(
    readonly base: string,
    readonly pattern: string,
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
  private onView: () => void = () => undefined;
  readonly webview = {
    html: '',
    options: {} as unknown,
    cspSource: 'https://webview.test',
    asWebviewUri: (uri: Uri) => ({ toString: () => `https://webview.test${uri.fsPath}` }),
    postMessage: (message: unknown) => {
      if (this.isDisposed) throw new Error('Webview is disposed');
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
  onDidChangeViewState(listener: () => void) {
    this.onView = listener;
    return { dispose: () => undefined };
  }
  /** 前に出したか、隠したことにする。 */
  setView(view: { active: boolean; visible: boolean }): void {
    Object.assign(this, view);
    this.onView();
  }
  receive(message: unknown): void {
    this.onMessage(message);
  }
  dispose(): void {
    this.isDisposed = true;
    for (const listener of this.onDispose) listener();
  }
}

/** 選ぶ画面。`accept` で、行を選んだことにする。 */
export class FakeQuickPick {
  items: { label: string; description?: string; detail?: string }[] = [];
  activeItems: unknown[] = [];
  selectedItems: unknown[] = [];
  busy = false;
  title = '';
  placeholder = '';
  isHidden = false;
  private onAccept: () => unknown = () => undefined;
  private onHide: () => unknown = () => undefined;
  onDidAccept(listener: () => unknown): void {
    this.onAccept = listener;
  }
  onDidHide(listener: () => unknown): void {
    this.onHide = listener;
  }
  show(): void {}
  dispose(): void {}
  hide(): void {
    this.isHidden = true;
    this.onHide();
  }
  /** 名前を省くと、いちばん上を選ぶ。 */
  accept(label = this.items[0]?.label): void {
    const picked = this.items.filter((item) => item.label === label);
    if (picked.length !== 1) throw new Error(`選べる行が${picked.length}件ある: ${label}`);
    this.selectedItems = picked;
    this.onAccept();
  }
  get labels(): string[] {
    return this.items.map((item) => item.label);
  }
}
export const quickPicks: FakeQuickPick[] = [];
export const ProgressLocation = { Notification: 15 } as const;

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

export const terminals: { options: Record<string, unknown>; show: () => void }[] = [];
export const terminalListeners: Listener<unknown>[] = [];

export const ConfigurationTarget = { Global: 1, Workspace: 2, WorkspaceFolder: 3 };
/** 拡張機能が持つ値。同じ物を渡せば、ウィンドウを開き直したことになる。 */
export class FakeMemento {
  private readonly values = new Map<string, unknown>();
  get(name: string): unknown {
    return this.values.get(name);
  }
  update(name: string, value: unknown): Promise<void> {
    this.values.set(name, value);
    return Promise.resolve();
  }
}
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
  showErrorMessage: vi.fn((_text: string, ..._more: unknown[]) =>
    Promise.resolve(undefined as string | undefined),
  ),
  withProgress: vi.fn((_options: unknown, run: () => Promise<unknown>) => run()),
  createQuickPick: vi.fn(() => {
    const picker = new FakeQuickPick();
    quickPicks.push(picker);
    return picker;
  }),
  createTerminal: vi.fn((options: Record<string, unknown>) => {
    const terminal = { options, show: vi.fn() };
    terminals.push(terminal);
    return terminal;
  }),
  onDidCloseTerminal: (listener: Listener<unknown>) => {
    terminalListeners.push(listener);
    return { dispose: () => undefined };
  },
  showOpenDialog: vi.fn((_options?: unknown) => Promise.resolve(undefined as Uri[] | undefined)),
  showTextDocument: vi.fn((_uri: Uri, _options?: unknown) => Promise.resolve(undefined)),
};
export const workspace = {
  workspaceFolders: undefined as { uri: Uri }[] | undefined,
  workspaceFile: undefined as Uri | undefined,
  onDidChangeConfiguration: vi.fn(
    (_listener: (change: { affectsConfiguration(name: string): boolean }) => void) => ({
      dispose: vi.fn(),
    }),
  ),
  onDidChangeWorkspaceFolders: vi.fn((_listener: () => void) => ({ dispose: vi.fn() })),
  registerTextDocumentContentProvider: vi.fn((_scheme: string, _provider: unknown) => ({
    dispose: vi.fn(),
  })),
  getWorkspaceFolder: () => undefined,
  findFiles: vi.fn((_include: unknown, _exclude?: unknown, _max?: number) =>
    Promise.resolve([] as Uri[]),
  ),
  getConfiguration: () => ({
    get: (name: string) => settings.get(name),
    inspect: (name: string) => ({ globalValue: settings.get(name) }),
    update: (name: string, value: unknown, target?: unknown): Promise<void> => {
      // 読むのは利用者の設定だけなので、ほかへ書いても変わらない
      if (target !== ConfigurationTarget.Global) return Promise.resolve();
      if (value === undefined) settings.delete(name);
      else settings.set(name, value);
      return Promise.resolve();
    },
  }),
};
export const openExternal = vi.fn((_uri: Uri) => Promise.resolve(true));
export const env = {
  remoteName: undefined as string | undefined,
  openExternal,
  clipboard: { writeText: vi.fn((_text: string) => Promise.resolve()) },
};
export const commands = {
  executeCommand: vi.fn((_name: string, ..._args: unknown[]) => Promise.resolve(undefined)),
  registerCommand: vi.fn((_name: string, _run: (...args: unknown[]) => unknown) => ({
    dispose: vi.fn(),
  })),
};
