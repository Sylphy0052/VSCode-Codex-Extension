/** VS Codeの代わり。テストで使う分だけを、本物と同じ形で置く。 */
import { vi } from 'vitest';

export class Uri {
  private constructor(
    readonly scheme: string,
    readonly fsPath: string,
  ) {}
  static file(path: string): Uri {
    return new Uri('file', path);
  }
  static joinPath(base: Uri, ...parts: string[]): Uri {
    return new Uri(base.scheme, [base.fsPath, ...parts].join('/'));
  }
  toString(): string {
    return `${this.scheme}://${this.fsPath}`;
  }
}

export const ViewColumn = { Active: -1, Beside: -2 } as const;

export function fakePanel(viewType: string, title: string) {
  return {
    viewType,
    title,
    webview: {
      html: '',
      cspSource: 'https://webview.test',
      asWebviewUri: (uri: Uri) => ({ toString: () => `https://webview.test${uri.fsPath}` }),
    },
  };
}

export const window = {
  createWebviewPanel: vi.fn(
    (viewType: string, title: string, _column?: unknown, _options?: unknown) =>
      fakePanel(viewType, title),
  ),
};

export const commands = {
  registerCommand: vi.fn((_name: string, _run: (...args: unknown[]) => unknown) => ({
    dispose: vi.fn(),
  })),
};
