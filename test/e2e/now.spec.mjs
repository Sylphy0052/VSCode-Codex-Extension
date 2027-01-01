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
  if (isPlan) await chat.getByLabel('権限').selectOption('plan');
  await chat.locator('.composer textarea').fill(text);
  await chat.locator('.composer textarea').press('Enter');
  if (isPlan) await chat.locator('.msg.plan').waitFor();
  else await chat.getByText('作業中').or(chat.getByText('操作の許可')).first().waitFor();
}
/** 始めた会話が要対応に出てから、「いま」を開く。 */
async function ask(code, text) {
  await code.command('View: Close All Editors');
  await code.command('Agent Sessions: 新しい会話');
  const chat = await code.frame('.composer textarea');
  // 前の会話で選んだ権限を引き継がない
  await chat.getByLabel('権限').selectOption('default');
  await chat.locator('.composer textarea').fill(text);
  await chat.locator('.composer textarea').press('Enter');
}
async function openNow(code, count) {
  await code.command('View: Close All Editors');
  await statusBar(code).getByText(`要対応 ${count}`).waitFor();
  await statusBar(code).click();
  return code.frame('.now');
}
/** 要素が、窓の上端から帯の上端までに全部見えているか。 */
const isClear = (target) =>
  target.evaluate((element) => {
    const { top, bottom } = element.getBoundingClientRect();
    const band = element.ownerDocument.querySelector('.band').getBoundingClientRect();
    return top >= 0 && bottom <= band.top + 1;
  });
const isInWindow = (target) =>
  target.evaluate((element) => {
    const { top, bottom } = element.getBoundingClientRect();
    return top >= 0 && bottom <= element.ownerDocument.defaultView.innerHeight;
  });
/** 画面に見えている行を、本文の字の位置から数える。帯の表示とは別の測り方にする。 */
const seenLines = (frame) =>
  frame.locator('pre.command').evaluate((pre) => {
    const page = pre.ownerDocument;
    const end = page.querySelector('.band').getBoundingClientRect().top;
    const walker = page.createTreeWalker(pre, 4);
    const seen = [];
    let at = 0;
    while (walker.nextNode()) {
      for (const text of walker.currentNode.data.split('\n').slice(0, 1)) {
        at += 1;
        if (text === '') continue;
        const range = page.createRange();
        range.selectNodeContents(walker.currentNode);
        const { top, bottom } = range.getBoundingClientRect();
        if (top >= 0 && bottom <= end) seen.push(at);
      }
    }
    return [seen[0], seen.at(-1)];
  });
