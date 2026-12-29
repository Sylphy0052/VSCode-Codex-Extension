import assert from 'node:assert/strict';

export default {
  コマンドから空の会話タブが開く: async (open, shot) => {
    const code = await open();
    await code.command('Agent Sessions: 新しい会話');
    const chat = await code.frame('main.empty h1');
    assert.equal(await chat.locator('h1').innerText(), '新しい会話');
    assert.match(await code.page.locator('.tab.active').innerText(), /新しい会話/);
    await shot('chat-empty');
  },
};
