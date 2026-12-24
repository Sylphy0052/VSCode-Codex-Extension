import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';
import { renderLiveDashboard } from '../../src/view/forgeHubView';

/** Forge Hubの画面のスクリプトをJSDOMで動かし、カードを1枚並べる。 */
function renderCard(item: Record<string, unknown>): { card: Element; close: () => void } {
  const html = renderLiveDashboard({ cspSource: 'https://webview.test' } as never, 'nonce');
  const { window } = new JSDOM(html, { runScripts: 'outside-only', pretendToBeVisual: true });
  Object.assign(window, { acquireVsCodeApi: () => ({ postMessage: () => undefined }) });
  window.eval(window.document.querySelector('script')?.textContent ?? '');
  window.dispatchEvent(
    new window.MessageEvent('message', {
      data: { type: 'snapshot', snapshot: { host: 'github', cwd: '/w' }, workItems: [item] },
    }),
  );
  const card = window.document.querySelector('#board .card');
  if (card === null) throw new Error('カードが無い');
  return { card, close: () => window.close() };
}

describe('Forge Hubのカード（Issue #2749）', () => {
  const item = {
    key: 'k',
    issue: { number: 7, title: '題名' },
    status: 'review',
    pullRequestNumber: 12,
    pullRequestUrl: 'https://github.com/o/r/pull/12',
    provider: 'codex',
    sessionBusy: true,
    reviewCommentCount: 4,
    updatedAt: new Date().toISOString(),
  };

  it('内部の名前を文字として出さない', () => {
    const { card, close } = renderCard(item);
    for (const name of ['step', 'badges', 'actions']) {
      expect(card.textContent).not.toContain(name);
    }
    close();
  });

  it('進み具合・状態の印・ボタンが、スタイルの付く入れ物に入る', () => {
    const { card, close } = renderCard(item);
    const classes = [...card.querySelectorAll('.step > span')].map((step) => step.className);
    expect(classes).toEqual(['done', 'current', '', '', '']);
    const texts = (selector: string): Array<string | null> =>
      [...card.querySelectorAll(selector)].map((element) => element.textContent);
    expect(texts('.badges > .badge')).toEqual(['実行中', 'レビュー 4件']);
    expect(texts('.actions > *')).toEqual([
      '対応する',
      'CI更新',
      '差分と指摘を会話へ',
      'PR/MRを開く',
    ]);
    close();
  });
});
