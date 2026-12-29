import assert from 'node:assert/strict';

const approve = '承認して進める';

async function startChat(code) {
  await code.command('Agent Sessions: 新しい会話');
  return code.frame('.composer textarea');
}
async function say(chat, text) {
  await chat.locator('.composer textarea').fill(text);
  await chat.locator('.composer textarea').press('Enter');
}

export default {
  コマンドから空の会話タブが開く: async (open, shot) => {
    const code = await open();
    const chat = await startChat(code);
    assert.equal(await chat.locator('h1').innerText(), '新しい会話');
    assert.match(await code.page.locator('.tab.active').innerText(), /新しい会話/);
    await shot('chat-empty');
  },

  '計画を差し戻し、次の版を承認すると作業が進む': async (open, shot) => {
    const code = await open({ replay: true });
    const outside = [];
    code.page.on('request', (request) => {
      if (request.url().includes('/leak')) outside.push(request.url());
    });
    const chat = await startChat(code);
    await chat.getByRole('button', { name: '先に計画を出す' }).click();
    await say(chat, '検索を速くして');

    const plan = await code.frame('.plan textarea');
    const body = plan.frameLocator('iframe');
    await body.getByText('索引を1回だけ作り').waitFor();
    await shot('plan-1');
    await plan.locator('textarea').fill('測る枚数を書いて');
    await plan.getByRole('button', { name: '差し戻す' }).click();
    await body.locator('main .chg', { hasText: '1万枚で測る' }).waitFor();
    assert.equal(await plan.locator('header select').inputValue(), '2');
    await shot('plan-2');
    const spill = await chat
      .locator('body')
      .evaluate((body) =>
        [...body.querySelectorAll('*')]
          .filter((e) => e.getBoundingClientRect().right > body.clientWidth + 1)
          .map((e) => `${e.tagName}.${e.className}`),
      );
    assert.deepEqual(spill, [], '会話が横にはみ出している');

    await plan.getByRole('button', { name: approve }).click();
    await plan.getByText('承認済み｜送信済み').waitFor();
    await chat.getByText('終わりました。').waitFor();
    await shot('chat-done');
    const answers = code.received().filter((r) => r.answer);
    assert.deepEqual(
      answers.map((r) => [r.answer.approve, r.answer.comment]),
      [
        [false, '測る枚数を書いて'],
        [true, ''],
      ],
    );
    assert.deepEqual(outside, []);
  },

  '承認待ちのまま落ちても、過去の計画から承認できる': async (open) => {
    const before = await open({ replay: true });
    const chat = await startChat(before);
    await chat.getByRole('button', { name: '先に計画を出す' }).click();
    await say(chat, '検索を速くして');
    await before.frame('.plan textarea');
    await before.crash();

    const after = await open({ replay: true, dir: before.dir });
    await after.command('Agent Sessions: 過去の計画を開く');
    await after.page.locator('.quick-input-list .monaco-list-row').first().click();
    const plan = await after.frame('.plan textarea');
    await plan.getByRole('button', { name: approve }).click();
    await plan.getByText('承認済み｜送信済み').waitFor();
    const sent = after.received().filter((r) => r.send?.includes('承認する'));
    assert.equal(sent.length, 1);
  },

  作業を中断できる: async (open) => {
    const code = await open({ replay: true });
    const chat = await startChat(code);
    await say(chat, '長い作業');
    await chat.getByRole('button', { name: '中断する' }).click();
    await chat.getByText('中断した').waitFor();
    assert.equal(await chat.locator('.composer textarea').isEnabled(), true);
  },
};
