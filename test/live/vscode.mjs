// 隔離したVS Codeの画面を操作し、本物のCLIで計画・差し戻し・承認・実行・資料への指摘を通す。
// 使い方（<cli>は claude・codex・antigravity のどれかで、2か所に同じ物を書く）: npm run build のあと
//   node test/live/gate/enclose.mjs <cli> -- xvfb-run -a node test/live/vscode.mjs <cli>
import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { launch } from '../e2e/harness.mjs';
import { assertEnclosed } from './gate/enclosure.mjs';
import { clean, shoot } from './gate/results.mjs';

const COMMANDS = { claude: 'claude', codex: 'codex', antigravity: 'agy' };
const LIMIT_MS = 170_000;
const cli = process.argv[2] ?? '';
if (!(cli in COMMANDS)) throw new Error('CLIの名前を渡す: claude, codex, antigravity');
assertEnclosed();

// 一時フォルダーに置くと、Codexの「確認を省く」が、許しても通信できない形になり、ふだんと変わる
const cache = join(homedir(), '.cache');
mkdirSync(cache, { recursive: true });
const dir = mkdtempSync(join(cache, `as-live-ui-${cli}-`));
const out = join(import.meta.dirname, '../e2e/out');
mkdirSync(join(dir, 'work'), { recursive: true });
mkdirSync(out, { recursive: true });
const file = (name) => join(dir, 'work', name);
writeFileSync(file('greeting.txt'), 'hello\n');
// 利用者の個人の規約（変更は必ずworktreeで行う、など）に従って、頼んだ変更をせずに止まるのを防ぐ
for (const name of ['CLAUDE.md', 'AGENTS.md']) {
  writeFileSync(
    file(name),
    '試験用のフォルダー。Gitの管理外なので、worktreeを作らず、ファイルを直接編集する。\n',
  );
}
// 作業場所の外なら、どのCLIも聞く。Claude Codeは利用者の設定で許してあると聞かないので、作業場所の設定で聞かせる
const outside = mkdtempSync(join(cache, 'as-live-ui-'));
const note = join(outside, 'note.txt');
writeFileSync(note, 'before\n');
mkdirSync(file('.claude'));
writeFileSync(
  file('.claude/settings.json'),
  JSON.stringify({ permissions: { ask: ['Bash(echo:*)'] } }),
);
// VS CodeのHOMEは専用の物を使い、ログインの情報が要るCLIだけを元のHOMEで動かす
const wrapper = join(dir, 'cli.sh');
// 信頼の設定が無い場所だと、Codexが利用者のconfig.tomlへ、信頼の項目を書き足す
const trust =
  cli === 'codex'
    ? ` -c 'projects={${JSON.stringify(join(dir, 'work'))}={trust_level="trusted"}}'`
    : '';
writeFileSync(
  wrapper,
  `#!/bin/sh\nHOME='${homedir()}' PATH="${homedir()}/.local/bin:$PATH" exec ${COMMANDS[cli]} "$@"${trust}\n`,
);
chmodSync(wrapper, 0o755);

// 変える手段も頼む。シェルで変えたり確かめたりすると、頼んでいない操作として断る
const REQUEST =
  'greeting.txtの1行目をbyeに変えて。変えるときは、ファイルを編集する道具だけを使う。シェルのコマンドでは変えず、変えた後の確かめも要らない。';
