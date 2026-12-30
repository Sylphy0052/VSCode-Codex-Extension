// 許可の前の差分と会話の全変更を、本物のVS Codeの差分画面で確かめる。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const NARROW = { width: 480, height: 700 };
const THEMES = {
  light: 'Default Light Modern',
  dark: 'Default Dark Modern',
  contrast: 'Default High Contrast',
};
const BEFORE = Array.from({ length: 20 }, (_, i) => `line ${i + 1}\n`).join('');

/** 右のサイドバーを出さず、差分は狭くても左右に並べる。 */
const SETTINGS = {
  'workbench.secondarySideBar.defaultVisibility': 'hidden',
  'diffEditor.useInlineViewWhenSpaceIsLimited': false,
};

/** 作業場所をGitで管理し、変える前のファイルを置く。 */
function prepare(code) {
  const git = (...args) => execFileSync('git', args, { cwd: code.work });
  git('init', '-q');
  mkdirSync(join(code.work, 'src'));
  writeFileSync(join(code.work, 'src/search.ts'), BEFORE);
  writeFileSync(join(code.work, 'logo.bin'), Buffer.from([0, 1, 2]));
  // CLIの代わりが書く記録は、変更に数えない
  writeFileSync(join(code.work, '.gitignore'), 'received.jsonl\n*.log\n');
}
async function begin(code, text) {
  await code.command('Agent Sessions: 新しい会話');
  const chat = await code.frame('.composer textarea');
  await chat.locator('.composer textarea').fill(text);
  await chat.locator('.composer textarea').press('Enter');
  return chat;
}
const tab = (code, name) => code.page.locator('.tab', { hasText: name }).first();
const overflow = (frame) =>
  frame
    .locator('body')
    .evaluate((body) =>
      [...body.querySelectorAll('*')]
        .filter((e) => e.getBoundingClientRect().right > body.clientWidth + 1)
        .map((e) => `${e.tagName}.${e.className}`),
    );
/** 差分から会話へ戻る。隠れた画面は作り直されるので、探し直す。 */
async function back(code, name) {
  await tab(code, name).click();
  return code.frame('.composer textarea');
}
/** 差分の左右に出ている文。VS Codeは、空白を別の文字にして描く。 */
async function sides(code) {
  const read = async (side) => {
    const lines = code.page.locator(`.monaco-diff-editor .editor.${side} .view-lines`).first();
    return (await lines.innerText()).replaceAll('\u00a0', ' ');
  };
  return { before: await read('original'), after: await read('modified') };
}
async function until(what, check) {
  const end = Date.now() + 15_000;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`${what}にならない`);
    await new Promise((done) => setTimeout(done, 100));
  }
}

