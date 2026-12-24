import { buildSync } from 'esbuild';
import { JSDOM } from 'jsdom';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** 起動画面のAntigravityの欄（Issue #2653）。配布物と同じ手順でbundleし、JSDOMの上で動かす。 */
const bundle = buildSync({
  entryPoints: [path.resolve(__dirname, '../../src/webview/missionControl/main.tsx')],
  bundle: true,
  write: false,
  format: 'iife',
  platform: 'browser',
  jsx: 'automatic',
  jsxImportSource: 'preact',
}).outputFiles[0]?.text;

const tick = async (): Promise<void> => {
  await vi.advanceTimersByTimeAsync(60);
};

type Posted = Record<string, unknown>;

interface DialogOptions {
  browser?: boolean;
  choices?: unknown;
  /** 候補が届く前に「フォルダを選ぶ…」で選ぶフォルダー。 */
  pickedFirst?: string;
  /** 候補の取り寄せを、この理由で失敗させる。 */
  listError?: string;
}

async function openLaunchDialog(options: DialogOptions = {}) {
  const dom = new JSDOM('<!DOCTYPE html><html><body><div id="root"></div></body></html>', {
    runScripts: 'outside-only',
    url: 'https://mc.test/',
    pretendToBeVisual: true,
  });
  const { window } = dom;
  const globals = window as unknown as Record<string, unknown>;
  const posted: Posted[] = [];
  globals['acquireVsCodeApi'] = () => ({
    postMessage: (m: Posted) => posted.push(m),
    getState: () => undefined,
    setState: () => undefined,
  });
  if (options.browser === true) globals['__missionControlBrowser'] = true;
  window.eval(bundle ?? '');
  const deliver = async (data: unknown): Promise<void> => {
    window.dispatchEvent(new window.MessageEvent('message', { data }));
    await tick();
  };
  const last = (type: string): Posted | undefined => posted.filter((m) => m.type === type).at(-1);
  await tick();
  await deliver({
    type: 'snapshot',
    snapshot: {
      now: 1_000,
      windowId: 'w1',
      repos: [],
      sessions: [],
      stallMs: 300_000,
      pending: [],
    },
  });
  window.document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'n', bubbles: true }));
  await tick();
  if (options.pickedFirst !== undefined) {
    const pick = [...window.document.querySelectorAll('button')].find(
      (b) => b.textContent === 'フォルダを選ぶ…',
    );
    pick?.click();
    await tick();
    const picked = options.pickedFirst;
    await deliver({
      type: 'reply',
      seq: last('pickFolder')?.seq,
      ok: true,
      repo: { path: picked, key: picked, label: 'picked', source: 'picked' },
    });
  }
  await deliver({
    type: 'reply',
    seq: last('launchOptions')?.seq,
    ok: options.listError === undefined,
    error: options.listError,
    repos: [
      { path: '/w/app', key: '/w/app', label: 'app', source: 'history' },
      { path: '/w/other', key: '/w/other', label: 'other', source: 'history' },
    ],
    ...(options.choices === undefined ? {} : { choices: options.choices }),
  });
  const dialog = window.document.querySelector('[role="dialog"]') as HTMLElement;
  const clickButton = async (text: string): Promise<void> => {
    const button = [...dialog.querySelectorAll('button')].find((b) => b.textContent === text);
    if (button === undefined) throw new Error(`${text}のボタンが無い`);
    button.click();
    await tick();
  };
  const choose = async (select: HTMLSelectElement | null, value: string): Promise<void> => {
    if (select === null) throw new Error('選択欄が無い');
    select.value = value;
    select.dispatchEvent(new window.Event('change', { bubbles: true }));
    await tick();
  };
  const field = (label: string): HTMLSelectElement | null =>
    dialog.querySelector(`select[aria-label="${label}"]`);
  const submit = async (): Promise<void> => {
    (dialog.querySelector('form') as HTMLFormElement).requestSubmit();
    await tick();
  };
  const submitButton = (): HTMLButtonElement =>
    dialog.querySelector('button[type="submit"]') as HTMLButtonElement;
  return {
    window,
    posted,
    deliver,
    last,
    dialog,
    clickButton,
    choose,
    field,
    submit,
    submitButton,
  };
}

const MODEL = 'Antigravityのモデル';
const MODE = 'Antigravityの実行モード';

