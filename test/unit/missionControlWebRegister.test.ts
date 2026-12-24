import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ExtensionMode, Uri, type ExtensionContext } from 'vscode';
import { __mock } from '../mocks/vscode';
import type { Logger } from '../../src/log';
import { registerMissionControlWeb } from '../../src/view/missionControlWeb';

const OPEN_WEB = 'agent.missionControl.openWeb';
const PORT_MESSAGE = 'agent.missionControl.webPortに1〜65535を指定してください。';
const LOAD_MESSAGE = 'WebUIを読み込めません。拡張のインストールを確認してください。';

/** `webapp/host.js`の`attach`が受け取る値のうち、ここで確かめるもの */
interface AttachOptions {
  port: number;
  manual: boolean;
  passive: boolean;
  storage: string;
  warn(message: string): void;
  log(message: string): void;
}

const hoisted = vi.hoisted(() => ({
  trusted: true,
  commands: new Map<string, () => unknown>(),
  trustListeners: [] as (() => void)[],
  /** 画面に出た警告（`showWarningMessage`） */
  warnings: [] as string[],
}));

vi.mock('vscode', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../mocks/vscode')>();
  return {
    ...actual,
    ExtensionMode: { Production: 1, Development: 2, Test: 3 },
    workspace: {
      ...actual.workspace,
      get isTrusted() {
        return hoisted.trusted;
      },
      onDidGrantWorkspaceTrust: (listener: () => void) => {
        hoisted.trustListeners.push(listener);
        return { dispose: () => undefined };
      },
    },
    commands: {
      ...actual.commands,
      registerCommand: (id: string, handler: () => unknown) => {
        hoisted.commands.set(id, handler);
        return { dispose: () => undefined };
      },
    },
    window: {
      ...actual.window,
      showWarningMessage: (message: string) => {
        hoisted.warnings.push(message);
        return Promise.resolve(undefined);
      },
    },
  };
});

// 本物の`webapp/host.js`の代わりに読み込ませる代役。受け取った値を、テストが差し替える関数へそのまま渡す
const HOST_STAND_IN = `
export function attach(options) {
  return globalThis.__missionControlWebAttach(options);
}
`;

