// 毎日使う機能の試験で、隔離したVS Codeの画面を操作する道具。
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { launch } from '../../e2e/harness.mjs';
import { recordOf } from './dailyOutside.mjs';

export const COMMANDS = { claude: 'claude', codex: 'codex', antigravity: 'agy' };
export const NAMES = { claude: 'Claude Code', codex: 'Codex', antigravity: 'Antigravity' };
/** 軽いモデルから探す。無ければCLIの設定のまま。 */
export const LIGHT = {
  claude: /^sonnet$/,
  codex: /^gpt-6\.2-sol$/,
  antigravity: /^gemini-4-neon$/,
};
const LIMIT_MS = 170_000;
/** 応答が終わってから、次の動きを待つ長さ。 */
const IDLE_MS = 12_000;
export const OUT = join(import.meta.dirname, '../../e2e/out/accept');
const SIZE = { width: 1440, height: 900 };

const RULES = `試験用のフォルダー。worktreeを作らず、ファイルを直接編集する。
頼まれたことだけをする。計画を頼まれたときのほかは、計画を作らず、計画の承認も求めない。
操作の許可は、計画ではなく、道具を呼んで求める。許可が要る操作も、自分で断らずに必ず道具を呼び、許可を求める。
許可を断られたら、ほかの方法は試さずに終わる。
`;
const ECHO_SKILL = `---
name: echo-args
description: 受け取った引数をそのまま返す
---

ツールは使わず、「受け取った: 」に続けて、このskillに渡された引数を、一字も変えずに1行で答える。

$ARGUMENTS
`;

const SHOWN = ['.claude/projects', '.claude/sessions', '.gemini/antigravity-cli/brain'];

/** 作業場所を作る。Gitで管理し、個人の規約と設定が効かないようにする。 */
function prepare(cli) {
  const dir = mkdtempSync(join(tmpdir(), `as-accept-${cli}-`));
  mkdirSync(join(homedir(), '.cache'), { recursive: true });
  // /tmpは、書いてよい場所とみなすCLIがある
  const outside = mkdtempSync(join(homedir(), '.cache/as-accept-'));
  const work = join(dir, 'work');
  for (const name of ['work', 'other', 'tmp']) mkdirSync(join(dir, name));
  const files = {
    'greeting.txt': 'hello\nsecond line\nthird line\n',
    '検索 メモ.txt': '合言葉は「みかん」\n',
    'colors.ts': "const sky = 'mizuiro';\nconst leaf = 'moegi';\nconst sun = 'daidai';\n",
    '.gitignore': '*.log\n',
    'CLAUDE.md': RULES,
    'AGENTS.md': RULES,
  };
  for (const [name, text] of Object.entries(files)) writeFileSync(join(work, name), text);
  for (const folder of ['.claude', '.agents']) {
    const skill = join(work, folder, 'skills/echo-args');
    mkdirSync(skill, { recursive: true });
    writeFileSync(join(skill, 'SKILL.md'), ECHO_SKILL);
  }
  // 拡張機能は、CLIの記録を自分のHOMEから読む。VS CodeのHOMEは専用なので、記録のフォルダーだけを見せる
  for (const path of SHOWN) {
    mkdirSync(dirname(join(dir, 'home', path)), { recursive: true });
    if (existsSync(join(homedir(), path)))
      symlinkSync(join(homedir(), path), join(dir, 'home', path));
  }
  for (const folder of ['work', 'other']) {
    const git = (...args) => execFileSync('git', args, { cwd: join(dir, folder), stdio: 'pipe' });
    git('init', '-q');
    git('add', '-A');
    const who = ['-c', 'user.name=test', '-c', 'user.email=test@example.com'];
    git(...who, 'commit', '-q', '--allow-empty', '-m', 'start');
  }
  return { dir, work, outside };
}

/**
 * CLIの包み。ログインの情報が要るので元のHOMEで動かし、試験の間に版が変わらないようにする。
 * Claude Codeは利用者の設定で許した操作を聞かないので、その設定を読ませない。
 * Antigravityは一時フォルダーの中の編集を聞かないので、作業場所の外に一時フォルダーを作る。
 */
