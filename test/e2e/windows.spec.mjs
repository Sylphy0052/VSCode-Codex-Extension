// 1つのプロファイルで複数のウィンドウを開き、会話を動かしているウィンドウを途中で落とす。
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

const LIST_LIMIT_MS = 60_000;

/** 会話を動かすウィンドウを開き、会話を1つ終わらせておく。 */
async function openOwner(open) {
  const code = await open({ replay: true, installed: true });
  await code.command('Agent Sessions: 新しい会話');
  const chat = await code.frame('.composer textarea');
  await say(chat, '始め');
  await chat.getByText('始めます。').waitFor();
  return { code, chat };
}
/** 同じフォルダーを含むワークスペースを、別のウィンドウで開く。 */
async function openAnother(code, name) {
  const path = join(code.dir, `${name}.code-workspace`);
  writeFileSync(path, JSON.stringify({ folders: [{ path: 'work' }] }));
  return code.openWindow(path);
}
const rows = (window) => window.page.locator('.quick-input-list .monaco-list-row');
/** 「前の会話を開く」で会話を選んで開く。 */
async function openChat(window) {
  await window.command('Agent Sessions: 前の会話を開く');
  await rows(window).filter({ hasText: 'Claude Code' }).first().click();
  return window.frame('.composer textarea');
}
async function say(chat, text) {
  await chat.locator('.composer textarea').fill(text);
  await chat.locator('.composer textarea').press('Enter');
}
const sent = (code, text) => code.received().filter((r) => r.send?.startsWith(text));
async function until(what, check, limit = 15_000) {
  const end = Date.now() + limit;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`${what}にならない`);
    await new Promise((done) => setTimeout(done, 100));
  }
}

