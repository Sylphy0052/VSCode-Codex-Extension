import { buildSync } from 'esbuild';
import { JSDOM } from 'jsdom';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  McLocalEndpoint,
  McLocalModelRef,
  McLocalServer,
} from '../../src/webview/missionControl/protocol';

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
async function show(
  replies: (McLocalEndpoint[] | undefined)[],
  model = MODEL,
  bridge: Record<string, unknown> = {},
) {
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
  mount({ localEndpoints, ...bridge }, model);
  await vi.advanceTimersByTimeAsync(100);
  return {
    localEndpoints,
    text: () => window.document.getElementById('root')?.textContent ?? '',
    button: () => window.document.querySelector<HTMLButtonElement>('[data-local-server] button'),
    next: () => vi.advanceTimersByTimeAsync(5_100),
    unmount: () => mount({ localEndpoints }, null),
    setHidden: (hidden: boolean) => {
      Object.defineProperty(window.document, 'hidden', { value: hidden, configurable: true });
      window.document.dispatchEvent(new window.Event('visibilitychange'));
    },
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
    // 戻った時点で、次の間隔を待たずに聞き直す（Issue #2336）
    view.setHidden(false);
    await vi.advanceTimersByTimeAsync(0);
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

describe('会話で使っているモデルのVRAM使用量と解放予定（Issue #2437）', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const GIB = 1024 ** 3;
  const inMinutes = (minutes: number): string =>
    new Date(Date.now() + minutes * 60_000).toISOString();
  const withMemory = (
    memory: Partial<NonNullable<McLocalEndpoint['models'][number]['memory']>>,
    over: Partial<McLocalEndpoint> = {},
  ): McLocalEndpoint =>
    endpoint({
      models: [
        {
          id: 'a:1',
          digest: 'da',
          status: 'resident',
          memory: {
            endpointRef: 'http://127.0.0.1:11434',
            modelId: 'a:1',
            generation: 'da',
            bytes: 14 * GIB,
            residency: 'unknown',
            ...memory,
          },
        },
      ],
      ...over,
    });

  it('再利用で解放の予定が延びたら、表示を新しい時刻へ更新する', async () => {
    const first = inMinutes(5);
    const second = inMinutes(35);
    const view = await show([
      [withMemory({ residency: 'scheduled', expiresAt: first })],
      [withMemory({ residency: 'scheduled', expiresAt: second })],
    ]);
    expect(view.text()).toContain('14.0 GiB');
    expect(view.text()).toContain(`${new Date(first).toLocaleTimeString()}頃`);

    await view.next();
    expect(view.text()).toContain(`${new Date(second).toLocaleTimeString()}頃`);
    expect(view.text()).not.toContain(`${new Date(first).toLocaleTimeString()}頃`);
  });

  it('解放されたら、以前の使用量と予定を残さない', async () => {
    const released = endpoint({ models: [{ id: 'a:1', digest: 'da', status: 'installed' }] });
    const view = await show([
      [withMemory({ residency: 'scheduled', expiresAt: inMinutes(5) })],
      [released],
    ]);
    expect(view.text()).toContain('VRAMの使用量');

    await view.next();
    expect(view.text()).not.toContain('VRAMの使用量');
    expect(view.text()).not.toContain('GiB');
  });

  it('使用量・デバイス・予定が報告されないときは、不明と出し、0や常駐と断定しない', async () => {
    const view = await show([[withMemory({ bytes: undefined, residency: 'unknown' })]]);
    const text = view.text();
    expect(text).toContain('VRAMの使用量: 不明');
    expect(text).toContain('デバイス別の値は報告されていません');
    expect(text).toContain('解放の予定: 不明');
    expect(text).not.toContain('常駐');
    expect(text).not.toMatch(/0(\.0)? (GiB|MiB)/);
  });

  it('無期限のときだけ、常駐と出す', async () => {
    const view = await show([[withMemory({ residency: 'indefinite' })]]);
    expect(view.text()).toContain('解放の予定: なし（常駐）');
  });

  it('予定の時刻を過ぎていたら、解放済みとせず、次の更新で確かめると出す', async () => {
    const view = await show([[withMemory({ residency: 'scheduled', expiresAt: inMinutes(-1) })]]);
    expect(view.text()).toContain('予定の時刻を過ぎました');
  });

  it('モデルの中身が会話を始めたときと違うときは、その使用量を出さない', async () => {
    const changed = withMemory(
      { generation: 'new' },
      { models: [{ id: 'a:1', digest: 'new', status: 'resident', memory: undefined }] },
    );
    const view = await show([[changed]]);
    expect(view.text()).not.toContain('VRAMの使用量');
  });

  it('接続できなくなったら、状態は残しても、使用量と常駐の表示は残さない', async () => {
    const down = endpoint({ models: [], error: '接続できません' });
    const view = await show([[withMemory({ residency: 'indefinite' })], [down]]);
    expect(view.text()).toContain('常駐');

    await view.next();
    expect(view.text()).toContain('接続できません');
    expect(view.text()).toContain('読み込み済み');
    expect(view.text()).not.toContain('VRAMの使用量');
    expect(view.text()).not.toContain('常駐');
  });

  it('接続先のURLが変わったら、以前の接続先の読み込みの状態を引き継がない', async () => {
    const moved = { baseUrl: 'http://127.0.0.1:9' };
    // 会話は新しいURLを使う。以前のURLで分かった状態が混ざれば、画面に出る
    const view = await show(
      [
        [withMemory({ residency: 'indefinite' })],
        [endpoint({ ...moved, models: [], error: '接続できません' })],
      ],
      { ...MODEL, ...moved },
    );
    await view.next();
    expect(view.text()).toContain('状態: 不明');
    expect(view.text()).not.toContain('読み込み済み');
  });

  it('以前の接続先で始めた会話に、今の接続先の使用量を出さない', async () => {
    const moved = withMemory({ residency: 'indefinite' }, { baseUrl: 'http://127.0.0.1:9' });
    const view = await show([[moved]]);
    expect(view.text()).toContain('変わっています');
    expect(view.text()).not.toContain('VRAMの使用量');
  });

  it('別の日の予定には日付も出す', async () => {
    const later = inMinutes(3 * 24 * 60);
    const view = await show([[withMemory({ residency: 'scheduled', expiresAt: later })]]);
    expect(view.text()).toContain(`${new Date(later).toLocaleString()}頃`);
  });

  it('0の報告は0と出し、1MiBに満たない量は0と出さない', async () => {
    const view = await show([[withMemory({ bytes: 0 })], [withMemory({ bytes: 1024 })]]);
    expect(view.text()).toContain('VRAMの使用量: 0 MiB');
    await view.next();
    expect(view.text()).toContain('VRAMの使用量: 1 MiB未満');
  });
});

describe('推論サーバーの状態と、起動・停止のボタン（Issue #2435）', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const withServer = (server: McLocalServer, over: Partial<McLocalEndpoint> = {}) =>
    endpoint({ server, ...over });
  const STOPPED: McLocalServer = { state: 'stopped', users: [] };
  const OWNED: McLocalServer = {
    state: 'running',
    owner: 'extension',
    generation: 'g1',
    users: ['会話A', '会話B'],
  };

  it('停止中なら起動でき、結果と起動後の状態をすぐに出す', async () => {
    const localServer = vi.fn(() =>
      Promise.resolve({ ok: true, message: '推論サーバーを起動しました', server: OWNED }),
    );
    const view = await show([[withServer(STOPPED)]], MODEL, { localServer });
    expect(view.text()).toContain('推論サーバー: 停止中');
    view.button()?.click();
    await vi.advanceTimersByTimeAsync(100);
    expect(localServer).toHaveBeenCalledWith('gpu', 'start', undefined);
    expect(view.text()).toContain('推論サーバーを起動しました');
    expect(view.text()).toContain('動作中（拡張機能が起動）');
    expect(view.text()).toContain('利用中の会話: 「会話A」、「会話B」');
  });

  it('別の場所で動くと登録した接続先は、起動するとこの端末で動くことを知らせる', async () => {
    const remote = withServer(STOPPED, { runsOn: 'GPUサーバー室' });
    const view = await show([[remote], [withServer(OWNED, { runsOn: 'GPUサーバー室' })]]);
    expect(view.text()).toContain('起動すると、この端末で動きます');
    await view.next();
    expect(view.text()).not.toContain('起動すると、この端末で動きます');
  });

  it('停止は、見ていたサーバーの世代を付けて求め、断られた理由を出す', async () => {
    const localServer = vi.fn(() =>
      Promise.resolve({ ok: false, error: '使用中の会話があるため止めません', server: OWNED }),
    );
    const view = await show([[withServer(OWNED)]], MODEL, { localServer });
    view.button()?.click();
    await vi.advanceTimersByTimeAsync(100);
    expect(localServer).toHaveBeenCalledWith('gpu', 'stop', 'g1');
    expect(view.text()).toContain('使用中の会話があるため止めません');
  });

  it('操作の後に聞き直した状態が届いたら、そちらを出す', async () => {
    const localServer = () => Promise.resolve({ ok: true, message: '起動しました', server: OWNED });
    const external: McLocalServer = { state: 'running', owner: 'external', users: [] };
    const view = await show([[withServer(STOPPED)], [withServer(external)]], MODEL, {
      localServer,
    });
    view.button()?.click();
    await vi.advanceTimersByTimeAsync(100);
    expect(view.text()).toContain('起動しました');
    await view.next();
    expect(view.text()).toContain('外部で起動');
    expect(view.text()).not.toContain('起動しました');
    expect(view.button()).toBeNull();
  });

  it('サーバーの状態が同じ間は、利用中の会話が変わっても操作の結果を出し続ける', async () => {
    const localServer = () =>
      Promise.resolve({ ok: false, error: '使用中の会話があるため止めません', server: OWNED });
    const view = await show([[withServer(OWNED)], [withServer({ ...OWNED, users: [] })]], MODEL, {
      localServer,
    });
    view.button()?.click();
    await vi.advanceTimersByTimeAsync(100);
    await view.next();
    expect(view.text()).toContain('利用中の会話: なし');
    expect(view.text()).toContain('使用中の会話があるため止めません');
  });

  it('サーバーが止まったら、前に読み込んだモデルを読み込み済みと表示しない', async () => {
    const down = withServer(STOPPED, { models: [], error: '接続できません' });
    const view = await show([[withServer(OWNED)], [down]]);
    expect(view.text()).toContain('状態: 読み込み済み');
    await view.next();
    expect(view.text()).toContain('状態: 導入済み');
  });

  it('ブラウザー版では停止を押せない', async () => {
    const view = await show([[withServer(OWNED)]], MODEL, { browser: true });
    expect(view.button()?.disabled).toBe(true);
  });

  it('対応していない環境では、ボタンの代わりに理由を出す', async () => {
    const view = await show([[withServer({ ...STOPPED, unsupported: 'Linuxだけ対応' })]]);
    expect(view.text()).toContain('Linuxだけ対応');
    expect(view.button()).toBeNull();
  });

  it('以前の接続先で始めた会話には、今の接続先のサーバーを操作させない', async () => {
    const view = await show([[withServer(OWNED, { baseUrl: 'http://127.0.0.1:9' })]]);
    expect(view.text()).not.toContain('推論サーバー:');
  });
});
