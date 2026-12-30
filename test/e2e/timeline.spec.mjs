// 「全体」を、本物のVS Codeで操作する。
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const STORE = 'user/User/globalStorage/sylphy0052.vscode-codex-extension/v2/conversations';
const NARROW = { width: 700, height: 800 };
const THEMES = {
  light: 'Default Light Modern',
  dark: 'Default Dark Modern',
  contrast: 'Default High Contrast',
};
/** 昨日の0時から数えた時刻。試験を何時に動かしても、昨日の中に収まる。 */
function yesterday(hour, minute = 0) {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, hour, minute).toISOString();
}
/** 作り話の会話を、時間の線の記録と一緒に足す。marks: [時刻, 状態, 終わり方] */
function record(code, id, title, cli, marks) {
  const folder = join(code.dir, STORE, id);
  mkdirSync(folder, { recursive: true });
  const lines = marks.map(([at, state, how]) => JSON.stringify({ at, state, how }));
  writeFileSync(join(folder, 'flow.jsonl'), `\n${lines.join('\n')}`);
  const [last] = marks.at(-1);
  const meta = {
    ...{ id, cli, cwd: code.work, title, mode: 'default', createdAt: marks[0][0] },
    ...{ running: false, status: 'idle', lastActiveAt: last, closed: false, waiting: [] },
  };
  writeFileSync(join(folder, 'meta.json'), JSON.stringify(meta));
}
function recordDay(code, title = '検索を速くする') {
  record(code, 'night', '夜をまたぐ移行', 'codex', [
    [yesterday(-2), 'running'],
    [yesterday(1, 30), 'idle', 'done'],
  ]);
  record(code, 'search', title, 'claude', [
    [yesterday(9), 'running'],
    [yesterday(12), 'waiting'],
    [yesterday(13, 30), 'running'],
    [yesterday(15), 'idle', 'done'],
    [yesterday(18), 'running'],
    [yesterday(18, 20), 'idle', 'interrupted'],
  ]);
  record(code, 'docs', '手順書を直す', 'antigravity', [
    [yesterday(16), 'running'],
    [yesterday(17), 'failed', 'failed'],
  ]);
}
const lineOf = (frame, title) => frame.locator('button.line', { hasText: title });
/** 線の左端と右端を、目盛りの幅に対する割合で返す。 */
const spans = (line) =>
  line.locator('.track').evaluate((track) => {
    const axis = track.ownerDocument.querySelector('.axis .track');
    const { left, width } = axis.getBoundingClientRect();
    return [...track.querySelectorAll('i')].map((bar) => {
      const box = bar.getBoundingClientRect();
      return [bar.className, (box.left - left) / width, (box.right - left) / width];
    });
  });
function near(actual, expected) {
  assert.equal(actual.length, expected.length);
  for (const [at, [name, from, to]] of expected.entries()) {
    assert.equal(actual[at][0], name);
    assert.ok(Math.abs(actual[at][1] - from / 24) < 0.01, `${name}の始まり: ${actual[at][1]}`);
    assert.ok(Math.abs(actual[at][2] - to / 24) < 0.01, `${name}の終わり: ${actual[at][2]}`);
  }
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
  'サイドバーから「全体」を開き、動いている仕事と前の日の仕事を見て、会話を開く': async (
    open,
    shot,
  ) => {
    const code = await open({ replay: true });
    await code.page.locator('.activitybar a.action-label[aria-label^="Agent Sessions"]').click();
    const side = await code.frame('section[aria-label="要対応"]');
    await side.getByRole('button', { name: '1日の流れを見る' }).click();
    const all = await code.frame('main.timeline');
    await all.getByText('会話はまだ無い').waitFor();
    await shot('timeline-empty');
    await all.getByRole('button', { name: '新しい会話を始める' }).click();

    const chat = await code.frame('.composer textarea');
    await chat.locator('.composer textarea').fill('許可が要る作業');
    await chat.locator('.composer textarea').press('Enter');
    await chat.getByRole('button', { name: '許可する' }).waitFor();
    recordDay(code);
    await code.command('View: Close All Editors');
    await code.command('Agent Sessions: 全体を開く');
    const day = await code.frame('main.timeline');
    await lineOf(day, '許可が要る作業').getByText('返事待ち', { exact: true }).waitFor();
    assert.equal(await day.locator('button.line').count(), 1);
    await day.getByRole('button', { name: '対応する（1件）' }).waitFor();
    assert.ok(await day.getByRole('button', { name: '次の日', exact: true }).isDisabled());
    await shot('timeline-today');

    // キーボードだけで前の日へ移る
    await day.getByRole('button', { name: '前の日', exact: true }).focus();
    await code.page.keyboard.press('Enter');
    await day.getByText('3件の仕事').waitFor();
    const search = [
      ['running', 9, 12],
      ['waiting', 12, 13.5],
      ['running', 13.5, 15],
      ['running', 18, 18.33],
    ];
    near(await spans(lineOf(day, '検索を速くする')), search);
    near(await spans(lineOf(day, '夜をまたぐ移行')), [['running', 0, 1.5]]);
    await lineOf(day, '夜をまたぐ移行').locator('.edge.before').waitFor();
    await lineOf(day, '検索を速くする').getByText('× 中断した').waitFor();
    await lineOf(day, '手順書を直す').getByText('× 止まった').waitFor();
    await shot('timeline-yesterday');
    // サイドバーを閉じて広くすると、名前・線・状態が1行に並ぶ
    await code.command('View: Toggle Primary Side Bar Visibility');
    await day.locator('body').evaluate(async ({ ownerDocument: { defaultView: view } }) => {
      while (view.innerWidth < 720) await new Promise((done) => view.requestAnimationFrame(done));
    });
    near(await spans(lineOf(day, '検索を速くする')), search);
    await shot('timeline-wide');

    await day.getByRole('button', { name: '前の日', exact: true }).click();
    await day.getByText('1件の仕事').waitFor();
    near(await spans(lineOf(day, '夜をまたぐ移行')), [['running', 22, 24]]);
    await lineOf(day, '夜をまたぐ移行').getByText('次の日へ続く').waitFor();

    // 別のタブへ移って戻っても、見ていた日のまま
    await day.getByRole('button', { name: '次の日', exact: true }).click();
    await lineOf(day, '手順書を直す').click();
    await code.frame('.composer textarea');
    await code.command('Agent Sessions: 全体を開く');
    const again = await code.frame('main.timeline');
    await again.getByText('3件の仕事').waitFor();
  },

  ...Object.fromEntries(
    Object.entries(THEMES).map(([name, theme]) => [
      `「全体」が、横にはみ出さない（${name}）`,
      async (open, shot) => {
        const code = await open({ replay: true, settings: { 'workbench.colorTheme': theme } });
        recordDay(code, '長い題の会話でも読めるかを確かめる'.repeat(6));
        await code.command('Agent Sessions: 全体を開く');
        const day = await code.frame('main.timeline');
        await day.getByRole('button', { name: '前の日', exact: true }).click();
        await day.getByText('3件の仕事').waitFor();
        assert.deepEqual(await overflow(day), []);
        await shot(`timeline-${name}`);
        await code.page.setViewportSize(NARROW);
        await day.locator('.axis').waitFor();
        assert.deepEqual(await overflow(day), []);
        await shot(`timeline-${name}-narrow`);
      },
    ]),
  ),
};
