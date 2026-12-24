import { buildSync } from 'esbuild';
import { JSDOM } from 'jsdom';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { McAutoModelRecord, McSession } from '../../src/webview/missionControl/protocol';

/** 詳細ペインの設定欄だけを、配布物と同じ変換で動かす。 */
const bundle = buildSync({
  stdin: {
    contents: `
      import { render } from 'preact';
      import { SessionSettingsPanel } from './sessionSettings';
      window.mount = (props) =>
        render(<SessionSettingsPanel {...props} />, document.getElementById('root'));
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

const SESSION: Partial<McSession> = {
  key: 'w1:claude:t1',
  provider: 'claude',
  activity: 'waitingReply' as McSession['activity'],
  activitySince: 1,
  model: 'light-1',
};

function show() {
  const { window } = new JSDOM('<!DOCTYPE html><html><body><div id="root"></div></body></html>', {
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  window.eval(bundle ?? '');
  const host = { history: [] as McAutoModelRecord[], requests: 0 };
  const settingsOf = () => ({
    model: '',
    models: [{ slug: '', label: '既定', efforts: [] }],
    effort: '',
    approvalLevel: 'ask',
    approvalScope: 'session',
    planMode: false,
    editable: true,
    autoModel: { history: host.history },
  });
  const bridge = {
    request: (_session: unknown, { action }: { action: string }) => {
      if (action === 'changeSetting') {
        return Promise.resolve({ ok: false, error: '取り消されました', settings: settingsOf() });
      }
      // 使える機能の一覧など、設定以外の取り寄せは数えない
      if (action !== 'sessionSettings') return Promise.resolve({ ok: false });
      host.requests += 1;
      return Promise.resolve({
        ok: true,
        settings: settingsOf(),
      });
    },
  };
  return {
    host,
    window,
    text: () => window.document.getElementById('root')?.textContent ?? '',
    render: async (session: Partial<McSession>) => {
      (window as unknown as { mount: (props: unknown) => void }).mount({
        session,
        bridge,
        onToast: () => undefined,
      });
      await new Promise((resolve) => setTimeout(resolve, 30));
    },
  };
}

describe('設定欄の読み直し（Issue #2761）', () => {
  it('会話の状態もモデルも変わらなくても、自動選択の履歴が増えたら読み直す', async () => {
    const view = show();
    await view.render(SESSION);
    expect(view.host.requests).toBe(1);
    expect(view.text()).not.toContain('予算を超えるため');

    view.host.history = [{ at: 100, kind: 'stop', reason: '予算を超えるため' }];
    await view.render({ ...SESSION, autoModelAt: 100 });
    expect(view.text()).toContain('予算を超えるため');
  });

  it('履歴が増えていなければ、一覧が更新されても読み直さない', async () => {
    const view = show();
    await view.render({ ...SESSION, autoModelAt: 100 });
    await view.render({ ...SESSION, autoModelAt: 100, lastOutput: '別の行' });
    expect(view.host.requests).toBe(1);
  });
});

describe('承認レベルの変更の取り消し（Issue #2797）', () => {
  it('全承認の確認を取り消すと、欄を今の値へ戻して理由を出す', async () => {
    const view = show();
    await view.render(SESSION);
    const { document, Event } = view.window;
    const level = document.querySelector<HTMLSelectElement>('select[aria-label^="承認レベル"]')!;
    level.value = 'full';
    level.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(level.value).toBe('full');

    document.querySelector<HTMLButtonElement>('[data-submit]')!.click();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(view.text()).toContain('取り消されました');
    expect(level.value).toBe('ask');
  });
});