const WIDE = { width: 1700, height: 900 };
const MIDDLE = { width: 1000, height: 800 };
const NARROW = { width: 1000, height: 900 };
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

  '長いコマンドは、最後の行まで見てから許可する': async (open, shot) => {
    const code = await open({ replay: true });
    await code.page.setViewportSize(MIDDLE);
    await ask(code, '長い説明の許可');
    const now = await openNow(code, 1);
    const allow = now.getByRole('button', { name: '許可する' });
    const range = now.getByText(/^全60行のうち\d+〜\d+行目を表示$/);
    await now.getByText('全60行', { exact: true }).first().waitFor();
    await now.locator('.before td', { hasText: '起動に9秒かかる' }).waitFor();
    assert.equal(await now.locator('.before a').count(), 0);
    assert.equal(await isInWindow(allow), false);
    assert.equal(await isInWindow(now.getByRole('button', { name: '許可しない' })), true);
    const more = now.getByRole('button', { name: '続きを見る' });
    await more.focus();
    // 帯の中のボタンへ移っただけでは、材料は動かない
    await code.page.waitForTimeout(300);
    assert.equal(await now.evaluate(() => globalThis.scrollY), 0);
    let last = 0;
    for (let step = 0; step < 15 && !(await isInWindow(allow)); step += 1) {
      await code.page.keyboard.press('Enter');
      await code.page.waitForTimeout(600);
      if (await range.isVisible()) {
        const [from, to] = (await range.textContent()).match(/\d+(?=〜|行目)/g).map(Number);
        const real = await seenLines(now);
        assert.deepEqual([from, to], real);
        // 前の画面と続いていて、見ていない行が残らない
        assert.ok(from <= last + 1, `${last}行目の次が${from}行目`);
        last = to;
      }
      if (step === 1) await shot('now-long-middle');
    }
    assert.equal(last, 60);
    assert.equal(await isClear(allow), true);
    await shot('now-long-end');
    const copied = await now.locator('pre.command').evaluate((pre) => {
      const selection = pre.ownerDocument.getSelection();
      selection.selectAllChildren(pre);
      const text = selection.toString();
      selection.removeAllRanges();
      return text.split('\n');
    });
    assert.equal(copied.length, 60);
    assert.equal(copied[1], 'node scripts/build-index.mjs --part 2');
    assert.equal(copied[29], '');

    // 背の高い窓なら収まる。許可するボタンは帯へ戻り、焦点も残る
    await allow.focus();
    await code.page.setViewportSize({ width: 1700, height: 2600 });
    await now.locator('.band').getByRole('button', { name: '許可する' }).waitFor();
    assert.equal(await now.locator('.tail').count(), 0);
    assert.equal(await allow.evaluate((b) => b.ownerDocument.activeElement === b), true);
    await code.page.setViewportSize(MIDDLE);
    await now.locator('.tail').getByRole('button', { name: '許可する' }).waitFor();
    assert.equal(await allow.evaluate((b) => b.ownerDocument.activeElement === b), true);
    await code.page.keyboard.press('Enter');
    await now.getByText('✓ 作業が再開した').waitFor();
  },

  '窓の高さをどこで止めても、許可のボタンの場所が行き来しない': async (open) => {
    const code = await open({ replay: true });
    await ask(code, '許可が要る作業');
    const now = await openNow(code, 1);
    await now.getByRole('button', { name: '許可する' }).waitFor();
    const places = new Set();
    for (let height = 640; height >= 300; height -= 7) {
      await code.page.setViewportSize({ width: 900, height });
      await code.page.waitForTimeout(80);
      const moves = await now.locator('main').evaluate(async (main) => {
        let count = 0;
        const observer = new main.ownerDocument.defaultView.MutationObserver(
          (all) => (count += all.length),
        );
        observer.observe(main, { childList: true, subtree: true });
        await new Promise((done) => setTimeout(done, 120));
        observer.disconnect();
        return count;
      });
      assert.equal(moves, 0, `高さ${height}`);
      const isInBand = (await now.locator('.band button', { hasText: '許可する' }).count()) === 1;
      places.add(isInBand);
      // 帯にあるなら、全部が1画面に収まっている
      const hasScroll = await now
        .locator('html')
        .evaluate((html) => html.scrollHeight > html.clientHeight + 1);
      assert.equal(hasScroll, !isInBand, `高さ${height}`);
    }
    assert.equal(places.size, 2);
  },

  '質問は、残っている問へ移りながら、キーボードだけで答えられる': async (open, shot) => {
    const code = await open({ replay: true });
    await code.page.setViewportSize({ width: 1000, height: 560 });
    await ask(code, '2つの質問');
    const now = await openNow(code, 1);
    await now.locator('.before table').waitFor();
    await shot('now-question');
    await now.getByRole('button', { name: '会話を開く' }).focus();
    // 帯は、焦点のある欄を隠さない
    for (let at = 0; at < 9; at += 1) {
      await code.page.keyboard.press('Tab');
      const focused = now.locator(':focus');
      if (await focused.evaluate((e) => e.closest('.material') !== null)) {
        assert.equal(await isClear(focused), true, await focused.textContent());
      }
    }
    await now.getByRole('button', { name: '2問目' }).focus();
    await code.page.keyboard.press('Enter');
    const second = now.locator('fieldset').nth(1);
    const first = second.getByRole('button').first();
    assert.equal(await first.evaluate((b) => b.ownerDocument.activeElement === b), true);
    await code.page.waitForTimeout(300);
    assert.equal(await isClear(first), true);
    await code.page.keyboard.press('Enter');
    await now.getByRole('button', { name: '1問目' }).focus();
    await code.page.keyboard.press('Enter');
    await code.page.keyboard.press('Tab');
    await code.page.keyboard.press('Enter');
    await now.getByText('選んだ答え: SQLiteに置く、ファイルに置く').waitFor();
    await shot('now-question-picked');
    await now.getByRole('button', { name: '答える' }).focus();
    await code.page.keyboard.press('Enter');
    await now.getByText('✓ 作業が再開した').waitFor();
    const { answers } = code.received().find((r) => r.answer).answer;
    assert.deepEqual(answers, { q0: ['SQLiteに置く'], q1: ['ファイルに置く'] });
  },

  '計画の返事の欄は、幅が広いときだけ右に出て、幅を変えても書きかけと焦点が残る': async (
    open,
    shot,
  ) => {
    const code = await open({ replay: true });
    await begin(code, '検索を速くして', true);
    await code.page.setViewportSize(WIDE);
    const now = await openNow(code, 1);
    const isBeside = () =>
      now.locator('main').evaluate((main) => {
        const frame = main.querySelector('iframe').getBoundingClientRect();
        const foot = main.querySelector('footer').getBoundingClientRect();
        if (foot.left >= frame.right) return true;
        if (foot.top >= frame.bottom) return false;
        throw new Error('返事の欄が本文と重なっている');
      });
    const width = () => now.locator('html').evaluate((html) => html.clientWidth);
    await now.locator('textarea').fill('書きかけ');
    assert.ok((await width()) >= 1000);
    assert.equal(await isBeside(), true);
    assert.deepEqual(await overflow(now), []);
    await shot('now-plan-wide');
    await code.page.setViewportSize(MIDDLE);
    assert.ok((await width()) < 1000);
    assert.equal(await isBeside(), false);
    const area = now.locator('textarea');
    assert.equal(await area.inputValue(), '書きかけ');
    assert.equal(await area.evaluate((a) => a.ownerDocument.activeElement === a), true);
  },

  ...Object.fromEntries(
    Object.entries(THEMES).map(([name, theme]) => [
      `「いま」の帯が、幅を変えても横にはみ出さない（${name}）`,
      async (open, shot) => {
        const code = await open({ replay: true, settings: { 'workbench.colorTheme': theme } });
        await begin(code, '検索を速くして', true);
        await ask(code, '長い説明の許可');
        await ask(code, '2つの質問');
        await ask(code, '止まる作業');
        const now = await openNow(code, 4);
        for (const title of ['plan', 'long', 'question', 'stopped']) {
          if (title === 'plan') await now.frameLocator('iframe').getByText('結論').waitFor();
          else await now.locator('.band').waitFor();
          for (const [size, viewport] of Object.entries({ wide: WIDE, narrow: NARROW })) {
            await code.page.setViewportSize(viewport);
            await code.page.waitForTimeout(300);
            assert.deepEqual(await overflow(now), [], `${title} ${size}`);
            await shot(`now-${title}-${size}-${name}`);
          }
          await now.getByRole('button', { name: '後にする' }).click();
        }
      },
    ]),
  ),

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