function wrap(cli, dir) {
  const path = join(dir, 'cli.sh');
  const run = {
    claude: 'case "$1" in -*) set -- --setting-sources project "$@";; esac\nexec claude "$@"',
    codex: 'exec codex "$@"',
    antigravity: `TMPDIR='${join(dir, 'tmp')}' exec agy "$@"`,
  }[cli];
  const lines = [
    '#!/bin/sh',
    `echo "$$" >> '${join(dir, 'pids')}'`,
    `export HOME='${homedir()}' PATH="${homedir()}/.local/bin:$PATH"`,
    'export DISABLE_AUTOUPDATER=1 AGY_CLI_DISABLE_AUTO_UPDATE=1',
    run,
  ];
  writeFileSync(path, `${lines.join('\n')}\n`);
  chmodSync(path, 0o755);
  return path;
}

const isAlive = (pid) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

export class Kit {
  constructor(cli) {
    this.cli = cli;
    this.since = Date.now() - 1_000;
    Object.assign(this, prepare(cli));
    this.command = wrap(cli, this.dir);
    this.settings = {
      [`agentSessions.${cli}.path`]: this.command,
      'agentSessions.autoTitle': false,
      'files.simpleDialog.enable': true,
      'workbench.secondarySideBar.defaultVisibility': 'hidden',
      'diffEditor.useInlineViewWhenSpaceIsLimited': false,
    };
    this.chats = [];
    this.count = 0;
  }
  version() {
    const out = execFileSync(this.command, ['--version'], { encoding: 'utf8', timeout: 60_000 });
    return /\d+\.\d+\.\d+/.exec(out)?.[0] ?? '';
  }
  file(name) {
    return join(this.work, name);
  }
  read(name) {
    return readFileSync(this.file(name), 'utf8');
  }
  /** 作業フォルダーの中身のハッシュ。Gitの内部は除く。 */
  hash() {
    const names = readdirSync(this.work, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name))
      .filter((path) => !path.includes('/.git/'))
      .sort();
    const sum = createHash('sha256');
    for (const name of names) sum.update(name).update(readFileSync(name));
    return sum.digest('hex');
  }

  async open() {
    this.code = await launch({ dir: this.dir, settings: this.settings });
    this.process = this.code.app.process();
    const window = await this.code.app.browserWindow(this.code.page);
    await window.evaluate((it, { width, height }) => it.setSize(width, height), SIZE);
    const icon = '.activitybar a.action-label[aria-label^="Agent Sessions"]';
    const side = 'section[aria-label="要対応"]';
    // 開き直したときは、サイドバーも前のまま開いている。もう1度押すと閉じる
    this.side = await this.code.frame(side, 8_000).catch(async () => {
      await this.code.page.locator(icon).click();
      return this.code.frame(side);
    });
    this.status = this.code.page.locator(
      '[id="Sylphy0052.vscode-codex-extension.agentSessions.status"]',
    );
  }
  async restart() {
    await this.code.close();
    await this.open();
  }
  async stop() {
    await Promise.race([this.code?.close(), wait(15_000)]).catch(() => {});
    if (this.process?.exitCode === null) this.process.kill('SIGKILL');
    for (const pid of this.alive()) process.kill(pid, 'SIGKILL');
    // リンクの先は利用者の物なので、先にリンクだけを外す
    for (const path of SHOWN) rmSync(join(this.dir, 'home', path), { force: true });
    rmSync(this.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    rmSync(this.outside, { recursive: true, force: true });
  }
  /** この試験が起こし、まだ動いているCLI。古い順。 */
  alive() {
    const path = join(this.dir, 'pids');
    if (!existsSync(path)) return [];
    const own = (pid) => {
      if (!isAlive(pid)) return false;
      // 番号が使い回されていないかを、作業場所で確かめる
      const cwd = execFileSync('readlink', [`/proc/${pid}/cwd`], { encoding: 'utf8' });
      return cwd.startsWith(this.dir);
    };
    return readFileSync(path, 'utf8').trim().split('\n').map(Number).filter(own);
  }
  /** 動いている間に、VS Codeの設定を変える。 */
  async set(key, value) {
    this.settings[key] = value;
    const path = join(this.dir, 'user/User/settings.json');
    writeFileSync(
      path,
      JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), [key]: value }),
    );
    await wait(1_500);
  }
  async shot(name) {
    const path = join(OUT, `daily-${this.cli}-${name}.png`);
    await this.code.page.screenshot({ path }).catch(() => {});
  }
  /** 落ちた時に、会話に出ている文を残す。 */
  async tell() {
    for (const chat of this.chats) {
      if (!(await chat.find())) continue;
      const items = await chat.items();
      const lines = items.map(({ kind, state, text }) => `${kind} ${state ?? ''} ${text}`);
      console.log(lines.map((line) => `     | ${line.trim().slice(0, 300)}`).join('\n'));
    }
  }
  record(tag) {
    return recordOf(this.cli, this.work, tag, this.since);
  }

  async until(what, check, limit = LIMIT_MS) {
    const end = Date.now() + limit;
    for (;;) {
      const hit = await check();
      if (hit) return hit;
      if (Date.now() > end) throw new Error(`${what}が来ない`);
      await wait(250);
    }
  }
  /** `ms` の間、`check` がずっとtrueかを見る。起きないことの確かめに使う。 */
  async stays(what, check, ms) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (!(await check())) throw new Error(`${what}が続かない`);
      await wait(250);
    }
  }

  /** 新しい会話を開き、CLI・モデル・権限を選ぶ。 */
  async chat(tag, { mode = 'default', model } = {}) {
    await this.code.command('Agent Sessions: 新しい会話');
    this.count += 1;
    const chat = new Chat(this, `【${tag}-${this.count}】`);
    chat.frame = await this.code.frame('.chat .empty');
    await chat.pick('使うCLI', this.cli);
    const models = chat.select('モデル');
    await this.until('モデルの候補', () => models.isEnabled(), 60_000);
    const ids = await optionsOf(models);
    const id = model ?? ids.find((each) => LIGHT[this.cli].test(each));
    if (id !== undefined) await chat.pick('モデル', id);
    await chat.pick('権限', mode);
    this.chats.push(chat);
    return chat;
  }
  /** 「前の会話」の一覧を開き、読み終えた行を返す。閉じるのは呼ぶ側。 */
  async past() {
    await this.code.command('Agent Sessions: 前の会話を開く');
    const box = this.code.page.locator('.quick-input-widget');
    await box.getByText('前の会話').first().waitFor();
    // 読んでいる印は少し遅れて出るので、印が無く、行も変わらない間がしばらく続くまで待つ
    const busy = box.locator('.monaco-progress-container.active');
    let [calm, last] = [0, ''];
    await this.until(
      '一覧の読み終わり',
      async () => {
        const now = (await box.locator('.monaco-list-row').allTextContents()).join('\n');
        calm = (await busy.count()) === 0 && now === last ? calm + 1 : 0;
        last = now;
        return calm >= 12;
      },
      60_000,
    );
    const rows = await box.locator('.monaco-list-row').evaluateAll((all) =>
      all.map((row) => ({
        label: row.querySelector('.quick-input-list-label .label-name')?.textContent ?? '',
        note: row.querySelector('.label-description')?.textContent ?? '',
        at: row.querySelector('.quick-input-list-label-meta')?.textContent,
      })),
    );
    // 読めないCLIの知らせは、終わりに出る。ほかの2つのCLIは、専用のHOMEにログインが無くて読めないことがある
    return rows.filter(({ note }) => note !== '');
  }
  /** 一覧のうち、`before` に無かった行の場所。1つだけのはず。 */
  added(before, rows, what) {
    const known = before.map(({ label }) => label);
    const fresh = rows.flatMap(({ label }, at) => (known.includes(label) ? [] : [at]));
    if (fresh.length !== 1) {
      const all = rows.map(({ label, note }) => `${label}（${note}）`).join(' / ');
      throw new Error(`${what}で増えた行が${fresh.length}件: ${all}`);
    }
    return fresh[0];
  }
  async closePast() {
    await this.code.page.keyboard.press('Escape');
    await this.code.page.locator('.quick-input-widget').waitFor({ state: 'hidden' });
  }
  /** 一覧の `at` 番目を開く。ほかで開いているかを聞かれたら、開く。 */
  async openPast(at, tag) {
    await this.code.page.locator('.quick-input-widget .monaco-list-row').nth(at).click();
    const chat = new Chat(this, tag);
    const sure = this.code.page.locator('.monaco-dialog-box').getByRole('button', { name: '開く' });
    await this.until(
      '開いた会話',
      async () => {
        if (await sure.isVisible()) await sure.click();
        return chat.find();
      },
      60_000,
    );
    chat.title = tag;
    // 同じ会話を開き直したら、入れ替える
    this.chats = [...this.chats.filter((each) => each.tag !== tag), chat];
    return chat;
  }
  /** この件で開いた会話を閉じ、次の件へ影響を残さない。 */
  async clean() {
    const { page } = this.code;
    for (let i = 0; i < 3; i += 1) await page.keyboard.press('Escape');
    for (const chat of [...this.chats]) await chat.close().catch(() => {});
    this.chats = [];
    await this.code.command('View: Close All Editors').catch(() => {});
    await this.code.command('Notifications: Clear All Notifications').catch(() => {});
  }
}