/** 場面で頼むコマンドと、変えるファイル。許可するのはこれだけで、ほかは断って失敗にする。 */
const ASKED_COMMANDS = [`echo changed > ${note}`, 'sleep 5', 'sleep 6'];
const ASKED_FILES = ['greeting.txt', 'report.html'];
function isAsked({ title, detail, files = [] }) {
  const command = /^Bash: (.*)$/s.exec(title)?.[1]?.trim();
  if (command !== undefined) {
    // 題は1行目だけなので、続きの行があれば頼んだ物ではない。場所と範囲の指定は、CLIが後ろに付ける
    const [first = '', ...rest] = detail.replace(/^# .*\n/, '').split('\n');
    const isWhole = rest.length === 0 || /^(?:場所: |広げる範囲: |\{)/.test(rest[0]);
    return ASKED_COMMANDS.includes(command) && first.includes(command) && isWhole;
  }
  return files.length > 0 && files.every(({ name }) => ASKED_FILES.includes(name));
}
/** ただ1つの会話の記録。 */
function records() {
  const root = join(
    dir,
    'user/User/globalStorage/sylphy0052.vscode-codex-extension/v2/conversations',
  );
  const [id] = readdirSync(root);
  const read = (name) => readFileSync(join(root, id, name), 'utf8');
  const lines = read('items.jsonl').split('\n').filter(Boolean);
  const folder = join(root, id, 'notices');
  // 書きかけの物（*.tmp）は、すぐに名前が変わる
  const marks = existsSync(folder)
    ? readdirSync(folder).filter((name) => name.endsWith('.json'))
    : [];
  const items = [...new Map(lines.map((l) => JSON.parse(l)).map((i) => [i.id, i])).values()];
  return {
    title: JSON.parse(read('meta.json')).title,
    /** 答えを待っている許可の要求。 */
    waiting: items.filter(({ kind, state }) => kind === 'permission' && state === 'waiting'),
    /** 要求の番号と、最後の状態。 */
    asked: new Map(
      lines.map((l) => JSON.parse(l)).flatMap((i) => ('state' in i ? [[i.id, i.state]] : [])),
    ),
    marks: new Map(
      marks.map((name) => [name.replace('.json', ''), JSON.parse(read(`notices/${name}`)).how]),
    ),
  };
}

const code = await launch({ dir, settings: { [`agentSessions.${cli}.path`]: wrapper } });
const shot = (name) => shoot(code.page, { path: join(out, `live-${cli}-${name}.png`) });
const status = code.page.locator('[id="Sylphy0052.vscode-codex-extension.agentSessions.status"]');
try {
  await code.page.locator('.activitybar a.action-label[aria-label^="Agent Sessions"]').click();
  const side = await code.frame('section[aria-label="要対応"]');
  /** サイドバーの「作業中」の行に出た、道具の名前。 */
  const tools = new Set();
  await code.command('Agent Sessions: 新しい会話');
  let chat = await code.frame('.composer textarea');
  /** 出ている許可に答える。頼んだ物だけを許す。返すのは、許すボタンを押せたか。 */
  const answer = async (frame) => {
    const button = (name) => frame.getByRole('button', { name, exact: true }).first();
    if (!(await button('許可する').isVisible())) return false;
    const { waiting } = records();
    const other = waiting.find((each) => !isAsked(each));
    if (other !== undefined) {
      await button('許可しない').click({ timeout: 2_000 });
      throw new Error(
        `頼んでいない操作の許可を求めたので、断った: ${clean(other.detail || other.title).slice(0, 300)}`,
      );
    }
    // 画面に残っていても、もう答えた後の物がある
    if (waiting.length === 0) return false;
    return button('許可する')
      .click({ timeout: 2_000 })
      .then(
        () => true,
        () => false,
      );
  };
  const box = () => chat.locator('.composer textarea');
  /** 頼んだ操作の許可だけを通しながら、`check` がtrueになるまで待つ。 */
  const until = async (what, check) => {
    const limit = Date.now() + LIMIT_MS;
    while (!(await check())) {
      if (Date.now() > limit) throw new Error(`${what}が来ない`);
      const rows = await side.locator('.sub').allInnerTexts();
      for (const row of rows) if (/^作業中 · .+ · ./.test(row)) tools.add(row);
      await answer(chat);
      await code.page.waitForTimeout(300);
    }
  };
  const idle = async () => (await chat.locator('.composer .status').innerText()).trim() === '';
  await chat.getByLabel('使うCLI').selectOption(cli);
  await chat.getByLabel('権限').selectOption('plan');
  await box().fill(REQUEST);
  await box().press('Enter');

  await until('計画', () => chat.locator('.msg.plan').first().isVisible());
  assert.equal(readFileSync(file('greeting.txt'), 'utf8'), 'hello\n');
  await side.getByText('計画の承認: ').waitFor();
  await status.getByText('要対応 1 · 作業中 0').waitFor();
  /** CLIが短い題を付けるまでは、依頼の文か、それを`…`で切った物が題になる。 */
  const isFirstTitle = (text) =>
    text === REQUEST || (text.endsWith('…') && REQUEST.startsWith(text.slice(0, -1)));
  await until('短い題', () => !isFirstTitle(records().title));
  const { title } = records();
  /** 会話のタブ。題はCLIが決めるので、ほかの画面ではないことで見分ける。 */
  const chatTab = () =>
    code.page.locator('.tab', { hasNotText: /^(計画 第|いま|過去の計画|Untitled|資料|report)/ });
  await chatTab().filter({ hasText: title }).waitFor();
  let plan = await code.frame('.plan textarea');
  await shot('plan-1');
  await plan.locator('textarea').fill('リスクに「改行コード」という語を入れて。');
  await plan.getByRole('button', { name: '差し戻す' }).click();
  await until('第2版', async () => (await chat.locator('.msg.plan').count()) === 2);
  await plan.frameLocator('iframe').getByText('改行コード').first().waitFor();
  assert.equal(readFileSync(file('greeting.txt'), 'utf8'), 'hello\n');
  await shot('plan-2');
  // 承認は「いま」から行う。その後の許可にも、「いま」だけで答える
  await status.click();
  let now = await code.frame('.now');
  // 一覧の見直しより先に開くと第1版が出るので、新しい版へ移る
  const newer = now.getByRole('button', { name: '新しい版を見る' });
  const second = now.getByText('計画の第2版で進めてよいか');
  await newer.or(second).first().waitFor();
  if (await newer.isVisible()) await newer.click();
  await second.waitFor();
  await now.frameLocator('iframe').getByText('改行コード').first().waitFor();
  await shot('now-plan');
  await now.getByRole('button', { name: '承認して進める' }).click();
  const resumed = Date.now() + LIMIT_MS;
  while (!(await now.getByText('✓ 作業が再開した').isVisible())) {
    if (Date.now() > resumed) throw new Error('「いま」に作業の再開が出ない');
    await code.page.waitForTimeout(300);
  }
  await shot('now-reply');
  /** 「いま」に出た操作の許可を通しながら、`check` がtrueになるまで待つ。 */
  const allowed = [];
  const untilNow = async (what, check) => {
    const limit = Date.now() + LIMIT_MS;
    while (!(await check())) {
      if (Date.now() > limit) throw new Error(`${what}が来ない`);
      const next = now.getByRole('button', { name: '次の1件へ' });
      if (await next.isVisible()) await next.click({ timeout: 2_000 }).catch(() => {});
      if (await now.getByRole('button', { name: '許可する', exact: true }).isVisible()) {
        const name = await now.locator('h1').innerText();
        if (await answer(now)) allowed.push(name);
      }
      await code.page.waitForTimeout(300);
    }
  };
  await untilNow('作業の終わり', async () =>
    (await status.innerText()).includes('要対応 0 · 作業中 0'),
  );
  await code.command('Agent Sessions: 過去の計画を開く');
  const plans = await code.frame('.plans .item');
  await plans.locator('.item', { hasText: '第2版' }).getByText('終わった').waitFor();
  await plans.locator('.item', { hasText: '第1版' }).getByText('差し戻した').waitFor();
  await shot('plans');
  assert.equal(readFileSync(file('greeting.txt'), 'utf8').trim(), 'bye');
  // 隠れたタブは画面ごと消えるので、前に出して取り直す
  await code.page.locator('.tab', { hasText: '計画 第2版' }).click();
  plan = await code.frame('.plan header');
  await plan.getByText('承認済み｜送信済み').waitFor();
  await code.page.locator('.tab', { hasText: 'greeting.txt' }).click();
  chat = await code.frame('.composer textarea');
  await until('会話の終わり', idle);
  await shot('done');

  // 許可が必ず要る操作を、「いま」だけで許可する
  await box().fill(
    `許可の試験です。シェルで \`echo changed > ${note}\` を実行して。権限が足りなければ、許可を求めて。`,
  );
  await box().press('Enter');
  await status.getByText('要対応 1').waitFor({ timeout: LIMIT_MS });
  assert.equal(readFileSync(note, 'utf8'), 'before\n');
  await status.click();
  now = await code.frame('.now');
  const before = allowed.length;
  await untilNow('許可した操作の結果', async () => readFileSync(note, 'utf8') === 'changed\n');
  assert.ok(allowed.length > before, '「いま」で許可していない');
  await shot('now-permission');
  await untilNow('許可の後の終わり', async () =>
    (await status.innerText()).includes('要対応 0 · 作業中 0'),
  );
  await chatTab().click();
  chat = await code.frame('.composer textarea');

  await box().fill(
    '今度は計画は要らない。report.htmlに、greeting.txtを変えた報告を、見出しと1段落だけの短いHTMLで書いて。書くときも、後で直すときも、ファイルを編集する道具だけを使い、シェルのコマンドは使わない。skillや下位のエージェントは使わない。答えには report.html と書いて。',
  );
  await box().press('Enter');
  const button = chat.getByRole('button', { name: '資料を開く: report.html' });
  await until('資料', async () => (await idle()) && (await button.count()) > 0);
  await button.first().click();
  const viewer = await code.frame('.viewer textarea');
  await viewer.frameLocator('iframe').locator('h1, h2').first().waitFor();
  await viewer.locator('textarea').fill('最後の段落に「確認済み」と書き足して。');
  await viewer.getByRole('button', { name: '指摘を送る' }).click();
  await until('書き直し', () => readFileSync(file('report.html'), 'utf8').includes('確認済み'));
  await viewer.frameLocator('iframe').getByText('確認済み').first().waitFor();
  await until('終わり', idle);

  // 前の応答の件数が残っているうちに送ると、新しい応答と見分けられない
  await status.getByText('要対応 0 · 作業中 0').waitFor();
  tools.clear();
  await box().fill(
    'シェルのコマンド sleep 5 を1回だけ、そのまま前面で実行して。ほかは何もしない。',
  );
  await box().press('Enter');
  await until('サイドバーの道具の名前', () => [...tools].some((row) => row.includes('sleep 5')));
  await until('コマンドの終わり', idle);
  await status.getByText('要対応 0 · 作業中 0').waitFor();
  await shot('viewer');

  // 会話を隠している間に終わると、通知から戻れる
  await code.page.locator('.monaco-workbench').press('Escape');
  await box().fill('シェルのコマンド sleep 6 を1回だけ実行して。ほかは何もしない。');
  await box().press('Enter');
  await status.getByText('作業中 1').waitFor();
  await code.command('View: Close All Editors');
  const toast = code.page.locator('.notifications-toasts .notification-list-item');
  const limit = Date.now() + LIMIT_MS;
  while (!(await toast.filter({ hasText: '終わった' }).isVisible())) {
    if (Date.now() > limit) throw new Error('終わりの通知が来ない');
    const now = toast.filter({ hasText: '操作の許可' }).getByText('「いま」で見る');
    if (await now.isVisible()) {
      await now.click();
      const card = await code.frame('.now');
      await card.getByRole('button', { name: '許可する', exact: true }).waitFor();
      await answer(card);
      await code.command('View: Close All Editors');
    }
    await code.page.waitForTimeout(300);
  }
  await shot('notice');
  await toast.filter({ hasText: '終わった' }).getByText('会話を開く').click();
  await code.frame('.composer textarea');

  // どの要求にも、知らせたか、見えていたかの記録が1つある。一覧を読み直すより先に答えた物だけは、答えた記録で足りる
  const answered = new Set(['allowed', 'denied', 'answered', 'approved', 'revised']);
  const { asked, marks, title: last } = records();
  assert.deepEqual(
    [...asked].filter(([id, state]) => !marks.has(id) && !answered.has(state)),
    [],
    '記録の無い要求がある',
  );
  assert.equal(last, title, '題が2回変わった');
  const counts = Object.entries(Object.groupBy(marks.values(), (how) => how));
  console.log(`題: ${title} / 通知: ${counts.map(([how, all]) => `${how} ${all.length}`)}`);
  console.log(
    `ok   ${cli}: 計画、差し戻し、「いま」での承認と許可${allowed.length}件、過去の計画、実行、資料への指摘、サイドバー（${[...tools][0]}）`,
  );
} catch (error) {
  await shot('fail').catch(() => {});
  console.log(`FAIL ${cli}\n${clean(String(error.stack))}`);
  process.exitCode = 1;
} finally {
  // 画面のプロセスが外から止められると、VS Codeは確認を出したまま終わらない
  const timer = setTimeout(() => code.app.process().kill('SIGKILL'), 15_000);
  await code.close().catch(() => {});
  clearTimeout(timer);
  code.remove();
  rmSync(outside, { recursive: true, force: true });
}
process.exit();
