import { buildSync } from 'esbuild';
import { JSDOM } from 'jsdom';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { McLocalEndpoint, McLocalModelRef } from '../../src/webview/missionControl/protocol';

/** 会話の設定欄に出すモデルの状態（Issue #2436）だけを、配布物と同じ変換で動かす。 */
const bundle = buildSync({
  stdin: {
    contents: `
      import { render } from 'preact';
      import { ConversationModelStatus } from './localModels';
      window.mount = (bridge, model) => {
        const root = document.getElementById('root');
        render(model && <ConversationModelStatus bridge={bridge} model={model} />, root);
      };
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

const MODEL: McLocalModelRef = {
  endpointId: 'gpu',
  baseUrl: 'http://127.0.0.1:11434',
  modelId: 'a:1',
  modelDigest: 'da',
};
const endpoint = (over: Partial<McLocalEndpoint> = {}): McLocalEndpoint => ({
  id: 'gpu',
  label: 'GPUサーバー',
  baseUrl: 'http://127.0.0.1:11434',
  models: [{ id: 'a:1', digest: 'da', status: 'resident' }],
  observedAt: 0,
  ...over,
});

const timeOf = (ms: number) => new Date(ms).toLocaleTimeString();

/** 聞かれるたびに`replies`の先頭から返す。尽きたら最後の応答を繰り返す。 */
async function show(replies: (McLocalEndpoint[] | undefined)[], model = MODEL) {
  const { window } = new JSDOM('<!DOCTYPE html><html><body><div id="root"></div></body></html>', {
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  window.setTimeout = setTimeout as unknown as typeof window.setTimeout;
  window.clearTimeout = clearTimeout as unknown as typeof window.clearTimeout;
  window.eval(bundle ?? '');
  const queue = [...replies];
  let last: McLocalEndpoint[] | undefined;
  const localEndpoints = vi.fn(() => {
    last = queue.length > 0 ? queue.shift() : last;
    return Promise.resolve(
      last === undefined ? { ok: false, error: '応答なし' } : { ok: true, localEndpoints: last },
    );
  });
  const { mount } = window as unknown as {
    mount: (bridge: unknown, model: McLocalModelRef | null) => void;
  };
  mount({ localEndpoints }, model);
  await vi.advanceTimersByTimeAsync(100);
  return {
    localEndpoints,
    text: () => window.document.getElementById('root')?.textContent ?? '',
    next: () => vi.advanceTimersByTimeAsync(5_100),
    unmount: () => mount({ localEndpoints }, null),
    setHidden: (hidden: boolean) =>
      Object.defineProperty(window.document, 'hidden', { value: hidden, configurable: true }),
  };
}

describe('会話で使っているモデルの状態（Issue #2436）', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('表示している間は聞き直して、読み込み中から読み込み済みへ変える', async () => {
    const loading = endpoint({ models: [{ id: 'a:1', digest: 'da', status: 'loading' }] });
    const view = await show([[loading], [endpoint({ observedAt: 60_000 })]]);
    expect(view.text()).toContain('読み込み中');

    await view.next();
    expect(view.text()).toContain('読み込み済み');
    expect(view.text()).toContain(`${timeOf(60_000)}時点`);
  });

  it('画面を離れたら聞くのをやめ、隠れている間も聞かない', async () => {
    const view = await show([[endpoint()]]);
    view.setHidden(true);
    await view.next();
    expect(view.localEndpoints).toHaveBeenCalledTimes(1);
    view.setHidden(false);
    await view.next();
    expect(view.localEndpoints).toHaveBeenCalledTimes(2);

    view.unmount();
    await view.next();
    expect(view.localEndpoints).toHaveBeenCalledTimes(2);
  });

  it('つながらなくなったら、最後に分かった状態をその時刻のまま残し、理由を出す', async () => {
    const down = endpoint({ models: [], error: '接続できません', observedAt: 120_000 });
    const view = await show([[endpoint({ observedAt: 60_000 })], [down], undefined]);
    await view.next();
    // 1回目は接続先の停止、2回目は応答が無い場合
    for (let count = 0; count < 2; count += 1) {
      expect(view.text()).toContain('読み込み済み');
      expect(view.text()).toContain(`${timeOf(60_000)}時点`);
      expect(view.text()).toContain('接続できません');
      await view.next();
    }
  });

  it.each<[string, McLocalEndpoint[], string]>([
    ['接続先の登録が無い', [], '推論先の登録がありません'],
    ['接続先のURLが変わった', [endpoint({ baseUrl: 'http://127.0.0.1:9' })], '変わっています'],
    ['モデルが無い', [endpoint({ models: [] })], '推論先に導入されていません'],
    ['一覧を一度も取れていない', [endpoint({ models: [], error: '停止中' })], '状態: 不明'],
    [
      '中身が差し替わった',
      [endpoint({ models: [{ id: 'a:1', digest: 'new', status: 'resident' }] })],
      'モデルの中身が変わっています',
    ],
    [
      '稼働中の一覧だけ取れない',
      [
        endpoint({
          models: [{ id: 'a:1', digest: 'da', status: 'unknown' }],
          runningError: '時間切れ',
        }),
      ],
      '読み込みの状態は不明',
    ],
  ])('%sときは、読み込み済みと表示しない', async (_label, reply, expected) => {
    const view = await show([reply]);
    expect(view.text()).toContain(expected);
    expect(view.text()).not.toContain('状態: 読み込み済み');
  });
});
