import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { codexSpawnEnv } from '../../src/codex/spawnEnv';
import {
  configureHeadlessCliCodexEnv,
  resetHeadlessCliStateForTest,
  runHeadlessPromptDetailed,
} from '../../src/loop/headlessCli';
import { runTrialStage } from '../../src/orchestrator/optimizeTrialSession';
import { window } from '../mocks/vscode';
import { ControlPanelViewProvider } from '../../src/view/controlPanelView';
import type { Logger } from '../../src/log';
import type { SettingsProvider } from '../../src/view/settingsProvider';

/**
 * Codexの子プロセスの環境（`codexSpawnEnv`）が、単発のヘッドレス実行・最適化の試行・
 * ログインのターミナルで実際に使われること（Issue #2427）。`codexSpawnEnv`自体の中身は
 * `codexSpawnEnv.test.ts`が見るので、ここでは「配線が切れていないか」だけを子プロセスの
 * 実際の環境と、ターミナルへ入力された文字列で確かめる。
 */

const BASE: NodeJS.ProcessEnv = {
  PATH: process.env['PATH'],
  KEEP_ME: 'kept',
  OPENAI_API_KEY: 'sk-openai',
  CODEX_API_KEY: 'sk-codex',
  CODEX_ACCESS_TOKEN: 'tok',
  CODEX_HOME: '/base-home',
};

/** 偽のcodex。受け取った環境のうち見たいものを`seen.json`へ書き、`-o`の出力ファイルも作る。 */
const FAKE_CLI_BODY = (seenFile: string): string => `
  const fs = require('fs');
  const args = process.argv.slice(2);
  const e = process['env'];
  fs.writeFileSync(${JSON.stringify(seenFile)}, JSON.stringify({
    CODEX_HOME: e.CODEX_HOME ?? null,
    OPENAI_API_KEY: e.OPENAI_API_KEY ?? null,
    CODEX_API_KEY: e.CODEX_API_KEY ?? null,
    CODEX_ACCESS_TOKEN: e.CODEX_ACCESS_TOKEN ?? null,
    KEEP_ME: e.KEEP_ME ?? null,
  }));
  const o = args.indexOf('-o');
  if (o >= 0) fs.writeFileSync(args[o + 1], 'ok');
  process.stdin.resume();
  process.stdin.on('end', () => {});
`;

interface Seen {
  CODEX_HOME: string | null;
  OPENAI_API_KEY: string | null;
  CODEX_API_KEY: string | null;
  CODEX_ACCESS_TOKEN: string | null;
  KEEP_ME: string | null;
}

let dir: string;
let seenFile: string;

async function fakeCli(): Promise<string> {
  const file = join(dir, 'fake-codex.js');
  await writeFile(file, `#!${process.execPath}\n${FAKE_CLI_BODY(seenFile)}`);
  await chmod(file, 0o755);
  return file;
}

async function seen(): Promise<Seen> {
  return JSON.parse(await readFile(seenFile, 'utf8')) as Seen;
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'codex-profile-env-'));
  seenFile = join(dir, 'seen.json');
});

