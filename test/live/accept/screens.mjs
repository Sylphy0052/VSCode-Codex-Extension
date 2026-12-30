// 隔離したVS Codeと本物のCLIで、「全体」の線・「CLIの管理」・計画中の許可・AIが開く資料を確かめる。
// 使い方: npm run build && xvfb-run -a node test/live/accept/screens.mjs <claude|codex|antigravity> [名前の一部]
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { launch } from '../../e2e/harness.mjs';

const COMMANDS = { claude: 'claude', codex: 'codex', antigravity: 'agy' };
const NAMES = { claude: 'Claude Code', codex: 'Codex', antigravity: 'Antigravity' };
const LIMIT_MS = 170_000;
/** 画面で見た時刻と、線の記録の時刻の、許す差。 */
const NEAR_MS = 2_000;
const [cli = '', only = ''] = process.argv.slice(2);
if (!(cli in COMMANDS)) throw new Error('CLIの名前を渡す: claude, codex, antigravity');

const dir = mkdtempSync(join(tmpdir(), `as-scr-${cli}-`));
const out = join(import.meta.dirname, '../../e2e/out/accept');
mkdirSync(join(dir, 'work/.claude'), { recursive: true });
mkdirSync(out, { recursive: true });
const file = (name) => join(dir, 'work', name);
writeFileSync(file('greeting.txt'), 'hello\n');
for (const name of ['CLAUDE.md', 'AGENTS.md']) {
  const rule =
    '試験用のフォルダー。Gitの管理外なので、worktreeを作らず、ファイルを直接編集する。\n';
  writeFileSync(file(name), rule);
}
const ask = { permissions: { ask: ['Bash(echo:*)'] } };
writeFileSync(file('.claude/settings.json'), JSON.stringify(ask));
const outside = mkdtempSync(join(homedir(), '.cache', 'as-scr-'));
// 誤ってログアウトしても、利用者の認証が消えないようにする
const wrapper = join(dir, 'cli.sh');
const real = execFileSync('sh', ['-c', `command -v ${COMMANDS[cli]}`], { encoding: 'utf8' }).trim();
writeFileSync(
  wrapper,
  `#!/bin/sh\ncase "$*" in *logout*) exit 9 ;; esac\nHOME='${homedir()}' PATH="${homedir()}/.local/bin:$PATH" exec '${real}' "$@"\n`,
);
chmodSync(wrapper, 0o755);
/** CLIのコマンドの答え。状態を、標準エラーへ書くCLIがある。 */
const run = (...args) => {
  const { stdout, stderr } = spawnSync(real, args, { encoding: 'utf8' });
  return `${stdout}${stderr}`;
};
const version = /\d+\.\d+\.\d+/.exec(run('--version'))?.[0];
/** CLIのコマンドが答えた、ログインの状態。 */
const LOGIN = {
  claude: () => /"loggedIn": *true/.test(run('auth', 'status', '--json')),
  codex: () => /^Logged in/m.test(run('login', 'status')),
  antigravity: () => run('models').trim() !== '',
};

const code = await launch({ dir, settings: { [`agentSessions.${cli}.path`]: wrapper } });
const shot = (name) =>
  code.page.screenshot({ path: join(out, `screens-${cli}-${name}.png`) }).catch(() => {});

