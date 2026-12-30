// サイドバー・ステータスバー・バッジを、本物のVS Codeで操作する。
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const LIST_LIMIT_MS = 60_000;
const NARROW_PX = 240;
const STORE = 'user/User/globalStorage/sylphy0052.vscode-codex-extension/v2/conversations';
const THEMES = {
  light: 'Default Light Modern',
  dark: 'Default Dark Modern',
  contrast: 'Default High Contrast',
};

const statusBar = (window) =>
  window.page.locator('[id="Sylphy0052.vscode-codex-extension.agentSessions.status"]');
const badge = (window) =>
  window.page
    .locator('.activitybar .action-item', {
      has: window.page.locator('[aria-label^="Agent Sessions"]'),
    })
    .locator('.badge-content');
/** 左端のアイコンを押して、サイドバーを開く。 */
async function openSidebar(window) {
  await window.page.locator('.activitybar a.action-label[aria-label^="Agent Sessions"]').click();
  return window.frame('section[aria-label="要対応"]');
}
async function say(window, text) {
  await window.command('Agent Sessions: 新しい会話');
  const chat = await window.frame('.composer textarea');
  await chat.locator('.composer textarea').fill(text);
  await chat.locator('.composer textarea').press('Enter');
  return chat;
}
async function until(what, check, limit = 15_000) {
  const end = Date.now() + limit;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`${what}にならない`);
    await new Promise((done) => setTimeout(done, 100));
  }
}
/** 作り話の会話を記録へ足す。 */
function record(code, id, change) {
  const ago = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
  const { minutes = 5, wait, ...rest } = change;
  const folder = join(code.dir, STORE, id);
  mkdirSync(folder, { recursive: true });
  const meta = {
    id,
    cli: 'claude',
    cwd: code.work,
    mode: 'default',
    createdAt: ago(minutes + 10),
    running: false,
    status: wait === undefined ? 'idle' : 'waiting',
    lastActiveAt: ago(minutes),
    closed: false,
    waiting:
      wait === undefined ? [] : [{ itemId: 'p', kind: 'plan', title: wait, since: ago(minutes) }],
    ...rest,
  };
  writeFileSync(join(folder, 'meta.json'), JSON.stringify(meta));
}
/** 左の列の幅を、境目を引いて変える。 */
async function resize(window, width) {
  const { page } = window;
  const box = await page.locator('.part.sidebar').boundingBox();
  await page.mouse.move(box.x + box.width, 400);
  await page.mouse.down();
  await page.mouse.move(box.x + width, 400, { steps: 5 });
  await page.mouse.up();
}
/** 横にはみ出した部品。長い文は行の中で省くので、文ではなく、行とボタンの端を見る。 */
const overflow = (side) =>
  side.locator('body').evaluate((body) => {
    const { clientWidth, scrollWidth } = body.ownerDocument.documentElement;
    const wide = [...body.querySelectorAll('section, h2 > *, li, button, .time, .sub')].filter(
      (element) => element.getBoundingClientRect().right > clientWidth,
    );
    return [
      ...(scrollWidth > clientWidth ? [`横に${scrollWidth - clientWidth}px動く`] : []),
      ...wide.map((element) => `${element.tagName}.${element.className}`),
    ];
  });