afterEach(async () => {
  configureHeadlessCliCodexEnv(undefined);
  resetHeadlessCliStateForTest();
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

describe('単発のヘッドレス実行（headlessCli）', () => {
  const run = async (deps: { codexEnv?: () => NodeJS.ProcessEnv | undefined }) =>
    runHeadlessPromptDetailed(
      {
        conversationInference: 'cloud',
        provider: 'codex',
        executable: await fakeCli(),
        model: 'auto',
        timeoutMs: 10_000,
        ...deps,
      },
      'p',
    );

  it('プロファイル: CODEX_HOMEがプロファイルのホームになり、認証の環境変数は子へ渡らない', async () => {
    const outcome = await run({
      codexEnv: () => codexSpawnEnv({ profileHome: '/profile-home', base: BASE }),
    });
    expect(outcome.ok).toBe(true);
    expect(await seen()).toEqual({
      CODEX_HOME: '/profile-home',
      OPENAI_API_KEY: null,
      CODEX_API_KEY: null,
      CODEX_ACCESS_TOKEN: null,
      KEEP_ME: 'kept',
    });
  });

  it('既定の接続: 設定codexHomeが空でなければCODEX_HOMEだけ差し替え、認証は残す', async () => {
    await run({ codexEnv: () => codexSpawnEnv({ configuredHome: '/configured', base: BASE }) });
    expect(await seen()).toMatchObject({
      CODEX_HOME: '/configured',
      OPENAI_API_KEY: 'sk-openai',
      KEEP_ME: 'kept',
    });
  });

  it('既定の接続: 設定codexHomeが空ならenvを渡さず、拡張ホストの環境を継承する', async () => {
    vi.stubEnv('CODEX_HOME', '/inherited');
    await run({ codexEnv: () => codexSpawnEnv({ configuredHome: '  ', base: BASE }) });
    expect((await seen()).CODEX_HOME).toBe('/inherited');
  });

  it('configureHeadlessCliCodexEnvの既定が使われ、deps.codexEnvがあればそちらが優先される', async () => {
    configureHeadlessCliCodexEnv(() => codexSpawnEnv({ profileHome: '/default-fn', base: BASE }));
    await run({});
    expect((await seen()).CODEX_HOME).toBe('/default-fn');

    resetHeadlessCliStateForTest();
    configureHeadlessCliCodexEnv(() => codexSpawnEnv({ profileHome: '/default-fn', base: BASE }));
    await run({ codexEnv: () => codexSpawnEnv({ profileHome: '/deps-fn', base: BASE }) });
    expect((await seen()).CODEX_HOME).toBe('/deps-fn');
  });
});

describe('最適化の試行（optimizeTrialSession）', () => {
  const stage = async (codexEnv?: () => NodeJS.ProcessEnv | undefined) =>
    runTrialStage({
      stage: 'change',
      prompt: 'p',
      cwd: dir,
      engine: {
        engine: 'codex',
        executable: await fakeCli(),
        model: 'auto',
        ...(codexEnv === undefined ? {} : { codexEnv }),
      },
      timeoutMs: 10_000,
      recordDir: join(dir, 'records'),
    });

  it('プロファイル: engine.codexEnvの環境で起動し、認証の環境変数は渡らない', async () => {
    const result = await stage(() => codexSpawnEnv({ profileHome: '/profile-home', base: BASE }));
    expect(result.ok).toBe(true);
    expect(await seen()).toEqual({
      CODEX_HOME: '/profile-home',
      OPENAI_API_KEY: null,
      CODEX_API_KEY: null,
      CODEX_ACCESS_TOKEN: null,
      KEEP_ME: 'kept',
    });
  });

  it('既定の接続: 設定codexHomeがあればCODEX_HOMEへ反映される', async () => {
    await stage(() => codexSpawnEnv({ configuredHome: '/configured', base: BASE }));
    expect((await seen()).CODEX_HOME).toBe('/configured');
  });

  it('既定の接続: 設定codexHomeが空ならenvがundefinedで、拡張ホストの環境を使う', async () => {
    vi.stubEnv('CODEX_HOME', '/inherited');
    await stage(() => codexSpawnEnv({ configuredHome: '', base: BASE }));
    expect((await seen()).CODEX_HOME).toBe('/inherited');
  });
});

describe('コントロールパネルのログインコマンド（controlPanelView）', () => {
  const target = window as unknown as Record<string, unknown>;

  // 初回の読み込み(refresh)は止めたままにする。ここで見るのはメッセージ処理だけ
  const settings = {
    load: () => new Promise<void>(() => undefined),
  } as unknown as SettingsProvider;
  const logger = {
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  } as unknown as Logger;

  /** パネルへopenLoginTerminalを送り、ターミナルへ入力された文字列を返す。 */
  async function typed(
    cli: string,
    codexLoginHome: (() => string | undefined) | undefined,
  ): Promise<string[]> {
    const sent: string[] = [];
    target['createTerminal'] = () => ({
      show: () => undefined,
      sendText: (text: string) => {
        sent.push(text);
      },
    });
    const handlers: Array<(m: unknown) => void> = [];
    const provider = new ControlPanelViewProvider(
      settings,
      logger,
      undefined,
      undefined,
      undefined,
      undefined,
      codexLoginHome,
    );
    provider.resolveWebviewView({
      webview: {
        options: {},
        html: '',
        cspSource: 'https://fake.test',
        onDidReceiveMessage: (l: (m: unknown) => void) => {
          handlers.push(l);
          return { dispose: () => undefined };
        },
        postMessage: () => Promise.resolve(true),
      },
      visible: true,
      onDidChangeVisibility: () => ({ dispose: () => undefined }),
      onDidDispose: () => ({ dispose: () => undefined }),
    } as never);
    for (const h of handlers) h({ type: 'openLoginTerminal', cli });
    await new Promise((resolve) => setTimeout(resolve, 0));
    return sent;
  }

  afterEach(() => {
    delete target['createTerminal'];
  });

  it('codex: 設定codexHomeのホームでログインし、APIキーの環境変数を外す', async () => {
    const [command] = await typed('codex', () => '/configured');
    expect(command).toContain("CODEX_HOME='/configured'");
    for (const key of ['OPENAI_API_KEY', 'CODEX_API_KEY', 'CODEX_ACCESS_TOKEN']) {
      expect(command).toContain(`-u ${key}`);
    }
    expect(command).toMatch(/login$/u);
  });

  it('codex: ホームが無ければ従来どおりcodex loginをそのまま入力する', async () => {
    expect(await typed('codex', () => undefined)).toEqual(['codex login']);
    expect(await typed('codex', undefined)).toEqual(['codex login']);
  });

  it('claude: codexのホームは使わない', async () => {
    expect(await typed('claude', () => '/configured')).toEqual(['claude auth login']);
  });
});
