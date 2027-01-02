// 専用のプロファイルとHOMEを持つVS Codeを起動し、外から操作する。
import { execFileSync, spawn } from 'node:child_process';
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
export function findVscode() {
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
 * `installed` を付けると、拡張機能を入れた形で読み込む。`openWindow` で、同じプロファイルのウィンドウを足せる。
 * @param {{ dir?: string, replay?: boolean, installed?: boolean, vars?: Record<string, string>, settings?: Record<string, unknown> }} [options]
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
  // 開発中の拡張機能は1つのウィンドウでしか読み込めないので、複数を開くときは入れた形にする
  if (options.installed && options.dir === undefined) {
    cpSync(extension, at('ext', 'agent-sessions'), {
      recursive: true,
      filter: (path) => !/node_modules|\.git$|test$/.test(path),
    });
  }
  const executablePath = findVscode();
  const env = { ...clean, HOME: at('home'), ...options.vars };
  const args = [
    '--no-sandbox',
    '--disable-gpu',
    '--skip-welcome',
    '--skip-release-notes',
    `--user-data-dir=${at('user')}`,
    `--extensions-dir=${at('ext')}`,
    ...(options.installed ? [] : [`--extensionDevelopmentPath=${extension}`]),
  ];
  const app = await _electron.launch({
    executablePath,
    args: [...args, at('work')],
    env,
    timeout: 30_000,
  });
  const records = at('user/User/globalStorage/sylphy0052.vscode-codex-extension/v2');
  const view = async (page) => {
    await page.locator('.monaco-workbench').waitFor({ timeout: 30_000 });
    const browserWindow = await app.browserWindow(page);
    return {
      page,
      command: (title) => runCommand(page, title),
      frame: (selector, timeout) => findFrame(page, selector, timeout),
      /**
       * `open`で新しく開いた画面。隠れた画面の枠は少しの間だけ残るので、前からある枠は見ない。
       * 既にある画面へ切り替わるだけの操作では、新しい枠が現れず時間切れになる。
       */
      opened: async (open, selector, timeout) => {
        const before = new Set(page.frames());
        await open();
        return findFrame(page, selector, timeout, before);
      },
      isFocused: () => browserWindow.evaluate((window) => window.isFocused()),
      /**
       * 利用者がこのウィンドウへ切り替えたことにする。Playwrightは、どのウィンドウも前に出ていると
       * 見せかけるので、そのままでは切替がVS Codeに伝わらない。
       */
      focus: async () => {
        for (const each of app.windows()) {
          const session = await each.context().newCDPSession(each);
          await session.send('Emulation.setFocusEmulationEnabled', { enabled: false });
        }
        await browserWindow.evaluate((window) => window.focus());
        await page.waitForFunction(() => document.hasFocus());
      },
      /** このウィンドウの拡張機能が動いているプロセス。開いている物の名前で見分ける。 */
      hostPid: (name) => hostPid(join(records, 'windows'), name),
      /**
       * ほかのウィンドウを残して、このウィンドウだけを突然落とす。片付けは走らない。
       * `when` を渡すと、それが終わった瞬間に落とす。
       */
      crashWindow: async (name, when) => {
        const pid = await hostPid(join(records, 'windows'), name);
        await when?.();
        // 先に拡張機能を落とす。ウィンドウを先に消すと、片付けが走ってしまう
        process.kill(pid, 'SIGKILL');
        await browserWindow.evaluate((window) => window.destroy());
      },
    };
  };
  return {
    app,
    ...(await view(await app.firstWindow())),
    dir,
    /** 拡張機能が記録を置くフォルダー。 */
    records,
    work: at('work'),
    /** 同じプロファイルで、別のフォルダーかワークスペースのウィンドウを足す。 */
    openWindow: async (path) => {
      const [page] = await Promise.all([
        app.waitForEvent('window', { timeout: 30_000 }),
        // 2つ目の起動は、開く物を1つ目へ渡してすぐ終わる
        new Promise((done, fail) => {
          const child = spawn(executablePath, [...args, '--new-window', path], {
            env,
            stdio: 'ignore',
          });
          child.on('error', fail);
          child.on('exit', done);
        }),
      ]);
      return view(page);
    },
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

/** 前に落とした、同じ名前のウィンドウの印が残っていることがある。 */
function isAlive(pid) {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
}

/** 拡張機能が残した、開いているウィンドウの印から探す。 */
async function hostPid(dir, name) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const marks = existsSync(dir) ? readdirSync(dir).filter((file) => file.endsWith('.json')) : [];
    const mark = marks
      .map((file) => JSON.parse(readFileSync(join(dir, file), 'utf8')))
      .find(({ target, pid }) => target?.endsWith(`/${name}`) && isAlive(pid));
    if (mark !== undefined) return mark.pid;
    await new Promise((done) => setTimeout(done, 100));
  }
  throw new Error(`ウィンドウの印が無い: ${name}`);
}

/** 起動の直後は拡張機能のコマンドがまだ無いので、出るまで開き直す。 */
async function runCommand(page, title) {
  const input = page.locator('.quick-input-widget input[type="text"]');
  const row = page.locator('.quick-input-list .monaco-list-row', { hasText: title }).first();
  for (let attempt = 0; attempt < 15; attempt += 1) {
    await page.keyboard.press('F1');
    // 画面を読み直している間に押したキーは、VS Codeに届かないことがある
    const isOpen = await input.waitFor({ timeout: 2_000 }).then(
      () => true,
      () => false,
    );
    if (!isOpen) continue;
    // 別の画面が前に出ると、開いた入力欄がすぐ閉じることがある
    const isFilled = await input.fill(`>${title}`, { timeout: 2_000 }).then(
      () => true,
      () => false,
    );
    if (!isFilled) continue;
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
async function findFrame(page, selector, timeout = 15_000, except = new Set()) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    for (const frame of page.frames().filter((each) => !except.has(each))) {
      const hit = frame.locator(selector).first();
      if (await hit.isVisible().catch(() => false)) return frame;
    }
    await new Promise((done) => setTimeout(done, 100));
  }
  throw new Error(`画面が出ない: ${selector}`);
}
