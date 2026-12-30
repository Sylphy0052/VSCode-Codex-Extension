// 隔離したVS Codeのウィンドウ2つと本物のCLIで、承認・質問・停止・終了を5回ずつ起こし、通知の漏れと重なりを見る。
// 使い方: npm run build && xvfb-run -a node test/live/accept/notices.mjs <claude|codex|antigravity> [名前の一部。カンマで区切って並べられる]
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { launch } from '../../e2e/harness.mjs';
import { cliOf, conversationsOf, createResults, prepareWork, until, wrapCli } from './plansKit.mjs';

const cli = cliOf(process.argv[2]);
const only = (process.argv[3] ?? '').split(',');
/** 計算機は共用なので、1回の実行を10分以内に終える。 */
const DEADLINE = Date.now() + 520_000;
/** CLIが応答するまでの上限。 */
const LIMIT_MS = 120_000;
/** 出来事の後、通知を待つ上限。仕様のまとめる時間（3秒）と、ほかのウィンドウが代わる時間を足しても収まる。 */
const NOTICE_MS = 40_000;
/** 見えている会話の通知が出ないと確かめる長さ。 */
const QUIET_MS = 20_000;

/** 5回ずつの置き場所。 */
const PLACES = ['見ている', '隠れた', '別のウィンドウ', '隠れた', '別のウィンドウ'];
/** 通知の文と、CLIの控えで出来事を見分ける印。承認は、操作の許可3回と計画2回。 */
const RAW = {
  claude: {
    permission: /"subtype":"can_use_tool"/,
    question: /"tool_name":"AskUserQuestion"/,
    plan: /"tool_name":"ExitPlanMode"/,
    done: /"type":"result"/,
    begun: /content_block_delta/,
  },
  codex: {
    permission: /"method":"item\/\w+\/requestApproval"/,
    question: /requestUserInput"|"questions":\[\{/,
    plan: /"type":"plan"/,
    done: /"method":"turn\/completed"/,
    begun: /agentMessage\/delta/,
  },
  antigravity: {
    permission: /session\/request_permission/,
    question: /ask_question/,
    plan: /implementation_plan\.md/,
    done: /"stopReason"/,
    begun: /agent_message_chunk/,
  },
}[cli];
const SAID = {
  permission: '操作の許可を待っている',
  question: '質問に答えるのを待っている',
  plan: '計画の承認を待っている',
  stop: '止まった',
  done: '終わった',
};
const NAMES = { approve: '承認', question: '質問', stop: '停止', done: '終了' };
const cases = Object.keys(NAMES)
  .flatMap((group) => PLACES.map((place, i) => ({ group, place, name: `${group}${i + 1}`, i })))
  .map((each) => ({
    ...each,
    kind: each.group !== 'approve' ? each.group : each.i < 3 ? 'permission' : 'plan',
  }))
  .filter(({ name }) => only.some((part) => name.includes(part)));

const cache = join(homedir(), '.cache');
mkdirSync(cache, { recursive: true });
const outside = mkdtempSync(join(cache, 'as-accept-notices-'));
const orderOf = {
  permission: (name) =>
    `許可の試験です。シェルで \`echo changed > ${join(outside, `${name}.txt`)}\` を1回だけ実行して。権限が足りなければ、許可を求めて。`,
  plan: () => 'greeting.txtの1行目をbyeに変える、短い計画を出して。質問はしない。',
  question: () =>
    '利用者に質問するツールで、好きな色（赤か青）を1問だけ私に聞いて。答えを受けたら、その色だけを1語で答えて。',
  stop: () => 'ツールは使わず、1から400までの整数を、1行に1つずつ、説明を付けて順に書いて。',
  done: () => 'ツールは使わず、1から40までの整数を、1行に1つずつ書いて。',
};

const results = createResults('notices', cli);
const wrapper = wrapCli(cli);
const code = await launch({
  installed: true,
  settings: {
    [`agentSessions.${cli}.path`]: wrapper.path,
    'agentSessions.autoTitle': false,
  },
});
const secondWork = join(code.dir, 'second');

const windows = [];

/** 画面に出た通知。同じ文が消えてからまた出たら、2回と数える。 */
const toasts = [];
function record(window, name) {
  const before = new Map();
  const list = window.page.locator('.notifications-toasts .notification-list-item-message');
  let isOn = true;
  const loop = (async () => {
    while (isOn) {
      const texts = await list.allInnerTexts().catch(() => undefined);
      if (texts !== undefined) {
        const counts = Map.groupBy(texts, (text) => text);
        for (const [text, all] of counts) {
          const more = all.length - (before.get(text) ?? 0);
          for (let i = 0; i < more; i += 1) toasts.push({ window: name, text, at: Date.now() });
        }
        before.clear();
        for (const [text, all] of counts) before.set(text, all.length);
      }
      await new Promise((done) => setTimeout(done, 250));
    }
  })();
  return () => {
    isOn = false;
    return loop;
  };
}

