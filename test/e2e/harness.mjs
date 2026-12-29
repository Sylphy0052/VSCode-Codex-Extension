// 専用のプロファイルとHOMEを持つVS Codeを起動し、外から操作する。
import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { env as hostEnv } from 'node:process';
import { build } from 'esbuild';
import { _electron } from 'playwright-core';

const root = resolve(import.meta.dirname, '../..');

/** VSCODE_BIN か、repo（worktreeなら元のrepo）の .vscode-test/ にあるVS Codeを使う。 */
function findVscode() {
  if (hostEnv.VSCODE_BIN) return hostEnv.VSCODE_BIN;
  const git = ['rev-parse', '--path-format=absolute', '--git-common-dir'];
  const main = dirname(execFileSync('git', git, { cwd: root, encoding: 'utf8' }).trim());
  for (const base of [root, main]) {
    const dir = join(base, '.vscode-test');
    if (!existsSync(dir)) continue;
    const found = readdirSync(dir)
      .filter((name) => existsSync(join(dir, name, 'code')))
      .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
    if (found[0]) return join(dir, found[0], 'code');
  }
  throw new Error('VS Codeが無い。VSCODE_BINで実行ファイルを指定する');
}

/** 製品と同じ画面と設定に、CLIの代わりを組み込んだ拡張機能を作る。 */
let replayBuild;
function buildReplay() {
  replayBuild ??= makeReplay();
  return replayBuild;
}
async function makeReplay() {
  const out = join(root, 'test/e2e/out/replay-extension');
  mkdirSync(out, { recursive: true });
  for (const name of ['package.json', 'resources', 'dist']) {
    cpSync(join(root, name), join(out, name), { recursive: true });
  }
  await build({
    entryPoints: [join(root, 'test/e2e/replay/extension.ts')],
    outfile: join(out, 'dist/extension.js'),
    bundle: true,
    external: ['vscode'],
    format: 'cjs',
    platform: 'node',
    logLevel: 'error',
  });
  return out;
}

/**
 * VS Codeを起動する。`dir` を渡すと、前回のプロファイルのまま開き直す。
 * `replay` を付けると、CLIの代わりに決まった応答を返す版（test/e2e/replay）を読み込む。
 * @param {{ dir?: string, replay?: boolean, vars?: Record<string, string>, settings?: Record<string, unknown> }} [options]
 */
export async function launch(options = {}) {
  const extension = options.replay ? await buildReplay() : root;
  const dir = options.dir ?? mkdtempSync(join(tmpdir(), 'as-e2e-'));
  const at = (...parts) => join(dir, ...parts);
  for (const name of ['home', 'work', 'ext', 'user/User']) mkdirSync(at(name), { recursive: true });
  const settings = {
    'telemetry.telemetryLevel': 'off',
    'update.mode': 'none',
    'workbench.startupEditor': 'none',
    'security.workspace.trust.enabled': false,
    'window.dialogStyle': 'custom',
    'chat.disableAIFeatures': true,
    ...options.settings,
  };
  writeFileSync(at('user/User/settings.json'), JSON.stringify(settings));

  // 起動元のVS CodeやAIのCLIの設定を引き継がない
  const clean = Object.fromEntries(
    Object.entries(hostEnv).filter(([key]) => !/^(ELECTRON_|VSCODE_|CLAUDE|CODEX_)/.test(key)),
  );
  const app = await _electron.launch({
    executablePath: findVscode(),
    args: [
      '--no-sandbox',
      '--disable-gpu',
      '--skip-welcome',
      '--skip-release-notes',
      `--user-data-dir=${at('user')}`,
      `--extensions-dir=${at('ext')}`,
      `--extensionDevelopmentPath=${extension}`,
      at('work'),
    ],
    env: { ...clean, HOME: at('home'), ...options.vars },
    timeout: 30_000,
  });
  const page = await app.firstWindow();
  await page.locator('.monaco-workbench').waitFor({ timeout: 30_000 });
  return {
    app,
    page,
    dir,
    work: at('work'),
    command: (title) => runCommand(page, title),
    frame: (selector, timeout) => findFrame(page, selector, timeout),
    /** CLIの代わりが受け取った物。 */
    received: () => {
      const path = at('work', 'received.jsonl');
      if (!existsSync(path)) return [];
      return readFileSync(path, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
    },
    close: () => app.close(),
    /** 片付けを走らせずに、突然落とす。 */
    crash: async () => {
      const gone = app.waitForEvent('close');
      app.process().kill('SIGKILL');
      await gone;
    },
    remove: () => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }),
  };
}

/** 起動の直後は拡張機能のコマンドがまだ無いので、出るまで開き直す。 */
async function runCommand(page, title) {
  const input = page.locator('.quick-input-widget input[type="text"]');
  const row = page.locator('.quick-input-list .monaco-list-row', { hasText: title }).first();
  for (let attempt = 0; attempt < 15; attempt += 1) {
    await page.keyboard.press('F1');
    await input.waitFor();
    await input.fill(`>${title}`);
    const found = await row.waitFor({ timeout: 1_000 }).then(
      () => true,
      () => false,
    );
    if (found) return row.click();
    await page.keyboard.press('Escape');
  }
  throw new Error(`コマンドが出ない: ${title}`);
}

/** 画面（Webview）の枠のうち、selectorに合う要素が見えている物を返す。 */
async function findFrame(page, selector, timeout = 15_000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    for (const frame of page.frames()) {
      const hit = frame.locator(selector).first();
      if (await hit.isVisible().catch(() => false)) return frame;
    }
    await new Promise((done) => setTimeout(done, 100));
  }
  throw new Error(`画面が出ない: ${selector}`);
}
