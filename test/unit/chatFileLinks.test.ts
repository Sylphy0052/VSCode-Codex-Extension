import { afterEach, describe, expect, it, vi } from 'vitest';
import * as vscodeMock from '../mocks/vscode';
import { __mock } from '../mocks/vscode';
import { openChatFileLink } from '../../src/view/chatShared';

const run = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:child_process')>();
  const { promisify } = await import('node:util');
  return { ...original, execFile: Object.assign(vi.fn(), { [promisify.custom]: run }) };
});
vi.mock('node:fs/promises', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs/promises')>()),
  stat: async () => ({ isFile: () => true }),
}));

type WritableVscodeMock = typeof vscodeMock & {
  Uri: typeof vscodeMock.Uri & {
    parse: (value: string) => { scheme: string; fsPath: string; path: string; fragment: string };
  };
  commands: {
    executeCommand: (command: string, ...args: unknown[]) => Promise<undefined>;
  };
};

const writableMock = vscodeMock as WritableVscodeMock;
const originalParse = writableMock.Uri.parse;
const originalExecuteCommand = writableMock.commands.executeCommand;

afterEach(() => {
  writableMock.Uri.parse = originalParse;
  writableMock.commands.executeCommand = originalExecuteCommand;
  Reflect.deleteProperty(vscodeMock.env, 'remoteName');
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  run.mockReset();
  __mock.reset();
});

describe('openChatFileLink', () => {
  it.each([
    [
      '//wsl.localhost/Ubuntu/home/user/a b.html',
      'file://wsl.localhost/Ubuntu/home/user/a%20b.html',
    ],
    ['C:/reports/a b.html', 'file:///C:/reports/a%20b.html'],
  ])('WSLで%sをURLとしてブラウザーに渡す', async (converted, expectedUrl) => {
    Reflect.set(vscodeMock.env, 'remoteName', 'wsl');
    vi.stubEnv('WSLENV', 'EXISTING/w');
    writableMock.Uri.parse = (value) => {
      const parsed = new URL(value);
      const filePath = decodeURIComponent(parsed.pathname);
      return { scheme: 'file', fsPath: filePath, path: filePath, fragment: parsed.hash.slice(1) };
    };
    vi.spyOn(writableMock.Uri, 'file').mockImplementation((filePath) => ({
      fsPath: filePath,
      toString: () =>
        `file:${filePath.startsWith('//') ? '' : '///'}${filePath.replace(':', '%3A')}`,
    }));
    const warning = vi.spyOn(vscodeMock.window, 'showWarningMessage');
    run.mockResolvedValueOnce({ stdout: `${converted}\n` }).mockResolvedValueOnce({ stdout: '' });

    await expect(
      openChatFileLink('file:///reports/a%20b.html?mode=1#drawing', undefined),
    ).resolves.toBe(true);

    expect(run).toHaveBeenNthCalledWith(
      1,
      'wslpath',
      ['-m', '/reports/a b.html'],
      expect.anything(),
    );
    expect(run).toHaveBeenNthCalledWith(
      2,
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        expect.stringContaining('$env:VSCODE_CODEX_CHAT_HTML_URL'),
      ],
      expect.objectContaining({
        env: expect.objectContaining({
          WSLENV: 'EXISTING/w:VSCODE_CODEX_CHAT_HTML_URL/w',
          VSCODE_CODEX_CHAT_HTML_URL: `${expectedUrl}?mode=1#drawing`,
        }),
      }),
    );
    expect(warning).not.toHaveBeenCalled();
  });

  it('ワークスペース外のPNGを標準エディタで開く', async () => {
    const calls: Array<{ command: string; args: unknown[] }> = [];
    writableMock.Uri.parse = (value) => ({
      scheme: 'file',
      fsPath: value.replace(/^file:\/\//u, ''),
      path: value.replace(/^file:\/\//u, ''),
      fragment: '',
    });
    writableMock.commands.executeCommand = async (command, ...args) => {
      calls.push({ command, args });
      return undefined;
    };

    await expect(
      openChatFileLink('file:///outside-workspace/image.png', '/workspace'),
    ).resolves.toBe(true);

    expect(calls).toEqual([
      {
        command: 'vscode.open',
        args: [{ fsPath: '/outside-workspace/image.png' }, { preview: false }],
      },
    ]);
  });
});
