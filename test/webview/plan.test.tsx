// @vitest-environment jsdom
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { beforeEach, describe, expect, it } from 'vitest';
import type { FromPlan, PlanView } from '../../src/shared/model';
import { App, type Saved } from '../../src/webview/plan/App';

const plan: PlanView = {
  conversationId: 'c1',
  html: '<!doctype html><html lang="ja" data-theme="dark"><body>本文</body></html>',
  version: 2,
  versions: [1, 2],
  state: 'waiting',
  delivery: 'none',
  itemId: 'i2',
  place: 'repo',
  nextMode: 'edit',
};
let posted: FromPlan[];
let saved: Saved | undefined;
async function show(change: Partial<PlanView> = {}) {
  await act(() =>
    render(
      <App
        post={(m) => void posted.push(m)}
        drafts={saved?.drafts ?? {}}
        save={(state) => void (saved = state)}
      />,
      document.body,
    ),
  );
  const data = { type: 'plan', plan: { ...plan, ...change } };
  await act(() => void window.dispatchEvent(new MessageEvent('message', { data })));
}
const button = (label: string) =>
  [...document.querySelectorAll('button')].find((b) => b.textContent === label);
const frame = () => document.querySelector('iframe');

beforeEach(async () => {
  await act(() => render(null, document.body));
  document.body.className = '';
  posted = [];
  saved = undefined;
});

describe('計画の画面', () => {
  it('本文を、スクリプトも移動も許さない枠に入れる', async () => {
    await show();
    expect(frame()?.getAttribute('sandbox')).toBe('');
    expect(frame()?.getAttribute('srcdoc')).toBe(plan.html);
  });

  it('承認の後の権限を出す', async () => {
    await show();
    expect(document.body.textContent).toContain('承認の後の権限: 編集は任せる');
  });

  it('枠の中から届いた知らせでは、承認にならない', async () => {
    await show();
    const answer = { kind: 'plan', approve: true, comment: '' };
    const data = { type: 'answer', itemId: 'i2', answer };
    await act(() => void window.dispatchEvent(new MessageEvent('message', { data })));
    expect(posted).toEqual([{ type: 'ready' }]);
  });

  it('承認すると、見ている版への返事になる', async () => {
    await show();
    await act(() => button('承認して進める')?.click());
    expect(posted.at(-1)).toEqual({
      type: 'answer',
      itemId: 'i2',
      answer: { kind: 'plan', approve: true, comment: '' },
    });
  });

  it('差し戻しは、指摘を書くまで押せない', async () => {
    await show();
    expect(button('差し戻す')?.disabled).toBe(true);
    await act(() => {
      const box = document.querySelector('textarea');
      if (box === null) return;
      box.value = ' 測る枚数 ';
      box.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(() => button('差し戻す')?.click());
    expect(posted.at(-1)).toMatchObject({ answer: { approve: false, comment: '測る枚数' } });
  });

  it.each(['approved', 'revised', 'superseded'] as const)(
    '%s の版には承認を出さない',
    async (state) => {
      await show({ state });
      expect(button('承認して進める')).toBeUndefined();
    },
  );

  it('VS Codeが明るい配色なら、本文も明るくする', async () => {
    document.body.className = 'vscode-light';
    await show();
    expect(frame()?.getAttribute('srcdoc')).toContain('data-theme="light"');
  });

  it('書きかけの指摘は版ごとに残し、次の版へは送らない', async () => {
    const box = () => document.querySelector('textarea');
    await show({ version: 1, versions: [1], itemId: 'i1' });
    await act(() => {
      const area = box();
      if (area === null) return;
      area.value = '第1版への指摘';
      area.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(() => render(null, document.body));
    await show({ version: 1, versions: [1], itemId: 'i1' });
    expect(box()?.value).toBe('第1版への指摘');
    await show({ version: 2 });
    expect(box()?.value).toBe('');
  });

  it('受け付けられなかった指摘は、消さずに戻す', async () => {
    await show();
    const area = document.querySelector('textarea');
    await act(() => {
      if (area === null) return;
      area.value = 'ここを直す';
      area.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(() => button('差し戻す')?.click());
    const data = { type: 'refused', text: '新しい版が届いている' };
    await act(() => void window.dispatchEvent(new MessageEvent('message', { data })));
    expect(document.querySelector('textarea')?.value).toBe('ここを直す');
  });
});
