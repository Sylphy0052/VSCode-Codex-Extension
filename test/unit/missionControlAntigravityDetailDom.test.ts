import { buildSync } from 'esbuild';
import { JSDOM } from 'jsdom';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** 一覧のAntigravityの行と会話詳細（Issue #2654）。配布物と同じ手順でbundleし、JSDOMの上で動かす。 */
const bundle = buildSync({
  entryPoints: [path.resolve(__dirname, '../../src/webview/missionControl/main.tsx')],
  bundle: true,
  write: false,
  format: 'iife',
  platform: 'browser',
  jsx: 'automatic',
  jsxImportSource: 'preact',
}).outputFiles[0]?.text;

const tick = async (ms = 60): Promise<void> => {
  await vi.advanceTimersByTimeAsync(ms);
};

type Posted = Record<string, unknown>;

const tabRow = (patch: object = {}) => ({
  key: 'session:antigravity:w1:a1',
  provider: 'antigravity',
  isCurrentWindow: true,
  windowId: 'w1',
  threadId: 'a1',
  repoKey: '/w/app',
  title: 'タブの会話',
  cwdLabel: 'app',
  cwdFull: '/w/app',
  activity: 'idle',
  model: 'm-1',
  mode: 'default',
  tab: {
    models: [
      { id: 'm-1', label: 'Model One' },
      { id: 'm-2', label: 'Model Two' },
    ],
    modes: [
      { id: 'default', label: '既定' },
      { id: 'plan', label: '計画' },
    ],
    queued: 0,
    isStopping: false,
    hasInterrupt: false,
    acceptsImages: true,
    turnsRevision: 0,
  },
  ...patch,
});
const connectionRow = {
  ...tabRow(),
  key: 'session:antigravity:w1:c1',
  threadId: 'c1',
  title: '接続の会話',
  mode: undefined,
  tab: undefined,
};

async function openList(options: { browser?: boolean; connected?: boolean } = {}) {
  const dom = new JSDOM('<!DOCTYPE html><html><body><div id="root"></div></body></html>', {
    runScripts: 'outside-only',
    url: 'https://mc.test/',
    pretendToBeVisual: true,
  });
  const { window } = dom;
  const { document } = window;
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
  const show = (...antigravitySessions: object[]): Promise<void> =>
    deliver({
      type: 'snapshot',
      snapshot: {
        now: 1_000,
        windowId: 'w1',
        repos: [{ key: '/w/app', label: 'app' }],
        sessions: [],
        antigravitySessions,
        stallMs: 300_000,
        pending: [],
      },
    });
  await tick();
  await show(tabRow(), connectionRow);
  if (options.connected !== false)
    await deliver({
      type: 'conversations',
      version: 1,
      seq: 0,
      entries: [
        {
          key: 'conversation-key',
          target: {
            provider: 'antigravity',
            sessionId: 'c1',
            windowId: 'w1',
            rootId: '/w/app',
            accountRef: 'account',
            environmentId: 'local',
            generation: 1,
          },
          revision: 1,
          capabilities: {},
        },
      ],
      selected: undefined,
      subscribed: true,
      pendingIds: [],
      output: '',
    });
  const row = (title: string): HTMLElement => {
    const found = [...document.querySelectorAll<HTMLElement>('[data-row]')].find((r) =>
      r.textContent?.includes(title),
    );
    if (found === undefined) throw new Error(`${title}の行が無い`);
    return found;
  };
  const select = async (title: string): Promise<void> => {
    row(title).click();
    await tick();
  };
  const detail = (): HTMLElement | null => document.querySelector('.antigravity-detail');
  const button = (text: string): HTMLButtonElement | undefined =>
    [...(detail()?.querySelectorAll('button') ?? [])].find((b) => b.textContent?.trim() === text);
  const click = async (text: string): Promise<void> => {
    const found = button(text);
    if (found === undefined) throw new Error(`${text}のボタンが無い`);
    found.click();
    await tick();
  };
  const field = (label: string): HTMLSelectElement | null =>
    document.querySelector(`select[aria-label="Antigravityの${label}"]`);
  const choose = async (label: string, value: string): Promise<void> => {
    const found = field(label);
    if (found === null) throw new Error(`${label}の選択欄が無い`);
    found.value = value;
    found.dispatchEvent(new window.Event('change', { bubbles: true }));
    await tick();
  };
  const input = (): HTMLTextAreaElement =>
    document.querySelector('[aria-label="Antigravityへの指示"]') as HTMLTextAreaElement;
  const type = async (text: string): Promise<void> => {
    input().value = text;
    input().dispatchEvent(new window.Event('input', { bubbles: true }));
    await tick();
  };
  const sent = (): Posted[] => posted.filter((m) => m.type === 'antigravityControl');
  const reply = (patch: object): Promise<void> =>
    deliver({ type: 'reply', seq: sent().at(-1)?.seq, ...patch });
  return {
    dom,
    document,
    posted,
    show,
    row,
    select,
    detail,
    button,
    click,
    field,
    choose,
    input,
    type,
    sent,
    reply,
    deliver,
  };
}