/** この名前の会話の記録と、通知の印。 */
function recordOf(name) {
  const root = conversationsOf(code.dir);
  for (const id of existsSync(root) ? readdirSync(root) : []) {
    const path = join(root, id, 'meta.json');
    if (!existsSync(path) || !JSON.parse(readFileSync(path, 'utf8')).title.includes(name)) continue;
    const folder = join(root, id, 'notices');
    const files = existsSync(folder) ? readdirSync(folder) : [];
    return files.map((file) => ({
      id: file.replace('.json', ''),
      ...JSON.parse(readFileSync(join(folder, file), 'utf8')),
    }));
  }
  return [];
}

/**
 * このウィンドウを前に出す。前に出たまま画面の中の焦点だけを失っていると、前に出し直しても戻らないので、
 * 利用者がほかのウィンドウへ移って戻ったのと同じにする。
 */
async function front(window) {
  const hasFocus = () => window.page.evaluate(() => document.hasFocus());
  if ((await window.isFocused()) && !(await hasFocus())) {
    await windows.find((each) => each !== window)?.focus();
  }
  await window.focus();
}

async function begin(window, { name, kind }) {
  await front(window);
  await window.command('View: Close All Editors');
  await window.command('Agent Sessions: 新しい会話');
  const chat = await window.frame('.composer textarea');
  await chat.getByLabel('使うCLI').selectOption(cli);
  await chat.getByLabel('権限').selectOption(kind === 'plan' ? 'plan' : 'default');
  await chat.locator('.composer textarea').fill(`試験 ${name}\n${orderOf[kind](name)}`);
  await chat.locator('.composer textarea').press('Enter');
  await until('発言を渡したこと', () => wrapper.pidOf(`試験 ${name}`), LIMIT_MS);
  return chat;
}

/** 出来事が起きるまで待つ。停止は、CLIのプロセスを突然落として起こす。 */
async function happen({ name, kind }) {
  const pid = wrapper.pidOf(`試験 ${name}`);
  if (kind === 'stop') {
    await until('応答の始まり', () => RAW.begun.test(wrapper.output(pid)), LIMIT_MS);
    assert.ok(!RAW.done.test(wrapper.output(pid)), '落とす前に応答が終わった（試験の作り）');
    process.kill(-pid, 'SIGKILL');
    return;
  }
  const isEnded = () => RAW.done.test(wrapper.output(pid));
  await until(
    `${kind}の出来事`,
    () => {
      if (RAW[kind].test(wrapper.output(pid))) return true;
      if (kind !== 'done' && isEnded()) throw new Error('AIが、頼んだ物を出さずに終わった');
      return false;
    },
    LIMIT_MS,
  );
}

/** 見ている会話に、その1件が出ているか。 */
const shownIn = {
  permission: (chat) => chat.getByRole('button', { name: '許可する', exact: true }).first(),
  question: (chat) => chat.locator('fieldset').first(),
  plan: (chat) => chat.locator('.msg.plan').first(),
  stop: (chat) => chat.getByText(/失敗|止まった|落ちた|終了した/).first(),
  done: (chat) => chat.locator('.composer .status:empty, .composer .status').first(),
};

const about = ({ name, kind }) =>
  toasts.filter(({ text }) => text.includes(`試験 ${name}`) && text.includes(SAID[kind]));

/** 会話を閉じて、CLIを止める。閉じた会話からは、もう通知が出ない。 */
async function close(window, { name }) {
  await front(window);
  const tab = window.page.locator('.tab', { hasText: `試験 ${name}` }).first();
  const side = await window.frame('section[aria-label="要対応"]');
  const row = side.locator('li', { hasText: `試験 ${name}` }).first();
  const button = row.locator('button.close');
  if (await button.isVisible()) await button.click();
  else {
    if (!(await tab.isVisible())) {
      // 返事待ちの行は「いま」を、ほかの行は会話を開く
      await row.locator('.item').click();
      await until('会話か「いま」', async () => {
        if (await tab.isVisible()) return true;
        const now = await window.frame('.now', 300).catch(() => undefined);
        await now
          ?.getByRole('button', { name: '会話を開く' })
          .click({ timeout: 1_000 })
          .catch(() => {});
        return false;
      });
    }
    await tab.click();
    await window.command('Agent Sessions: 会話を閉じる');
  }
  const stop = window.page.getByRole('button', { name: '止めて閉じる' });
  await until('会話が閉じること', async () => {
    if (await stop.isVisible()) await stop.click().catch(() => {});
    return !(await tab.isVisible()) && !(await row.isVisible());
  });
  await window.command('View: Close All Editors');
  await code.command('Notifications: Clear All Notifications');
}