describe('起動画面のAntigravityの欄（Issue #2653）', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('Antigravityを選ぶまでモデルを聞かず、選んだ値だけを送る', async () => {
    const d = await openLaunchDialog();
    expect(d.last('antigravityModels')).toBeUndefined();

    await d.clickButton('Antigravity');
    expect(d.last('antigravityModels')).toMatchObject({ cwd: '/w/app' });
    await d.deliver({
      type: 'reply',
      seq: d.last('antigravityModels')?.seq,
      ok: true,
      antigravityModels: [{ id: 'm-1', label: 'Model One' }],
    });
    await d.choose(d.field(MODEL), 'm-1');
    await d.choose(d.field(MODE), 'plan');
    await d.submit();

    const sent = d.last('launch');
    expect(sent).toMatchObject({
      cwd: '/w/app',
      provider: 'antigravity',
      model: 'm-1',
      mode: 'plan',
      worktree: false,
      prompt: '',
    });
    for (const name of ['effort', 'preset', 'localEndpoint', 'previewRevision'])
      expect(sent?.[name]).toBeUndefined();

    await d.deliver({ type: 'reply', seq: sent?.seq, ok: true, cwd: '/w/app', threadId: 'a1' });
    expect(d.window.document.body.textContent).toContain('Antigravityを起動しました');
    expect(d.window.document.querySelector('[role="dialog"]')).toBeNull();
  });

  it('始められない理由が返ったら起動させず、使えるrepoへ替えると起動できる', async () => {
    const d = await openLaunchDialog();
    await d.clickButton('Antigravity');
    await d.deliver({
      type: 'reply',
      seq: d.last('antigravityModels')?.seq,
      ok: false,
      error: 'このフォルダーでは使えません',
    });
    expect(d.dialog.querySelector('[role="alert"]')?.textContent).toBe(
      'このフォルダーでは使えません',
    );
    expect(d.submitButton().disabled).toBe(true);

    await d.choose(d.dialog.querySelector('select'), '/w/other');
    expect(d.last('antigravityModels')).toMatchObject({ cwd: '/w/other' });
    expect(d.dialog.querySelector('[role="alert"]')).toBeNull();
    await d.deliver({
      type: 'reply',
      seq: d.last('antigravityModels')?.seq,
      ok: true,
      antigravityModels: [],
    });
    expect(d.submitButton().disabled).toBe(false);
  });

  it('替えたrepoの一覧に無いモデルは、CLIの既定へ戻して送る', async () => {
    const d = await openLaunchDialog();
    await d.clickButton('Antigravity');
    await d.deliver({
      type: 'reply',
      seq: d.last('antigravityModels')?.seq,
      ok: true,
      antigravityModels: [{ id: 'm-1', label: 'Model One' }],
    });
    await d.choose(d.field(MODEL), 'm-1');
    await d.choose(d.field(MODE), 'plan');
    await d.choose(d.dialog.querySelector('select'), '/w/other');
    await d.deliver({
      type: 'reply',
      seq: d.last('antigravityModels')?.seq,
      ok: true,
      antigravityModels: [],
    });
    expect([...(d.field(MODEL)?.options ?? [])].map((o) => o.value)).toEqual(['']);
    await d.submit();
    expect(d.last('launch')?.model).toBeUndefined();
    expect(d.last('launch')).toMatchObject({ cwd: '/w/other', mode: 'plan' });
  });

  it('前のrepoの遅れた応答で、今のrepoの起動を止めない', async () => {
    const d = await openLaunchDialog();
    await d.clickButton('Antigravity');
    const first = d.last('antigravityModels')?.seq;
    await d.choose(d.dialog.querySelector('select'), '/w/other');
    await d.deliver({ type: 'reply', seq: first, ok: false, error: '前のrepoの理由' });
    expect(d.dialog.textContent).not.toContain('前のrepoの理由');
    expect(d.submitButton().disabled).toBe(false);
  });

  it('起動に失敗したら理由を出し、画面と入力を残す', async () => {
    const d = await openLaunchDialog();
    await d.clickButton('Antigravity');
    await d.submit();
    await d.deliver({
      type: 'reply',
      seq: d.last('launch')?.seq,
      ok: false,
      error: 'CLIが応答しません',
    });
    expect(d.dialog.isConnected).toBe(true);
    expect(d.dialog.textContent).toContain('CLIが応答しません');
    expect(d.submitButton().disabled).toBe(false);
  });

  it('Codexへ戻すと、Codexの要求として送る', async () => {
    const d = await openLaunchDialog();
    await d.clickButton('Antigravity');
    await d.choose(d.field(MODE), 'plan');
    await d.clickButton('Codex');
    expect(d.field(MODE)).toBeNull();
    await d.submit();
    expect(d.last('launch')).toMatchObject({ provider: 'codex' });
    expect(d.last('launch')?.mode).toBeUndefined();
  });

  it.each([
    [false, ['', 'plan', 'default', 'accept-edits', 'auto']],
    [true, ['', 'plan', 'default']],
  ])('ブラウザー版=%sで選べる実行モード', async (browser, expected) => {
    const d = await openLaunchDialog({ browser });
    await d.clickButton('Antigravity');
    expect([...(d.field(MODE)?.options ?? [])].map((o) => o.value)).toEqual(expected);
  });
});

