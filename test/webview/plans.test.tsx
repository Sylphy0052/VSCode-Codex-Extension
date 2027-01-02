// @vitest-environment jsdom
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { beforeEach, expect, it } from 'vitest';
import type { FromPlans, PlanRow, ToPlans } from '../../src/shared/model';
import { App } from '../../src/webview/plans/App';

const row: PlanRow = {
  conversationId: 'a',
  version: 2,
  title: '索引を作る',
  summary: '1回だけ作る',
  conversation: '検索を速くする',
  folder: 'repo',
  cli: 'codex',
  createdAt: '2026-12-30T01:00:00.000Z',
  state: 'approved',
  decidedAt: '2026-12-30T02:34:00.000Z',
  result: 'done',
};
let posted: FromPlans[];
async function show(data: ToPlans) {
  await act(() => render(<App post={(m) => void posted.push(m)} />, document.body));
  await act(() => void window.dispatchEvent(new MessageEvent('message', { data })));
}
const text = () => document.body.textContent ?? '';
beforeEach(async () => {
  await act(() => render(null, document.body));
  posted = [];
});

it('決定とその後の結果を文字で出し、押すとその版を開く', async () => {
  const rows = [row, { ...row, version: 1, state: 'revised' as const }];
  await show({ type: 'plans', rows, unreadable: 0 });
  const [first] = document.querySelectorAll('button');
  for (const part of [
    '索引を作る（第2版）',
    '承認した',
    `${new Date('2026-12-30T02:34:00.000Z').toLocaleString('ja-JP')}に決めた`,
    '終わった',
    'repo',
    'Codex',
    '検索を速くする',
  ])
    expect(first?.textContent).toContain(part);
  expect(text()).toContain('差し戻した');
  await act(() => first?.click());
  expect(posted.at(-1)).toEqual({ type: 'open', conversationId: 'a', version: 2 });
});

it.each([
  ['stopped', '止まった'],
  ['running', '作業中'],
  ['unsent', '承認を送っていない'],
  ['unsure', '承認が届いたか確かめられない'],
  ['unreadable', '結果を読めない'],
  ['unknown', '結果の記録が無い'],
] as const)('結果を言い分ける（%s）', async (result, name) => {
  await show({ type: 'plans', rows: [{ ...row, result }], unreadable: 0 });
  expect(text()).toContain(name);
});

it('0件・壊れた記録・一覧を読めないを、分けて出す', async () => {
  await show({ type: 'plans', rows: [], unreadable: 0 });
  expect(text()).toContain('計画はまだ無い');
  await show({ type: 'plans', rows: [], unreadable: 2 });
  expect(text()).toContain('読めない会話が2件');
  await show({ type: 'failed', text: 'EIO' });
  expect(text()).toContain('計画の一覧を読めない: EIO');
});