export default {
  '返事待ちがステータスバー・バッジ・サイドバーに出て、キーボードで開いて答えると消える': async (
    open,
    shot,
  ) => {
    const code = await open({ replay: true });
    await until('起動直後の件数', async () =>
      (await statusBar(code).innerText()).includes('要対応 0 · 作業中 0'),
    );
    const side = await openSidebar(code);
    await side.getByText('会話はまだ無い').waitFor();
    await shot('sidebar-empty');

    const chat = await say(code, '許可が要る作業');
    await chat.getByRole('button', { name: '許可する' }).waitFor();
    await side.getByText('操作の許可: Bash').waitFor();
    await until('ステータスバーの件数', async () =>
      (await statusBar(code).innerText()).includes('要対応 1 · 作業中 0'),
    );
    await until('バッジの件数', async () => (await badge(code).innerText()) === '1');
    await shot('sidebar-waiting');

    await code.command('View: Close All Editors');
    const row = side.locator('section[aria-label="要対応"] .item');
    await row.focus();
    await code.page.keyboard.press('Enter');
    const now = await code.frame('.now');
    await now.getByRole('button', { name: '許可する' }).click();
    await side.getByText('返事を待つ物は無い').waitFor();
    await until('ステータスバーが0件', async () =>
      (await statusBar(code).innerText()).includes('要対応 0'),
    );
    await until('バッジが消えた状態', async () => !(await badge(code).isVisible()));
  },

  '中断すると待ち行列は残り、開き直した後も、続けるまで送らない': async (open, shot) => {
    const before = await open({ replay: true });
    await say(before, '長い作業');
    const first = await before.frame('.composer textarea');
    await first.locator('.composer textarea').fill('残した指示');
    await first.getByRole('button', { name: '待ち行列に入れる' }).click();
    await first.getByText('待ち行列 1件').waitFor();
    await first.getByRole('button', { name: '中断する' }).click();
    await first.getByText('中断したので、後から入れた分も含めて止めている').waitFor();
    await shot('chat-queue-held');
    await before.crash();

    const after = await open({ replay: true, dir: before.dir });
    const arrived = () => after.received().filter((r) => r.send?.includes('残した指示')).length;
    const side = await openSidebar(after);
    await side.locator('.item', { hasText: '待ち行列 1件' }).first().click();
    const chat = await after.frame('.queue');
    await chat.locator('.queue').getByText('残した指示').waitFor();
    assert.equal(arrived(), 0);
    await chat.getByRole('button', { name: '続けて送る' }).click();
    await chat.locator('.queue').waitFor({ state: 'detached' });
    assert.equal(arrived(), 1);
  },

  'ほかのリポジトリの件数が出て、そのウィンドウが落ちると要対応に「止まった」と出る': async (
    open,
  ) => {
    const code = await open({ replay: true, installed: true });
    const path = join(code.dir, 'another');
    mkdirSync(path);
    const other = await code.openWindow(path);
    const side = await openSidebar(other);
    await say(code, '長い作業');
    await side.locator('section[aria-label="ほかのリポジトリ"]').getByText('作業中 1').waitFor();
    assert.match(await statusBar(other).innerText(), /要対応 0 · 作業中 1/);
    await side.locator('section[aria-label="ほかのリポジトリ"] .item').click();
    await until('相手のウィンドウが前', () => code.isFocused());

    // 落ちたウィンドウのリポジトリは、もうどこでも開いていない
    await code.crashWindow('work');
    await side
      .locator('section[aria-label="要対応"]')
      .getByText('止まった')
      .waitFor({ timeout: LIST_LIMIT_MS });
    await other.page.screenshot({ path: 'test/e2e/out/sidebar-stopped.png' });
    await side.getByRole('button', { name: '「長い作業」を閉じて' }).click();
    await side.getByText('返事を待つ物は無い').waitFor();
  },

  ...Object.fromEntries(
    Object.entries(THEMES).map(([name, theme]) => [
      `30件でも、狭い幅で横にはみ出さない（${name}）`,
      async (open, shot) => {
        const code = await open({ replay: true, settings: { 'workbench.colorTheme': theme } });
        const side = await openSidebar(code);
        await resize(code, NARROW_PX);
        record(code, 'one', { title: '検索を速くする', wait: '索引を1回だけ作る' });
        await side.getByText('計画の承認: 索引を1回だけ作る').waitFor();
        await shot(`sidebar-1-${name}`);
        const long = '長い題の会話で、途中を省いても何の仕事か分かるかを確かめる';
        for (let at = 0; at < 29; at += 1) {
          const stopped = { status: 'failed', title: `${at} ${long}`, minutes: at * 60 };
          const waiting = { title: `${at} ${long}`, wait: `${at} ${long}`, minutes: at * 40 };
          record(code, `more-${at}`, at % 5 === 0 ? stopped : waiting);
        }
        record(code, 'done', { title: '終わった会話' });
        record(code, 'old', { title: '前の会話', minutes: 60 * 48 });
        const rows = side.locator('section[aria-label="要対応"] .item');
        await until('30件', async () => (await rows.count()) === 30);
        assert.deepEqual(await overflow(side), []);
        await shot(`sidebar-30-${name}`);
        await side.getByRole('button', { name: /前の会話 \d+件/ }).scrollIntoViewIfNeeded();
        await shot(`sidebar-30-end-${name}`);
      },
    ]),
  ),
};