describe('起動画面のAntigravityのローカルの推論先（Issue #2671）', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const list = {
    models: [],
    efforts: [],
    approvals: [],
    current: { model: '', effort: '', approval: '' },
  };
  const choices = {
    providers: { codex: list, claude: list },
    presets: [],
    localEndpoints: [
      {
        id: 'ollama',
        label: '手元のOllama',
        baseUrl: 'http://127.0.0.1:11434',
        models: [{ id: 'qwen3:1.7b', digest: 'd', status: 'installed' }],
        observedAt: 0,
      },
    ],
    defaults: {},
  };

  it('推論先とモデルを選ぶと、クラウドのモデルを付けずにローカルの組で起動を求める', async () => {
    const d = await openLaunchDialog({ choices });
    await d.clickButton('Antigravity');
    await d.deliver({
      type: 'reply',
      seq: d.last('antigravityModels')?.seq,
      ok: true,
      antigravityModels: [{ id: 'm-1', label: 'Model One' }],
    });
    await d.choose(d.field('Antigravityのモデル'), 'm-1');
    await d.choose(d.field('Antigravityの推論先'), 'ollama');
    expect(d.field('Antigravityのモデル')?.closest('label')?.hidden).toBe(true);
    await d.choose(d.field('Antigravityのローカルのモデル'), 'qwen3:1.7b');
    await d.submit();

    const sent = d.last('launch');
    expect(sent).toMatchObject({
      provider: 'antigravity',
      localEndpoint: 'ollama',
      localModel: 'qwen3:1.7b',
    });
    expect(sent?.['model']).toBeUndefined();
  });

  it('推論先の登録が無ければ、推論先の欄を出さない', async () => {
    const d = await openLaunchDialog();
    await d.clickButton('Antigravity');
    expect(d.field('Antigravityの推論先')).toBeNull();
  });
});

describe('候補が届く前に選んだフォルダー（Issue #2763）', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const REPO = '起動するrepo';
  const pathsOf = (select: HTMLSelectElement | null): string[] =>
    [...(select?.options ?? [])].map((o) => o.value).sort();

  it('候補が届いた後も選ばれたままで、起動できる', async () => {
    const d = await openLaunchDialog({ pickedFirst: '/w/picked' });

    expect(d.field(REPO)?.value).toBe('/w/picked');
    expect(pathsOf(d.field(REPO))).toEqual(['/w/app', '/w/other', '/w/picked']);
    expect(d.submitButton().disabled).toBe(false);
    await d.submit();
    expect(d.last('launch')).toMatchObject({ cwd: '/w/picked' });
  });

  it('届いた候補と同じフォルダーなら、二重に出さない', async () => {
    const d = await openLaunchDialog({ pickedFirst: '/w/other' });

    expect(d.field(REPO)?.value).toBe('/w/other');
    expect(pathsOf(d.field(REPO))).toEqual(['/w/app', '/w/other']);
  });

  it('候補を取り寄せられなくても選んだフォルダーで起動でき、失敗の理由を出す', async () => {
    const d = await openLaunchDialog({ pickedFirst: '/w/picked', listError: '取得に失敗' });

    expect(d.field(REPO)?.value).toBe('/w/picked');
    expect(d.submitButton().disabled).toBe(false);
    expect(d.dialog.textContent).toContain('取得に失敗');
  });
});