export default {
  '許可する前に変更前と後を見て、許可した後に会話の全変更を開ける': async (open, shot) => {
    const code = await open({ replay: true, settings: SETTINGS });
    prepare(code);
    let chat = await begin(code, '編集を頼む');
    await chat.getByText('logo.binの差分は出せない: 文字のファイルではない').waitFor();
    await chat.getByRole('button', { name: '変更前と後を見る: src/search.ts' }).click();
    await tab(code, 'search.ts（変更の案）').waitFor();
    await until('変更の案の差分', async () => {
      const { before, after } = await sides(code);
      return /line 2\n/.test(before) && /two\n/.test(after) && !/two\n/.test(before);
    });
    await shot('diff-ask');
    // 見ただけでは、答えたことにも、変えたことにもならない
    assert.equal(
      code.received().some((r) => r.answer),
      false,
    );
    assert.equal(existsSync(join(code.work, 'src/new.ts')), false);

    chat = await back(code, '編集を頼む');
    await chat.getByRole('button', { name: '許可する', exact: true }).click();
    await chat.getByText('終わりました。').waitFor();
    await chat.getByRole('button', { name: '会話の全変更を見る' }).click();
    const panel = chat.locator('.changes');
    await panel.getByText('会話の全変更（4件）').waitFor();
    const rows = await panel
      .locator('ul')
      .evaluateAll((lists) =>
        lists.map((list) => [...list.querySelectorAll('li')].map((row) => row.textContent)),
      );
    assert.deepEqual(rows, [
      ['変更logo.bin', '新規src/new.ts', '変更src/search.ts'],
      ['新規by-command.txt'],
    ]);
    await panel.getByRole('button', { name: 'src/search.ts' }).click();
    await tab(code, 'search.ts（会話の始め ↔ 今）').waitFor();
    await until('会話の始めからの差分', async () => {
      const { before, after } = await sides(code);
      return /line 2\n/.test(before) && /two\n/.test(after);
    });
    await shot('diff-change');
    // 一覧は、開き直さなくても残っている
    chat = await back(code, '編集を頼む');
    await chat.getByRole('button', { name: '全部の差分を並べて見る' }).click();
    const all = code.page.locator('.multiDiffEditor, .multi-diff-editor');
    await all.first().waitFor();
    await code.page.getByText('by-command.txt').first().waitFor();
    await shot('diff-all');
  },

  '200ファイルを変えても、一覧と差分が開く': async (open, shot) => {
    const code = await open({ replay: true, settings: SETTINGS });
    prepare(code);
    for (let at = 0; at < 100; at += 1) writeFileSync(join(code.work, `src/${at}.ts`), BEFORE);
    const chat = await begin(code, '200個の編集');
    await chat.getByText('200個を変えました。').waitFor();
    const started = Date.now();
    await chat.getByRole('button', { name: '会話の全変更を見る' }).click();
    const panel = chat.locator('.changes');
    await panel.getByText('会話の全変更（200件）').waitFor();
    const listed = Date.now();
    const names = await panel.locator('li button').allInnerTexts();
    assert.equal(names.length, 200);
    assert.deepEqual(names.slice(1, 3), ['src/1.ts', 'src/2.ts']);
    await shot('changes-200');
    await panel.getByRole('button', { name: '全部の差分を並べて見る' }).click();
    await code.page.locator('.multiDiffEditor .monaco-diff-editor').first().waitFor();
    await code.page.getByText('eighteen').first().waitFor();
    console.log(`     200件: 一覧${listed - started}ms / 差分${Date.now() - listed}ms`);
    await shot('diff-200');
    const again = await back(code, '200個の編集');
    await again.getByRole('button', { name: 'src/99.ts' }).click();
    await tab(code, '99.ts（会話の始め ↔ 今）').waitFor();
  },

  ...Object.fromEntries(
    Object.entries(THEMES).map(([name, theme]) => [
      `差分のボタンと全変更が、狭い幅で横にはみ出さない（${name}）`,
      async (open, shot) => {
        const code = await open({
          replay: true,
          settings: { ...SETTINGS, 'workbench.colorTheme': theme },
        });
        prepare(code);
        const chat = await begin(code, '編集を頼む');
        await chat.getByRole('button', { name: '変更前と後を見る: src/search.ts' }).waitFor();
        await code.page.keyboard.press('Control+B');
        await code.page.locator('.part.sidebar').waitFor({ state: 'hidden' });
        const window = await code.app.browserWindow(code.page);
        await window.evaluate((it, { width, height }) => it.setSize(width, height), NARROW);
        await until('狭い幅', () =>
          code.page.evaluate((width) => globalThis.innerWidth <= width, NARROW.width),
        );
        assert.deepEqual(await overflow(chat), []);
        await shot(`changes-ask-${name}`);
        await chat.getByRole('button', { name: '許可する', exact: true }).click();
        await chat.getByRole('button', { name: '会話の全変更を見る' }).click();
        const title = chat.getByText('会話の全変更（4件）');
        await title.waitFor();
        await until('一覧の見出しが見える', () =>
          title.evaluate((it) => it.getBoundingClientRect().top >= 0),
        );
        assert.deepEqual(await overflow(chat), []);
        await shot(`changes-list-${name}`);
      },
    ]),
  ),
};
