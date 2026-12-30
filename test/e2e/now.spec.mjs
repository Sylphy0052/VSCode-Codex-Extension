// 「いま」と過去の計画を、本物のVS Codeで操作する。
import assert from 'node:assert/strict';

const statusBar = (window) =>
  window.page.locator('[id="Sylphy0052.vscode-codex-extension.agentSessions.status"]');
const THEMES = {
  light: 'Default Light Modern',
  dark: 'Default Dark Modern',
  contrast: 'Default High Contrast',
};
async function begin(code, text, isPlan = false) {
  await code.command('View: Close All Editors');
  await code.command('Agent Sessions: 新しい会話');
  const chat = await code.frame('.composer textarea');
  if (isPlan) await chat.getByRole('button', { name: '先に計画を出す' }).click();
  await chat.locator('.composer textarea').fill(text);
  await chat.locator('.composer textarea').press('Enter');
  if (isPlan) await chat.locator('.msg.plan').waitFor();
  else await chat.getByText('作業中').or(chat.getByText('操作の許可')).first().waitFor();
}
async function openNow(code, count) {
  await code.command('View: Close All Editors');
  await statusBar(code).getByText(`要対応 ${count}`).waitFor();
  await statusBar(code).click();
  return code.frame('.now');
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
  '「いま」だけで、許可と計画に続けて答え、過去の計画に結果が出る': async (open, shot) => {
    const code = await open({ replay: true });
    await begin(code, '許可が要る作業');
    await begin(code, '検索を速くして', true);
    const now = await openNow(code, 2);
    await now.getByText('1 / 2件目').waitFor();
    await now.getByText('確認の理由: 作業場所の外。').waitFor();
    await shot('now-permission');

    // キーボードだけで、許可して次の1件へ移る
    await now.getByRole('button', { name: '許可する' }).focus();
    await code.page.keyboard.press('Enter');
    await now.getByText('✓ 作業が再開した').waitFor();
    await shot('now-reply');
    assert.equal(
      await now.locator('h1').evaluate((h) => h.ownerDocument.activeElement === h),
      true,
    );
    await code.page.keyboard.press('Tab');
    await code.page.keyboard.press('Enter');

    const body = now.frameLocator('iframe');
    await body.getByText('索引を1回だけ作り').waitFor();
    await shot('now-plan');
    await now.locator('textarea').fill('測る枚数を書いて');
    await now.getByRole('button', { name: '差し戻す' }).click();
    await now.getByText('✓ 差し戻した').waitFor();
    await now.getByRole('button', { name: '次の1件へ' }).click();
    await body.locator('main .chg', { hasText: '1万枚で測る' }).waitFor();
    await now.getByRole('button', { name: '承認して進める' }).click();
    await now.getByText('✓ 作業が再開した').waitFor();
    await now.getByText('ほかに返事を待つ物は無い').waitFor();
    const answers = code.received().filter((r) => r.answer);
    assert.deepEqual(
      answers.map(({ answer }) => answer.allow ?? answer.approve),
      [true, false, true],
    );

    await code.command('Agent Sessions: 過去の計画を開く');
    const plans = await code.frame('.plans');
    await plans.locator('.item', { hasText: '第2版' }).getByText('終わった').waitFor();
    await plans.locator('.item', { hasText: '第1版' }).getByText('差し戻した').waitFor();
    await shot('plans');
    await plans.locator('.item', { hasText: '第1版' }).click();
    const plan = await code.frame('.plan header');
    await plan.getByText('差し戻し済み').waitFor();
    assert.equal(await plan.locator('header select').inputValue(), '1');
  },

  '「いま」の書きかけは、タブを隠しても残る': async (open) => {
    const code = await open({ replay: true });
    await begin(code, '検索を速くして', true);
    const now = await openNow(code, 1);
    await now.locator('textarea').fill('書きかけ');
    await code.command('Agent Sessions: 過去の計画を開く');
    await code.frame('.plans');
    await statusBar(code).click();
    const again = await code.frame('.now textarea');
    assert.equal(await again.locator('textarea').inputValue(), '書きかけ');
  },

  ...Object.fromEntries(
    Object.entries(THEMES).map(([name, theme]) => [
      `「いま」と過去の計画が、横にはみ出さない（${name}）`,
      async (open, shot) => {
        const code = await open({ replay: true, settings: { 'workbench.colorTheme': theme } });
        await begin(code, `${'長い題の会話でも読めるかを確かめる'.repeat(6)}許可`);
        await begin(code, '検索を速くして', true);
        const now = await openNow(code, 2);
        await now.getByRole('button', { name: '許可する' }).waitFor();
        assert.deepEqual(await overflow(now), []);
        await shot(`now-permission-${name}`);
        await now.getByRole('button', { name: '後にする' }).click();
        await now.frameLocator('iframe').getByText('索引を1回だけ作り').waitFor();
        assert.deepEqual(await overflow(now), []);
        await shot(`now-plan-${name}`);
        await code.command('Agent Sessions: 過去の計画を開く');
        const plans = await code.frame('.plans .item');
        assert.deepEqual(await overflow(plans), []);
        await shot(`plans-${name}`);
      },
    ]),
  ),
};