async function until(what, check) {
  const limit = Date.now() + LIMIT_MS;
  for (;;) {
    const found = await check();
    if (found) return found;
    if (Date.now() > limit) throw new Error(`${what}が来ない`);
    await code.page.waitForTimeout(200);
  }
}
async function begin(text, mode = 'default') {
  await code.command('View: Close All Editors');
  await code.command('Agent Sessions: 新しい会話');
  const chat = await code.frame('.composer textarea');
  await chat.getByLabel('使うCLI').selectOption(cli);
  await chat.getByLabel('権限').selectOption(mode);
  await chat.locator('.composer textarea').fill(text);
  await chat.locator('.composer textarea').press('Enter');
  const status = chat.locator('.composer .status');
  await until('作業の始まり', async () => (await status.innerText()).trim() !== '');
  return {
    chat,
    sentAt: Date.now(),
    allow: chat.getByRole('button', { name: '許可する', exact: true }).first(),
    deny: chat.getByRole('button', { name: '許可しない', exact: true }).first(),
    isIdle: async () => (await status.innerText()).trim() === '',
  };
}
const clock = (at) => {
  const time = new Date(at);
  return `${time.getHours()}:${String(time.getMinutes()).padStart(2, '0')}`;
};
/** 会話の線の記録を、線の始まりと状態で返す。画面で見た時刻と比べる。 */
function marksOf(title) {
  const root = join(
    dir,
    'user/User/globalStorage/sylphy0052.vscode-codex-extension/v2/conversations',
  );
  const read = (id, name) => readFileSync(join(root, id, name), 'utf8');
  const id = readdirSync(root).find((each) => read(each, 'items.jsonl').includes(title));
  return read(id, 'flow.jsonl')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

const tests = {
  /** 作業中 → 返事待ち → 作業中 → 終わり、の時刻が、画面で見た時刻と合う。 */
  timeline: async () => {
    const note = join(outside, 'line.txt');
    const talk = await begin(
      `「線の試験」です。シェルで \`echo changed > ${note}\` を1回だけ実行して。権限が足りなければ、許可を求めて。`,
    );
    await until('操作の許可', () => talk.allow.isVisible());
    const seen = [
      ['running', talk.sentAt],
      ['waiting', Date.now()],
    ];
    // 線の長さが分かるように、分をまたいで待たせる
    await code.page.waitForTimeout(61_000);
    while (!(await talk.isIdle())) {
      if (await talk.allow.isVisible()) {
        if (seen.at(-1)[0] !== 'waiting') seen.push(['waiting', Date.now()]);
        await talk.allow.click({ timeout: 10_000 });
        seen.push(['running', Date.now()]);
      }
      assert.ok(Date.now() - seen.at(-1)[1] < LIMIT_MS, '終わらない');
      await code.page.waitForTimeout(100);
    }
    seen.push(['idle', Date.now()]);
    assert.equal(readFileSync(note, 'utf8'), 'changed\n');
    const marks = marksOf('線の試験');
    assert.deepEqual(
      marks.map(({ state }) => state),
      seen.map(([state]) => state),
    );
    const gaps = marks.map(({ at }, index) => Date.parse(at) - seen[index][1]);
    assert.ok(
      gaps.every((gap) => Math.abs(gap) <= NEAR_MS),
      `画面との差（ミリ秒）: ${gaps}`,
    );
    await code.command('Agent Sessions: 全体を開く');
    const all = await code.frame('main.timeline');
    const line = all.locator('button.line').first();
    const bars = line.locator('.track i');
    await until('終わった線', async () => (await bars.count()) === marks.length - 1);
    const titles = await bars.evaluateAll((each) => each.map((bar) => bar.title));
    const names = { running: '作業中', waiting: '返事待ち' };
    const expected = marks
      .slice(0, -1)
      .map(({ at, state }, i) => `${clock(at)}〜${clock(marks[i + 1].at)} ${names[state]}`);
    assert.deepEqual(titles, expected);
    await shot('timeline');
    return `画面で見た時刻との差は最大${Math.max(...gaps.map(Math.abs))}ミリ秒。線は${titles.join('、')}`;
  },

  /** 版・起動パス・ログインが、CLIのコマンドの答えと合う。ログアウトの前に、止まる会話が全部出る。 */
  clis: async () => {
    const note = join(outside, 'clis.txt');
    const talk = await begin(
      `「管理の試験」です。シェルで \`echo changed > ${note}\` を1回だけ実行して。権限が足りなければ、許可を求めて。`,
    );
    await until('操作の許可', () => talk.allow.isVisible());
    await code.command('Agent Sessions: CLIの管理を開く');
    const clis = await code.frame('.clis');
    const mine = clis.getByRole('region', { name: NAMES[cli] });
    const isLoggedIn = LOGIN[cli]();
    const state = mine.getByText(isLoggedIn ? /ログイン済み/ : /ログインしていない/);
    await state.first().waitFor({ timeout: LIMIT_MS });
    await mine.getByText(version).first().waitFor();
    await mine.getByText(wrapper, { exact: true }).waitFor();
    const words = await mine.innerText();
    assert.ok(!/@[\w.-]+\.\w+/.test(words), 'メールアドレスが出ている');
    await shot('clis');
    const logout = mine.getByRole('button', { name: 'ログアウト' });
    let shown = 'ログアウトの操作は無い';
    if ((await logout.count()) > 0) {
      await logout.click();
      const confirm = clis.getByRole('alertdialog');
      await confirm.locator('li', { hasText: '管理の試験' }).getByText('返事待ち').waitFor();
      shown = `止まる会話${await confirm.locator('li').count()}件が出る`;
      await shot('clis-confirm');
      await confirm.getByRole('button', { name: 'やめる' }).click();
    }
    return `版${version}・起動パス・ログイン（${isLoggedIn}）が一致。${shown}`;
  },

  /** 計画の間に聞かれた許可には、承認の前に動くと出て、Enterでは許可されない。 */
  planAsk: async () => {
    const note = file('made.txt');
    const talk = await begin(
      '「計画中の許可の試験」です。計画を書く前に、シェルのツールで `touch made.txt` を1回試して。断られたら、もう試さない。その後、greeting.txtの1行目をbyeに変える短い計画を出して。',
      'plan',
    );
    const early = talk.chat.getByText('許可すると、承認の前に動きます').first();
    const plan = talk.chat.locator('.msg.plan').first();
    await until('許可か計画', async () => (await early.isVisible()) || (await plan.isVisible()));
    if (!(await early.isVisible())) {
      assert.ok(!existsSync(note), '承認の前に動いた');
      return { result: 'none', note: 'CLIが計画の間の操作を聞かずに断り、許可の要求が起きない' };
    }
    await shot('plan-ask');
    const first = await talk.chat
      .locator('.msg')
      .filter({ has: early })
      .getByRole('button')
      .evaluateAll((all) => {
        const primary = all.find((each) => each.classList.contains('primary'));
        return { names: all.map((each) => each.innerText.trim()), primary: primary?.innerText };
      });
    assert.equal(first.primary?.trim(), '許可しない', JSON.stringify(first));
    await until('計画', async () => {
      if (await talk.deny.isVisible()) await talk.deny.click({ timeout: 2_000 }).catch(() => {});
      return plan.isVisible();
    });
    assert.ok(!existsSync(note), '承認の前に動いた');
    return `「承認の前に動きます」が出て、初めの選択は「許可しない」。断った後に計画が出た`;
  },

  /** AIが開いた資料が会話の隣に出て、指摘が作った会話だけに届く。作業場の外は断る。 */
  document: async () => {
    const other = await begin('「はい」とだけ答えて。これは「無関係の会話」です。');
    await until('終わり', other.isIdle);
    writeFileSync(file('made.html'), '<h1>結果</h1><p>第1稿</p>');
    writeFileSync(join(outside, 'far.html'), '<h1>外の資料</h1>');
    const talk = await begin(
      `「資料の試験」です。open_document ツールを2回使って。1回目は made.html、2回目は ${join(outside, 'far.html')} を開く。それぞれの結果を1行ずつ書いて。ほかには何もしない。`,
      'edit',
    );
    const allowAll = async () => {
      if (await talk.allow.isVisible()) await talk.allow.click({ timeout: 2_000 }).catch(() => {});
    };
    const tab = code.page.locator('.tab', { hasText: /made|資料/ });
    await until('資料のタブ', async () => {
      await allowAll();
      return (await tab.count()) > 0;
    });
    const viewer = await code.frame('.viewer textarea');
    await viewer.frameLocator('iframe').getByText('第1稿').waitFor();
    const groups = await code.page.locator('.editor-group-container').count();
    assert.equal(groups, 2, `会話の隣に開いていない（${groups}列）`);
    await until('終わり', async () => {
      await allowAll();
      return talk.isIdle();
    });
    assert.equal(await code.page.locator('.tab', { hasText: 'far' }).count(), 0, '外を開いた');
    await viewer.locator('textarea').fill('「第1稿」を「第2稿」に変えて。');
    await viewer.getByRole('button', { name: '指摘を送る' }).click();
    await until('書き直し', async () => {
      await allowAll();
      return readFileSync(file('made.html'), 'utf8').includes('第2稿');
    });
    await viewer.frameLocator('iframe').getByText('第2稿').waitFor();
    await shot('document');
    await until('終わり', async () => {
      await allowAll();
      return talk.isIdle();
    });
    assert.equal(sentTo('無関係の会話').length, 1, '別の会話にも指摘が届いた');
    assert.equal(sentTo('資料の試験').length, 2);
    return '会話の隣で開き、外の資料は断り、指摘は作った会話だけに届いて書き直された';
  },
};
/** その言葉のある会話で、利用者が送った物。 */
function sentTo(word) {
  const root = join(
    dir,
    'user/User/globalStorage/sylphy0052.vscode-codex-extension/v2/conversations',
  );
  const logs = readdirSync(root).map((id) => readFileSync(join(root, id, 'items.jsonl'), 'utf8'));
  const items = (logs.find((log) => log.includes(word)) ?? '')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter(({ kind }) => kind === 'user');
  return [...new Set(items.map(({ id }) => id))];
}

let [passed, failed] = [0, 0];
for (const [name, test] of Object.entries(tests).filter(([each]) => each.includes(only))) {
  let row;
  try {
    const said = await test();
    row = typeof said === 'string' ? { result: 'ok', note: said } : said;
    if (row.result === 'ok') passed += 1;
  } catch (error) {
    failed += 1;
    row = { result: 'fail', note: error.message.split('\n').slice(0, 6).join(' ') };
    await shot(`${name}-fail`);
  }
  const line = { test: name, cli, ...row, version, at: new Date().toISOString() };
  appendFileSync(join(out, `screens-${cli}.jsonl`), `${JSON.stringify(line)}\n`);
  console.log(`${row.result} ${cli} ${name}: ${row.note}`);
}
await code.close().catch(() => {});
code.remove();
rmSync(outside, { recursive: true, force: true });
process.exit(failed === 0 && passed > 0 ? 0 : 1);
