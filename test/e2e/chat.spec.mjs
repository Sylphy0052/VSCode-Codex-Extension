import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { listenOutside } from './outside.mjs';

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
    const outside = await listenOutside();
    const url = `http://127.0.0.1:${outside.http}`;
    const code = await open({ replay: true, vars: { AS_OUTSIDE: url } });
    const chat = await startChat(code);
    await chat.getByLabel('権限').selectOption('plan');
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
    assert.deepEqual(outside.hits, []);

    // 数え方が効いているかの対照。文字への置き換えと枠の制限の両方を外す（枠だけの確認はtest/webview/plan.test.tsx）
    // 制限の無い枠で同じ本文を開くと、画像・スクリプト・移動の全部が外へ出る
    const leak = await body.getByText('索引が古くなる。').innerText();
    const bare = `<iframe srcdoc="${leak.replaceAll('&', '&amp;').replaceAll('"', '&quot;')}"></iframe>`;
    await code.app.evaluate(({ BrowserWindow }, html) => {
      void new BrowserWindow({ show: false }).loadURL(`data:text/html,${encodeURIComponent(html)}`);
    }, bare);
    const wanted = ['/img', '/script', '/move'];
    const missing = () => wanted.filter((path) => !outside.hits.includes(path));
    for (let i = 0; i < 50 && missing().length > 0; i += 1) await code.page.waitForTimeout(100);
    assert.deepEqual(missing(), []);
    outside.close();
  },

  '権限・モデル・深さを途中で変えると次の発言から効き、次の会話もそこから始まる': async (
    open,
    shot,
  ) => {
    const code = await open({ replay: true });
    const chat = await startChat(code);
    const box = (frame, label) => frame.getByLabel(label, { exact: true });
    const values = (frame) =>
      Promise.all(['権限', 'モデル', '考える深さ'].map((label) => box(frame, label).inputValue()));
    await box(chat, 'モデル').selectOption('opus');
    await box(chat, '考える深さ').selectOption('high');
    await shot('chat-settings');
    await say(chat, '1つ目');
    await chat
      .getByText('CLIが返した設定: モデル claude-opus · 深さ high · 権限 default')
      .waitFor();
    await box(chat, '権限').selectOption('edit');
    // Haikuでは選べない深さなので、CLIの設定に戻る
    await box(chat, 'モデル').selectOption('haiku');
    await chat.getByText('編集は任せる: ').waitFor();
    await say(chat, '2つ目');
    await chat.getByText('モデル claude-haiku · 権限 edit').waitFor();
    await shot('chat-settings-changed');
    const sent = code.received().filter((r) => r.send);
    assert.deepEqual(
      sent.map((r) => [r.mode, r.choice]),
      [
        ['default', { model: 'opus', effort: 'high' }],
        ['edit', { model: 'haiku' }],
      ],
    );
    await code.command('View: Close All Editors');
    const next = await startChat(code);
    await next.locator('option', { hasText: 'Haiku' }).waitFor({ state: 'attached' });
    assert.deepEqual(await values(next), ['edit', 'haiku', '']);
  },

  '確認の理由を見せ、許可しないと答えが届く': async (open, shot) => {
    const code = await open({ replay: true });
    const chat = await startChat(code);
    await say(chat, '許可が要る作業');
    await chat.getByText('確認の理由: 作業場所の外。作業場所の外に書く').waitFor();
    await shot('chat-permission');
    await chat.getByRole('button', { name: '許可しない' }).click();
    await chat.getByText('この操作は実行していない').waitFor();
    assert.deepEqual(code.received().at(-1)?.answer, { kind: 'permission', allow: false });
  },

  '下位のエージェントの状態と許可の要求、会話の残量、利用枠が出る': async (open, shot) => {
    const code = await open({ replay: true });
    const chat = await startChat(code);
    const usage = chat.locator('.usage');
    await usage.getByText('5時間 残り62%').waitFor();
    await usage.getByText('1週間 残り6%').waitFor();
    await say(chat, 'エージェントを使う作業');

    const agent = chat.locator('details', { hasText: '下位のエージェント: 索引の調査' });
    await agent.getByText('作業中').waitFor();
    await chat.getByText('下位のエージェント（索引の調査）からの要求').waitFor();
    await chat.getByText('会話の残量: 次の応答が終わると出る').waitFor();
    await shot('chat-agent-asks');
    await chat.getByRole('button', { name: '許可する', exact: true }).click();
    await agent.getByText('終わった').waitFor();
    await agent.locator('summary').click();
    await agent.getByText('索引に入れるファイルの数を数える').waitFor();
    await agent.getByText('42件あった').waitFor();
    await chat.getByText('会話の残量: 残り81%（3.1万 / 16.7万').waitFor();

    // 作業が終わっても、読んだばかりの枠は使い回す。頼めば読み直す
    await usage.getByText('1週間 残り6%').waitFor();
    await usage.getByRole('button', { name: '利用枠を読み直す' }).click();
    await usage.getByText('1週間 残り5%').waitFor();
    await shot('chat-meters');
  },

  '応答中に送った指示を待ち行列に入れ、直し、途中へ伝え、終わると続けて送る': async (
    open,
    shot,
  ) => {
    const code = await open({ replay: true });
    const chat = await startChat(code);
    const queue = chat.locator('.queue');
    const sent = () => code.received().flatMap((r) => (r.send ?? r.tell ?? '').split('\n')[0]);
    await say(chat, '後で終わる作業');
    await chat.getByRole('button', { name: '中断する' }).waitFor();
    for (const text of ['1つ目の指示', '2つ目の指示', '急ぎの指示']) {
      await say(chat, text);
      await queue.getByText(text).waitFor();
    }
    await shot('chat-queue');
    const row = (text) => queue.locator('li', { hasText: text });
    await row('急ぎの指示').getByRole('button', { name: '今すぐ伝える' }).click();
    await chat.locator('.talk').getByText('急ぎの指示').waitFor();
    await row('2つ目の指示').getByRole('button', { name: '上へ動かす' }).click();
    await row('2つ目の指示').getByRole('button', { name: '直す' }).click();
    await queue.getByRole('textbox').fill('直した指示');
    await queue.getByRole('button', { name: '保存する' }).click();
    await queue.locator('li').first().getByText('直した指示').waitFor();

    writeFileSync(join(code.work, 'finish'), '');
    await queue.waitFor({ state: 'detached' });
    await chat.locator('.talk').getByText('1つ目の指示').waitFor();
    assert.deepEqual(sent(), ['後で終わる作業', '急ぎの指示', '直した指示', '1つ目の指示']);
    assert.equal(await chat.getByText('送信中').count(), 0);
  },

  '承認待ちのまま落ちても、過去の計画から承認できる': async (open) => {
    const before = await open({ replay: true });
    const chat = await startChat(before);
    await chat.getByLabel('権限').selectOption('plan');
    await say(chat, '検索を速くして');
    await before.frame('.plan textarea');
    await before.crash();

    const after = await open({ replay: true, dir: before.dir });
    await after.command('Agent Sessions: 過去の計画を開く');
    const plans = await after.frame('.plans .item');
    await plans.locator('.item').first().click();
    const plan = await after.frame('.plan textarea');
    await plan.getByRole('button', { name: approve }).click();
    await plan.getByText('承認済み｜送信済み').waitFor();
    const sent = after.received().filter((r) => r.send?.includes('承認する'));
    assert.equal(sent.length, 1);
  },

  'タブを閉じても作業が続き、開き直して会話を閉じるとCLIが止まる': async (open, shot) => {
    const code = await open({ replay: true });
    const chat = await startChat(code);
    await say(chat, '後で終わる作業');
    await chat.getByText('作業中').waitFor();
    await code.command('View: Close All Editors');
    await code.page.locator('.tab').first().waitFor({ state: 'detached' });
    writeFileSync(join(code.work, 'finish'), '');

    await code.command('Agent Sessions: 前の会話を開く');
    await code.page.locator('.quick-input-list .monaco-list-row').first().click();
    const again = await code.frame('.composer textarea');
    await again.getByText('後から終わりました。').waitFor();
    assert.deepEqual(
      code.received().filter((r) => r.stopped),
      [],
    );

    await say(again, '長い作業');
    await again.getByText('作業中').waitFor();
    await code.page.locator('.editor-actions [aria-label^="会話を閉じる"]').click();
    await code.page.getByText('作業の途中。タブだけを閉じれば').waitFor();
    await shot('chat-close');
    await code.page.getByRole('button', { name: '止めて閉じる' }).click();
    await code.page.locator('.tab').first().waitFor({ state: 'detached' });
    assert.equal(code.received().filter((r) => r.stopped).length, 1);
  },

  'CLIの履歴から前の会話を選ぶと、前のやり取りが出て、続きを送れる': async (open, shot) => {
    const code = await open({ replay: true });
    await code.command('Agent Sessions: 前の会話を開く');
    const row = code.page.locator('.quick-input-list .monaco-list-row');
    await row.filter({ hasText: 'CLIの履歴' }).waitFor();
    await shot('chat-history');
    await row.filter({ hasText: 'ターミナルの会話' }).click();
    const chat = await code.frame('.composer textarea');
    await chat.getByText('前の応答です。').waitFor();
    await chat.getByText('次に送ったときにCLIへ確かめて出す').waitFor();
    await shot('chat-resumed');
    await say(chat, '長い作業');
    await chat.getByText('作業中').waitFor();
    assert.equal(code.received().filter((r) => r.send?.startsWith('長い作業')).length, 1);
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