describe('WebUIの起動と開く操作の配線（Issue #2829）', () => {
  let root: string;
  const show = vi.fn(async () => undefined);
  const dispose = vi.fn();
  const attach = vi.fn((_options: AttachOptions) => ({ ready: Promise.resolve(), show, dispose }));
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), show: vi.fn() } satisfies Logger;

  /** 拡張の配置先を作る。`withHost`がfalseなら、`webapp/host.js`の無い（読み込めない）配置にする */
  function register(options: { mode?: number; withHost?: boolean } = {}) {
    if (options.withHost !== false) {
      mkdirSync(join(root, 'webapp'));
      writeFileSync(join(root, 'webapp', 'host.js'), HOST_STAND_IN);
    }
    const subscriptions: { dispose(): unknown }[] = [];
    const context = {
      extensionPath: root,
      extensionMode: options.mode ?? ExtensionMode.Production,
      globalStorageUri: Uri.file(join(root, 'storage')),
      secrets: {},
      subscriptions,
    } as unknown as ExtensionContext;
    registerMissionControlWeb(context, log, () => [], vi.fn());
    return { subscriptions };
  }

  const open = () => hoisted.commands.get(OPEN_WEB)?.();
  const attached = () => vi.waitFor(() => expect(attach).toHaveBeenCalledTimes(1));
  const lastOptions = () => attach.mock.lastCall![0];
  /**
   * 呼ばれないことを確かめる前に使う。起動時の読み込みが始まっていれば、同じ代役を読み込んで待つことで、
   * その読み込みと`attach`の呼び出しが済んだ後になる（時間の長さに頼らない）
   */
  const settle = async () => {
    await import(pathToFileURL(join(root, 'webapp', 'host.js')).href).catch(() => undefined);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'mc-web-register-'));
    (globalThis as { __missionControlWebAttach?: unknown }).__missionControlWebAttach = attach;
    hoisted.trusted = true;
    hoisted.commands.clear();
    hoisted.trustListeners.length = 0;
    hoisted.warnings.length = 0;
    __mock.reset();
    vi.clearAllMocks();
  });

  afterEach(() => {
    delete (globalThis as { __missionControlWebAttach?: unknown }).__missionControlWebAttach;
    rmSync(root, { recursive: true, force: true });
  });

  it('設定が既定（オフ）のとき、起動時は開く操作を伝えず、自分からは始めない待機として読み込む', async () => {
    register();
    await attached();

    expect(lastOptions()).toMatchObject({
      passive: true,
      manual: false,
      port: 4317,
      storage: join(root, 'storage'),
    });
    expect(show).not.toHaveBeenCalled();
    expect(hoisted.warnings).toEqual([]);
  });

  it('設定をオンにすると、起動時に自分から始める（今までの自動起動）', async () => {
    __mock.setConfig('agent.missionControl', { webAutoStart: true });
    register();
    await attached();

    expect(lastOptions()).toMatchObject({ passive: false, manual: false });
  });

  it('読み込みが済んだ後の開く操作は、読み込み直さずに開く', async () => {
    register();
    await attached();

    await open();

    expect(show).toHaveBeenCalledTimes(1);
    expect(attach).toHaveBeenCalledTimes(1);
  });

  it('読み込みの途中の開く操作は、読み込みが済んだ時点の開く操作として引き継ぐ', async () => {
    register();
    // 起動時の読み込み（非同期）が終わる前に押す
    const opened = open();
    await opened;

    expect(attach).toHaveBeenCalledTimes(1);
    expect(lastOptions()).toMatchObject({ passive: true, manual: true });
  });

  it('設定がオフのとき、ポート番号の誤りは、起動時はログだけに書き、開く操作で警告する', async () => {
    __mock.setConfig('agent.missionControl', { webPort: 70000 });
    register();
    await settle();

    expect(log.warn).toHaveBeenCalledWith(PORT_MESSAGE);
    expect(hoisted.warnings).toEqual([]);
    expect(attach).not.toHaveBeenCalled();

    await open();

    expect(hoisted.warnings).toEqual([PORT_MESSAGE]);
    expect(attach).not.toHaveBeenCalled();
  });

  it('設定がオンのとき、ポート番号の誤りは起動時に警告する', async () => {
    __mock.setConfig('agent.missionControl', { webAutoStart: true, webPort: 0 });
    register();
    await settle();

    expect(hoisted.warnings).toEqual([PORT_MESSAGE]);
    expect(attach).not.toHaveBeenCalled();
  });

  it('設定がオフのとき、WebUIを読み込めない失敗は、起動時はログだけに書き、開く操作でやり直して警告する', async () => {
    register({ withHost: false });
    await vi.waitFor(() => expect(log.warn).toHaveBeenCalledWith(LOAD_MESSAGE));
    expect(hoisted.warnings).toEqual([]);

    await open();

    expect(hoisted.warnings).toEqual([LOAD_MESSAGE]);
  });

  it('設定がオンのとき、WebUIを読み込めない失敗は起動時に警告する', async () => {
    __mock.setConfig('agent.missionControl', { webAutoStart: true });
    register({ withHost: false });

    await vi.waitFor(() => expect(hoisted.warnings).toEqual([LOAD_MESSAGE]));
  });

  it('信頼していないワークスペースでは読み込まず、開く操作に警告する。後から信頼すると、設定がオフでも待機として読み込む', async () => {
    hoisted.trusted = false;
    register();
    await settle();
    expect(attach).not.toHaveBeenCalled();

    await open();
    expect(hoisted.warnings).toEqual(['WebUIは信頼済みのワークスペースで開いてください。']);
    expect(attach).not.toHaveBeenCalled();

    hoisted.trusted = true;
    expect(hoisted.trustListeners).toHaveLength(1);
    hoisted.trustListeners[0]!();
    await attached();
    expect(lastOptions()).toMatchObject({ passive: true, manual: false });
  });

  it('テスト用の起動（ExtensionMode.Test）では起動時に読み込まず、開く操作で読み込む', async () => {
    register({ mode: ExtensionMode.Test });
    await settle();
    expect(attach).not.toHaveBeenCalled();
    expect(hoisted.trustListeners).toEqual([]);

    await open();

    expect(attach).toHaveBeenCalledTimes(1);
    expect(lastOptions()).toMatchObject({ passive: true, manual: true });
  });

  it('待機の失敗を受ける`log`は画面に出さず、開く操作の失敗を受ける`warn`は画面に出す', async () => {
    register();
    await attached();

    lastOptions().log('待機の失敗');
    expect(log.warn).toHaveBeenCalledWith('待機の失敗');
    expect(hoisted.warnings).toEqual([]);

    lastOptions().warn('開く操作の失敗');
    expect(log.warn).toHaveBeenCalledWith('開く操作の失敗');
    expect(hoisted.warnings).toEqual(['開く操作の失敗']);
  });

  it('拡張の終了で、読み込んだWebUIを片付ける', async () => {
    const { subscriptions } = register();
    await attached();

    for (const item of subscriptions) item.dispose();

    expect(dispose).toHaveBeenCalledTimes(1);
  });
});