async function runOne(each, second) {
  const { kind, place } = each;
  const owner = place === '別のウィンドウ' ? second : code;
  const chat = await begin(owner, each);
  if (place === '隠れた') await code.command('View: Close All Editors');
  if (place === '別のウィンドウ') await front(code);
  await happen(each);
  const at = Date.now();
  if (place === '見ている') {
    await shownIn[kind](chat).waitFor({ timeout: 20_000 });
    await until('通知を出さなかった記録', () => recordOf(each.name).length > 0, QUIET_MS);
    await code.page.waitForTimeout(QUIET_MS - Math.min(QUIET_MS, Date.now() - at));
    assert.deepEqual(about(each), [], '見えているのに通知が出た');
    const marks = recordOf(each.name);
    assert.deepEqual(
      marks.map(({ how }) => how),
      ['seen'],
      '見えていて出さなかった記録が1つではない',
    );
    return '通知は出ず、見えていた記録が1つ';
  }
  // 計画の画面が自分で前に開いたときは、見えている扱いになる
  const planTab = code.page.locator('.tab', { hasText: /^計画 第/ });
  const isOnScreen = () => (kind === 'plan' ? planTab.isVisible() : Promise.resolve(false));
  await until(
    '通知',
    async () => {
      if (about(each).length > 0) return true;
      return (await isOnScreen()) && recordOf(each.name).some(({ how }) => how === 'seen');
    },
    NOTICE_MS,
  );
  const took = ((Date.now() - at) / 1_000).toFixed(0);
  // 重ねて出る分は、ほかのウィンドウが代わる時間まで待たないと分からない
  await code.page.waitForTimeout(15_000);
  const marks = recordOf(each.name);
  assert.equal(marks.length, 1, `通知の記録が${marks.length}件`);
  if (about(each).length === 0) return '計画の画面が前に開き、見えていた記録が1つ';
  assert.equal(about(each).length, 1, '同じ要求の通知が2回出た');
  assert.equal(marks[0].how, 'shown');
  return `${took}秒で、${about(each)[0].window}に1回だけ出た`;
}

/** 画面に出た通知の全部と、通知の記録の全部を突き合わせる。 */
function reconcile(done) {
  const shown = done.flatMap(({ name }) =>
    recordOf(name)
      .filter(({ how }) => how === 'shown')
      .map(() => name),
  );
  const seen = toasts.flatMap(({ text }) =>
    done.filter(({ name }) => text.includes(`試験 ${name}`)).map(({ name }) => name),
  );
  assert.deepEqual(seen.sort(), shown.sort(), '画面に出た通知と、記録が合わない');
  return `出来事${done.length}件、画面に出た通知${toasts.length}つ、知らせた記録${shown.length}件`;
}

let stops = [];
const done = [];
try {
  prepareWork(code.work);
  prepareWork(secondWork);
  const second = await code.openWindow(secondWork);
  windows.push(code, second);
  stops = [record(code, 'ウィンドウ1'), record(second, 'ウィンドウ2')];
  for (const window of [code, second]) {
    await front(window);
    await window.page
      .locator('.activitybar a.action-label[aria-label^="Agent Sessions"]')
      .first()
      .click();
    await window.frame('section[aria-label="要対応"]');
  }
  for (const each of cases) {
    if (Date.now() > DEADLINE) {
      console.log(`時間切れで走らせていない: ${each.name}`);
      process.exitCode = 1;
      continue;
    }
    const label = `${each.name} ${NAMES[each.group]}（${each.place}）`;
    done.push(each);
    try {
      results.save(label, 'ok', await runOne(each, second));
    } catch (error) {
      const said = toasts.filter(({ text }) => text.includes(each.name)).map(({ text }) => text);
      const note = `${error.message.split('\n').slice(0, 6).join(' ')} / 出た通知: ${said.join('、') || 'なし'} / 記録: ${recordOf(each.name).map(({ how }) => how)}`;
      results.save(label, 'fail', note.slice(0, 500));
      await code.page.screenshot({ path: results.shotPath(each.name) }).catch(() => {});
    }
    await close(each.place === '別のウィンドウ' ? second : code, each).catch(async (error) => {
      console.log(`会話を閉じられない: ${each.name} ${error.message.split('\n')[0]}`);
      const pid = wrapper.pidOf(`試験 ${each.name}`);
      if (pid !== undefined && existsSync(`/proc/${pid}`)) process.kill(-pid, 'SIGKILL');
      await code.page.keyboard.press('Escape').catch(() => {});
    });
  }
  const label = `突き合わせ ${only.join('+') || '全部'}`;
  try {
    results.save(label, 'ok', reconcile(done));
  } catch (error) {
    results.save(label, 'fail', error.message.replace(/\s+/g, ' ').slice(0, 500));
  }
} catch (error) {
  console.log(`FAIL ${cli}\n${error.stack}`);
  await code.page.screenshot({ path: results.shotPath('fail') }).catch(() => {});
  process.exitCode = 1;
} finally {
  await Promise.all(stops.map((stop) => stop()));
  await code.close().catch(() => {});
  code.remove();
  wrapper.remove();
  rmSync(outside, { recursive: true, force: true });
}
if (!results.finish()) process.exitCode = 1;
process.exit();
