// 合格の試験で共用する物。CLIの代わりを組み込んだVS Codeで、複数のウィンドウと会話を動かし、結果を残す。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { launch } from '../../e2e/harness.mjs';

const root = resolve(import.meta.dirname, '../../..');
export const out = join(root, 'test/e2e/out/accept');
const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

/** 条件がそろうまで待つ。`every` は、確かめる間隔（ミリ秒）。 */
export async function until(what, check, limit = 20_000, every = 100) {
  const end = Date.now() + limit;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`${what}にならない（${limit / 1_000}秒）`);
    await new Promise((done) => setTimeout(done, every));
  }
}
export const reasonOf = (error) =>
  (error instanceof Error ? error.message : String(error)).split('\n')[0].slice(0, 300);

/** 結果を1件1行で残す。一部だけをやり直したときは、その件だけを書き換える。 */
export function createResults(name) {
  mkdirSync(out, { recursive: true });
  const path = join(out, `${name}-replay.jsonl`);
  const old = existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean) : [];
  const rows = new Map(old.map((line) => JSON.parse(line)).map((row) => [row.test, row]));
  const fresh = [];
  return {
    add(test, result, note) {
      const at = new Date().toISOString();
      const row = { test, cli: 'replay', result, note, version: `replay ${version}`, at };
      rows.set(test, row);
      fresh.push(row);
      const lines = [...rows.values()].sort((a, b) => a.test.localeCompare(b.test));
      writeFileSync(path, lines.map((each) => `${JSON.stringify(each)}\n`).join(''));
      console.log(`${result.padEnd(4)} ${test} ${note}`);
    },
    /** 今回の件数を出し、全部が合格ならtrueを返す。 */
    finish() {
      const count = (result) => fresh.filter((row) => row.result === result).length;
      console.log(`${fresh.length}件: ok ${count('ok')}、fail ${count('fail')} → ${path}`);
      return fresh.length > 0 && count('ok') === fresh.length;
    },
  };
}

export async function say(chat, text) {
  await chat.locator('.composer textarea').fill(text);
  await chat.locator('.composer textarea').press('Enter');
}

/** 1つのプロファイルの、同じフォルダーを開いた複数のウィンドウ。 */
export class Windows {
  /** ウィンドウの名前から、開いている物を引く。 */
  opened = new Map();

  static async open(names, options = {}) {
    const code = await launch({ replay: true, installed: true, ...options });
    const all = new Windows(code);
    all.opened.set('work', code);
    for (const name of names) await all.add(name);
    return all;
  }
  constructor(code) {
    this.code = code;
  }

  /** 開くか、落とした後に開き直す。初めのウィンドウの名前は `work`。 */
  async add(name) {
    const path = name === 'work' ? this.code.work : join(this.code.dir, `${name}.code-workspace`);
    if (name !== 'work') writeFileSync(path, JSON.stringify({ folders: [{ path: 'work' }] }));
    const window = await this.code.openWindow(path);
    this.opened.set(name, window);
    return window;
  }
  /** `when` が終わった瞬間に、片付けを走らせずに落とす。 */
  async crash(name, when) {
    const file = name === 'work' ? name : `${name}.code-workspace`;
    await this.opened.get(name).crashWindow(file, when);
    this.opened.delete(name);
  }
  hostPid(name) {
    return this.opened.get(name).hostPid(name === 'work' ? name : `${name}.code-workspace`);
  }

  /** 新しい会話を始める。初めの発言が、会話の題になる。 */
  async startChat(name, title) {
    const window = this.opened.get(name);
    await window.command('Agent Sessions: 新しい会話');
    // 前の会話のタブが前にあると、その画面が先に見つかる
    const chat = await this.chatWhere(window, 'h1', (text) => text === '新しい会話');
    await say(chat, title);
    await chat.getByText('始めます。').first().waitFor();
    return chat;
  }
  /** 「前の会話を開く」で、題の合う会話を開く。落ちたウィンドウの会話なら、ここで引き取る。 */
  async openChat(name, title) {
    const window = this.opened.get(name);
    await window.command('Agent Sessions: 前の会話を開く');
    // CLIの側の会話が後から足されて行が動くので、題で絞ってから選ぶ
    // 入力欄はコマンドの一覧と同じ物なので、会話の一覧に替わるまで待つ
    await window.page.getByPlaceholder('開く会話を選ぶ').fill(title);
    // 読めないCLIの知らせの行は、絞っても残る
    const rows = window.page
      .locator('.quick-input-list .monaco-list-row')
      .filter({ hasNotText: 'の前の会話を読めない' });
    await until('題の合う1行だけの状態', async () => {
      return (await rows.count()) === 1 && (await rows.innerText()).includes(title);
    });
    await rows.click();
    // 初めの発言が題なので、それで見分ける。題そのものは、空の会話の画面にしか無い
    return this.chatWhere(window, '.msg.me .said', (text) => text === title);
  }
  async chatWhere(window, selector, check) {
    let found;
    await until('会話の画面が見える状態', async () => {
      for (const frame of window.page.frames()) {
        const head = frame.locator(selector).first();
        const isChat = await frame
          .locator('.composer textarea')
          .isVisible()
          .catch(() => false);
        if (!isChat || !(await head.isVisible().catch(() => false))) continue;
        if (check(await head.innerText().catch(() => ''))) found = frame;
      }
      return found !== undefined;
    });
    return found;
  }

  /** 場面を作るためのファイルを、CLIの代わりの作業場所に置く。返す関数で片付ける。 */
  file(name) {
    return join(this.code.work, name);
  }
  async close() {
    await Promise.race([
      this.code.close(),
      new Promise((_, fail) => setTimeout(() => fail(new Error('終わらない')), 15_000)),
    ]).catch(() => this.code.app.process().kill('SIGKILL'));
    this.code.remove();
  }
}
