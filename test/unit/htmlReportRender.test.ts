import { expect, it } from 'vitest';
import { renderBoard, type BoardTask } from '../../src/htmlReportBoard';
import { extractLayout, TEMPLATE_VERSIONS } from '../../src/htmlReportRender';

const escape = (text: string) => text.replaceAll('<', '&lt;');
const RECEIPT = 'HANDOFF_ACCEPTED 20261225T091303-8aaba4';

function task(id: string, at: string, result: string): BoardTask {
  return { id, title: result, result, at, requestOmitted: true };
}

function board(tasks: readonly BoardTask[], summary: string, isChat = true): string {
  return renderBoard({ isChat, tasks, pending: [], summary, detailTab: '詳細', escape });
}

function template(story: string, customer: string, engineering: string, summary: string): string {
  return `<style>.a{}</style>
<nav class="tabs" aria-label="入口">
    <a href="#customer" data-view="customer">${customer}</a>
${story}    <a href="#results" data-view="results">結果</a>
    <a href="#logic" data-view="logic">仕組み</a>
    <a href="#engineering" data-view="engineering">${engineering}</a>
    <a href="#ai" data-view="ai">AI向け記録</a>
  </nav></div></div>
<main class="wrap">
<div class="view" id="results" data-title="結果" hidden>
${summary}  <div id="results-grid"></div></div>
<div id="lightbox"></div><div id="ai"><button id="ai-save"></button><div id="ai-panes"></div></div>
</main>
<script type="application/json" id="brief-record">{}</script>
<script>$('#brief-record'); $('#results-grid');</script>`;
}

const CLASSIC = template('', 'マネージャ・顧客向け', 'エンジニア向け', '');
const PHASED = template(
  '    <a href="#story" data-view="story">流れ</a>\n',
  '結論',
  '詳細',
  '  <section class="block findings" id="r-summary"><ul><li>［分かったことを1文で］</li></ul></section>\n',
);
const tabNames = (tabs: string) =>
  [...tabs.matchAll(/data-view="[^"]+">([^<]*)</gu)].map((match) => match[1]);

it.each([
  ['classic', CLASSIC, 'エンジニア向け'],
  ['phased', PHASED, '詳細'],
] as const)('%sの雛形では先頭をボードにし、流れのタブを出さない', (version, source, detail) => {
  const { tabs, detailTab } = extractLayout(source, version);
  expect(tabNames(tabs)).toEqual(['ボード', '結果', '仕組み', detail, 'AI向け記録']);
  expect(detailTab).toBe(detail);
});

it('配布された雛形を、それぞれの版として扱う', () => {
  expect([...TEMPLATE_VERSIONS]).toEqual([
    ['a487324b231fb3b154c2b5e9bf78ae37db76bdc140bbeb548f7d9bc1d2494810', 'classic'],
    ['e6839ac724ead3750cf46be2034c3751bc8a10a990f7629b26a95b181291480e', 'phased'],
  ]);
});

it('新版では記入例を出さず、回答の全文が入る2つのタブを共有の初期選択から外す', () => {
  const { panels, changes, share } = extractLayout(PHASED, 'phased');
  expect(share).toBe(' data-share="ask"');
  expect(panels).not.toContain('［');
  expect(panels).toContain('id="results-grid"');
  expect(`<div class="view" id="results"${panels}`).toMatch(/^<div [^>]*data-share="ask"[^>]*>/u);
  // 新版のスクリプトはsummaryの文字を書き換える。
  expect(changes).toMatch(/^<details [^>]*id="c-changes"[^>]*>\s*<summary>/u);
});

it('旧版の結果タブと変更の一覧は変えない', () => {
  const { panels, changes, share } = extractLayout(CLASSIC, 'classic');
  expect(share).toBe('');
  expect(panels).not.toContain('data-share');
  expect(changes).toMatch(/^<section [^>]*id="c-changes"[^>]*>\s*<h2>/u);
});

it('最新の回答が受領だけなら、冒頭には中身のある直近の回答を出す', () => {
  const html = board(
    [
      task('T01', '2026-12-25T01:00:00.000Z', '最初の作業を終えました。'),
      task('T02', '2026-12-25T02:00:00.000Z', '設定を直しました。'),
      task('T03', '2026-12-25T03:00:00.000Z', RECEIPT),
    ],
    RECEIPT,
  );
  expect(html).toContain('<p>1件前の回答｜設定を直しました。</p>');
  expect(html).not.toContain('HANDOFF_ACCEPTED');
  expect(html).toContain('引き継ぎの受領のみ');
});

it('受領の行に続く本文は、最新の回答として出す', () => {
  const result = `${RECEIPT}\n\n設定を直しました。`;
  const html = board([task('T01', '2026-12-25T01:00:00.000Z', result)], result);
  expect(html).toContain('<p>最新の回答｜設定を直しました。</p>');
  expect(html).not.toContain('HANDOFF_ACCEPTED');
});

it('受領だけの回答しか無ければ、その旨を出す', () => {
  const html = board([task('T01', '2026-12-25T01:00:00.000Z', RECEIPT)], RECEIPT);
  expect(html).toContain('<p>最新の回答｜引き継ぎの受領のみ</p>');
});

it('見出ししか続かない回答でも、題名に受領の行を出さない', () => {
  const result = `${RECEIPT}\n\n## 点検完了`;
  const html = board([task('T01', '2026-12-25T01:00:00.000Z', result)], result);
  expect(html).not.toContain('HANDOFF_ACCEPTED');
  expect(html).toMatch(/id="c-T01"><p>[^<]*点検完了/u);
});

it('残りの節に続く受領の行を、残りに数えない', () => {
  const result = `## 次の一手\n\n設定を直す。\n${RECEIPT}`;
  const html = board([task('T01', '2026-12-25T01:00:00.000Z', result)], result);
  expect(html).toContain('残りの作業<span class="bcount">1件</span>');
  expect(html).not.toContain('HANDOFF_ACCEPTED');
});

it('文中で受領の合図に触れた回答は、受領の行とみなさない', () => {
  const result = `${RECEIPT} を返さない不具合を直しました。`;
  const html = board([task('T01', '2026-12-25T01:00:00.000Z', result)], result);
  expect(html).toContain('を返さない不具合を直しました。');
});

it('runの冒頭は進捗のまま変えない', () => {
  const html = board([task('T01', '2026-12-25T01:00:00.000Z', '完了')], '2件中1件が完了', false);
  expect(html).toContain('<p>進捗｜2件中1件が完了</p>');
});

it.each([
  [5, 0],
  [6, 1],
])('上段の%i件の残りのうち%i件を折り畳み、件数は全数を出す', (total, folded) => {
  const lines = Array.from({ length: total }, (_, i) => `残り${i + 1}｜実装（実行中）`);
  const html = board([task('T01', '2026-12-25T01:00:00.000Z', '完了')], lines.join('\n'), false);
  expect(html).toContain(`残りの作業<span class="bcount">${total}件</span>`);
  expect(html.match(/<li class="bcard"><p>残り\d+｜/gu)).toHaveLength(total);
  if (folded) expect(html).toContain(`<summary>続き（${folded}件）</summary>`);
  else expect(html).not.toContain('<summary>続き');
});
