import { buildSync } from 'esbuild';
import { JSDOM } from 'jsdom';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseSessionSettingChange } from '../../src/view/sessionHub';
import type { McAutoModel, McAutoModelRequest } from '../../src/webview/missionControl/protocol';

/** 設定欄のモデルの自動選択（Issue #2426）だけを、配布物と同じ変換で動かす。 */
const bundle = buildSync({
  stdin: {
    contents: `
      import { render } from 'preact';
      import { AutoModelRow } from './autoModelRow';
      window.mount = (props) => render(<AutoModelRow {...props} />, document.getElementById('root'));
    `,
    loader: 'tsx',
    resolveDir: path.resolve(__dirname, '../../src/webview/missionControl'),
  },
  bundle: true,
  write: false,
  format: 'iife',
  platform: 'browser',
  jsx: 'automatic',
  jsxImportSource: 'preact',
}).outputFiles[0]?.text;

const MODELS = [
  { slug: '', label: '既定', efforts: [] },
  { slug: 'light-1', label: 'Light', efforts: [] },
  { slug: 'heavy-1', label: 'Heavy', efforts: [] },
];

function show(autoModel: McAutoModel) {
  const { window } = new JSDOM('<!DOCTYPE html><html><body><div id="root"></div></body></html>', {
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  window.eval(bundle ?? '');
  const changes: (McAutoModelRequest | null)[] = [];
  const render = (next: McAutoModel): void =>
    (window as unknown as { mount: (props: unknown) => void }).mount({
      autoModel: next,
      models: MODELS,
      disabled: false,
      onChange: (value: McAutoModelRequest | null) => changes.push(value),
    });
  render(autoModel);
  const { document } = window;
  // Preactのeffectは、描画後の`requestAnimationFrame`から`setTimeout`を1回はさんで走る。同じ順で
  // 後ろに並んで待つ（固定の時間で待つと、フレームの間隔と競って落ちる）
  const settle = () =>
    new Promise<void>((resolve) => {
      window.requestAnimationFrame(() => window.setTimeout(resolve, 0));
    });
  return {
    changes,
    update: async (next: McAutoModel) => {
      render(next);
      await settle();
    },
    values: () =>
      [...document.querySelectorAll<HTMLSelectElement | HTMLInputElement>('select, input')].map(
        (field) => field.value,
      ),
    root: document.getElementById('root')!,
    apply: () => document.querySelector<HTMLButtonElement>('[data-auto-model-apply]')!,
    off: () => document.querySelector<HTMLButtonElement>('[data-auto-model-off]'),
    pick: async (label: string, value: string) => {
      const select = document.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`)!;
      select.value = value;
      select.dispatchEvent(new window.Event('change', { bubbles: true }));
      await settle();
    },
    type: async (value: string) => {
      const input = document.querySelector<HTMLInputElement>('input')!;
      input.value = value;
      input.dispatchEvent(new window.Event('input', { bubbles: true }));
      await settle();
    },
  };
}

describe('モデルの自動選択の設定欄（Issue #2426）', () => {
  it('違う2モデルと正の上限額がそろったときだけ有効にできる', async () => {
    const view = show({ history: [] });
    expect(view.off()).toBeNull();
    expect(view.root.textContent).toContain('実際の費用を保証しません');
    await view.pick('軽い作業用', 'light-1');
    await view.pick('重い作業用', 'light-1');
    await view.type('0.5');
    expect(view.apply().disabled).toBe(true);
    await view.pick('重い作業用', 'heavy-1');
    await view.type('0');
    expect(view.apply().disabled).toBe(true);
    await view.type('0.5');
    view.apply().click();
    expect(view.changes).toEqual([{ light: 'light-1', heavy: 'heavy-1', amount: 0.5 }]);
  });

  it('有効なら今の設定と履歴を出し、解除できる', () => {
    const view = show({
      settings: { light: 'light-1', heavy: 'heavy-1', budget: { amount: 2, currency: 'USD' } },
      history: [
        { at: 2, kind: 'stop', reason: '上限を超える' },
        {
          at: 1,
          kind: 'use',
          model: 'heavy-1',
          reason: '重い作業',
          estimatedCost: { amount: 0.01234, currency: 'USD' },
        },
      ],
    });
    const text = view.root.textContent ?? '';
    expect(text).toContain('2.00 USD');
    expect(text).toContain('送信停止');
    expect(text).toContain('上限を超える');
    expect(text).toContain('使用: heavy-1（見込み0.0123 USD）');
    view.off()?.click();
    expect(view.changes).toEqual([null]);
  });

  it('外で変わった設定に合わせ、候補に無いモデルも表示し、解除後は値を残す', async () => {
    const settings = (light: string, amount: number) => ({
      light,
      heavy: 'heavy-1',
      budget: { amount, currency: 'USD' },
    });
    const view = show({ settings: settings('light-1', 1), history: [] });
    expect(view.values()).toEqual(['light-1', 'heavy-1', '1']);
    await view.update({ settings: settings('gone-1', 2), history: [] });
    expect(view.values()).toEqual(['gone-1', 'heavy-1', '2']);
    expect(view.root.textContent).toContain('gone-1（候補にありません）');
    await view.update({ history: [] });
    expect(view.values()).toEqual(['gone-1', 'heavy-1', '2']);
  });

  it('受信側は、形の違う依頼を受け付けない', () => {
    const request = { light: 'a', heavy: 'b', amount: 1 };
    expect(parseSessionSettingChange('autoModel', request)).toEqual({
      setting: 'autoModel',
      value: request,
    });
    expect(parseSessionSettingChange('autoModel', null)?.value).toBeNull();
    for (const value of [
      undefined,
      'a',
      { ...request, light: '' },
      { ...request, heavy: 1 },
      { ...request, amount: 0 },
      { ...request, amount: -1 },
      { ...request, amount: Number.POSITIVE_INFINITY },
      { ...request, amount: '1' },
    ]) {
      expect(parseSessionSettingChange('autoModel', value)).toBeUndefined();
    }
  });
});
