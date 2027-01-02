import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** 赤い正方形の画像。中身を目でも確かめられる大きさにする。 */
const makePng = (app, width = 64, height = 64) =>
  app.evaluate(
    ({ nativeImage }, size) => {
      const red = Buffer.alloc(size.width * size.height * 4);
      for (let at = 0; at < red.length; at += 4) red.set([40, 40, 220, 255], at);
      return nativeImage.createFromBitmap(red, size).toDataURL();
    },
    { width, height },
  );

async function startChat(code) {
  await code.command('Agent Sessions: 新しい会話');
  return code.frame('.composer textarea');
}
/** 画像が、本当に描けたか。読み込みを断られた画像は幅が0になる。 */
const drawn = (image) => image.evaluate((img) => img.decode().then(() => img.naturalWidth));

export default {
  '貼り付けた画像が見え、送ると発言に残り、CLIへ届く': async (open, shot) => {
    const code = await open({ replay: true });
    const url = await makePng(code.app);
    const chat = await startChat(code);
    const box = chat.locator('.composer textarea');
    await box.fill('この色を使って');
    await code.app.evaluate(
      ({ clipboard, nativeImage }, data) =>
        clipboard.writeImage(nativeImage.createFromDataURL(data)),
      url,
    );
    await box.press('Control+V');
    const preview = chat.locator('.compose .images img');
    await preview.waitFor();
    assert.equal(await drawn(preview), 64);
    await shot('attach-paste');
    await box.press('Enter');
    const said = chat.locator('.msg.me');
    await said.getByText('この色を使って ［画像 1］').waitFor();
    assert.equal(await drawn(said.locator('img')), 64);
    await preview.waitFor({ state: 'detached' });
    await shot('attach-sent');
    const [{ send, images }] = code.received().filter((r) => r.send);
    assert.equal(send.trim(), 'この色を使って ［画像 1］');
    assert.deepEqual(
      images.map(({ type }) => type),
      ['image/png'],
    );
    assert.equal(readFileSync(images[0].path).subarray(1, 4).toString(), 'PNG');

    // 閉じて開き直しても、発言の画像が出る
    await code.command('View: Close All Editors');
    await code.command('Agent Sessions: 前の会話を開く');
    await code.page.locator('.quick-input-list .monaco-list-row').first().click();
    const again = await code.frame('.msg.me img');
    assert.equal(await drawn(again.locator('.msg.me img')), 64);
  },

  'AIが作った画像が、欄に収まって見え、押すとファイルが開く': async (open, shot) => {
    const code = await open({ replay: true });
    const url = await makePng(code.app, 1600, 1000);
    writeFileSync(join(code.work, 'made.png'), Buffer.from(url.split(',')[1], 'base64'));
    const chat = await startChat(code);
    await chat.locator('.composer textarea').fill('画像を作る');
    await chat.locator('.composer textarea').press('Enter');
    const image = chat.locator('.picture img');
    await image.waitFor();
    assert.equal(await drawn(image), 1600);
    const { width, height } = await image.boundingBox();
    const room = await chat.locator('main').evaluate((main) => main.clientWidth);
    assert.ok(height <= 400 && width <= room, `${width}x${height}、欄の幅は${room}`);
    await shot('made-picture');
    await image.click();
    await code.page.locator('.tab.active', { hasText: '.png' }).waitFor();
  },

  '`@`と`/`の候補をキーボードで選んで送れる': async (open, shot) => {
    const code = await open({ replay: true });
    writeFileSync(join(code.work, '検索 仕様.md'), '仕様');
    writeFileSync(join(code.work, 'search.ts'), 'x');
    const chat = await startChat(code);
    const box = chat.locator('.composer textarea');
    const options = chat.locator('.options [role=option]');
    await box.pressSequentially('見て @検索');
    await options.filter({ hasText: '検索 仕様.md' }).waitFor();
    await shot('attach-files');
    await box.press('Enter');
    assert.equal(await box.inputValue(), '見て @"検索 仕様.md" ');
    await options.first().waitFor({ state: 'detached' });

    await box.fill('');
    await box.pressSequentially('/');
    assert.equal(await options.count(), 2);
    await shot('attach-commands');
    await box.press('ArrowDown');
    await box.press('Enter');
    assert.equal(await box.inputValue(), '/review ');
    await box.pressSequentially('名前');
    await box.press('Enter');
    await chat.locator('.msg.me').getByText('/review 名前').waitFor();
    assert.deepEqual(
      code.received().flatMap((r) => r.send ?? []),
      ['/review 名前'],
    );
  },

  'エディターの選択範囲と、選んだファイルを付けられる': async (open, shot) => {
    const code = await open({ replay: true, settings: { 'files.simpleDialog.enable': true } });
    writeFileSync(join(code.work, 'sum.ts'), 'const a = 1;\nconst b = 2;\n');
    const chat = await startChat(code);
    await chat.locator('.composer textarea').fill('直して');
    await code.page.keyboard.press('Control+P');
    await code.page.locator('.quick-input-widget input').fill('sum.ts');
    await code.page.locator('.quick-input-list .monaco-list-row', { hasText: 'sum.ts' }).click();
    const editor = code.page.locator('.monaco-editor .view-line').first();
    await editor.click();
    await code.page.keyboard.press('Home');
    await code.page.keyboard.press('Shift+End');
    await editor.click({ button: 'right', position: { x: 20, y: 5 } });
    const item = code.page.getByRole('menuitem', { name: '選択範囲を会話に付ける' });
    await item.waitFor();
    await shot('attach-menu');
    await item.click();
    const back = await code.frame('.composer textarea');
    const box = back.locator('.composer textarea');
    const wanted = '直して\nsum.ts の1行目:\n```typescript\nconst a = 1;\n```\n';
    await code.page.waitForTimeout(500);
    assert.equal(await box.inputValue(), wanted);

    await back.getByRole('button', { name: 'ファイルを付ける' }).click();
    const path = code.page.locator('.quick-input-widget input[type=text]');
    await path.waitFor();
    await path.fill(join(code.work, 'sum.ts'));
    await path.press('Enter');
    await back.locator('.compose').waitFor();
    for (let i = 0; i < 50 && (await box.inputValue()) === wanted; i += 1) {
      await code.page.waitForTimeout(100);
    }
    assert.equal(await box.inputValue(), `${wanted}@sum.ts `);
    await shot('attach-selection');
  },
};
