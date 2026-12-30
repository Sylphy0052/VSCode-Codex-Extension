// 承認・質問・停止・終了の通知と、会話の題を、本物のVS Codeで確かめる。
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

const toasts = (window) =>
  window.page.locator('.notifications-toasts .notification-list-item-message');
async function begin(window, text) {
  await window.command('View: Close All Editors');
  await window.command('Agent Sessions: 新しい会話');
  const chat = await window.frame('.composer textarea');
  await chat.locator('.composer textarea').fill(text);
  await chat.locator('.composer textarea').press('Enter');
  return chat;
}
const wait = (window, ms) => window.page.waitForTimeout(ms);

export default {
  '隠れた会話の許可と終わりを1つの通知で知らせ、「いま」へ移れる。見えている物は出さない': async (
    open,
    shot,
  ) => {
    const code = await open({ replay: true });
    const chat = await begin(code, '見えている作業');
    await chat.getByText('始めます。').waitFor();
    await wait(code, 5_000);
    assert.equal(await toasts(code).count(), 0);

    const first = await begin(code, '後で終わる作業');
    await first.getByText('作業中').waitFor();
    // 見えている間に届いた許可は知らせないので、タブを閉じた後に届かせる
    const second = await begin(code, '後で許可が要る[作業](command:workbench.action.quit)');
    await second.getByText('作業中').waitFor();
    await code.command('View: Close All Editors');
    writeFileSync(join(code.work, 'finish'), '');
    const toast = toasts(code).first();
    await toast.waitFor();
    await shot('notice');
    await wait(code, 4_000);
    const texts = await toasts(code).allInnerTexts();
    assert.match(texts.join('\n'), /操作の許可を待っている/);
    assert.match(texts.join('\n'), /終わった/);
    // 外から来た文は、押せるリンクにならない
    assert.equal(await toasts(code).locator('a').count(), 0);
    await code.page.getByRole('button', { name: '「いま」で見る' }).first().click();
    const now = await code.frame('.now');
    await now.getByRole('button', { name: '許可する' }).waitFor();
  },

  '3つのウィンドウのうち、最後に前へ出した1つだけが知らせる': async (open) => {
    const code = await open({ replay: true, installed: true });
    const others = [];
    for (const name of ['second', 'third']) {
      const path = join(code.dir, `${name}.code-workspace`);
      writeFileSync(path, JSON.stringify({ folders: [{ path: 'work' }] }));
      others.push(await code.openWindow(path));
    }
    const [second, third] = others;
    const chat = await begin(code, '後で終わる作業');
    await chat.getByText('作業中').waitFor();
    // 1回目は、VS Codeが前に出ていると思い込んでいるので伝わらない。離れてから戻る
    for (const window of [second, third, second]) {
      await window.focus();
      await wait(window, 500);
    }
    await wait(second, 1_000);
    writeFileSync(join(code.work, 'finish'), '');
    await toasts(second).getByText('終わった').waitFor({ timeout: 20_000 });
    await second.page.screenshot({ path: 'test/e2e/out/notice-window.png' });
    // ほかのウィンドウが代わるまでの時間を過ぎても、重ねて出ない
    await wait(second, 15_000);
    for (const window of [code, third]) assert.equal(await toasts(window).count(), 0);
  },

  '最初の応答の後に、タブの名前が短い題に替わる': async (open) => {
    const code = await open({ replay: true });
    const chat = await begin(code, '検索を速くして、題を付ける');
    await chat.getByText('始めます。').waitFor();
    await code.page.locator('.tab', { hasText: '索引の作成' }).waitFor();
  },
};
