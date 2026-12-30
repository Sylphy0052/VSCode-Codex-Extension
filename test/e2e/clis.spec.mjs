// 「CLIの管理」を、本物のVS Codeで操作する。CLIは偽物で、利用者の認証には触れない。
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const NARROW = { width: 700, height: 800 };
const THEMES = {
  light: 'Default Light Modern',
  dark: 'Default Dark Modern',
  contrast: 'Default High Contrast',
};
/** 版・ログインの状態・ログイン・ログアウトだけを持つCLI。ログインの印は、隣のファイルに置く。 */
const FAKE_CLAUDE = `#!/bin/sh
here=$(dirname "$0")
echo "$*" >> "$here/calls"
case "$*" in
  --version) echo '7.0.1 (fake)' ;;
  'auth status --json')
    if [ -e "$here/in" ]; then echo '{"loggedIn":true,"authMethod":"fake.ai","email":"a@example.com"}'
    else echo '{"loggedIn":false}'; exit 1; fi ;;
  'auth login') touch "$here/in" ;;
  'auth logout') rm "$here/in" ;;
  *) exit 2 ;;
esac
`;
const FAKE_CODEX = `#!/bin/sh
case "$*" in
  --version) echo 'fake 7.0.2' ;;
  *) echo 'Not logged in' >&2; exit 1 ;;
esac
`;

/** 偽のCLIを置いて開く。Antigravityは、入っていないことにする。 */
async function withClis(open, settings, test) {
  const dir = mkdtempSync(join(tmpdir(), 'as-clis-'));
  try {
    writeFileSync(join(dir, 'claude'), FAKE_CLAUDE, { mode: 0o755 });
    writeFileSync(join(dir, 'codex'), FAKE_CODEX, { mode: 0o755 });
    writeFileSync(join(dir, 'in'), '');
    await test(await open({ replay: true, vars: { AS_CLIS: dir }, settings }), dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const calls = (dir) =>
  existsSync(join(dir, 'calls')) ? readFileSync(join(dir, 'calls'), 'utf8').split('\n') : [];
const section = (frame, name) => frame.getByRole('region', { name });
async function begin(code, text, wait) {
  await code.command('Agent Sessions: 新しい会話');
  const chat = await code.frame('.composer textarea');
  await chat.locator('.composer textarea').fill(text);
  await chat.locator('.composer textarea').press('Enter');
  await chat.getByText(wait).first().waitFor();
}
const overflow = (frame) =>
  frame
    .locator('body')
    .evaluate((body) =>
      [...body.querySelectorAll('*')]
        .filter((e) => e.getBoundingClientRect().right > body.clientWidth + 1)
        .map((e) => `${e.tagName}.${e.className}`),
    );

export default {
  'サイドバーから「CLIの管理」を開き、止まる会話を確かめてログアウトし、ログインし直す': (
    open,
    shot,
  ) =>
    withClis(open, {}, async (code, dir) => {
      await begin(code, '長い作業', '作業中');
      await code.command('View: Close All Editors');
      await begin(code, '許可が要る作業', '操作の許可');
      await code.command('View: Close All Editors');
      await code.page.locator('.activitybar a.action-label[aria-label^="Agent Sessions"]').click();
      const sidebar = await code.frame('section[aria-label="要対応"]');
      await sidebar.getByRole('button', { name: 'CLIの管理' }).click();

      const clis = await code.frame('.clis');
      const claude = section(clis, 'Claude Code');
      await claude.getByText('ログイン済み（fake.ai）').waitFor();
      await claude.getByText('7.0.1').waitFor();
      await claude.getByText(join(dir, 'claude'), { exact: true }).waitFor();
      await section(clis, 'Codex').getByText('ログインしていない').waitFor();
      await section(clis, 'Antigravity').getByText('使えない').waitFor();
      assert.equal(await clis.getByText('example.com').count(), 0);

      // 初めの選択は「やめる」なので、Enterを押しても何も動かない
      await claude.getByRole('button', { name: 'ログアウト' }).click();
      const confirm = clis.getByRole('alertdialog');
      await confirm.getByText('ログアウトすると、これらは止まります').waitFor();
      assert.equal(await confirm.locator('li').count(), 2);
      await confirm.locator('li', { hasText: '長い作業' }).getByText('作業中').waitFor();
      await confirm.locator('li', { hasText: '許可が要る作業' }).getByText('返事待ち').waitFor();
      const cancel = confirm.getByRole('button', { name: 'やめる' });
      const outline = await cancel.evaluate(
        (e) => e.ownerDocument.defaultView.getComputedStyle(e).outlineStyle,
      );
      assert.equal(outline, 'solid', '初めの選択が見えない');
      await shot('clis-confirm');
      await code.page.keyboard.press('Enter');
      await confirm.waitFor({ state: 'detached' });
      assert.ok(!calls(dir).includes('auth logout'), 'やめたのにログアウトした');

      await claude.getByRole('button', { name: 'ログアウト' }).click();
      await confirm.getByRole('button', { name: 'ログアウトする' }).click();
      await claude.getByText('ログインしていない').waitFor();
      assert.ok(calls(dir).includes('auth logout'));
      await shot('clis-out');

      // 動いていた会話は止まっているので、次は止まる会話が無い
      await claude.getByRole('button', { name: 'ログイン' }).click();
      await claude.getByText('ログイン済み（fake.ai）').waitFor();
      await claude.getByRole('button', { name: 'ログアウト' }).click();
      await confirm.getByText('動いている会話と、返事待ちの会話は無い').waitFor();
    }),

  ...Object.fromEntries(
    Object.entries(THEMES).map(([name, theme]) => [
      `「CLIの管理」が、横にはみ出さない（${name}）`,
      (open, shot) =>
        withClis(open, { 'workbench.colorTheme': theme }, async (code) => {
          await code.page.setViewportSize(NARROW);
          await begin(code, '長い題の会話でも読めるかを確かめる'.repeat(6) + '許可', '操作の許可');
          await code.command('View: Close All Editors');
          await code.command('Agent Sessions: CLIの管理を開く');
          const clis = await code.frame('.clis');
          await section(clis, 'Claude Code').getByRole('button', { name: 'ログアウト' }).click();
          await clis.getByRole('alertdialog').locator('li').waitFor();
          assert.deepEqual(await overflow(clis), []);
          await shot(`clis-${name}`);
        }),
    ]),
  ),
};
