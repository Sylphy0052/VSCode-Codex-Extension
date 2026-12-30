// キーボードだけで、サイドバーの一覧から返事まで進めるかを確かめる。マウスとfocus()は使わない。
/* global getComputedStyle */
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { launch } from '../../e2e/harness.mjs';
import { keepAlive, NO_CLI, OUT, until } from './common.mjs';
import { fill } from './fiction.mjs';

/** コマンドの一覧から、キーだけで選ぶ。 */
async function typeCommand(page, title) {
  await page.keyboard.press('F1');
  const input = page.locator('.quick-input-widget input[type="text"]');
  await input.waitFor();
  await page.keyboard.type(title);
  await page
    .locator('.quick-input-list .monaco-list-row.focused', {
      hasText: title.split(' ')[0],
    })
    .first()
    .waitFor();
  await page.keyboard.press('Enter');
}

/** 今キーを受けている部品。 */
async function focused(page) {
  for (const frame of page.frames()) {
    const hit = await frame
      .evaluate(() => {
        const element = document.activeElement;
        if (!document.hasFocus() || !element || element === document.body) return undefined;
        if (element.tagName === 'IFRAME') return undefined;
        const style = getComputedStyle(element);
        return {
          text: element.textContent.replace(/\s+/g, ' ').trim().slice(0, 60),
          isAsking: element.closest('section[aria-label="要対応"]') !== null,
          isItem: element.classList.contains('item'),
          // 今どこに居るかが、見て分かる印
          hasRing: style.outlineStyle !== 'none' || style.boxShadow !== 'none',
        };
      })
      .catch(() => undefined);
    if (hit !== undefined) return hit;
  }
  return undefined;
}

/** 合う部品まで、Tabで進む。押した回数と、その部品を返す。 */
async function tabTo(page, what, isTarget, limit = 80) {
  const seen = [];
  for (let presses = 1; presses <= limit; presses += 1) {
    await page.keyboard.press('Tab');
    const hit = await focused(page);
    seen.push(hit?.text ?? '-');
    if (hit !== undefined && isTarget(hit)) return { presses, ...hit };
  }
  throw new Error(`Tab ${limit}回で${what}に届かない: ${seen.slice(-6).join(' / ')}`);
}

/** 1件のときは、CLIの代わりに本当に許可を求めさせる。 */
async function askPermission(code) {
  await code.command('Agent Sessions: 新しい会話');
  const chat = await code.frame('.composer textarea');
  await chat.locator('.composer textarea').fill('許可が要る作業');
  await chat.locator('.composer textarea').press('Enter');
  await chat.getByRole('button', { name: '許可する' }).waitFor();
  await code.command('View: Close All Editors');
}

async function reply(code, count, steps) {
  const { page } = code;
  await typeCommand(page, '仕事 View');
  await code.frame('section[aria-label="要対応"] .item');
  const row = await tabTo(page, '要対応の行', (hit) => hit.isAsking && hit.isItem);
  steps.push(
    `行までTab ${row.presses}回「${row.text.slice(0, 20)}」印${row.hasRing ? 'あり' : 'なし'}`,
  );
  await page.keyboard.press('Enter');
  await code.frame('main.now');
  const label = count === 1 ? '許可する' : '承認して進める';
  const button = await tabTo(page, label, (hit) => hit.text === label);
  steps.push(`${label}までTab ${button.presses}回 印${button.hasRing ? 'あり' : 'なし'}`);
  await page.screenshot({ path: join(OUT, `looks/キーボード-${count}件.jpg`), quality: 60 });
  const before = code.received().length;
  await page.keyboard.press('Enter');
  // CLIの側に届いた記録で確かめる
  await until('返事がCLIに届く', () => code.received().length > before, 15_000);
  const last = code.received().slice(before);
  steps.push(`CLIが受けた物: ${JSON.stringify(last[0]).slice(0, 80)}`);
  if (!row.hasRing || !button.hasRing) throw new Error(`キーの位置の印が無い。${steps.join('、')}`);
}

export async function keyboardTest(count, report) {
  const dir = mkdtempSync(join(tmpdir(), 'as-keys-'));
  mkdirSync(join(dir, 'work'), { recursive: true });
  mkdirSync(join(OUT, 'looks'), { recursive: true });
  const stop = keepAlive(count === 1 ? [] : fill(dir, count));
  const steps = [];
  let code;
  try {
    code = await launch({ replay: true, dir, vars: NO_CLI });
    if (count === 1) await askPermission(code);
    await reply(code, count, steps);
    report.add(`キーボード-返事待ち${count}件`, 'ok', steps.join('、'));
  } catch (error) {
    await code?.page.screenshot({
      path: join(OUT, `looks/fail-キーボード-${count}件.jpg`),
      quality: 60,
    });
    // 押した後に画面とCLIの側がどうなったかを、原因を調べられるように出す
    for (const frame of code?.page.frames() ?? []) {
      const text = await frame
        .locator('main')
        .innerText({ timeout: 500 })
        .catch(() => undefined);
      if (text !== undefined) console.log(`  画面の文: ${text.replace(/\s+/g, ' ').slice(0, 500)}`);
    }
    console.log(`  CLIが受けた物: ${JSON.stringify(code?.received()).slice(0, 300)}`);
    const why = error.message.split('\n')[0];
    report.add(`キーボード-返事待ち${count}件`, 'fail', [...steps, why].join('、'));
  } finally {
    stop();
    await code?.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}