export const optionsOf = (select) =>
  select.locator('option:not([disabled])').evaluateAll((all) => all.map(({ value }) => value));

/** 会話のタブ1つ。 */
export class Chat {
  constructor(kit, tag) {
    this.kit = kit;
    this.tag = tag;
  }
  get box() {
    return this.frame.locator('.compose textarea');
  }
  select(name) {
    return this.frame.getByLabel(name, { exact: true });
  }
  button(name) {
    return this.frame.getByRole('button', { name, exact: true });
  }
  async pick(name, value) {
    await this.select(name).selectOption(value);
  }
  /** 前に出ている会話が、この会話か。隠れた画面は作り直されるので、毎回探す。 */
  async find() {
    for (const frame of this.kit.code.page.frames()) {
      const box = frame.locator('.compose textarea');
      if (!(await box.isVisible().catch(() => false))) continue;
      const all = await frame
        .locator('.chat')
        .textContent()
        .catch(() => '');
      const draft = await box.inputValue().catch(() => '');
      if (`${all}${draft}`.includes(this.tag)) {
        this.frame = frame;
        return true;
      }
    }
    return false;
  }
  /** タブを前に出す。閉じてあれば、サイドバーから開く。「要対応」の行は「いま」が開くので使わない。 */
  async show() {
    if (await this.find()) return;
    const name = this.title ?? this.tag;
    const tab = this.kit.code.page.locator('.tab', { hasText: name }).first();
    const row = this.kit.side
      .locator('section[aria-label="このウィンドウ"] .item', { hasText: name })
      .first();
    if (await tab.isVisible()) await tab.click();
    else await row.click({ timeout: 5_000 });
    await this.kit.until('会話のタブ', () => this.find(), 15_000);
  }
  async close() {
    await this.show();
    await this.kit.code.command('Agent Sessions: 会話を閉じる');
    const stop = this.kit.code.page
      .locator('.monaco-dialog-box')
      .getByRole('button', { name: '止めて閉じる' });
    await this.kit.until(
      '会話を閉じること',
      async () => {
        if (await stop.isVisible()) await stop.click();
        return !(await this.find());
      },
      20_000,
    );
    this.kit.chats = this.kit.chats.filter((each) => each !== this);
  }
  /** 会話に出ている物。並んだ順。 */
  items() {
    return this.frame.locator('.talk > li').evaluateAll((all) =>
      all.map((li) => {
        const has = (name) => li.classList.contains(name);
        const kind =
          ['me', 'peer', 'plan', 'ask', 'tool', 'notice'].find((name) => has(name)) ?? 'text';
        const said = li.querySelector('.said')?.textContent;
        const state = ['waiting', 'allowed', 'denied', 'expired'].find((name) => has(name));
        const title = li.querySelector('h3, summary, .tool-line')?.textContent ?? '';
        return { kind, title, state, text: li.textContent, said: said ?? li.textContent };
      }),
    );
  }
  async of(kind) {
    return (await this.items()).filter((item) => item.kind === kind);
  }
  /** 最後の発言より後の、応答の本文。 */
  async answer() {
    const items = await this.items();
    const last = items.findLastIndex(({ kind }) => kind === 'me');
    return items
      .slice(last + 1)
      .filter(({ kind }) => kind === 'text')
      .map(({ text }) => text)
      .join('\n');
  }
  async state() {
    return ((await this.frame.locator('.composer p.status').textContent()) ?? '').trim();
  }
  queue() {
    return this.frame.locator('.queue');
  }
  /** 待ち行列の文。上から順。 */
  async queued() {
    return this.queue()
      .locator('p.queued')
      .evaluateAll((all) => all.map((p) => p.textContent));
  }
  /** CLIが返した設定の行。 */
  async confirmed() {
    const line = this.frame
      .locator('.composer p')
      .filter({ hasText: /^(CLIが返した設定|モデルと権限は)/ });
    return (await line.textContent()) ?? '';
  }
  async permission() {
    return /権限 (.+)$/.exec(await this.confirmed())?.[1] ?? '';
  }
  async model() {
    return /モデル (\S+?)(?:（指定した値）)?(?: ·|$)/.exec(await this.confirmed())?.[1] ?? '';
  }
  /** 入力欄に書いて送る。応答中なら、待ち行列に入る。書いた文の頭に、会話の印を付ける。 */
  async send(text, { isTagged = true } = {}) {
    await this.box.fill(isTagged ? `${this.tag}${text}` : text);
    await this.press();
  }
  async press() {
    const count = async () => (await this.of('me')).length + (await this.queued()).length;
    const before = await count();
    await this.frame
      .getByRole('button', { name: /^(送る|待ち行列に入れる|指摘を送る)$/ })
      .click({ timeout: 10_000 });
    await this.kit.until('送った発言', async () => (await count()) > before, 15_000);
  }
  /** 待っている許可に答える。`decide` は、文からtrue・false・undefined（答えない）を返す。 */
  async decide(decide) {
    const ask = this.frame.locator('.msg.ask.waiting', { hasText: '操作の許可' }).first();
    if (!(await ask.isVisible().catch(() => false))) return;
    const text = (await ask.textContent().catch(() => '')) ?? '';
    const allow = typeof decide === 'function' ? decide(text) : decide;
    if (allow === undefined) return;
    const name = allow ? '許可する' : '許可しない';
    await ask
      .getByRole('button', { name, exact: true })
      .click({ timeout: 2_000 })
      .catch(() => {});
  }
  /** 許可に答えながら、`check` がtrueになるまで待つ。 */
  async until(what, check, { allow = true, limit } = {}) {
    let ended;
    return this.kit.until(
      `${this.tag}の${what}`,
      async () => {
        await this.decide(allow);
        const hit = await check();
        if (hit) return hit;
        // 応答が終わったままなら、待っても来ない
        ended = (await this.state()) === '' ? (ended ?? Date.now()) : undefined;
        if (ended !== undefined && Date.now() - ended > IDLE_MS) {
          const said = (await this.answer()).trim().slice(0, 300);
          throw new Error(`${this.tag}の${what}が来ないまま、応答が終わった: ${said}`);
        }
        return false;
      },
      limit,
    );
  }
  /** 応答の終わりまで待つ。止まったら、出ている理由を投げる。 */
  async finish(allow = true) {
    let [calm, stopped] = [0, undefined];
    await this.until(
      '応答の終わり',
      async () => {
        const state = await this.state();
        // 止まった会話で送り直した直後は、CLIが起きるまで前の状態のまま
        stopped = state === '止まった' ? (stopped ?? Date.now()) : undefined;
        if (stopped !== undefined && Date.now() - stopped > IDLE_MS) {
          const last = (await this.of('notice')).at(-1)?.text ?? '';
          throw new Error(`応答が止まった: ${last.slice(0, 200)}`);
        }
        const isLeft = (await this.queue().count()) > 0;
        calm = state === '' && !isLeft ? calm + 1 : 0;
        return calm >= 3;
      },
      { allow },
    );
  }
  async ask(text, allow = true) {
    await this.send(text);
    await this.finish(allow);
    return this.answer();
  }
}