export default {
  '別のウィンドウから、送る・中断する・相手のウィンドウを前に出すができる': async (open, shot) => {
    const { code, chat } = await openOwner(open);
    const other = await openAnother(code, 'other');
    const viewer = await openChat(other);
    await viewer.getByText('別のウィンドウが動かしている').waitFor();

    await say(viewer, '長い作業');
    await chat.getByText('作業中').waitFor();
    await viewer.getByText('作業中').waitFor();
    assert.equal(sent(code, '長い作業').length, 1);
    assert.equal(await chat.locator('.msg.me .said').last().innerText(), '長い作業');
    await other.page.screenshot({ path: 'test/e2e/out/window-remote.png' });

    await viewer.getByRole('button', { name: '中断する' }).click();
    await chat.getByText('中断した').waitFor();
    await viewer.getByText('中断した').waitFor();

    // 会話のタブを隠してから、別のウィンドウから呼び出す
    const front = () => code.page.locator('.tab.active').innerText();
    await code.command('File: New Untitled Text File');
    await until('会話のタブが隠れた状態', async () => !(await front()).includes('始め'));
    await other.page.bringToFront();
    await viewer.getByRole('button', { name: 'そのウィンドウを開く' }).click();
    await until('相手のウィンドウが前', () => code.isFocused());
    await until('会話のタブが前', async () => (await front()).includes('始め'));
    await shot('window-revealed');
  },

  '受け付ける前にウィンドウが落ちても、送った文は1回だけ届く': async (open) => {
    const { code } = await openOwner(open);
    const other = await openAnother(code, 'other');
    const viewer = await openChat(other);
    await viewer.getByText('別のウィンドウが動かしている').waitFor();
    process.kill(await code.hostPid('work'), 'SIGSTOP');
    await say(viewer, '続き');
    await viewer.getByText('送信中').waitFor();
    assert.equal(sent(code, '続き').length, 0);
    await code.crashWindow('work');

    await until('届いた状態', () => sent(code, '続き').length > 0);
    await viewer.getByText('送信中').waitFor({ state: 'detached' });
    await viewer.getByText('別のウィンドウが動かしている').waitFor({ state: 'detached' });
    await say(viewer, 'その次');
    await until('次の文が届いた状態', () => sent(code, 'その次').length > 0);
    assert.equal(sent(code, '続き').length, 1);
  },

  '送った直後にウィンドウが落ちたら、届いたかを確かめ、2回は送らない': async (open) => {
    const { code } = await openOwner(open);
    const other = await openAnother(code, 'other');
    const viewer = await openChat(other);
    await viewer.getByText('別のウィンドウが動かしている').waitFor();
    await say(viewer, '反応の無い作業');
    await until('届いた状態', () => sent(code, '反応の無い作業').length > 0);
    await code.crashWindow('work');

    await viewer.getByText('別のウィンドウからの発言は届いている').waitFor();
    await viewer.getByText('送信中').waitFor({ state: 'detached' });
    assert.equal(sent(code, '反応の無い作業').length, 1);
  },

  '3つのうち1つが作業中に落ちると、残りの一覧に「止まった」と出て、続きを頼める': async (open) => {
    const { code, chat } = await openOwner(open);
    const [second, third] = [await openAnother(code, 'second'), await openAnother(code, 'third')];
    await say(chat, '長い作業');
    await chat.getByText('作業中').waitFor();
    const shown = async (window) => {
      await window.command('Agent Sessions: 前の会話を開く');
      const row = rows(window).filter({ hasText: 'Claude Code' }).first();
      const text = await row.innerText();
      await window.page.keyboard.press('Escape');
      return text;
    };
    for (const window of [second, third])
      assert.match(await shown(window), /作業中｜別のウィンドウ/);

    await code.crashWindow('work');
    for (const window of [second, third]) {
      await until(
        '一覧が「止まった」',
        async () => /止まった/.test(await shown(window)),
        LIST_LIMIT_MS,
      );
    }
    const viewer = await openChat(third);
    await viewer.getByText('前回は作業の途中で閉じた').waitFor();
    await third.page.screenshot({ path: 'test/e2e/out/window-stopped.png' });
    await say(viewer, '続けて');
    await until('届いた状態', () => sent(code, '続けて').length > 0);
    assert.match(await shown(second), /別のウィンドウ/);
    assert.equal(sent(code, '長い作業').length, 1);
  },

  '3つのウィンドウの会話の間で、許可した文だけが1回ずつ届き、作業中の相手には終わってから届く':
    async (open, shot) => {
      const { code, chat } = await openOwner(open);
      const openPeer = async (name) => {
        const window = await openAnother(code, name);
        await window.command('Agent Sessions: 新しい会話');
        const peer = await window.frame('.composer textarea');
        await say(peer, `${name}の用意`);
        await peer.getByText('始めます。').waitFor();
        return { window, peer };
      };
      const { peer: idle } = await openPeer('second');
      const { window: third, peer: busy } = await openPeer('third');
      await say(busy, '後で終わる作業');
      await busy.getByText('作業中').waitFor();
      const letters = (body) =>
        code.received().filter((r) => r.send?.startsWith('別の会話「') && r.send.includes(body));

      await say(chat, '伝言 その1');
      await chat.getByText('別の会話へ送る: secondの用意').waitFor();
      await new Promise((done) => setTimeout(done, 1_500));
      assert.equal(letters('その1').length, 0);
      await shot('letter-ask');
      await chat.getByRole('button', { name: '許可する', exact: true }).click();
      await idle
        .locator('.msg.peer')
        .getByText('別の会話「始め」（Claude Code）のAIから')
        .waitFor();
      await idle.getByText('伝言を読みました。').waitFor();

      await chat.getByText('別の会話へ送る: thirdの用意').waitFor();
      await chat.getByRole('button', { name: 'この会話の間は許可する' }).click();
      await chat.getByText('受け付けた。まだ届いていない: 相手の会話が作業中').waitFor();
      await busy.locator('.queue').getByText('別の会話「始め」（Claude Code）から').waitFor();
      assert.equal(letters('その1').length, 1);
      await shot('letter-waiting');
      await third.page.screenshot({ path: 'test/e2e/out/letter-queued.png' });
      writeFileSync(join(code.work, 'finish'), '');
      await busy.getByText('伝言を読みました。').waitFor();
      await until('2通とも届いた状態', async () => {
        return (await chat.locator('.msg.peer .result').allInnerTexts()).join() === '届いた,届いた';
      });

      await say(chat, '伝言 その2');
      await until('聞かずに2通とも届いた状態', () => letters('その2').length === 2);
      assert.equal(letters('その1').length, 2);
      await third.page.screenshot({ path: 'test/e2e/out/letter-received.png' });
    },
};