describe('一覧からのAntigravityの操作の画面（Issue #2654）', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('行に種別・モデル・実行モード・待ち行列を出す', async () => {
    const d = await openList();
    expect(d.row('タブの会話').querySelector('.row-facts')?.textContent).toBe(
      'タブ · Model One · 既定',
    );
    expect(d.row('接続の会話').querySelector('.row-facts')?.textContent).toBe('会話の接続 · m-1');
    await d.show(tabRow({ activity: 'busy', tab: { ...tabRow().tab, queued: 2 } }));
    expect(d.row('タブの会話').querySelector('.row-facts')?.textContent).toContain('待ち行列2件');
  });

  it('質問を待つタブは1行だけ出し、件数から選ぶとタブを開ける（Issue #2877）', async () => {
    const d = await openList();
    const item = {
      windowId: 'w1',
      threadId: 'a1',
      provider: 'antigravity',
      isCurrentWindow: true,
      repoKey: '/w/app',
      title: 'タブの会話',
      createdAt: 1,
    };
    await d.deliver({
      type: 'snapshot',
      snapshot: {
        now: 1_000,
        windowId: 'w1',
        repos: [{ key: '/w/app', label: 'app' }],
        sessions: [],
        antigravitySessions: [tabRow({ activity: 'approvalPending' })],
        stallMs: 300_000,
        pending: [
          {
            ...item,
            id: 'q',
            requestId: 'q',
            kind: 'codexPrompt',
            summary: '色は?',
            answer: 'text',
          },
          {
            ...item,
            id: 'p',
            requestId: 'p',
            kind: 'toolApproval',
            summary: 'npm test',
            answer: 'decision',
          },
        ],
      },
    });
    expect(d.document.querySelectorAll('.session-row')).toHaveLength(1);
    const badges = [...d.document.querySelectorAll<HTMLElement>('.session-row .badge.attention')];
    expect(badges.map((b) => b.textContent)).toEqual(['質問 1件', '承認待ち 1件']);
    // 会話の行が絞り込みで隠れても、INBOXの項目からタブを開ける
    const search = d.document.querySelector<HTMLInputElement>(
      'input[aria-label="タイトル・要約・repo名で検索"]',
    );
    if (search === null) throw new Error('検索欄が無い');
    search.value = '色は';
    search.dispatchEvent(new d.dom.window.Event('input', { bubbles: true }));
    await vi.advanceTimersByTimeAsync(500);
    expect(d.document.querySelectorAll('.session-row')).toHaveLength(0);
    d.row('色は?').click();
    await tick();
    const pane = d.document.querySelector('[data-pane="detail"]');
    expect(pane?.textContent).toContain('色は?');
    const open = [...(pane?.querySelectorAll('button') ?? [])].find(
      (b) => b.textContent === 'タブを表示',
    );
    open?.click();
    await tick();
    expect(d.sent()).toEqual([
      expect.objectContaining({ threadId: 'a1', cwd: '/w/app', action: 'reveal' }),
    ]);
    await d.reply({ ok: false, error: 'タブが閉じています' });
    expect(pane?.querySelector('[role="alert"]')?.textContent).toBe('タブが閉じています');
  });

  it('タブの行を選ぶと、見ていた設定と操作IDを付けて送り、成功したら下書きを消す', async () => {
    const d = await openList();
    await d.select('タブの会話');
    expect(d.row('タブの会話').getAttribute('aria-selected')).toBe('true');
    expect(d.button('中断')).toBeUndefined();
    await d.type('続けて');
    await d.click('送信');
    expect(d.sent()).toEqual([
      expect.objectContaining({
        threadId: 'a1',
        cwd: '/w/app',
        action: 'send',
        text: '続けて',
        model: 'm-1',
        mode: 'default',
        operationId: expect.stringMatching(/.+/),
      }),
    ]);
    // 応答を待つ間の連打は送らない
    d.input().dispatchEvent(
      new (d.document.defaultView as unknown as typeof globalThis).KeyboardEvent('keydown', {
        key: 'Enter',
        ctrlKey: true,
        bubbles: true,
      }),
    );
    await tick();
    expect(d.sent()).toHaveLength(1);
    await d.reply({ ok: true, message: '送信しました' });
    expect(d.input().value).toBe('');
    expect(d.document.body.textContent).toContain('送信しました');
  });

  it('断られたら理由を出して下書きを残し、次は新しい操作IDで送る', async () => {
    const d = await openList();
    await d.select('タブの会話');
    await d.type('続けて');
    await d.click('送信');
    await d.reply({ ok: false, error: '停止の処理中です' });
    expect(d.detail()?.querySelector('[role="alert"]')?.textContent?.trim()).toBe(
      '停止の処理中です',
    );
    expect(d.input().value).toBe('続けて');
    await d.click('送信');
    const [first, second] = d.sent();
    expect(second?.operationId).not.toBe(first?.operationId);
  });

  it('応答が無いまま打ち切った送信は、同じ内容なら同じ操作IDで、直したら別のIDで送る', async () => {
    const d = await openList();
    await d.select('タブの会話');
    await d.type('続けて');
    await d.click('送信');
    await tick(61_000);
    expect(d.detail()?.querySelector('[role="alert"]')).not.toBeNull();
    await d.click('送信');
    expect(d.sent()[1]?.operationId).toBe(d.sent()[0]?.operationId);
    await tick(61_000);
    await d.type('やり直して');
    await d.click('送信');
    expect(d.sent()[2]?.operationId).not.toBe(d.sent()[0]?.operationId);
  });

  it('応答中は中断でき、送信は待ち行列へ入れると示す', async () => {
    const d = await openList();
    await d.select('タブの会話');
    await d.show(tabRow({ activity: 'busy' }));
    expect(d.button('待ち行列へ入れる')).toBeDefined();
    await d.click('中断');
    expect(d.sent().at(-1)).toMatchObject({ action: 'interrupt', threadId: 'a1' });
    await d.reply({ ok: true, message: '中断しました' });
    await d.show(tabRow({ activity: 'busy', tab: { ...tabRow().tab, isStopping: true } }));
    expect(d.button('中断')?.disabled).toBe(true);
    expect(d.detail()?.textContent).toContain('停止の処理中');
  });

  it('応答中は次の1件だけ割り込みにでき、受け付けられたら待機へ戻る（Issue #2400）', async () => {
    const d = await openList();
    await d.select('タブの会話');
    expect(d.button('次の1件: 待機')).toBeUndefined();
    await d.show(tabRow({ activity: 'busy' }));
    await d.click('次の1件: 待機');
    expect(d.button('次の1件: 割り込み')?.getAttribute('aria-pressed')).toBe('true');
    expect(d.button('止めて送る')).toBeDefined();
    await d.type('先にこれ');
    await d.click('止めて送る');
    expect(d.sent().at(-1)).toMatchObject({
      action: 'send',
      text: '先にこれ',
      sendMode: 'interrupt',
    });
    await d.reply({ ok: true, message: '応答を止めています' });
    expect(d.button('次の1件: 待機')).toBeDefined();
    await d.show(tabRow({ activity: 'busy', tab: { ...tabRow().tab, hasInterrupt: true } }));
    expect(d.detail()?.textContent).toContain('割り込みの指示を停止後に送信');
    // 次の送信は既定の待ち行列へ入れる
    await d.type('その次');
    await d.click('待ち行列へ入れる');
    expect(d.sent().at(-1)).toMatchObject({ action: 'send', text: 'その次' });
    expect(d.sent().at(-1)).not.toHaveProperty('sendMode');
  });

  it('割り込みを選んだまま送らずに応答が終わったら、次の応答では待機に戻っている（Issue #2400）', async () => {
    const d = await openList();
    await d.select('タブの会話');
    await d.show(tabRow({ activity: 'busy' }));
    await d.click('次の1件: 待機');
    expect(d.button('次の1件: 割り込み')).toBeDefined();
    await d.show(tabRow());
    await d.show(tabRow({ activity: 'busy' }));
    expect(d.button('次の1件: 待機')?.getAttribute('aria-pressed')).toBe('false');
    expect(d.button('待ち行列へ入れる')).toBeDefined();
  });

  it('割り込みが断られたら下書きと選択を残し、待機中に送るときは送り方を付けない（Issue #2400）', async () => {
    const d = await openList();
    await d.select('タブの会話');
    await d.show(tabRow({ activity: 'busy' }));
    await d.click('次の1件: 待機');
    await d.type('先にこれ');
    await d.click('止めて送る');
    await d.reply({ ok: false, error: '割り込みの指示がもう1件待っています' });
    expect(d.input().value).toBe('先にこれ');
    expect(d.button('次の1件: 割り込み')).toBeDefined();
    await d.show(tabRow());
    await d.click('送信');
    expect(d.sent().at(-1)).toMatchObject({ action: 'send', text: '先にこれ' });
    expect(d.sent().at(-1)).not.toHaveProperty('sendMode');
  });

  it('設定の変更が断られたら、選択欄を今の値へ戻す', async () => {
    const d = await openList();
    await d.select('タブの会話');
    await d.choose('モデル', 'm-2');
    expect(d.sent().at(-1)).toMatchObject({
      action: 'changeSetting',
      setting: 'model',
      value: 'm-2',
    });
    await d.reply({ ok: false, error: '応答中は変えられません' });
    expect(d.field('モデル')?.value).toBe('m-1');
    await d.choose('実行モード', 'plan');
    expect(d.sent().at(-1)).toMatchObject({ setting: 'mode', value: 'plan' });
  });

  it('追加できる会話では、リポジトリの一覧を出し、追加すると全体を送る（Issue #2420）', async () => {
    const d = await openList();
    const roots = [{ path: '/w/lib', access: 'read' }];
    await d.show(tabRow({ tab: { ...tabRow().tab, roots } }), connectionRow);
    await d.select('タブの会話');
    expect(d.detail()?.textContent).toContain('/w/lib');
    const path = d
      .detail()
      ?.querySelector<HTMLInputElement>('input[aria-label="追加するリポジトリの絶対パス"]');
    if (!path) throw new Error('パスの入力欄が無い');
    path.value = '/w/other';
    const view = path.ownerDocument.defaultView;
    if (!view) throw new Error('windowが無い');
    path.dispatchEvent(new view.Event('input', { bubbles: true }));
    await tick();
    await d.click('追加');
    expect(d.sent().at(-1)).toMatchObject({
      action: 'changeSetting',
      setting: 'roots',
      value: [...roots, { path: '/w/other', access: 'read' }],
    });
  });

  it('追加できない会話では欄を出さず、応答中とブラウザーでは変えられない（Issue #2420）', async () => {
    const d = await openList();
    await d.select('タブの会話');
    expect(d.detail()?.querySelector('[data-settings-roots]')).toBeNull();
    const withRoots = { ...tabRow().tab, roots: [{ path: '/w/lib', access: 'read' }] };
    await d.show(tabRow({ tab: withRoots, activity: 'running' }), connectionRow);
    expect(d.button('削除')?.disabled).toBe(true);
    const web = await openList({ browser: true });
    await web.show(tabRow({ tab: withRoots }), connectionRow);
    await web.select('タブの会話');
    expect(web.button('削除')?.disabled).toBe(true);
  });

  it('自動圧縮のしきい値を設定して既定へ戻せる。応答中とブラウザーでも変えられる（Issue #2720）', async () => {
    const compaction = { thresholdPercent: undefined, usedPercent: 38, effective: 'default' };
    const base = tabRow();
    const withCompaction = (patch: object, activity = 'idle') =>
      tabRow({ activity, tab: { ...base.tab, compaction: { ...compaction, ...patch } } });
    const d = await openList({ browser: true });
    await d.show(withCompaction({}, 'running'));
    await d.select('タブの会話');
    const area = () => d.detail()?.querySelector('[data-settings-compaction]');
    const button = (name: string) =>
      area()?.querySelector<HTMLButtonElement>(`[data-settings-compact-${name}]`);
    expect(area()?.textContent).toContain('CLIの既定 · 今の使用率: 38%');
    expect(button('reset')?.disabled).toBe(true);
    const input = area()?.querySelector('input');
    if (!input) throw new Error('入力欄が無い');
    input.value = '30';
    input.dispatchEvent(new d.dom.window.Event('input', { bubbles: true }));
    await tick();
    button('apply')?.click();
    await tick();
    expect(d.sent().at(-1)).toMatchObject({
      action: 'changeSetting',
      setting: 'compactThreshold',
      value: 30,
    });
    await d.reply({ ok: true });
    await d.show(
      withCompaction({ thresholdPercent: 30, effective: 'extension', lastFailure: 'HTTP 500' }),
    );
    expect(area()?.textContent).toContain('使用率30%で圧縮');
    expect(area()?.textContent).toContain('HTTP 500');
    button('reset')?.click();
    await tick();
    expect(d.sent().at(-1)).toMatchObject({ setting: 'compactThreshold', value: null });
  });

  it('圧縮に対応していないCLIでは、理由を出して指定させない（Issue #2720）', async () => {
    const base = tabRow();
    const d = await openList();
    await d.show(
      tabRow({
        tab: {
          ...base.tab,
          compaction: { thresholdPercent: undefined, usedPercent: 38, effective: 'default' },
          compactionProblem: 'このCLIは圧縮に対応していません',
        },
      }),
    );
    await d.select('タブの会話');
    const area = d.detail()?.querySelector('[data-settings-compaction]');
    expect(area?.textContent).toContain('このCLIは圧縮に対応していません');
    expect(area?.querySelector('input')?.disabled).toBe(true);
    expect(area?.querySelector<HTMLButtonElement>('[data-settings-compact-apply]')?.disabled).toBe(
      true,
    );
  });

  it('ブラウザーでは実行モードの値だけを見せる', async () => {
    const d = await openList({ browser: true });
    await d.select('タブの会話');
    expect(d.field('モデル')).not.toBeNull();
    expect(d.field('実行モード')).toBeNull();
    expect(d.detail()?.textContent).toContain('実行モード: 既定');
  });

  it('再描画の前に2回押しても、1回だけ送る', async () => {
    const d = await openList();
    await d.select('タブの会話');
    await d.type('続けて');
    const form = d.detail()?.querySelector('form') as HTMLFormElement;
    form.requestSubmit();
    form.requestSubmit();
    await tick();
    expect(d.sent()).toHaveLength(1);
  });

  it('打ち切った送信は、別の行へ移って戻っても同じ操作IDで送り直す', async () => {
    const other = tabRow({ key: 'session:antigravity:w1:a2', threadId: 'a2', title: '別の会話' });
    const d = await openList();
    await d.show(tabRow(), other);
    await d.select('タブの会話');
    await d.type('続けて');
    await d.click('送信');
    await tick(61_000);
    await d.select('別の会話');
    await d.select('タブの会話');
    await d.click('送信');
    expect(d.sent()[1]?.operationId).toBe(d.sent()[0]?.operationId);
  });

  it('応答を待つ間に別の行へ移って戻り、もう一度押しても同じ操作IDで送る', async () => {
    const other = tabRow({ key: 'session:antigravity:w1:a2', threadId: 'a2', title: '別の会話' });
    const d = await openList();
    await d.show(tabRow(), other);
    await d.select('タブの会話');
    await d.type('続けて');
    await d.click('送信');
    await d.select('別の会話');
    await d.select('タブの会話');
    await d.click('送信');
    expect(d.sent()).toHaveLength(2);
    expect(d.sent()[1]?.operationId).toBe(d.sent()[0]?.operationId);
    // 成功したら控えを消し、次の送信は新しいIDになる
    await d.reply({ ok: true, message: '送信しました' });
    await d.type('次へ');
    await d.click('送信');
    expect(d.sent()[2]?.operationId).not.toBe(d.sent()[0]?.operationId);
  });

  it('応答の前に別の行へ移って戻り、後から成功が届いたら、戻った画面の下書きも消す', async () => {
    const other = tabRow({ key: 'session:antigravity:w1:a2', threadId: 'a2', title: '別の会話' });
    const d = await openList();
    await d.show(tabRow(), other);
    await d.select('タブの会話');
    await d.type('続けて');
    await d.click('送信');
    await d.select('別の会話');
    await d.select('タブの会話');
    expect(d.input().value).toBe('続けて');
    await d.reply({ ok: true, message: '送信しました' });
    expect(d.input().value).toBe('');
    await d.click('送信');
    expect(d.sent()).toHaveLength(1);
  });

  it('別の行へ移っても、書きかけの指示を残す', async () => {
    const other = tabRow({ key: 'session:antigravity:w1:a2', threadId: 'a2', title: '別の会話' });
    const d = await openList();
    await d.show(tabRow(), other);
    await d.select('タブの会話');
    await d.type('書きかけ');
    await d.select('別の会話');
    expect(d.input().value).toBe('');
    await d.select('タブの会話');
    expect(d.input().value).toBe('書きかけ');
  });

  describe('添付（Issue #2717）', () => {
    const MB = 1024 * 1024;
    /** 中身が`mb`メガバイトの画像。`file`は元ファイルの控え。 */
    const picture = (name: string, mb: number, hasFile = false) => ({
      name,
      dataUrl: `data:image/png;base64,${'A'.repeat(Math.ceil((mb * MB) / 3) * 4)}`,
      ...(hasFile ? { file: { path: `/w/${name}`, mtimeMs: 1, size: 1 } } : {}),
    });
    const open = async (patch: object = {}, options: { browser?: boolean } = {}) => {
      const d = await openList(options);
      const other = tabRow({ key: 'session:antigravity:w1:a2', threadId: 'a2', title: '別の会話' });
      await d.show(tabRow(patch), other);
      await d.select('タブの会話');
      const last = (type: string) => d.posted.filter((m) => m.type === type).at(-1);
      const answer = (type: string, result: object) =>
        d.deliver({ type: 'reply', seq: last(type)?.seq, ok: true, ...result });
      const attach = async (...attachments: object[]) => {
        await d.click('添付…');
        await answer('pickAttachments', { attachments });
      };
      const names = () =>
        [...d.document.querySelectorAll('[data-attachment] button')].map((b) =>
          b.getAttribute('aria-label')?.replace('を外す', ''),
        );
      const panel = () => d.document.querySelector('.attachment-retry');
      const toggle = async (index: number) => {
        panel()?.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')[index]?.click();
        await tick();
      };
      const clickRetry = async () => {
        panel()?.querySelector<HTMLButtonElement>('.btn.primary')?.click();
        await tick();
      };
      const sentNames = () =>
        (d.sent().at(-1)?.attachments as { name: string }[] | undefined)?.map((a) => a.name);
      return { ...d, answer, attach, names, panel, toggle, clickRetry, sentNames };
    };

    it('本文と画像を送り、送れたら両方を下書きから消す', async () => {
      const d = await open();
      await d.attach(picture('a.png', 1, true));
      await d.type('見て');
      await d.click('送信（画像1枚）');
      // 元ファイルの控えと画面だけのidは送らない
      expect(d.sent()[0]?.attachments).toEqual([
        { name: 'a.png', dataUrl: picture('a.png', 1).dataUrl },
      ]);
      await d.reply({ ok: true });
      expect([d.input().value, d.names()]).toEqual(['', []]);
    });

    it('上限を超えたら送らず、1つ外すと残り2つを元の順で送る', async () => {
      const d = await open();
      await d.attach(picture('a.png', 4), picture('b.png', 4), picture('c.png', 4));
      await d.type('比べて');
      await d.click('送信（画像3枚）');
      expect(d.sent()).toHaveLength(0);
      expect(d.panel()?.textContent).toContain('合計 10.0MB までです');
      await d.toggle(1);
      await d.clickRetry();
      expect(d.sent()[0]?.text).toBe('比べて');
      expect(d.sentNames()).toEqual(['a.png', 'c.png']);
      await d.reply({ ok: true });
      expect([d.input().value, d.names(), d.panel()]).toEqual(['', [], null]);
    });

    it('送り直しが断られたら、本文と添付をすべて残して理由を出す', async () => {
      const d = await open();
      await d.attach(picture('a.png', 4), picture('b.png', 4), picture('c.png', 4));
      await d.type('比べて');
      await d.click('送信（画像3枚）');
      await d.toggle(0);
      await d.clickRetry();
      await d.reply({ ok: false, error: '応答中です' });
      expect(d.panel()?.textContent).toContain('応答中です');
      expect([d.input().value, d.names()]).toEqual(['比べて', ['a.png', 'b.png', 'c.png']]);
    });

    it('元のファイルが変わっていたら送らずに選び直しを求め、それを外せば送れる', async () => {
      const d = await open();
      await d.attach(
        picture('a.png', 6, true),
        picture('b.png', 1, true),
        picture('c.png', 1, true),
      );
      await d.type('見て');
      await d.click('送信（画像3枚）');
      await d.clickRetry();
      await d.answer('checkAttachmentFiles', { changedFiles: ['/w/b.png'] });
      expect(d.sent()).toHaveLength(0);
      expect(d.panel()?.textContent).toContain('元のファイルが変わりました');
      await d.toggle(1);
      await d.clickRetry();
      await d.answer('checkAttachmentFiles', { changedFiles: [] });
      expect(d.sentNames()).toEqual(['c.png']);
    });

    it('送信の結果を待つ間に足した画像は、送れた後も下書きに残す', async () => {
      const d = await open();
      await d.click('添付…');
      const picking = d.posted.filter((m) => m.type === 'pickAttachments').at(-1);
      await d.attach(picture('a.png', 1));
      await d.type('見て');
      await d.click('送信（画像1枚）');
      await d.deliver({
        type: 'reply',
        seq: picking?.seq,
        ok: true,
        attachments: [picture('late.png', 1)],
      });
      await d.reply({ ok: true });
      expect([d.input().value, d.names()]).toEqual(['', ['late.png']]);
    });

    it('元のファイルを確かめる間に行を移って書き換えたら、送り直さない', async () => {
      const d = await open();
      await d.attach(picture('a.png', 6, true), picture('b.png', 1, true));
      await d.type('見て');
      await d.click('送信（画像2枚）');
      await d.clickRetry();
      await d.select('別の会話');
      await d.select('タブの会話');
      await d.type('書き換えた');
      await d.answer('checkAttachmentFiles', { changedFiles: [] });
      expect(d.sent()).toHaveLength(0);
      expect([d.input().value, d.names()]).toEqual(['書き換えた', ['a.png', 'b.png']]);
    });

    it('結果を待つ間に行を移って戻ったとき、同じ内容は同じ操作IDで送り、添付だけ変えたら断る', async () => {
      const d = await open();
      await d.attach(picture('a.png', 1), picture('b.png', 1));
      await d.type('見て');
      await d.click('送信（画像2枚）');
      await d.select('別の会話');
      await d.select('タブの会話');
      await d.click('送信（画像2枚）');
      expect(d.sent()).toHaveLength(2);
      expect(d.sent()[1]?.operationId).toBe(d.sent()[0]?.operationId);
      await d.select('別の会話');
      await d.select('タブの会話');
      d.document.querySelector<HTMLButtonElement>('[aria-label="b.pngを外す"]')?.click();
      await tick();
      await d.click('送信（画像1枚）');
      expect(d.sent()).toHaveLength(2);
      expect(d.detail()?.textContent).toContain('同じ本文の送信の結果を待っています');
    });

    describe('貼り付け', () => {
      const paste = async (d: Awaited<ReturnType<typeof open>>) => {
        const { window } = d.dom;
        const file = new window.File(['x'], '貼付.png', { type: 'image/png' });
        const event = new window.Event('paste', { bubbles: true, cancelable: true });
        Object.assign(event, {
          clipboardData: { items: [{ kind: 'file', type: 'image/png', getAsFile: () => file }] },
        });
        d.input().dispatchEvent(event);
      };

      it('読み取りが終わるまで送らず、終われば画像と一緒に送る', async () => {
        const d = await open();
        await d.type('見て');
        await paste(d);
        d.button('送信')?.click();
        expect(d.sent()).toHaveLength(0);
        await vi.waitFor(async () => {
          await tick();
          expect(d.names()).toEqual(['貼付.png']);
        });
        expect(d.detail()?.textContent).toContain('貼り付けた画像を読み込んでいます');
        await d.click('送信（画像1枚）');
        expect(d.sentNames()).toEqual(['貼付.png']);
      });

      it('読み取りの間に別の行へ移って戻っても、終わるまで送らない', async () => {
        const d = await open();
        // 読み取りの終わりを、行を移って戻った後まで遅らせる
        const readers: { onload: (() => void) | null; result: string }[] = [];
        d.dom.window.FileReader = class {
          onload = null;
          result = 'data:image/png;base64,eA==';
          readAsDataURL() {
            readers.push(this);
          }
        } as never;
        await d.type('見て');
        await paste(d);
        await d.select('別の会話');
        await d.select('タブの会話');
        await d.click('送信');
        expect(d.sent()).toHaveLength(0);
        readers[0]?.onload?.();
        await tick();
        await d.click('送信（画像1枚）');
        expect(d.sentNames()).toEqual(['貼付.png']);
      });

      it('読み取りに失敗したら理由を出し、本文だけで送れる', async () => {
        const d = await open();
        d.dom.window.FileReader = class {
          onerror: (() => void) | null = null;
          error = new Error('壊れています');
          readAsDataURL() {
            this.onerror?.();
          }
        } as never;
        await d.type('見て');
        await paste(d);
        await tick();
        expect(d.detail()?.textContent).toContain('壊れています');
        await d.click('送信');
        expect(d.sent()).toHaveLength(1);
        expect(d.sentNames()).toBeUndefined();
      });

      it('画像を受け取れない会話では、添えずに理由を出す', async () => {
        const d = await open({ tab: { ...tabRow().tab, acceptsImages: false } });
        await paste(d);
        await tick();
        expect(d.names()).toEqual([]);
        expect(d.detail()?.textContent).toContain('この会話は画像を受け取れません');
      });
    });

    it('応答中は送らず、本文と添付を残す', async () => {
      const d = await open({ activity: 'running' });
      await d.attach(picture('a.png', 1));
      await d.type('見て');
      await d.click('待ち行列へ入れる');
      expect(d.sent()).toHaveLength(0);
      expect(d.detail()?.textContent).toContain('応答中は画像を付けて送れません');
      expect([d.input().value, d.names()]).toEqual(['見て', ['a.png']]);
    });

    it('画像を受け取れない会話では、理由を付けて選べなくする', async () => {
      const d = await open({ tab: { ...tabRow().tab, acceptsImages: false } });
      expect(d.button('添付…')?.disabled).toBe(true);
      expect(d.button('添付…')?.title).toContain('画像を受け取れません');
    });

    it('選んでいる間に別の行へ移っても、選んだ会話の添付になる', async () => {
      const d = await open();
      await d.click('添付…');
      await d.select('別の会話');
      await d.answer('pickAttachments', { attachments: [picture('a.png', 1)], paths: ['/w/b.md'] });
      expect(d.names()).toEqual([]);
      await d.select('タブの会話');
      expect(d.names()).toEqual(['a.png']);
      expect(d.document.body.textContent).toContain('画像以外は添えられません（b.md）');
    });

    it('打ち切った送信は、添付が同じなら同じ操作IDで、変えたら別のIDで送る', async () => {
      const d = await open();
      await d.attach(picture('a.png', 1), picture('b.png', 1));
      await d.type('見て');
      await d.click('送信（画像2枚）');
      await tick(61_000);
      await d.click('送信（画像2枚）');
      expect(d.sent()[1]?.operationId).toBe(d.sent()[0]?.operationId);
      await tick(61_000);
      await d.click('外す');
      await d.click('送信（画像1枚）');
      expect(d.sent()[2]?.operationId).not.toBe(d.sent()[0]?.operationId);
    });
  });

  describe('定型文の挿入（Issue #2715）', () => {
    const personal = {
      id: 'p1',
      title: 'まとめ',
      body: '/compact\n次の行',
      scope: 'personal',
      revision: 1,
      updatedAt: 0,
    };
    const project = { ...personal, id: 'q1', scope: 'project', body: 'プロジェクトの本文' };

    /** 「abcdef」の「cd」を選んで、定型文の画面を開く。 */
    const openTemplates = async () => {
      const d = await openList();
      await d.select('タブの会話');
      await d.type('abcdef');
      d.input().setSelectionRange(2, 4);
      await d.click('定型文…');
      const requests = () => d.posted.filter((m) => m.type === 'templates');
      const answer = (...templates: object[]): Promise<void> =>
        d.deliver({
          type: 'reply',
          seq: requests().at(-1)?.seq,
          ok: true,
          templates,
          templateRepo: '/w/app',
        });
      expect(requests().at(-1)).toMatchObject({ repoKey: '/w/app' });
      await answer(personal, project);
      const insert = async (index: number, ...latest: object[]): Promise<void> => {
        const options = d.detail()?.querySelectorAll<HTMLElement>('[role="option"]');
        options?.[index]?.click();
        await tick();
        await d.click('挿入');
        await answer(...(latest.length === 0 ? [personal, project] : latest));
      };
      return { ...d, insert };
    };
    const selection = (input: HTMLTextAreaElement) => [input.selectionStart, input.selectionEnd];
    const windowOf = (input: HTMLTextAreaElement) =>
      input.ownerDocument.defaultView as unknown as typeof globalThis;
    const ctrlZ = (input: HTMLTextAreaElement): void => {
      const { KeyboardEvent } = windowOf(input);
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true }));
    };
    /** VS Codeのwebviewが後から走らせる標準の取り消し。 */
    const nativeUndo = (input: HTMLTextAreaElement, value: string): void => {
      const { InputEvent } = windowOf(input);
      input.value = value;
      input.dispatchEvent(new InputEvent('input', { inputType: 'historyUndo', bubbles: true }));
    };

    it('選んだ範囲だけを置き換え、送らずに、取り消すと元の文と選択へ戻る', async () => {
      const d = await openTemplates();
      await d.insert(0);
      expect(d.input().value).toBe('ab/compact\n次の行ef');
      expect(d.detail()?.querySelector('[role="dialog"]')).toBeNull();
      expect(d.sent()).toEqual([]);
      await d.click('挿入を取り消す');
      expect(d.input().value).toBe('abcdef');
      expect(selection(d.input())).toEqual([2, 4]);
      expect(d.button('挿入を取り消す')).toBeUndefined();
      expect(d.sent()).toEqual([]);
    });

    it('Ctrl+Zで取り消した後に標準の取り消しが走っても、文と選択範囲を保つ', async () => {
      const d = await openTemplates();
      await d.insert(0);
      ctrlZ(d.input());
      await tick();
      expect(d.input().value).toBe('abcdef');
      nativeUndo(d.input(), 'abc');
      await tick();
      expect(d.input().value).toBe('abcdef');
      expect(selection(d.input())).toEqual([2, 4]);
    });

    it.each(['blur', 'pointerdown'])(
      'Ctrl+Zの後に%sが来たら、標準の取り消しを奪わない',
      async (type) => {
        const d = await openTemplates();
        await d.insert(0);
        ctrlZ(d.input());
        await tick();
        d.input().dispatchEvent(new (windowOf(d.input()).Event)(type));
        nativeUndo(d.input(), 'abc');
        await tick();
        expect(d.input().value).toBe('abc');
      },
    );

    it('送信の処理中は、開いたままの画面からも挿入しない', async () => {
      const d = await openTemplates();
      await d.click('送信');
      await d.insert(0);
      expect(d.input().value).toBe('abcdef');
      expect(d.detail()?.textContent).toContain('処理中のため、挿入しませんでした');
      await d.reply({ ok: true });
      expect(d.input().value).toBe('');
    });

    it('同名の個人用とプロジェクト用を区別し、挿入後に直した文だけを送る', async () => {
      const d = await openTemplates();
      const titles = [...(d.detail()?.querySelectorAll('.row-title') ?? [])];
      expect(titles.map((e) => e.textContent)).toEqual([
        'まとめ（個人用）',
        'まとめ（プロジェクト用）',
      ]);
      await d.insert(1);
      expect(d.input().value).toBe('abプロジェクトの本文ef');
      await d.type('直した文');
      expect(d.button('挿入を取り消す')).toBeUndefined();
      await d.click('送信');
      expect(d.sent().map((m) => m.text)).toEqual(['直した文']);
    });

    it('一覧を読んだ後に保存し直されていたら挿入しない', async () => {
      const d = await openTemplates();
      await d.insert(0, { ...personal, revision: 2 }, project);
      expect(d.input().value).toBe('abcdef');
      expect(d.detail()?.textContent).toContain('別の画面で保存し直されました');
    });

    it('送信の処理中は、画面を開くことも取り消すこともできない', async () => {
      const d = await openTemplates();
      await d.insert(0);
      await d.click('送信');
      expect(d.button('定型文…')?.disabled).toBe(true);
      expect(d.button('挿入を取り消す')?.disabled).toBe(true);
      ctrlZ(d.input());
      await tick();
      expect(d.input().value).toBe('ab/compact\n次の行ef');
      await d.reply({ ok: true });
      expect(d.input().value).toBe('');
      expect(d.button('定型文…')?.disabled).toBe(false);
      expect(d.button('挿入を取り消す')).toBeUndefined();
    });
  });

  describe('参照資料の挿入と、送れない引用の差し戻し（Issue #2716）', () => {
    const citation = '[[ref:r1@1]] 設計メモ\n本文\n[[/ref:r1]]\n';
    const reference = {
      id: 'r1',
      title: '設計メモ',
      body: '本文',
      source: { kind: 'manual', label: 'メモ' },
      allowed: [{ kind: 'conversation', provider: 'antigravity', threadId: 'a1' }],
      expiresAt: Date.now() + 1e12,
      revision: 1,
      createdAt: 0,
      updatedAt: 0,
      uses: [],
    };
    const usableBy = { provider: 'antigravity', threadId: 'a1', cwd: '/w/app' };
    const open = async (browser = false) => {
      const d = await openList({ browser });
      await d.select('タブの会話');
      await d.type('前後');
      d.input().setSelectionRange(1, 1);
      await d.click('参照資料…');
      const answer = (type: string, patch: object): Promise<void> =>
        d.deliver({
          type: 'reply',
          seq: d.posted.filter((m) => m.type === type).at(-1)?.seq,
          ...patch,
        });
      return { ...d, answer };
    };
    const insert = async (browser = false) => {
      const d = await open(browser);
      expect(d.posted.filter((m) => m.type === 'references').at(-1)).toMatchObject({ usableBy });
      await d.answer('references', { ok: true, references: [reference] });
      await d.click('挿入');
      expect(d.posted.filter((m) => m.type === 'referenceCite').at(-1)).toMatchObject({
        ...usableBy,
        id: 'r1',
        revision: 1,
      });
      await d.answer('referenceCite', { ok: true, citation });
      return d;
    };

    it.each([false, true])(
      '行の途中では改行を足して入れ、送らず、取り消せる（ブラウザー: %s）',
      async (browser) => {
        const d = await insert(browser);
        expect(d.input().value).toBe(`前\n${citation}後`);
        expect(d.sent()).toEqual([]);
        await d.click('挿入を取り消す');
        expect(d.input().value).toBe('前後');
      },
    );

    it('共有された資料が無ければ挿入できない', async () => {
      const d = await open();
      await d.answer('references', { ok: true, references: [] });
      expect(d.detail()?.textContent).toContain('この会話に共有されている参照資料はありません');
      expect(d.button('挿入')?.disabled).toBe(true);
    });

    const refused = {
      ok: false,
      error: '送信を止め、使えない引用を下書きから外しました',
      citationDraft: '前\n後',
      citationsRemoved: [{ id: 'r1', title: '設計メモ', reason: 'revoked' }],
    };

    it('送れない引用を外した下書きへ替えて理由を出し、送り直すと別の送信として本文だけを送る', async () => {
      const d = await insert();
      await d.click('送信');
      await d.reply(refused);
      expect(d.input().value).toBe('前\n後');
      expect(d.detail()?.querySelector('[role="alert"]')?.textContent).toBe(refused.error);
      await d.click('送信');
      const [first, second] = d.sent();
      expect(second).toMatchObject({ text: '前\n後' });
      expect(second?.operationId).not.toBe(first?.operationId);
      await d.reply({ ok: true });
      expect(d.input().value).toBe('');
    });

    it('応答の前に行を移っていても、下書きを替えて理由を知らせる', async () => {
      const d = await insert();
      await d.show(tabRow(), tabRow({ key: 'k2', threadId: 'a2', title: '別の会話' }));
      await d.click('送信');
      await d.select('別の会話');
      await d.reply(refused);
      expect(d.document.body.textContent).toContain(refused.error);
      expect(d.input().value).toBe('');
      await d.select('タブの会話');
      expect(d.input().value).toBe('前\n後');
    });

    it('応答の前に書き足した下書きは替えず、行を移っていても理由を知らせる', async () => {
      const d = await insert();
      await d.show(tabRow(), tabRow({ key: 'k2', threadId: 'a2', title: '別の会話' }));
      await d.click('送信');
      const edited = `${d.input().value}追記`;
      await d.type(edited);
      await d.select('別の会話');
      await d.reply(refused);
      expect(d.document.body.textContent).toContain(refused.error);
      await d.select('タブの会話');
      expect(d.input().value).toBe(edited);
    });

    it('外した下書きが返らない失敗も、行を移っていれば知らせ、下書きを残す', async () => {
      const d = await insert();
      const before = d.input().value;
      await d.show(tabRow(), tabRow({ key: 'k2', threadId: 'a2', title: '別の会話' }));
      await d.click('送信');
      await d.select('別の会話');
      await d.reply({ ok: false, error: '引用の境界が崩れています' });
      expect(d.document.body.textContent).toContain('引用の境界が崩れています');
      await d.select('タブの会話');
      expect(d.input().value).toBe(before);
    });

    it.each([false, true])(
      '送信の処理中は挿入を断り、終わったら入れられる（行を移って戻る: %s）',
      async (isMoved) => {
        const d = await open();
        await d.show(tabRow(), tabRow({ key: 'k2', threadId: 'a2', title: '別の会話' }));
        await d.click('送信');
        if (isMoved) {
          await d.select('別の会話');
          await d.select('タブの会話');
          await d.click('参照資料…');
        }
        const cite = async (): Promise<void> => {
          await d.click('挿入');
          await d.answer('referenceCite', { ok: true, citation });
        };
        await d.answer('references', { ok: true, references: [reference] });
        await cite();
        expect(d.detail()?.textContent).toContain('処理中のため、挿入しませんでした');
        expect(d.input().value).toBe('前後');
        await d.reply({ ok: true });
        expect(d.input().value).toBe('');
        // 開いた後に指示欄が変わった画面からは入れられないので、開き直す
        await d.click('閉じる');
        await d.click('参照資料…');
        await d.answer('references', { ok: true, references: [reference] });
        await cite();
        expect(d.input().value).toBe(citation);
      },
    );

    it('行を移って戻り送り直したら、先の送信にだけ失敗が返っても挿入を断る', async () => {
      const d = await open();
      await d.show(tabRow(), tabRow({ key: 'k2', threadId: 'a2', title: '別の会話' }));
      await d.click('送信');
      await d.select('別の会話');
      await d.select('タブの会話');
      await d.click('送信');
      const [first, second] = d.sent();
      expect(second?.operationId).toBe(first?.operationId);
      // 送り直しの応答を待つ間も行を移り、部品の実行中の印に頼らない形で確かめる
      await d.select('別の会話');
      await d.select('タブの会話');
      const insertAgain = async (): Promise<void> => {
        await d.click('参照資料…');
        await d.answer('references', { ok: true, references: [reference] });
        await d.click('挿入');
        await d.answer('referenceCite', { ok: true, citation });
      };
      await d.deliver({ type: 'reply', seq: first?.seq, ok: false, error: '応答がありません' });
      await insertAgain();
      expect(d.detail()?.textContent).toContain('処理中のため、挿入しませんでした');
      expect(d.input().value).toBe('前後');
      await d.deliver({ type: 'reply', seq: second?.seq, ok: false, error: '応答がありません' });
      await d.click('閉じる');
      await insertAgain();
      expect(d.input().value).toContain(citation);
    });

    it('共有を取り消したら、待ち行列に入った指示の内容は取り戻せないと伝える', async () => {
      const d = await open(true);
      await d.answer('references', { ok: true, references: [reference] });
      await d.click('共有を取り消す');
      await d.click('もう一度押すと共有を取り消す');
      await d.answer('referenceRevoke', { ok: true, references: [] });
      expect(d.detail()?.textContent).toContain(
        '送信済みの内容と、待ち行列に入った指示の内容は取り戻せません',
      );
    });
  });

  it('「会話の接続」の行を選ぶと、その欄で選ぶ', async () => {
    const d = await openList();
    await d.select('接続の会話');
    expect(d.row('接続の会話').getAttribute('aria-selected')).toBe('false');
    expect(d.posted.filter((m) => m.type === 'conversation').at(-1)).toMatchObject({
      action: 'select',
      key: 'conversation-key',
    });
    expect(d.sent()).toEqual([]);
  });

  it('「会話の接続」に無い会話は、選べない理由を出す', async () => {
    const d = await openList({ connected: false });
    await d.select('接続の会話');
    expect(d.document.body.textContent).toContain('別の画面の「会話の接続」で開いています');
  });

  it('タブが閉じて行が消えたら、会話詳細も消える', async () => {
    const d = await openList();
    await d.select('タブの会話');
    await d.show(connectionRow);
    expect(d.detail()).toBeNull();
  });

  it('詳細を開くと使えるスキル・ツールを照会し、起動予定と実行時を別欄に出す。MCPは「未対応」と出る（Issue #2404）', async () => {
    const d = await openList();
    await d.select('タブの会話');
    const asked = (): Posted[] => d.posted.filter((m) => m.type === 'antigravityCapabilities');
    expect(asked()).toEqual([expect.objectContaining({ threadId: 'a1', cwd: '/w/app' })]);
    const view = {
      launch: {
        ok: true,
        phase: 'launch',
        warnings: [],
        items: [
          { kind: 'skill', origin: 'home', name: 'review', state: 'available' },
          { kind: 'mcpServer', origin: 'user', name: 'docs', state: 'available' },
        ],
      },
      runtime: {
        ok: true,
        phase: 'runtime',
        warnings: ['組み込みコマンドが混ざります'],
        items: [
          { kind: 'skill', origin: 'home', name: 'review', state: 'available' },
          {
            kind: 'mcpServer',
            origin: 'user',
            name: 'docs',
            state: 'unsupported',
            reason: 'ACPが登録状態を返さない',
          },
        ],
      },
    };
    await d.deliver({ type: 'reply', seq: asked()[0]?.seq, ok: true, capabilities: view });
    const phase = (name: string): HTMLElement | null =>
      d.document.querySelector(`[data-capabilities-phase="${name}"]`);
    expect(phase('launch')?.textContent).toContain('review');
    expect(phase('runtime')?.textContent).toContain('組み込みコマンドが混ざります');
    expect(
      phase('runtime')?.querySelector('[data-capability-state="unsupported"]')?.textContent,
    ).toContain('未対応');
    // 再取得は同じ要求をもう1度送る
    d.document.querySelector<HTMLButtonElement>('[data-capabilities-reload]')?.click();
    await tick();
    expect(asked()).toHaveLength(2);
  });

  it('照会に失敗したら、その理由を出す（Issue #2404）', async () => {
    const d = await openList();
    await d.select('タブの会話');
    const seq = d.posted.filter((m) => m.type === 'antigravityCapabilities')[0]?.seq;
    await d.deliver({ type: 'reply', seq, ok: false, error: 'タブが閉じています' });
    expect(d.document.querySelector('[data-capabilities-error]')?.textContent).toBe(
      'タブが閉じています',
    );
  });

  it('会話のやり取りとツールの時間を出し、応答中は末尾を取り直す（Issue #2712）', async () => {
    const d = await openList();
    await d.select('タブの会話');
    const asked = (): Posted[] => d.posted.filter((m) => m.type === 'antigravityTurns');
    expect(asked()).toMatchObject([{ threadId: 'a1', cwd: '/w/app' }]);
    const answer = (timing: object): Promise<void> =>
      d.deliver({
        type: 'reply',
        seq: asked().at(-1)?.seq,
        ok: true,
        turns: [
          { role: 'user', text: '依頼' },
          { role: 'tool', text: 'a.txt', title: '$ ls', timing },
          { role: 'tool', text: '', title: '読み取り: b.txt', timing: { state: 'unrecorded' } },
        ],
        turnStart: 0,
        turnTotal: 3,
      });
    await answer({ state: 'running', startedAt: 0 });
    expect(d.detail()?.textContent).toContain('依頼');
    expect(d.detail()?.textContent).toContain('$ ls');

    // 応答が始まったらすぐ取り、続いている間は2秒ごとに取る
    const done = {
      state: 'done',
      startedAt: 0,
      endedAt: 10_000,
      activeMs: 7_000,
      waitingMs: 3_000,
    };
    await d.show(tabRow({ activity: 'busy' }));
    expect(asked()).toHaveLength(2);
    await answer({ state: 'running', startedAt: 0 });
    await tick(2_100);
    expect(asked()).toHaveLength(3);
    await answer(done);
    expect(d.detail()?.textContent).toContain('実行 7.0秒・待機 3.0秒');
    expect(d.detail()?.textContent).toContain('記録なし');

    // 応答が終わったらすぐ取り、遅れて書かれる子の記録のために2秒後にもう1回だけ取る（Issue #2713）
    await d.show(tabRow({ activity: 'idle' }));
    expect(asked()).toHaveLength(4);
    await answer(done);
    await tick(2_100);
    expect(asked()).toHaveLength(5);
    await answer(done);
    await tick(6_500);
    expect(asked()).toHaveLength(5);
  });

  it('画面を隠していた間に始まって終わった応答も、行の版が変わったら取り直す（Issue #2712）', async () => {
    const d = await openList();
    await d.select('タブの会話');
    const asked = (): Posted[] => d.posted.filter((m) => m.type === 'antigravityTurns');
    const answer = (...texts: string[]): Promise<void> =>
      d.deliver({
        type: 'reply',
        seq: asked().at(-1)?.seq,
        ok: true,
        turns: texts.map((text) => ({ role: 'user', text })),
        turnStart: 0,
        turnTotal: texts.length,
      });
    const revise = (turnsRevision: number): Promise<void> =>
      d.show(tabRow({ tab: { ...tabRow().tab, turnsRevision } }));
    await answer('1件目');
    await revise(0);
    expect(asked()).toHaveLength(1);
    await revise(1);
    expect(asked()).toHaveLength(2);
    // 取り直しの途中でさらに変わったら、届いた後にもう1回取る
    await revise(2);
    expect(asked()).toHaveLength(2);
    await answer('1件目', '2件目');
    expect(asked()).toHaveLength(3);
    await answer('1件目', '2件目', '3件目');
    expect(d.detail()?.textContent).toContain('3件目');
    expect(asked()).toHaveLength(3);
  });

  it('子の全文を開き、親に届いた発言を区別し、読めなくなったら本文を閉じる（Issue #2714）', async () => {
    const d = await openList();
    await d.select('タブの会話');
    await d.deliver({
      type: 'reply',
      seq: d.posted.filter((m) => m.type === 'antigravityTurns')[0]?.seq,
      ok: true,
      turns: [
        {
          role: 'tool',
          text: '',
          title: '子の起動: 調査',
          children: [{ id: 'child-1', eventId: 'e1', root: true, status: 'completed' }],
        },
      ],
      turnStart: 0,
      turnTotal: 1,
    });
    const press = async (selector: string, text = ''): Promise<void> => {
      const found = [...d.document.querySelectorAll<HTMLElement>(selector)].find((b) =>
        b.textContent?.includes(text),
      );
      if (found === undefined) throw new Error(`${selector} ${text}が無い`);
      found.click();
      await tick();
    };
    const asked = (): Posted[] => d.posted.filter((m) => m.type === 'antigravityChildHistory');
    const answer = (childHistory: object): Promise<void> =>
      d.deliver({ type: 'reply', seq: asked().at(-1)?.seq, ok: true, childHistory });
    await press('.child-activity-open');
    await press('.child-history-open');
    expect(asked()).toMatchObject([{ threadId: 'a1', cwd: '/w/app', childId: 'child-1' }]);

    const message = (id: string, role: string, inParent: boolean) => ({
      id,
      role,
      text: `本文${id}`,
      truncated: false,
      inParent,
    });
    await answer({
      ok: true,
      page: {
        messages: [
          message('1', 'user', false),
          message('2', 'agent', false),
          message('3', 'agent', true),
        ],
        coverage: {
          start: 0,
          end: 3,
          total: 3,
          omittedReasoning: 0,
          requestMissing: false,
          originIncomplete: true,
        },
      },
    });
    const rows = (): (string | undefined)[][] =>
      [...d.document.querySelectorAll('[data-child-message]')].map((row) => [
        row.querySelector('.turn-text')?.textContent ?? undefined,
        row.querySelector('.child-history-origin')?.textContent ?? undefined,
      ]);
    expect(rows()).toEqual([
      ['本文1', undefined],
      ['本文2', '子の記録だけ'],
      ['本文3', '親に届いた発言'],
    ]);
    const dialog = (): string => d.document.querySelector('[role="dialog"]')?.textContent ?? '';
    expect(dialog()).toContain('親に届いた連絡の一部を読めない');

    await press('[role="dialog"] button', '最新を読み直す');
    await answer({ ok: false, code: 'denied', reason: '読めない理由' });
    expect(rows()).toEqual([]);
    expect(dialog()).toContain('読めない理由');
  });

  it('やり取りを読めなかった理由を出す（Issue #2712）', async () => {
    const d = await openList();
    await d.select('タブの会話');
    const seq = d.posted.filter((m) => m.type === 'antigravityTurns')[0]?.seq;
    await d.deliver({ type: 'reply', seq, ok: false, error: 'タブが閉じています' });
    expect(d.detail()?.textContent).toContain('タブが閉じています');
  });
});
