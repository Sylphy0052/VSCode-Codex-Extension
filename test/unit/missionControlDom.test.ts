import { buildSync } from 'esbuild';
import { JSDOM, type DOMWindow } from 'jsdom';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildMcChatUsage, WindowChatUsage } from '../../src/view/missionControlChatUsage';
import { COMPOSER_KEY_HELP, KEY_HELP } from '../../src/webview/missionControl/keys';
import type {
  McPendingItem,
  McSession,
  McSnapshot,
} from '../../src/webview/missionControl/protocol';

/**
 * Mission Control（Issue #2136）のwebviewを、配布物と同じ手順でbundleしてJSDOMの上で動かす。
 * 受入基準「キーボードだけで、Inboxの先頭項目の選択と回答ができる」を確かめる。
 * DOMの型を拡張ホスト側へ入れないため、`progressDom.test.ts`と同じくJSDOMを直接組み立てる。
 */
const bundle = buildSync({
  entryPoints: [path.resolve(__dirname, '../../src/webview/missionControl/main.tsx')],
  bundle: true,
  write: false,
  format: 'iife',
  platform: 'browser',
  jsx: 'automatic',
  jsxImportSource: 'preact',
}).outputFiles[0]?.text;

/**
 * JSDOM側の`Date`を固定する。JSDOMのwindowはNodeと別の`Date`を持ち、`vi.setSystemTime`は
 * 届かないので、画面のコードを読み込む前にwindowの中で差し替える。時刻は進まない。
 */
function freezeDate(window: DOMWindow, now: Date): void {
  window.eval(`(() => {
    const RealDate = Date;
    const fixed = ${String(now.getTime())};
    Date = class extends RealDate {
      constructor(...args) {
        super(...(args.length === 0 ? [fixed] : args));
      }
      static now() {
        return fixed;
      }
    };
  })()`);
}

/** `fixedNow`を渡すと、画面のコードから見た現在日時をその値にする。 */
function boot(
  fixedNow?: Date,
  options: { browser?: boolean; ResizeObserver?: new (callback: () => void) => unknown } = {},
) {
  const dom = new JSDOM('<!DOCTYPE html><html><body><div id="root"></div></body></html>', {
    runScripts: 'outside-only',
    url: 'https://mc.test/',
    // Preactのeffectは描画後（requestAnimationFrame）に走る
    pretendToBeVisual: true,
  });
  const window = dom.window;
  const posted: Array<Record<string, unknown>> = [];
  (window as unknown as Record<string, unknown>)['acquireVsCodeApi'] = () => ({
    postMessage: (m: Record<string, unknown>) => posted.push(m),
    getState: () => undefined,
    setState: () => undefined,
  });
  if (fixedNow !== undefined) freezeDate(window, fixedNow);
  // ブラウザー版の画面（`webapp/server.js`が埋め込む印）
  if (options.browser === true)
    (window as unknown as Record<string, unknown>)['__missionControlBrowser'] = true;
  // JSDOMには無いので、寸法の変化を確かめるテストだけが差し込む
  if (options.ResizeObserver !== undefined)
    (window as unknown as Record<string, unknown>)['ResizeObserver'] = options.ResizeObserver;
  window.eval(bundle ?? '');
  const deliver = (data: unknown): void => {
    window.dispatchEvent(new window.MessageEvent('message', { data }));
  };
  const key = (k: string): void => {
    window.document.dispatchEvent(new window.KeyboardEvent('keydown', { key: k, bubbles: true }));
  };
  return { window, posted, deliver, key };
}

/**
 * 描画とeffectを60ms分進める。PreactのeffectはrequestAnimationFrame（無ければ35msのsetTimeout）の
 * 後に走り、スナップショット→選択のeffect→取り寄せのeffectのように2段続く所がある。実時間で60ms
 * 待つと、CIの負荷でNodeのtimerが遅れたとき2段目が間に合わず落ちていた（Issue #2145）。JSDOMの
 * timerとanimation frameはNodeのglobalのsetTimeout/setIntervalで動くので、偽のtimerで進めれば
 * 実時間の遅れに左右されない。
 */
const tick = async (): Promise<void> => {
  await vi.advanceTimersByTimeAsync(60);
};

function item(overrides: Partial<McPendingItem>): McPendingItem {
  return {
    id: 'p1',
    kind: 'toolApproval',
    windowId: 'w2',
    threadId: 't1',
    provider: 'codex',
    isCurrentWindow: false,
    repoKey: '/w/app',
    title: '<img src=x onerror=alert(1)>',
    summary: 'npm test',
    createdAt: 0,
    answer: 'decision',
    requestId: '9',
    ...overrides,
  };
}

function snapshot(pending: McPendingItem[]): McSnapshot {
  return {
    now: 1_000,
    windowId: 'w1',
    repos: [{ key: '/w/app', label: 'app', full: '/w/app', sessionCount: 0, pendingCount: 1 }],
    sessions: [],
    stallMs: 300_000,
    pending,
  };
}

describe('Mission Controlのwebview（Issue #2136）', () => {
  // JSDOMは`boot()`の中で作るので、その前に偽のtimerへ替える。戻すときに前のテストの
  // window（TICK_MSの間隔timerなど）の予定も捨てられる
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('提供元ごとに最終確認時の状態と取得失敗を別の列に表示する（#2395）', async () => {
    const { window, posted, deliver } = boot();
    await tick();
    deliver({ type: 'snapshot', snapshot: snapshot([]) });
    await tick();
    window.document.querySelector<HTMLElement>('.mc-header-usage')?.click();
    await tick();
    const requests = posted.filter((m) => m.type === 'providerHealth');
    expect(requests).toHaveLength(3);
    for (const { seq, sourceId, refresh } of requests) {
      expect(refresh).toBe(false);
      const providerHealth =
        sourceId === 'antigravity'
          ? { sourceId, fetchError: 'noSource' }
          : { sourceId, observedAt: 100, fetchedAt: 100, incident: 'none' };
      deliver({ type: 'reply', seq, ok: true, providerHealth });
    }
    await tick();
    const rows = [...window.document.querySelectorAll('.usage-detail tbody tr')];
    const claude = rows.find((row) => row.textContent?.includes('Claude Code'));
    expect(rows.some((row) => row.textContent?.includes('確認不能（公式情報源の登録なし）'))).toBe(
      true,
    );
    const time = claude?.children[2]?.textContent;
    expect(time).toBe(new Date(100).toLocaleString());
    claude?.querySelector('button')?.click();
    const request = posted.at(-1);
    expect(request).toMatchObject({ type: 'providerHealth', sourceId: 'claude', refresh: true });
    deliver({
      type: 'reply',
      seq: request?.seq,
      ok: true,
      providerHealth: {
        sourceId: 'claude',
        observedAt: 100,
        fetchedAt: 200,
        incident: 'none',
        fetchError: 'network',
      },
    });
    await tick();
    expect(claude?.children[1]?.textContent).toBe('障害の報告なし');
    expect(claude?.children[2]?.textContent).toBe(time);
    expect(claude?.children[3]?.textContent).toBe('取得失敗（通信エラー）');
  });

  it('処理別の利用量では実測0、部分欠測、旧版ウィンドウを区別する', async () => {
    const { window, deliver } = boot();
    await tick();
    const measured = new WindowChatUsage();
    measured.record(
      '[auxUsage] {"provider":"codex","purpose":"sessionPurpose","launches":1,"totalInput":8,"waitMs":0,"runMs":20}',
    );
    measured.record(
      '[auxUsage] {"provider":"codex","purpose":"sessionPurpose","launches":1,"totalInput":null,"waitMs":0,"runMs":15}',
    );
    deliver({
      type: 'snapshot',
      snapshot: { ...snapshot([]), chatUsage: buildMcChatUsage([measured.rows(), undefined]) },
    });
    await tick();
    window.document.querySelector<HTMLElement>('.mc-header-usage')?.click();
    await tick();
    const cells = [
      ...window.document.querySelectorAll('[aria-label="処理別の利用量"] tbody tr:last-child td'),
    ].map((cell) => cell.textContent);
    expect(cells).toEqual([
      '2',
      '2',
      '0',
      '8（欠測1件）',
      '欠測2件',
      '欠測2件',
      '欠測2件',
      '欠測2件',
      '0',
      '35',
    ]);
    expect(window.document.body.textContent).toContain(
      '旧版などで集計を取得できないウィンドウ 1件',
    );
  });

  it('j/kで選択が移ると、何番目の何かを読み上げる（Issue #2338）', async () => {
    const { window, deliver, key } = boot();
    await tick();
    deliver({
      type: 'snapshot',
      snapshot: snapshot([
        item({ title: '1件目' }),
        item({ id: 'p2', threadId: 't2', title: '2件目' }),
      ]),
    });
    await tick();
    const announced = () => window.document.querySelector('.selection-announcer')?.textContent;
    expect(announced()).toBe('');
    key('j');
    await tick();
    expect(announced()).toContain('2件目（2/2）');
    key('k');
    await tick();
    expect(announced()).toContain('1件目（1/2）');
  });

  it('ツール承認をキーボードだけで承認でき、外部由来の文字列はテキストとして出す', async () => {
    const { window, posted, deliver, key } = boot();
    await tick();
    expect(posted[0]).toEqual({ type: 'ready' });
    deliver({ type: 'snapshot', snapshot: snapshot([item({})]) });
    await tick();
    expect(window.document.querySelector('img')).toBeNull();
    expect(window.document.body.textContent).toContain('<img src=x onerror=alert(1)>');
    // 先頭項目が選ばれ、全文の取り寄せが走る
    const detail = posted.find((m) => m.action === 'approvalDetail');
    expect(detail).toMatchObject({ windowId: 'w2', provider: 'codex', threadId: 't1' });
    deliver({
      type: 'controlResult',
      seq: detail?.seq,
      ok: true,
      approvals: [
        {
          requestId: '9',
          kind: 'commandExecution',
          title: 't',
          detail: 'npm test',
          paths: [],
          decidable: true,
        },
      ],
    });
    await tick();
    key('a');
    await tick();
    expect(posted.find((m) => m.action === 'approvalDecision')).toMatchObject({
      windowId: 'w2',
      approvalRequestId: '9',
      decision: 'accept',
    });
  });

  it('task runの質問は数字で選択肢を選び、aで送る', async () => {
    const { posted, deliver, key } = boot();
    await tick();
    deliver({
      type: 'snapshot',
      snapshot: snapshot([
        item({
          id: 'taskRun:r:T1:q',
          kind: 'taskRunQuestion',
          answer: 'text',
          options: ['案A', '案B'],
        }),
      ]),
    });
    await tick();
    key('2');
    await tick();
    key('a');
    await tick();
    expect(posted.find((m) => m.action === 'answerTaskRunQuestion')).toMatchObject({
      pendingId: 'taskRun:r:T1:q',
      text: '案B',
    });
  });
  it('選択中の項目が消えたら選択を外し、遅れて押したaを別の項目へ送らない（段階2のレビュー）', async () => {
    const { posted, deliver, key } = boot();
    await tick();
    const q = (id: string) =>
      item({ id, kind: 'taskRunQuestion', answer: 'text', options: ['案A'] });
    deliver({ type: 'snapshot', snapshot: snapshot([q('taskRun:r:T1:q'), q('taskRun:r:T2:q')]) });
    await tick();
    // 先頭が選ばれている。回答済みで消えた後のスナップショットを受ける
    deliver({ type: 'snapshot', snapshot: snapshot([q('taskRun:r:T2:q')]) });
    await tick();
    key('1');
    await tick();
    key('a');
    await tick();
    expect(posted.find((m) => m.action === 'answerTaskRunQuestion')).toBeUndefined();
  });

  it('使ったskillをカードに直近2件、詳細ペインに時刻つきで全件出す（Issue #2173）', async () => {
    const { window, deliver } = boot();
    await tick();
    const base = snapshot([]);
    const at = (h: number, m: number): number => new Date(2026, 10, 26, h, m).getTime();
    deliver({
      type: 'snapshot',
      snapshot: {
        ...base,
        now: at(12, 0),
        sessions: [
          {
            key: 's1',
            windowId: 'w2',
            threadId: 't9',
            provider: 'claude',
            isCurrentWindow: false,
            repoKey: '/w/app',
            title: '会話',
            activity: 'idle',
            activitySince: 0,
            cwdLabel: 'app',
            cwdFull: '/w/app',
            pendingCount: 0,
            skills: [
              { name: 'gitlab-issue', at: at(9, 1) },
              { name: '<b>evil</b>', at: at(10, 2) },
              { name: 'gitlab-review', at: at(11, 3) },
            ],
          },
        ],
      },
    });
    await tick();
    const card = window.document.querySelector('.row-skills');
    expect(card?.textContent).toBe('skill: gitlab-review ← <b>evil</b>');
    const lines = [...window.document.querySelectorAll('.detail-skills li')].map(
      (li) => li.textContent,
    );
    expect(lines).toEqual(['09:01 gitlab-issue', '10:02 <b>evil</b>', '11:03 gitlab-review']);
    // 外部由来のskill名はテキストとして出す
    expect(window.document.querySelector('b')).toBeNull();
  });

  it('セッションを選ぶとライブtailを頼み、composerから指示を送る（Issue #2137）', async () => {
    const { window, posted, deliver } = boot();
    await tick();
    const base = snapshot([]);
    deliver({
      type: 'snapshot',
      snapshot: {
        ...base,
        // 出力から10分経っている（停滞の既定は5分）
        now: 600_000,
        sessions: [
          {
            key: 's1',
            windowId: 'w2',
            threadId: 't9',
            provider: 'claude',
            isCurrentWindow: false,
            repoKey: '/w/app',
            title: '会話',
            activity: 'running',
            activitySince: 0,
            cwdLabel: 'app',
            cwdFull: '/w/app',
            pendingCount: 0,
            lastOutput: '<b>build</b>',
            lastOutputAt: 0,
          },
        ],
      },
    });
    await tick();
    expect(posted.filter((m) => m.type === 'watch').at(-1)).toMatchObject({
      target: { windowId: 'w2', provider: 'claude', threadId: 't9' },
      sessionDetail: true,
    });
    expect(window.document.querySelector('.detail-purpose')).toBeNull();
    expect(window.document.body.textContent).toContain('会話');
    // 外部由来の最終出力はテキストとして出し、出力が止まっていれば停滞になる
    expect(window.document.querySelector('b')).toBeNull();
    expect(window.document.body.textContent).toContain('<b>build</b>');
    expect(window.document.querySelector('.pill.stalled')).not.toBeNull();
    deliver({
      type: 'liveTurns',
      target: { windowId: 'w2', provider: 'claude', threadId: 't9' },
      ok: true,
      turns: [{ role: 'agent', text: 'ライブの出力', truncated: false }],
    });
    await tick();
    expect(window.document.body.textContent).toContain('ライブの出力');
    const input = window.document.querySelector('textarea.composer-input') as HTMLTextAreaElement;
    input.value = '続けて';
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
    await tick();
    (window.document.querySelector('form.composer') as HTMLFormElement).requestSubmit();
    await tick();
    expect(posted.find((m) => m.action === 'send')).toMatchObject({
      windowId: 'w2',
      threadId: 't9',
      text: '続けて',
    });
  });

  it('所有ウィンドウが消えた詳細には選択を変えるまでタイトルと最新出力を残す', async () => {
    const { window, posted, deliver } = boot();
    await tick();
    const base = snapshot([]);
    const ownerSession: McSession = {
      key: 'remote-session',
      windowId: 'w2',
      threadId: 'remote',
      provider: 'claude',
      isCurrentWindow: false,
      repoKey: '/w/app',
      title: '所有側の会話',
      activity: 'idle',
      activitySince: 0,
      cwdLabel: 'app',
      cwdFull: '/w/app',
      pendingCount: 0,
      lastOutput: '消失直前の出力',
      purpose: '以前の目的',
    };
    const localSession: McSession = {
      ...ownerSession,
      key: 'local-session',
      windowId: 'w1',
      threadId: 'local',
      isCurrentWindow: true,
      title: '手元の会話',
      lastOutput: '手元の出力',
      purpose: undefined,
    };
    deliver({ type: 'snapshot', snapshot: { ...base, sessions: [ownerSession] } });
    await tick();
    const detail = window.document.querySelector('[data-pane="detail"]');
    expect(detail?.textContent).toContain('以前の目的');

    deliver({ type: 'snapshot', snapshot: { ...base, sessions: [localSession] } });
    await tick();
    expect(detail?.textContent).toContain('所有側の会話');
    expect(detail?.textContent).toContain('消失直前の出力');
    expect(detail?.textContent).not.toContain('以前の目的');
    expect(detail?.querySelector('form.composer')).toBeNull();
    expect(posted.filter((m) => m.type === 'watch').at(-1)?.target).toBeUndefined();

    const localRow = window.document.querySelector<HTMLElement>('[data-row="s:local-session"]');
    expect(localRow).not.toBeNull();
    localRow?.click();
    await tick();
    expect(detail?.textContent).toContain('手元の会話');
    expect(detail?.textContent).not.toContain('消失直前の出力');

    deliver({ type: 'snapshot', snapshot: base });
    await tick();
    expect(detail?.textContent).not.toContain('手元の会話');
  });

  const runningSession = {
    key: 's1',
    windowId: 'w1',
    threadId: 't1',
    provider: 'codex' as const,
    isCurrentWindow: true,
    repoKey: '/w/app',
    title: '会話',
    activity: 'running' as const,
    activitySince: 0,
    cwdLabel: 'app',
    cwdFull: '/w/app',
    pendingCount: 0,
  };

  it('共通画面では購読した行のキーだけでGitを開き、同じIDの別行を選んだ時点で閉じる', async () => {
    const { window, posted, deliver } = boot();
    await tick();
    deliver({ type: 'snapshot', snapshot: snapshot([]) });
    const entries = ['a', 'b'].map((key) => ({
      key,
      target: {
        provider: 'antigravity',
        sessionId: 'same',
        windowId: 'w1',
        rootId: '/w/' + key,
        accountRef: 'account',
        environmentId: 'local',
        generation: 1,
      },
      revision: 1,
      capabilities: {},
    }));
    const view = {
      type: 'conversations',
      version: 1,
      seq: 0,
      entries,
      selected: 'a',
      subscribed: false,
    };
    deliver(view);
    await tick();
    const doc = window.document;
    const open = () =>
      [...doc.querySelectorAll<HTMLButtonElement>('details button')].find(
        (button) => button.textContent === 'Gitを開く',
      );
    expect(open()).toBeUndefined();
    deliver({ ...view, version: 2, subscribed: true });
    await tick();
    open()?.click();
    await tick();
    const request = posted.find((m) => m.type === 'gitChange');
    expect(request).toEqual({
      type: 'gitChange',
      conversationKey: 'a',
      seq: expect.any(Number),
      request: { action: 'read' },
    });
    expect(doc.querySelector('.git-panel')).not.toBeNull();
    const select = doc.querySelector<HTMLSelectElement>('[aria-label="接続する会話"]')!;
    select.value = 'b';
    select.dispatchEvent(new window.Event('change', { bubbles: true }));
    await tick();
    expect(doc.querySelector('.git-panel')).toBeNull();
    deliver({ type: 'reply', seq: request?.seq, ok: false, error: '古い確認' });
    await tick();
    expect(doc.body.textContent).not.toContain('古い確認');
  });

  it('担当CLIの交代は、直した要約を送り、途中は状態を取り直す（Issue #2428）', async () => {
    const { window, posted, deliver } = boot();
    await tick();
    const other = { ...runningSession, key: 's2', windowId: 'w2', isCurrentWindow: false };
    deliver({ type: 'snapshot', snapshot: { ...snapshot([]), sessions: [runningSession, other] } });
    await tick();
    const section = () => window.document.querySelector('[aria-label="担当CLIの交代"]');
    const click = async (label: string) => {
      const found = [...(section()?.querySelectorAll('button') ?? [])].find(
        (b) => b.textContent === label,
      );
      if (!found) throw new Error(`ボタンが無い: ${label}`);
      found.click();
      await tick();
    };
    const sent = () => posted.filter((m) => m.type === 'takeover');
    const view = (over: Record<string, unknown> = {}) => ({
      place: '/w/app',
      destinations: [{ provider: 'claude', label: 'Claude Code', where: 'WSL · 未確認' }],
      state: 'idle',
      ...over,
    });
    const reply = async (takeover: Record<string, unknown>) => {
      deliver({ type: 'reply', seq: sent().at(-1)?.seq, ok: true, takeover });
      await tick();
    };
    await click('担当CLIの交代を確認');
    expect(sent().at(-1)).toMatchObject({ threadId: 't1', request: { op: 'status' } });
    await reply({ kind: 'view', view: view() });
    await click('要約の下書きを作る');
    const summary = { goal: '目的', progress: '進捗', remaining: '残り', changes: '差分' };
    await reply({ kind: 'view', view: view(), draft: { id: 'd1', summary } });
    const goal = section()!.querySelector('textarea')!;
    goal.value = '直した目的';
    goal.dispatchEvent(new window.Event('input', { bubbles: true }));
    await tick();
    await click('この要約でClaude Codeへ交代する');
    expect(sent().at(-1)?.request).toEqual({
      op: 'transfer',
      draftId: 'd1',
      destination: 'claude',
      summary: { ...summary, goal: '直した目的' },
    });
    await reply({ kind: 'view', view: view({ state: 'running', step: '受領待ち' }) });
    expect(section()?.textContent).toContain('受領待ち');
    expect(section()?.querySelector('textarea')).toBeNull();
    const before = sent().length;
    await vi.advanceTimersByTimeAsync(2100);
    expect(sent()).toHaveLength(before + 1);
    await reply({ kind: 'view', view: view({ state: 'moved', outcome: '交代しました' }) });
    await vi.advanceTimersByTimeAsync(5000);
    expect(sent()).toHaveLength(before + 1);
    await click('担当をこの会話へ戻す');
    expect(sent().at(-1)?.request).toEqual({ op: 'release' });
  });

  it('会話とファイルの復元は、影響を確かめた内容だけを、1回ずつ実行できる（Issue #2429）', async () => {
    const { window, posted, deliver } = boot();
    await tick();
    deliver({ type: 'snapshot', snapshot: { ...snapshot([]), sessions: [runningSession] } });
    await tick();
    const section = () => window.document.querySelector('[aria-label="会話とファイルの復元"]');
    const button = (label: string) =>
      [...(section()?.querySelectorAll('button') ?? [])].find((b) => b.textContent === label);
    const click = async (label: string) => {
      const found = button(label);
      if (!found) throw new Error(`ボタンが無い: ${label}`);
      found.click();
      await tick();
    };
    const sent = () => posted.filter((m) => m.type === 'restore');
    const reply = async (body: Record<string, unknown>, seq = sent().at(-1)?.seq) => {
      deliver({ type: 'reply', seq, ok: true, ...body });
      await tick();
    };
    const APPLY = 'この内容で会話とファイルを戻す';
    const points = [{ messageId: 'm1', text: '直して', edits: 2 }];
    const preview = (over: Record<string, unknown> = {}) => ({
      previewId: 'p1',
      messageId: 'm1',
      text: '直して',
      files: [{ path: 'a.txt', action: 'delete', changedLater: true }],
      untracked: 3,
      blocked: [],
      ...over,
    });

    await click('会話とファイルを戻す');
    expect(sent().at(-1)).toMatchObject({ threadId: 't1', request: { op: 'list' } });
    await reply({ restore: { kind: 'list', points } });
    expect(section()?.textContent).toContain('直して（以後のファイル変更 2件）');
    expect(button(APPLY)).toBeUndefined();

    // 戻せない理由があるときは、実行のボタンを出さない
    await click('影響を確かめる');
    expect(sent().at(-1)?.request).toEqual({ op: 'preview', messageId: 'm1' });
    await reply({ restore: { kind: 'preview', preview: preview({ blocked: ['控えが無い'] }) } });
    expect(section()?.textContent).toContain('控えが無い');
    expect(button(APPLY)).toBeUndefined();

    await click('影響を確かめる');
    await reply({ restore: { kind: 'preview', preview: preview() } });
    expect(section()?.textContent).toContain('削除する: a.txt');
    expect(section()?.textContent).toContain('その変更も失われます');
    expect(section()?.textContent).toContain('実行が3件あります');
    await click(APPLY);
    expect(sent().at(-1)?.request).toEqual({ op: 'apply', previewId: 'p1' });
    // 実行中と失敗の後は、同じ内容をもう一度実行できない
    expect(button(APPLY)).toBeUndefined();
    await reply({ ok: false, error: '内容が変わりました' });
    expect(section()?.textContent).toContain('内容が変わりました');
    expect(button(APPLY)).toBeUndefined();

    await click('影響を確かめる');
    await reply({ restore: { kind: 'preview', preview: preview({ previewId: 'p2' }) } });
    await click(APPLY);
    await reply({ restore: { kind: 'done', message: '戻しました' } });
    expect(section()?.querySelector('[role="status"]')?.textContent).toBe('戻しました');
    expect(button('影響を確かめる')).toBeUndefined();
  });

  it('Git画面は差分を確認してから実行でき、同じIDの別接続へ移ると確認を引き継がない', async () => {
    const { window, posted, deliver } = boot();
    await tick();
    const other = { ...runningSession, key: 's2', provider: 'claude', cwdFull: '/w/other' };
    deliver({ type: 'snapshot', snapshot: { ...snapshot([]), sessions: [runningSession, other] } });
    await tick();
    const doc = window.document;
    const open = () =>
      [...doc.querySelectorAll<HTMLButtonElement>('button')]
        .find((b) => b.textContent === 'Gitを開く')
        ?.click();
    const last = () => posted.filter((m) => m.type === 'gitChange').at(-1);
    open();
    await tick();
    expect(last()).toMatchObject({
      provider: 'codex',
      threadId: 't1',
      request: { action: 'read' },
    });
    const git = {
      root: '/w/app',
      repository: '/w/app',
      branch: 'topic',
      head: 'abcdef',
      branches: ['topic'],
      staged: [],
      unstaged: [{ status: 'M', path: 'same', partial: true }],
      token: 'read',
    };
    deliver({ type: 'reply', seq: last()?.seq, ok: true, git });
    await tick();
    doc.querySelector<HTMLButtonElement>('.git-file')?.click();
    await tick();
    const selection = { op: 'stage', index: 0 };
    expect(last()?.request).toEqual({
      action: 'preview',
      token: 'read',
      root: '/w/app',
      selection,
    });
    deliver({
      type: 'reply',
      seq: last()?.seq,
      ok: true,
      git: { ...git, token: 'preview', preview: { selection, diff: '+<img>' } },
    });
    await tick();
    expect(doc.querySelector('.git-panel pre')?.textContent).toBe('+<img>');
    expect(doc.querySelector('.git-panel')?.textContent).toContain('部分ステージ済み');
    doc.querySelector<HTMLElement>('[data-row="s:s2"]')?.click();
    await tick();
    expect(doc.querySelector('.git-panel')).toBeNull();
    open();
    await tick();
    expect(last()).toMatchObject({
      provider: 'claude',
      threadId: 't1',
      request: { action: 'read' },
    });
  });

  it('ブラウザー版はレビュー待ちのファイルの差分をページ内に色分けして出し、他ウィンドウの会話はGitの理由を出す（Issue #2519）', async () => {
    const { window, posted, deliver } = boot(undefined, { browser: true });
    await tick();
    const review = {
      baseLabel: 'HEAD',
      files: [
        { path: 'src/a.ts', added: 1, deleted: 1, untracked: false },
        { path: 'src/b.ts', added: 1, deleted: 0, untracked: false },
      ],
      added: 2,
      deleted: 1,
      truncated: false,
    };
    const other = { ...runningSession, key: 's2', windowId: 'w2', isCurrentWindow: false };
    deliver({
      type: 'snapshot',
      snapshot: { ...snapshot([]), sessions: [{ ...runningSession, review }, other] },
    });
    await tick();
    const doc = window.document;
    doc.querySelector<HTMLElement>('[data-row="s:s1"]')?.click();
    await tick();
    const file = (name: string) =>
      [...doc.querySelectorAll<HTMLButtonElement>('.review-list .choice')].find((b) =>
        b.textContent?.includes(name),
      );
    file('src/a.ts')?.click();
    await tick();
    // diffエディタは開かず、差分を文字で求める
    expect(posted.some((m) => m.type === 'openDiff')).toBe(false);
    const asked = posted.filter((m) => m.type === 'reviewDiff').at(-1);
    expect(asked).toMatchObject({ path: 'src/a.ts', provider: 'codex', threadId: 't1' });
    expect(doc.querySelector('.review-diff')?.textContent).toContain('読み込み中');
    // 待つ間に別のファイルを選び、さらにAを選び直した後で、古い応答（最初のA・B）が遅れて届いても上書きしない
    file('src/b.ts')?.click();
    await tick();
    const askedB = posted.filter((m) => m.type === 'reviewDiff').at(-1);
    expect(doc.querySelector('.review-diff h4')?.textContent).toBe('src/b.ts');
    file('src/a.ts')?.click();
    await tick();
    deliver({
      type: 'reply',
      seq: posted.filter((m) => m.type === 'reviewDiff').at(-1)?.seq,
      ok: true,
      diff: 'diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n--- old\n+<b>new</b>\n',
    });
    await tick();
    deliver({ type: 'reply', seq: asked?.seq, ok: false, error: '古い応答' });
    deliver({ type: 'reply', seq: askedB?.seq, ok: true, diff: '+b\n' });
    await tick();
    expect(doc.querySelector('.review-diff h4')?.textContent).toBe('src/a.ts');
    expect(doc.querySelector('.review-diff')?.textContent).not.toContain('古い応答');
    const kinds = [...doc.querySelectorAll('.review-diff .diff-line')].map((line) => [
      line.className.replace('diff-line ', ''),
      line.textContent,
    ]);
    // 本文が「-- 」で始まる削除行も見出しと取り違えない。外部由来の文字はタグにしない
    expect(kinds).toEqual([
      ['diff-meta', 'diff --git a/src/a.ts b/src/a.ts'],
      ['diff-meta', '--- a/src/a.ts'],
      ['diff-meta', '+++ b/src/a.ts'],
      ['diff-hunk', '@@ -1 +1 @@'],
      ['diff-del', '--- old'],
      ['diff-add', '+<b>new</b>'],
    ]);
    expect(doc.querySelector('.review-diff b')).toBeNull();
    // 拒否は理由を出す
    file('src/b.ts')?.click();
    await tick();
    deliver({
      type: 'reply',
      seq: posted.filter((m) => m.type === 'reviewDiff').at(-1)?.seq,
      ok: false,
      error: 'バイナリのファイルは表示できません',
    });
    await tick();
    expect(doc.querySelector('.review-diff [role="alert"]')?.textContent).toBe(
      'バイナリのファイルは表示できません',
    );
    // 他ウィンドウの会話はGitを開かせず、理由を出す
    doc.querySelector<HTMLElement>('[data-row="s:s2"]')?.click();
    await tick();
    const buttons = [...doc.querySelectorAll<HTMLButtonElement>('button')];
    expect(buttons.some((b) => b.textContent === 'Gitを開く')).toBe(false);
    expect(doc.body.textContent).toContain('別のVS Codeウィンドウの会話です');
  });

  it('ブラウザー版は会話のHTML報告をsandbox付きのiframeで出し、VS Code版は出さない（Issue #2519）', async () => {
    const reportButton = (doc: Document) =>
      [...doc.querySelectorAll<HTMLButtonElement>('.report-view button')].at(0);
    // VS Code版は報告をVS Codeで開くので、この部品を出さない
    {
      const { window, deliver } = boot();
      await tick();
      deliver({ type: 'snapshot', snapshot: { ...snapshot([]), sessions: [runningSession] } });
      await tick();
      window.document.querySelector<HTMLElement>('[data-row="s:s1"]')?.click();
      await tick();
      expect(reportButton(window.document)).toBeUndefined();
    }
    const { window, deliver } = boot(undefined, { browser: true });
    const asked: unknown[] = [];
    const answers = [
      { ok: true, url: '/mc/report/' + 'a'.repeat(64) },
      { ok: false, error: 'この会話のHTML報告はありません' },
    ];
    (window as unknown as Record<string, unknown>)['__missionControlReportUrl'] = (
      target: unknown,
    ) => {
      asked.push(target);
      return Promise.resolve(answers.shift());
    };
    await tick();
    deliver({ type: 'snapshot', snapshot: { ...snapshot([]), sessions: [runningSession] } });
    await tick();
    const doc = window.document;
    doc.querySelector<HTMLElement>('[data-row="s:s1"]')?.click();
    await tick();
    reportButton(doc)?.click();
    await tick();
    expect(asked).toEqual([{ windowId: 'w1', provider: 'codex', threadId: 't1' }]);
    const frame = doc.querySelector<HTMLIFrameElement>('.report-view iframe');
    // allow-same-originは付けない（報告は画面の保存領域や認証に触れない）
    expect(frame?.getAttribute('sandbox')).toBe('allow-scripts');
    expect(frame?.getAttribute('src')).toBe('/mc/report/' + 'a'.repeat(64));
    expect(reportButton(doc)?.textContent).toBe('HTML報告を閉じる');
    // 閉じて開き直すとURLを取り直す。無ければ理由を出す
    reportButton(doc)?.click();
    await tick();
    expect(doc.querySelector('.report-view iframe')).toBeNull();
    reportButton(doc)?.click();
    await tick();
    expect(asked).toHaveLength(2);
    expect(doc.querySelector('.report-view .notice')?.textContent).toBe(
      'この会話のHTML報告はありません',
    );
  });

  it('ブラウザー版のIssue・PR/MRは、フォルダーを替えた後に届いた前の応答を捨て、同じ番号の本文を出た所ごとに開閉する（Issue #2519のレビュー）', async () => {
    const { window, posted, deliver, key } = boot(undefined, { browser: true });
    await tick();
    const folders = [
      { path: '/w/a', label: 'a' },
      { path: '/w/b', label: 'b' },
    ];
    deliver({
      type: 'snapshot',
      snapshot: { ...snapshot([]), runs: { runs: [], maxParallelLimit: 1, folders } },
    });
    await tick();
    key('t');
    await tick();
    const doc = window.document;
    [...doc.querySelectorAll<HTMLButtonElement>('button')]
      .find((b) => b.textContent === 'Issue・PR/MR')
      ?.click();
    await tick();
    const asked = (type: string, folder: string) =>
      posted.filter((m) => m.type === type && m.folder === folder).at(-1);
    const forgeA = asked('forgeListing', '/w/a');
    expect(forgeA).toBeDefined();
    // 応答の前にフォルダーをbへ替える
    const select = doc.querySelector<HTMLSelectElement>('[role="dialog"] select');
    if (select === null) throw new Error('フォルダーの選択が無い');
    select.value = '1';
    select.dispatchEvent(new window.Event('change', { bubbles: true }));
    await tick();
    const item = (n: number) => ({ number: n, title: `題${String(n)}`, state: 'open' });
    deliver({
      type: 'reply',
      seq: forgeA?.seq,
      ok: true,
      forge: { folder: '/w/a', host: 'github', issues: [item(99)], pulls: [] },
    });
    deliver({
      type: 'reply',
      seq: asked('forgeListing', '/w/b')?.seq,
      ok: true,
      forge: { folder: '/w/b', host: 'github', issues: [item(7)], pulls: [] },
    });
    const roadmapB = {
      folder: '/w/b',
      roadmaps: [
        {
          number: 7,
          title: 'ロードマップ',
          children: [{ number: 7, title: '子も同じ番号', checked: false }],
        },
      ],
      issues: [],
    };
    deliver({ type: 'reply', seq: asked('issueList', '/w/b')?.seq, ok: true, issues: roadmapB });
    await tick();
    const dialog = doc.querySelector('[role="dialog"]');
    expect(dialog?.textContent).toContain('#7');
    expect(dialog?.textContent).not.toContain('#99');
    // #7はロードマップ・着手順の子・Issue一覧の3か所に出る。ロードマップ側だけ開く
    const bodyButtons = () =>
      [...doc.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].filter(
        (b) => b.getAttribute('aria-expanded') !== null,
      );
    expect(bodyButtons()).toHaveLength(3);
    bodyButtons()[0]?.click();
    await tick();
    expect(bodyButtons().map((b) => b.getAttribute('aria-expanded'))).toEqual([
      'true',
      'false',
      'false',
    ]);
    deliver({
      type: 'reply',
      seq: posted.filter((m) => m.type === 'forgeIssueBody').at(-1)?.seq,
      ok: true,
      issueBody: '<b>本文</b>',
    });
    await tick();
    const bodies = [...doc.querySelectorAll('.forge-body')];
    expect(bodies).toHaveLength(1);
    // 外部由来の本文はテキストとして出す
    expect(bodies[0]?.textContent).toBe('<b>本文</b>');
    expect(bodies[0]?.querySelector('b')).toBeNull();
    // 再読み込みでは開いた本文を閉じない
    [...doc.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')]
      .find((b) => b.textContent === '再読み込み')
      ?.click();
    await tick();
    expect(posted.filter((m) => m.type === 'forgeListing' && m.folder === '/w/b')).toHaveLength(2);
    deliver({
      type: 'reply',
      seq: asked('forgeListing', '/w/b')?.seq,
      ok: true,
      forge: { folder: '/w/b', host: 'github', issues: [item(7)], pulls: [] },
    });
    deliver({ type: 'reply', seq: asked('issueList', '/w/b')?.seq, ok: true, issues: roadmapB });
    await tick();
    expect(doc.querySelectorAll('.forge-body')).toHaveLength(1);
    // 子の本文を取り寄せ中にフォルダーを替えると閉じ、後から届いた応答は出さない
    bodyButtons()[1]?.click();
    await tick();
    const childAsk = posted.filter((m) => m.type === 'forgeIssueBody').at(-1);
    select.value = '0';
    select.dispatchEvent(new window.Event('change', { bubbles: true }));
    await tick();
    deliver({ type: 'reply', seq: childAsk?.seq, ok: true, issueBody: '遅れた本文' });
    // 切替先にも同じ#7がある（前のフォルダーの本文がそこへ出ないこと）
    deliver({
      type: 'reply',
      seq: asked('forgeListing', '/w/a')?.seq,
      ok: true,
      forge: { folder: '/w/a', host: 'github', issues: [item(7)], pulls: [] },
    });
    deliver({
      type: 'reply',
      seq: asked('issueList', '/w/a')?.seq,
      ok: true,
      issues: { ...roadmapB, folder: '/w/a' },
    });
    await tick();
    expect(bodyButtons()).toHaveLength(3);
    expect(doc.querySelectorAll('.forge-body')).toHaveLength(0);
    expect(doc.querySelector('[role="dialog"]')?.textContent).not.toContain('遅れた本文');
  });

  it('ブラウザー版のHTML報告は、別の会話へ移って戻ると閉じ、使用済みのURLで枠を作り直さない（Issue #2519のレビュー）', async () => {
    const { window, deliver } = boot(undefined, { browser: true });
    const other = { ...runningSession, key: 's2', threadId: 't2', title: '別の会話' };
    const pending: Array<(answer: unknown) => void> = [];
    (window as unknown as Record<string, unknown>)['__missionControlReportUrl'] = () =>
      new Promise((resolve) => pending.push(resolve));
    await tick();
    deliver({
      type: 'snapshot',
      snapshot: { ...snapshot([]), sessions: [runningSession, other] },
    });
    await tick();
    const doc = window.document;
    const reportButton = () => doc.querySelector<HTMLButtonElement>('.report-view button');
    doc.querySelector<HTMLElement>('[data-row="s:s1"]')?.click();
    await tick();
    reportButton()?.click();
    await tick();
    // 閉じて開き直した後に前の要求の応答が届いても、後の要求の結果を上書きしない
    reportButton()?.click();
    await tick();
    reportButton()?.click();
    await tick();
    expect(pending).toHaveLength(2);
    pending[1]!({ ok: true, url: '/mc/report/' + 'b'.repeat(64) });
    await tick();
    pending[0]!({ ok: true, url: '/mc/report/' + 'a'.repeat(64) });
    await tick();
    expect(doc.querySelector('.report-view iframe')?.getAttribute('src')).toBe(
      '/mc/report/' + 'b'.repeat(64),
    );

    doc.querySelector<HTMLElement>('[data-row="s:s2"]')?.click();
    await tick();
    expect(doc.querySelector('.report-view iframe')).toBeNull();
    doc.querySelector<HTMLElement>('[data-row="s:s1"]')?.click();
    await tick();
    expect(doc.querySelector('.report-view iframe')).toBeNull();
    expect(reportButton()?.textContent).toBe('HTML報告を開く');
  });

  it('子のフレーム（HTML報告）から届いたメッセージはホストのものとして扱わない（Issue #2519のレビュー）', async () => {
    const { window, deliver } = boot(undefined, { browser: true });
    await tick();
    deliver({ type: 'snapshot', snapshot: { ...snapshot([]), sessions: [runningSession] } });
    await tick();
    const child = { parent: window };
    window.dispatchEvent(
      new window.MessageEvent('message', {
        data: { type: 'snapshot', snapshot: { ...snapshot([]), sessions: [] } },
        source: child as unknown as Window,
      }),
    );
    await tick();
    expect(window.document.querySelector('[data-row="s:s1"]')).not.toBeNull();
  });

  it('送信キューは一覧の外から↓で先頭へ入り、先頭が送られて繰り上がってもフォーカスが残る（Issue #2158のレビュー）', async () => {
    const { window, posted, deliver } = boot();
    await tick();
    deliver({ type: 'snapshot', snapshot: { ...snapshot([]), sessions: [runningSession] } });
    await tick();
    const doc = window.document;
    const keydown = (target: EventTarget, init: KeyboardEventInit): void => {
      target.dispatchEvent(
        new window.KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }),
      );
    };
    const answer = (queued: string[]): void => {
      const request = posted.filter((m) => m.action === 'queuedMessages').at(-1);
      deliver({
        type: 'controlResult',
        seq: request?.seq,
        ok: true,
        queued: queued.map((text) => ({
          id: `id-${text}`,
          text,
          truncated: false,
          attachments: 0,
        })),
      });
    };
    keydown(doc.body, { key: 'Q', shiftKey: true });
    await tick();
    answer(['一', '二', '三']);
    await tick();
    // 開いた直後は一覧のコンテナにフォーカスがある。↓は2件目ではなく先頭へ入る
    keydown(doc.querySelector('.composer-queue') as HTMLElement, { key: 'ArrowDown' });
    await tick();
    expect(doc.activeElement?.textContent).toContain('一');
    // 先頭が送られて繰り上がる（2秒ごとの読み直し）。フォーカスはbodyへ落ちない
    keydown(doc.activeElement as HTMLElement, { key: 'ArrowDown' });
    await vi.advanceTimersByTimeAsync(2_000);
    answer(['二', '三']);
    await tick();
    expect(doc.activeElement?.textContent).toContain('二');
    expect(doc.activeElement?.tagName).toBe('BUTTON');
  });

  it('指示欄の添付が上限を超えたら送らず、変わったファイルを外して残りを送り直す（Issue #2402）', async () => {
    const { window, posted, deliver } = boot();
    await tick();
    deliver({ type: 'snapshot', snapshot: { ...snapshot([]), sessions: [runningSession] } });
    await tick();
    const doc = window.document;
    const click = async (find: (b: HTMLButtonElement) => boolean): Promise<void> => {
      [...doc.querySelectorAll<HTMLButtonElement>('form.composer button')].find(find)?.click();
      await tick();
    };
    const answer = async (type: string, result: object): Promise<void> => {
      const seq = posted.filter((m) => m.type === type).at(-1)?.seq;
      deliver({ type: 'reply', seq, ok: true, ...result });
      await tick();
    };
    const dataUrl = `data:image/png;base64,${'A'.repeat(5_600_000)}`;
    const attachments = ['a', 'b', 'c'].map((name) => ({
      name,
      dataUrl,
      file: { path: `/w/${name}`, mtimeMs: 1, size: 1 },
    }));
    await click((b) => b.textContent?.trim() === '添付…');
    await answer('pickAttachments', { attachments });
    const input = doc.querySelector('textarea.composer-input') as HTMLTextAreaElement;
    input.value = '比べて';
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
    await tick();
    await click((b) => b.type === 'submit');
    const sends = () => posted.filter((m) => m.action === 'sendWithAttachments');
    expect(sends()).toHaveLength(0);
    const toggle = async (index: number): Promise<void> => {
      doc.querySelectorAll<HTMLInputElement>('.attachment-retry input')[index]?.click();
      await tick();
    };
    const retry = () => click((b) => b.closest('.attachment-retry') !== null);
    await toggle(0);
    await retry();
    await answer('checkAttachmentFiles', { changedFiles: ['/w/b'] });
    expect(sends()).toHaveLength(0);
    await toggle(1);
    await toggle(0);
    await retry();
    await answer('checkAttachmentFiles', { changedFiles: [] });
    expect(sends()).toMatchObject([
      { text: '比べて', attachments: [{ name: 'a' }, { name: 'c' }] },
    ]);
    deliver({ type: 'controlResult', seq: sends()[0]?.seq, ok: true });
    await tick();
    expect(input.value).toBe('');
    expect(doc.querySelectorAll('[data-attachment], .attachment-retry')).toHaveLength(0);
  });

  describe('会話を移ったときの指示欄の下書き（Issue #2799）', () => {
    const image = { name: 'a.png', dataUrl: 'data:image/png;base64,AAAA' };

    async function openTwo() {
      const booted = boot();
      const { window, posted, deliver } = booted;
      const doc = window.document;
      await tick();
      const other = { ...runningSession, key: 's2', threadId: 't-other' };
      deliver({
        type: 'snapshot',
        snapshot: { ...snapshot([]), sessions: [runningSession, other] },
      });
      await tick();
      const input = () => doc.querySelector('textarea.composer-input') as HTMLTextAreaElement;
      const select = async (key: string): Promise<void> => {
        doc.querySelector<HTMLElement>(`[data-row="s:${key}"]`)?.click();
        await tick();
      };
      const write = async (text: string): Promise<void> => {
        input().value = text;
        input().dispatchEvent(new window.Event('input', { bubbles: true }));
        await tick();
      };
      const submit = async (): Promise<void> => {
        (doc.querySelector('form.composer') as HTMLFormElement).requestSubmit();
        await tick();
      };
      const pick = async (): Promise<(result: object) => Promise<void>> => {
        [...doc.querySelectorAll<HTMLButtonElement>('form.composer button')]
          .find((b) => b.textContent?.trim() === '添付…')
          ?.click();
        await tick();
        const seq = posted.filter((m) => m.type === 'pickAttachments').at(-1)?.seq;
        return async (result) => {
          deliver({ type: 'reply', seq, ok: true, ...result });
          await tick();
        };
      };
      const sends = () =>
        posted.filter((m) => m.action === 'send' || m.action === 'sendWithAttachments');
      const reply = async (index: number, result: object): Promise<void> => {
        deliver({ type: 'controlResult', seq: sends()[index]?.seq, ...result });
        await tick();
      };
      const alert = () =>
        doc.querySelector('form.composer [role="alert"]')?.textContent ?? undefined;
      const paste = async (): Promise<void> => {
        const event = new window.Event('paste', { bubbles: true, cancelable: true });
        const file = new window.File(['x'], 'pasted.png', { type: 'image/png' });
        Object.defineProperty(event, 'clipboardData', {
          value: { items: [{ kind: 'file', type: 'image/png', getAsFile: () => file }] },
        });
        input().dispatchEvent(event);
      };
      const attached = () => doc.querySelectorAll('[data-attachment]').length;
      const press = (key: string): void => {
        (doc.activeElement ?? doc.body).dispatchEvent(
          new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }),
        );
      };
      const palette = async (query: string): Promise<void> => {
        input().blur();
        press(':');
        await tick();
        const search = doc.querySelector(
          '[aria-label="コマンドパレット"] input',
        ) as HTMLInputElement;
        search.value = query;
        search.dispatchEvent(new window.Event('input', { bubbles: true }));
        await tick();
        press('Enter');
        await tick();
      };
      await select('s1');
      return {
        doc,
        input,
        select,
        write,
        submit,
        pick,
        paste,
        sends,
        reply,
        attached,
        alert,
        palette,
      };
    }

    it('書きかけの文と添付が、それぞれ元の会話にだけ戻る', async () => {
      const t = await openTwo();
      await t.write('1つ目への指示');
      await (
        await t.pick()
      )({ attachments: [image] });
      await t.select('s2');
      expect(t.input().value).toBe('');
      expect(t.attached()).toBe(0);
      await t.write('2つ目への指示');
      await t.select('s1');
      expect(t.input().value).toBe('1つ目への指示');
      expect(t.attached()).toBe(1);
      await t.select('s2');
      expect(t.input().value).toBe('2つ目への指示');
      expect(t.attached()).toBe(0);
    });

    it('送った文と添付は、会話を移って戻っても出さない', async () => {
      const t = await openTwo();
      await t.write('送る文');
      await (
        await t.pick()
      )({ attachments: [image] });
      await t.submit();
      await t.reply(0, { ok: true });
      await t.select('s2');
      await t.select('s1');
      expect(t.input().value).toBe('');
      expect(t.attached()).toBe(0);
      expect(t.input().disabled).toBe(false);
    });

    it('送信に失敗した文と添付は、会話を移って戻っても残る', async () => {
      const t = await openTwo();
      await t.write('届かない文');
      await (
        await t.pick()
      )({ attachments: [image] });
      await t.submit();
      await t.reply(0, { ok: false, error: '会話が見つかりません' });
      await t.select('s2');
      await t.select('s1');
      expect(t.input().value).toBe('届かない文');
      expect(t.attached()).toBe(1);
    });

    it('送信の途中で移っても、成功の結果は送った会話の下書きだけを消す', async () => {
      const t = await openTwo();
      await t.write('送る文');
      await t.submit();
      await t.select('s2');
      await t.write('2つ目の書きかけ');
      await t.reply(0, { ok: true });
      expect(t.input().value).toBe('2つ目の書きかけ');
      await t.select('s1');
      expect(t.input().value).toBe('');
      await t.select('s2');
      expect(t.input().value).toBe('2つ目の書きかけ');
    });

    it('送信の途中で移って失敗したら理由を通知し、文は送った会話に残す', async () => {
      const t = await openTwo();
      await t.write('送る文');
      await t.submit();
      await t.select('s2');
      expect(t.doc.body.textContent).not.toContain('会話が見つかりません');
      await t.reply(0, { ok: false, error: '会話が見つかりません' });
      expect(t.doc.body.textContent).toContain('会話が見つかりません');
      expect(t.alert()).toBeUndefined();
      expect(t.input().value).toBe('');
      await t.select('s1');
      expect(t.input().value).toBe('送る文');
      expect(t.input().disabled).toBe(false);
      expect(t.alert()).toBe('会話が見つかりません');
    });

    it('送信の途中で移って戻っても二重に送らせず、結果が届いたら指示欄へ反映する', async () => {
      const t = await openTwo();
      await t.write('送る文');
      await t.submit();
      await t.select('s2');
      await t.select('s1');
      expect(t.input().value).toBe('送る文');
      expect(t.input().disabled).toBe(true);
      await t.submit();
      expect(t.sends()).toHaveLength(1);
      await t.reply(0, { ok: true });
      expect(t.input().value).toBe('');
      expect(t.input().disabled).toBe(false);
    });

    it('移った後に外された引用は、送った会話の下書きから外す', async () => {
      const t = await openTwo();
      await t.write('引用つきの文');
      await t.submit();
      await t.select('s2');
      await t.write('2つ目の書きかけ');
      await t.reply(0, { ok: false, error: '引用を外しました', citationDraft: '外した文' });
      expect(t.input().value).toBe('2つ目の書きかけ');
      await t.select('s1');
      expect(t.input().value).toBe('外した文');
    });

    it('容量超過の送り直しの途中で移っても、結果は送った会話の下書きへ反映する', async () => {
      const t = await openTwo();
      const big = `data:image/png;base64,${'A'.repeat(5_600_000)}`;
      await t.write('比べて');
      await (
        await t.pick()
      )({
        attachments: ['a', 'b', 'c'].map((name) => ({ name, dataUrl: big })),
      });
      await t.submit();
      expect(t.sends()).toHaveLength(0);
      t.doc.querySelector<HTMLInputElement>('.attachment-retry input')?.click();
      await tick();
      const retry = [...t.doc.querySelectorAll<HTMLButtonElement>('.attachment-retry button')];
      retry[0]?.click();
      await tick();
      expect(t.sends()).toHaveLength(1);
      await t.select('s2');
      await t.select('s1');
      expect(t.input().disabled).toBe(true);
      await t.select('s2');
      await t.reply(0, { ok: false, error: '会話が見つかりません' });
      expect(t.doc.body.textContent).toContain('会話が見つかりません');
      await t.select('s1');
      expect(t.input().value).toBe('比べて');
      expect(t.input().disabled).toBe(false);
      expect(t.attached()).toBe(3);
    });

    async function retryThenLeave() {
      const t = await openTwo();
      const big = `data:image/png;base64,${'A'.repeat(5_600_000)}`;
      await t.write('比べて');
      const answer = await t.pick();
      await answer({ attachments: ['a', 'b', 'c'].map((name) => ({ name, dataUrl: big })) });
      await t.submit();
      t.doc.querySelector<HTMLInputElement>('.attachment-retry input')?.click();
      await tick();
      t.doc.querySelector<HTMLButtonElement>('.attachment-retry button')?.click();
      await tick();
      expect(t.sends()).toHaveLength(1);
      await t.select('s2');
      return t;
    }

    it('送り直しの途中で移って成功したら、送った会話の文と添付を消す', async () => {
      const t = await retryThenLeave();
      await t.reply(0, { ok: true });
      await t.select('s1');
      expect(t.input().value).toBe('');
      expect(t.attached()).toBe(0);
      expect(t.input().disabled).toBe(false);
    });

    it('送り直しの途中で移って引用が外されたら、送った会話の下書きから外す', async () => {
      const t = await retryThenLeave();
      await t.reply(0, { ok: false, error: '引用を外しました', citationDraft: '外した文' });
      await t.select('s1');
      expect(t.input().value).toBe('外した文');
      expect(t.alert()).toBe('引用を外しました');
      expect(t.attached()).toBe(3);
    });

    it('送信中に届いた添付とパスは、送っていないので成功しても残す', async () => {
      const t = await openTwo();
      await t.write('送る文');
      const answer = await t.pick();
      await t.submit();
      await answer({ attachments: [image], paths: ['src/a.ts'] });
      await t.reply(0, { ok: true });
      expect(t.attached()).toBe(1);
      expect(t.input().value).toContain('src/a.ts');
      expect(t.input().value).not.toContain('送る文');
    });

    it('送信中にパスが届いて引用が外されたら、外した下書きの後ろへパスを足す', async () => {
      const t = await openTwo();
      await t.write('引用つきの文');
      const answer = await t.pick();
      await t.submit();
      await answer({ paths: ['src/a.ts'] });
      await t.reply(0, { ok: false, error: '引用を外しました', citationDraft: '外した文' });
      expect(t.input().value).toMatch(/^外した文 .*src\/a\.ts/u);
    });

    it('前と同じ理由の失敗でも、ファイルを選んでいる間に届いたら消さない', async () => {
      const t = await openTwo();
      await t.write('送る文');
      await t.submit();
      await t.reply(0, { ok: false, error: '会話が見つかりません' });
      const answer = await t.pick();
      expect(t.alert()).toBeUndefined();
      await t.submit();
      await t.reply(1, { ok: false, error: '会話が見つかりません' });
      await answer({ attachments: [image] });
      expect(t.alert()).toBe('会話が見つかりません');
    });

    it('会話を移って戻った後にパスが届いても、カーソルを動かさない', async () => {
      const t = await openTwo();
      await t.write('前半と後半');
      const answer = await t.pick();
      await t.select('s2');
      await t.select('s1');
      t.input().focus();
      t.input().setSelectionRange(2, 2);
      await answer({ paths: ['src/a.ts'] });
      expect(t.input().value).toMatch(/^前半と後半.*src\/a\.ts/u);
      expect(t.input().selectionStart).toBe(2);
    });

    it('送信中は、パレットから@を入れず、理由を出す', async () => {
      const t = await openTwo();
      await t.write('送る文');
      await t.submit();
      await t.palette('ファイルを補完');
      expect(t.input().value).toBe('送る文');
      expect(t.alert()).toBe('送信中です。送信が終わってから入れてください');
    });

    it('スラッシュコマンドの注意は、会話を移って戻ると出さない', async () => {
      const t = await openTwo();
      await t.write('書きかけ');
      await t.palette('スラッシュコマンド');
      expect(t.alert()).toBe('スラッシュコマンドは指示欄が空のときだけ使えます');
      await t.select('s2');
      await t.select('s1');
      expect(t.input().value).toBe('書きかけ');
      expect(t.alert()).toBeUndefined();
    });

    it('ファイルを選んでいる間に届いた送信の失敗の理由を、選び終えても消さない', async () => {
      const t = await openTwo();
      await t.write('送る文');
      const answer = await t.pick();
      await t.submit();
      await t.reply(0, { ok: false, error: '会話が見つかりません' });
      await answer({ attachments: [image] });
      expect(t.alert()).toBe('会話が見つかりません');
    });

    it.each([
      ['一部だけ添付できたときの注記', { attachments: [image], message: '1件は大きすぎます' }],
      ['添付の失敗', { ok: false, error: '1件は大きすぎます' }],
    ])('移った後に届いた%sを、会話の名前を付けて知らせる', async (_name, result) => {
      const t = await openTwo();
      const answer = await t.pick();
      await t.select('s2');
      await answer(result);
      expect(t.doc.body.textContent).toContain(
        `「${runningSession.title}」への指示: 1件は大きすぎます`,
      );
      expect(t.alert()).toBeUndefined();
      await t.select('s1');
      expect(t.alert()).toBe('1件は大きすぎます');
    });

    it('貼り付けた画像の読み取り中に移っても、貼り付けた会話へ添付する', async () => {
      const t = await openTwo();
      await t.paste();
      await t.select('s2');
      await tick();
      expect(t.attached()).toBe(0);
      await t.select('s1');
      expect(t.attached()).toBe(1);
    });

    it('ファイル選択の応答が遅れても選んだ会話へ入れ、戻って書き足した文を消さない', async () => {
      const t = await openTwo();
      await t.write('前');
      const answer = await t.pick();
      await t.select('s2');
      await t.select('s1');
      await t.write('前と書き足し');
      await t.select('s2');
      await answer({ attachments: [image], paths: ['src/a.ts'] });
      expect(t.input().value).toBe('');
      expect(t.attached()).toBe(0);
      await t.select('s1');
      expect(t.input().value).toContain('前と書き足し');
      expect(t.input().value).toContain('src/a.ts');
      expect(t.attached()).toBe(1);
    });
  });

  it('送信したあとに遅れて届いた@の候補で、空になった指示欄へ候補を出さない（Issue #2158のレビュー）', async () => {
    const { window, posted, deliver } = boot();
    await tick();
    deliver({ type: 'snapshot', snapshot: { ...snapshot([]), sessions: [runningSession] } });
    await tick();
    const doc = window.document;
    const input = doc.querySelector('textarea.composer-input') as HTMLTextAreaElement;
    input.focus();
    input.value = '見て @sr';
    input.setSelectionRange(input.value.length, input.value.length);
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
    await tick();
    // 候補の取り寄せ（150ms待ち）が走る前に送る
    input.dispatchEvent(
      new window.KeyboardEvent('keydown', {
        key: 'Enter',
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    await tick();
    const send = posted.find((m) => m.action === 'send');
    deliver({ type: 'controlResult', seq: send?.seq, ok: true });
    await tick();
    // 保留していた取り寄せが走っても応答しても、送った後の指示欄に候補を出さない
    await vi.advanceTimersByTimeAsync(300);
    const files = posted.filter((m) => m.action === 'fileCandidates').at(-1);
    if (files !== undefined) {
      deliver({ type: 'controlResult', seq: files.seq, ok: true, files: ['src/a.ts'] });
    }
    await tick();
    expect(input.value).toBe('');
    expect(doc.querySelector('.composer-candidates')).toBeNull();
  });

  it('composerは送信中に二重送信させず、失敗したら入力を残して理由を出す（Issue #2137）', async () => {
    const { window, posted, deliver } = boot();
    await tick();
    deliver({ type: 'snapshot', snapshot: { ...snapshot([]), sessions: [runningSession] } });
    await tick();
    const input = window.document.querySelector('textarea.composer-input') as HTMLTextAreaElement;
    input.value = '続けて';
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
    await tick();
    const form = window.document.querySelector('form.composer') as HTMLFormElement;
    form.requestSubmit();
    await tick();
    const button = form.querySelector('button[type="submit"]') as HTMLButtonElement;
    expect(button.textContent).toBe('送信中…');
    expect(button.disabled).toBe(true);
    form.requestSubmit();
    await tick();
    const sends = posted.filter((m) => m.action === 'send');
    expect(sends).toHaveLength(1);
    deliver({
      type: 'controlResult',
      seq: sends[0]?.seq,
      ok: false,
      error: '会話が見つかりません',
    });
    await tick();
    expect(form.querySelector('[role="alert"]')?.textContent).toBe('会話が見つかりません');
    expect(
      (window.document.querySelector('textarea.composer-input') as HTMLTextAreaElement).value,
    ).toBe('続けて');
    expect(button.textContent).toBe('送信');
  });

  it('同じrepoでセッションが開いていれば、新規起動のworktreeを既定ONにして警告を出す（Issue #2137）', async () => {
    const { window, posted, deliver, key } = boot();
    await tick();
    deliver({ type: 'snapshot', snapshot: { ...snapshot([]), sessions: [runningSession] } });
    await tick();
    key('n');
    await tick();
    const options = posted.find((m) => m.type === 'launchOptions');
    expect(options).toBeDefined();
    deliver({
      type: 'reply',
      seq: options?.seq,
      ok: true,
      repos: [
        { path: '/w/app', key: '/w/app', label: 'app', source: 'session' },
        { path: '/w/other', key: '/w/other', label: 'other', source: 'history' },
      ],
    });
    await tick();
    const dialog = window.document.querySelector('[role="dialog"]') as HTMLElement;
    const check = dialog.querySelector('input[type="checkbox"]') as HTMLInputElement;
    expect(check.checked).toBe(true);
    expect(dialog.querySelector('.warn')?.textContent).toContain('既に1');
    // 別のrepoへ替えると既定はOFFに戻り、警告も消える
    const select = dialog.querySelector('select') as HTMLSelectElement;
    select.value = '/w/other';
    select.dispatchEvent(new window.Event('change', { bubbles: true }));
    await tick();
    expect((dialog.querySelector('input[type="checkbox"]') as HTMLInputElement).checked).toBe(
      false,
    );
    expect(dialog.querySelector('.warn')).toBeNull();
    select.value = '/w/app';
    select.dispatchEvent(new window.Event('change', { bubbles: true }));
    await tick();
    (dialog.querySelector('form') as HTMLFormElement).requestSubmit();
    await tick();
    expect(posted.find((m) => m.type === 'launch')).toMatchObject({
      cwd: '/w/app',
      provider: 'codex',
      worktree: true,
    });
  });

  it('開いているフォルダを専用の見出しで先頭に出し、初めから選んで起動する（Issue #2750）', async () => {
    const { window, posted, deliver, key } = boot();
    await tick();
    deliver({ type: 'snapshot', snapshot: { ...snapshot([]), sessions: [] } });
    await tick();
    key('n');
    await tick();
    deliver({
      type: 'reply',
      seq: posted.find((m) => m.type === 'launchOptions')?.seq,
      ok: true,
      repos: [
        { path: '/w/open', key: '/w/open', label: 'open', source: 'workspace' },
        { path: '/w/recent', key: '/w/recent', label: 'recent', source: 'recent' },
      ],
    });
    await tick();
    const dialog = window.document.querySelector('[role="dialog"]') as HTMLElement;
    const select = dialog.querySelector('select') as HTMLSelectElement;
    expect([...select.querySelectorAll('optgroup')].map((group) => group.label)).toEqual([
      '開いているフォルダ',
      '最近使った',
    ]);
    expect(select.value).toBe('/w/open');
    (dialog.querySelector('form') as HTMLFormElement).requestSubmit();
    await tick();
    expect(posted.find((m) => m.type === 'launch')).toMatchObject({ cwd: '/w/open' });
  });

  it('新規起動した会話が一覧に現れたら、その会話を選ぶ（Issue #2518）', async () => {
    const { window, posted, deliver, key } = boot();
    await tick();
    deliver({ type: 'snapshot', snapshot: { ...snapshot([]), sessions: [runningSession] } });
    await tick();
    key('n');
    await tick();
    deliver({
      type: 'reply',
      seq: posted.find((m) => m.type === 'launchOptions')?.seq,
      ok: true,
      repos: [{ path: '/w/app', key: '/w/app', label: 'app', source: 'history' }],
    });
    await tick();
    (window.document.querySelector('[role="dialog"] form') as HTMLFormElement).requestSubmit();
    await tick();
    expect(posted.find((m) => m.type === 'launch')).toMatchObject({ cwd: '/w/app' });
    deliver({
      type: 'reply',
      seq: posted.find((m) => m.type === 'launch')?.seq,
      ok: true,
      cwd: '/w/app',
      threadId: 't2',
    });
    await tick();
    const launched = {
      ...runningSession,
      key: 's2',
      threadId: 't2',
      repoKey: '/w/app',
      title: '起動した会話',
      cwdLabel: 'app',
      cwdFull: '/w/app',
    };
    deliver({
      type: 'snapshot',
      snapshot: { ...snapshot([]), sessions: [runningSession, launched] },
    });
    await tick();
    expect(
      window.document.querySelector('[role="option"][aria-selected="true"]')?.textContent,
    ).toContain('起動した会話');
  });

  it.each([
    { name: '返信に会話のIDが無い', reply: { ok: true, cwd: '/w/app' } },
    { name: '起動に失敗した', reply: { ok: false, error: '起動できません' } },
  ])('$nameときは、一覧に現れた会話を選び直さない（Issue #2518）', async ({ reply }) => {
    const { window, posted, deliver, key } = boot();
    await tick();
    deliver({ type: 'snapshot', snapshot: { ...snapshot([]), sessions: [runningSession] } });
    await tick();
    key('n');
    await tick();
    deliver({
      type: 'reply',
      seq: posted.find((m) => m.type === 'launchOptions')?.seq,
      ok: true,
      repos: [{ path: '/w/app', key: '/w/app', label: 'app', source: 'history' }],
    });
    await tick();
    (window.document.querySelector('[role="dialog"] form') as HTMLFormElement).requestSubmit();
    await tick();
    deliver({ type: 'reply', seq: posted.find((m) => m.type === 'launch')?.seq, ...reply });
    await tick();
    const launched = {
      ...runningSession,
      key: 's2',
      threadId: 't2',
      repoKey: '/w/app',
      title: '起動した会話',
      cwdLabel: 'app',
      cwdFull: '/w/app',
    };
    deliver({
      type: 'snapshot',
      snapshot: { ...snapshot([]), sessions: [runningSession, launched] },
    });
    await tick();
    expect(
      window.document.querySelector('[role="option"][aria-selected="true"]')?.textContent ?? '',
    ).not.toContain('起動した会話');
  });

  describe('キーボードだけで操作する（Issue #2152）', () => {
    const press = (window: DOMWindow, k: string, init: Partial<KeyboardEventInit> = {}): void => {
      const target = window.document.activeElement ?? window.document.body;
      target.dispatchEvent(new window.KeyboardEvent('keydown', { key: k, bubbles: true, ...init }));
    };
    const focusedPane = (window: DOMWindow): string | undefined =>
      window.document.querySelector<HTMLElement>('.pane-focused')?.dataset['pane'];

    it('Tab / Shift+Tabでペインを移り、フォーカスのあるペインに枠が付く。repo一覧はj / kで選ぶ', async () => {
      const { window, deliver } = boot();
      await tick();
      deliver({ type: 'snapshot', snapshot: { ...snapshot([]), sessions: [runningSession] } });
      await tick();
      expect(focusedPane(window)).toBe('list');
      press(window, 'Tab');
      await tick();
      expect(focusedPane(window)).toBe('detail');
      expect(window.document.activeElement?.getAttribute('data-pane')).toBe('detail');
      press(window, 'Tab', { shiftKey: true });
      await tick();
      press(window, 'ArrowLeft');
      await tick();
      expect(focusedPane(window)).toBe('rail');
      press(window, 'j');
      await tick();
      expect(window.document.querySelector('.rail-item.active')?.textContent).toContain('app');
      press(window, 'k');
      await tick();
      expect(window.document.querySelector('.rail-item.active')?.textContent).toContain('すべて');
    });

    it(':のパレットで操作を名前で絞り込み、Enterで実行する', async () => {
      const { window, deliver } = boot();
      await tick();
      deliver({ type: 'snapshot', snapshot: { ...snapshot([]), sessions: [runningSession] } });
      await tick();
      press(window, ':');
      await tick();
      const input = window.document.querySelector(
        '[aria-label="コマンドパレット"] input',
      ) as HTMLInputElement;
      expect(window.document.activeElement).toBe(input);
      // 選んでいるセッションに効く操作（閉じるなど）が上に出る
      const first = window.document.querySelector('.palette-item')?.textContent ?? '';
      expect(first).not.toContain('検索');
      input.value = '履歴';
      input.dispatchEvent(new window.Event('input', { bubbles: true }));
      await tick();
      press(window, 'Enter');
      await tick();
      expect(window.document.querySelector('[aria-label="コマンドパレット"]')).toBeNull();
      expect(window.document.querySelector('[role="dialog"][aria-label="履歴"]')).not.toBeNull();
    });

    it('パレットから許可リストの拡張コマンドをキーだけで実行し、送るのはidと宛先だけ（Issue #2161）', async () => {
      const { window, posted, deliver } = boot();
      await tick();
      deliver({ type: 'snapshot', snapshot: { ...snapshot([]), sessions: [runningSession] } });
      await tick();
      const runFromPalette = async (query: string): Promise<Record<string, unknown>> => {
        press(window, ':');
        await tick();
        const input = window.document.querySelector(
          '[aria-label="コマンドパレット"] input',
        ) as HTMLInputElement;
        input.value = query;
        input.dispatchEvent(new window.Event('input', { bubbles: true }));
        await tick();
        press(window, 'Enter');
        await vi.waitFor(() => expect(posted.at(-1)?.type).toBe('runCommand'));
        return posted.pop() as Record<string, unknown>;
      };
      // 引数を取らないコマンドはidだけを送る
      const usage = await runFromPalette('使用量を表示');
      expect(Object.keys(usage).sort()).toEqual(['command', 'seq', 'type']);
      expect(usage.command).toBe('codex.showUsage');
      // providerを渡すコマンドは選択中のセッションの宛先だけを添える
      const forge = await runFromPalette('Forge Hub');
      expect(forge).toEqual({
        type: 'runCommand',
        seq: forge.seq,
        command: 'agent.forgeHub',
        windowId: runningSession.windowId,
        provider: runningSession.provider,
        threadId: runningSession.threadId,
      });
    });

    const itemRow = (window: DOMWindow, key: string): HTMLElement | undefined =>
      [...window.document.querySelectorAll<HTMLElement>('.session-row[data-row]')].find((e) =>
        e.dataset['row']?.endsWith(key),
      );

    it('詳細の並びを変えても、ボタンの英字は並べ替える前と同じ（Issue #2825）', async () => {
      const { window, deliver } = boot();
      await tick();
      deliver({
        type: 'snapshot',
        snapshot: {
          ...snapshot([item({ windowId: 'w1', isCurrentWindow: true, title: '承認の項目' })]),
          sessions: [{ ...runningSession, pendingCount: 1 }],
        },
      });
      await tick();
      itemRow(window, 's1')?.click();
      await tick();
      const detail = window.document.querySelector('[data-pane="detail"]') as HTMLElement;
      const labels = Object.fromEntries(
        [...detail.querySelectorAll<HTMLElement>('[data-akey]')].map((e) => [
          e.dataset['akey'],
          (e.getAttribute('aria-label') ?? e.textContent ?? '').trim(),
        ]),
      );
      // 並べ替える前の版で割り当てられていた値
      expect(labels).toEqual({
        s: 'チャットタブで開く',
        f: '中断',
        g: 'idをコピー',
        w: 'ツール承認: 承認の項目',
        b: 'Gitを開く',
        q: '担当CLIの交代を確認',
        u: '会話とファイルを戻す',
        o: '再読込',
        z: '会話へ送る指示',
        p: '次の1件: 待機',
      });
      // DOMの順は、題名の横の「チャットタブで開く」→ 要対応 → 会話 → 指示欄 → ほかの操作
      const order = ['s', 'w', 'o', 'z', 'f', 'b'].map((k) =>
        detail.querySelector(`[data-akey="${k}"]`),
      );
      for (let i = 1; i < order.length; i += 1) {
        const [before, after] = [order[i - 1], order[i]];
        expect(
          (before?.compareDocumentPosition(after as Node) ?? 0) &
            window.Node.DOCUMENT_POSITION_FOLLOWING,
        ).not.toBe(0);
      }
    });

    it('Shift+Enterとダブルクリックで選んだ会話のチャットタブを開く。Enterは詳細へ移る（Issue #2825）', async () => {
      const { window, posted, deliver } = boot();
      await tick();
      deliver({
        type: 'snapshot',
        snapshot: {
          ...snapshot([]),
          sessions: [
            {
              ...runningSession,
              gitCounts: {
                checkedAt: 0,
                changedCount: 1,
                changedPaths: ['a.ts'],
                upstreamState: 'available',
                ahead: 0,
              },
            },
          ],
        },
      });
      await tick();
      const opened = (): number => posted.filter((m) => m.action === 'open').length;
      press(window, 'Enter', { shiftKey: true });
      await tick();
      expect(opened()).toBe(1);
      expect(posted.find((m) => m.action === 'open')).toMatchObject({
        windowId: 'w1',
        provider: 'codex',
        threadId: 't1',
      });
      const row = itemRow(window, 's1');
      const dbl = (target: Element | null | undefined): void => {
        target?.dispatchEvent(new window.MouseEvent('dblclick', { bubbles: true }));
      };
      expect(row?.querySelector('.row-git button')).not.toBeNull();
      dbl(row?.querySelector('.row-git button'));
      expect(opened()).toBe(1);
      // Gitの一覧の文字を選ぶためのダブルクリックでも開かない
      dbl(row?.querySelector('.row-git'));
      expect(opened()).toBe(1);
      dbl(row?.querySelector('.row-title'));
      expect(opened()).toBe(2);
      // Enterは詳細の「チャットタブで開く」へ移る。ボタンの上のShift+Enterは標準の操作に任せる
      press(window, 'Enter');
      await tick();
      expect(window.document.activeElement?.textContent).toBe('チャットタブで開く');
      press(window, 'Enter', { shiftKey: true });
      await tick();
      expect(opened()).toBe(2);
    });

    it('要対応の行ではShift+Enterでチャットタブを開かない（Issue #2825）', async () => {
      const { window, posted, deliver } = boot();
      await tick();
      deliver({
        type: 'snapshot',
        snapshot: {
          ...snapshot([item({ windowId: 'w1', isCurrentWindow: true })]),
          sessions: [{ ...runningSession, pendingCount: 1 }],
        },
      });
      await tick();
      expect(window.document.querySelector('.selected')?.classList.contains('session-row')).toBe(
        false,
      );
      press(window, 'Enter', { shiftKey: true });
      await tick();
      expect(posted.filter((m) => m.action === 'open')).toEqual([]);
      expect(window.document.body.textContent).toContain(
        'チャットタブを開くセッションを選んでください',
      );
    });

    it('会話の欄の高さを測って決め、高さだけが変わっても下端を保つ（Issue #2825）', async () => {
      const callbacks = new Set<() => void>();
      const { window, posted, deliver } = boot(undefined, {
        ResizeObserver: class {
          constructor(private readonly callback: () => void) {}
          observe(): void {
            callbacks.add(this.callback);
          }
          disconnect(): void {
            callbacks.delete(this.callback);
          }
        },
      });
      const resize = (): void => callbacks.forEach((callback) => callback());
      await tick();
      deliver({ type: 'snapshot', snapshot: { ...snapshot([]), sessions: [runningSession] } });
      await tick();
      const turns = posted.filter((m) => m.action === 'recentTurns').at(-1);
      deliver({
        type: 'controlResult',
        seq: turns?.seq,
        ok: true,
        turns: [{ role: 'agent', text: '最後の応答', truncated: false }],
        turnStart: 0,
        turnTotal: 1,
      });
      await tick();
      const main = window.document.querySelector('.detail-main') as HTMLElement;
      const pane = window.document.querySelector('[data-pane="detail"]') as HTMLElement;
      const log = main.querySelector('.conversation-log') as HTMLElement;
      const height = (element: HTMLElement, value: number): void => {
        element.getBoundingClientRect = () => ({ top: 0, height: value }) as DOMRect;
      };
      pane.style.overflowY = 'auto';
      Object.defineProperty(pane, 'clientHeight', { value: 800 });
      height(main, 700);
      height(log, 300);
      Object.defineProperty(log, 'scrollHeight', { value: 900 });
      log.scrollTop = 0;
      resize();
      // 800 - (700 - 300) - 余白10
      expect(main.style.getPropertyValue('--mc-log-max')).toBe('390px');
      expect(log.scrollTop).toBe(900);
      // 上を読んでいる間は動かさない
      log.scrollTop = 100;
      log.dispatchEvent(new window.Event('scroll'));
      resize();
      expect(log.scrollTop).toBe(100);
      // ブラウザー版の縦積みの画面では、CSSの既定に任せる
      pane.style.overflowY = 'visible';
      resize();
      expect(main.style.getPropertyValue('--mc-log-max')).toBe('');
    });

    it('>と<で返事待ちの会話だけを回り、無ければ選択を変えずに知らせる（Issue #2825）', async () => {
      const { window, deliver } = boot();
      await tick();
      const session = (id: string, over: Partial<McSession>): McSession => ({
        ...runningSession,
        key: id,
        threadId: id,
        ...over,
      });
      const sessions = [
        session('run', {}),
        session('wait1', { activity: 'idle' }),
        session('kept', { activity: 'idle', handoffKept: true }),
        session('wait2', { activity: 'idle' }),
      ];
      deliver({ type: 'snapshot', snapshot: { ...snapshot([]), sessions } });
      await tick();
      const selected = (): string | undefined =>
        window.document.querySelector<HTMLElement>('.session-row.selected')?.dataset['row'];
      const visit = async (k: string): Promise<string | undefined> => {
        press(window, k, { shiftKey: true });
        await tick();
        return selected();
      };
      expect(selected()).toMatch(/run$/u);
      expect(await visit('>')).toMatch(/wait1$/u);
      expect(await visit('>')).toMatch(/wait2$/u);
      expect(await visit('>')).toMatch(/wait1$/u);
      expect(await visit('<')).toMatch(/wait2$/u);
      deliver({ type: 'snapshot', snapshot: { ...snapshot([]), sessions: [sessions[0]] } });
      await tick();
      itemRow(window, 'run')?.click();
      await tick();
      expect(await visit('>')).toMatch(/run$/u);
      expect(window.document.body.textContent).toContain('返事待ちの会話はありません');
    });

    it('一覧の題名は先頭のCLI名を省き、カード表示では省かない（Issue #2825）', async () => {
      const { window, deliver } = boot();
      await tick();
      deliver({
        type: 'snapshot',
        snapshot: {
          ...snapshot([]),
          sessions: [{ ...runningSession, title: 'Codex: 在庫を直す' }],
        },
      });
      await tick();
      const title = (): HTMLElement | null | undefined =>
        itemRow(window, 's1')?.querySelector<HTMLElement>('.row-title');
      expect(title()?.textContent).toBe('在庫を直す');
      expect(title()?.title).toBe('Codex: 在庫を直す');
      press(window, 'x');
      await tick();
      expect(title()?.textContent).toBe('✓在庫を直す');
      expect(itemRow(window, 's1')?.querySelector('svg')).not.toBeNull();
      press(window, 'v');
      await tick();
      expect(title()?.textContent).toBe('Codex: 在庫を直す');
    });

    it('「このウィンドウのみ」とCLIで絞っていても、上部の要対応と会話を開ける（Issue #2825）', async () => {
      const { window, deliver } = boot();
      await tick();
      const other = { ...runningSession, key: 'other-key', threadId: 'other', windowId: 'w2' };
      deliver({
        type: 'snapshot',
        snapshot: {
          ...snapshot([item({ title: '別ウィンドウの承認' })]),
          sessions: [
            { ...runningSession, provider: 'claude' },
            { ...other, isCurrentWindow: false },
          ],
        },
      });
      await tick();
      const rail = window.document.querySelector('[data-pane="rail"]') as HTMLElement;
      const only = rail.querySelector<HTMLInputElement>('input[type="checkbox"]');
      only?.click();
      [...rail.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Claude')?.click();
      await tick();
      expect(itemRow(window, 'other-key')).toBeUndefined();
      window.document.querySelector<HTMLElement>('.mc-summary-section.alert')?.click();
      await tick();
      [...window.document.querySelectorAll<HTMLElement>('.mc-summary button')]
        .find((b) => b.textContent?.includes('別ウィンドウの承認'))
        ?.click();
      await tick();
      expect(window.document.querySelector('[data-pane="detail"]')?.textContent).toContain(
        '別ウィンドウの承認',
      );
      expect(itemRow(window, 'other-key')).toBeDefined();
    });

    it('詳細ペインのボタンにアクセスキーを振り、その英字で押せる。全体のキーの英字は振らない', async () => {
      const { window, posted, deliver } = boot();
      await tick();
      deliver({ type: 'snapshot', snapshot: { ...snapshot([]), sessions: [runningSession] } });
      await tick();
      const detail = window.document.querySelector('[data-pane="detail"]') as HTMLElement;
      const keyed = [...detail.querySelectorAll<HTMLElement>('[data-akey]')];
      expect(keyed.length).toBeGreaterThan(0);
      for (const element of keyed) {
        expect('jkadrnxceht').not.toContain(element.dataset['akey']);
      }
      // 全体のキーと同じ意味のボタンには振らず、そのキーを表示する
      const close = [...detail.querySelectorAll<HTMLElement>('button')].find(
        (b) => b.getAttribute('data-key-label') === 'c',
      );
      expect(close?.hasAttribute('data-akey')).toBe(false);
      const button = keyed.find((element) => element instanceof window.HTMLButtonElement);
      expect(button).toBeDefined();
      let clicked = false;
      button?.addEventListener('click', () => {
        clicked = true;
      });
      press(window, button?.dataset['akey'] ?? '');
      await tick();
      expect(clicked).toBe(true);
      // .でキーの表示を切り替える
      expect(window.document.querySelector('.mc')?.classList.contains('akeys')).toBe(true);
      press(window, '.');
      await tick();
      expect(window.document.querySelector('.mc')?.classList.contains('akeys')).toBe(false);
      expect(posted.length).toBeGreaterThan(0);
    });

    it('?のヘルプはキーの表の全行を出す', async () => {
      const { window, deliver } = boot();
      await tick();
      deliver({ type: 'snapshot', snapshot: snapshot([]) });
      await tick();
      press(window, '?');
      await tick();
      const rows = window.document.querySelectorAll('[aria-label="キー操作"] tr');
      // キーの表と、指示欄の中のキー（Issue #2158）の表
      expect(rows.length).toBe(KEY_HELP.length + COMPOSER_KEY_HELP.length);
    });

    it('新規起動のダイアログはTabが外へ抜けず、Ctrl+Enterで起動する', async () => {
      const { window, posted, deliver } = boot();
      await tick();
      deliver({ type: 'snapshot', snapshot: snapshot([]) });
      await tick();
      press(window, 'n');
      await tick();
      const options = posted.find((m) => m.type === 'launchOptions');
      deliver({
        type: 'reply',
        seq: options?.seq,
        ok: true,
        repos: [{ path: '/w/app', key: '/w/app', label: 'app', source: 'session' }],
      });
      await tick();
      const dialog = window.document.querySelector('[role="dialog"]') as HTMLElement;
      const focusables = [
        ...dialog.querySelectorAll<HTMLElement>('button, select, textarea, input'),
      ];
      const last = focusables.filter((e) => !(e as HTMLButtonElement).disabled).at(-1);
      last?.focus();
      press(window, 'Tab');
      expect(dialog.contains(window.document.activeElement)).toBe(true);
      const textarea = dialog.querySelector('textarea') as HTMLTextAreaElement;
      textarea.focus();
      press(window, 'Enter', { ctrlKey: true });
      await tick();
      expect(posted.find((m) => m.type === 'launch')).toMatchObject({ cwd: '/w/app' });
    });

    it.each(['claude', 'codex'])(
      '%s: ローカルの推論先を選ぶと、モデルを選ぶまで起動できず、repoを変えても外部へ戻らない（Issue #2422）',
      async (provider) => {
        const { window, posted, deliver } = boot();
        await tick();
        deliver({ type: 'snapshot', snapshot: snapshot([]) });
        await tick();
        press(window, 'n');
        await tick();
        const list = {
          models: [{ slug: 'opus', label: 'opus', efforts: ['high'] }],
          efforts: ['high'],
          approvals: [],
          current: { model: '', effort: '', approval: '' },
        };
        const repo = (name: string) => ({
          path: `/w/${name}`,
          key: `/w/${name}`,
          label: name,
          source: 'session',
        });
        deliver({
          type: 'reply',
          seq: posted.find((m) => m.type === 'launchOptions')?.seq,
          ok: true,
          repos: [repo('app'), repo('other')],
          choices: {
            providers: { codex: list, claude: list },
            presets: [],
            localEndpoints: [
              {
                id: 'gpu',
                label: 'GPUサーバー',
                baseUrl: 'http://127.0.0.1:11434',
                models: [{ id: 'gpt-oss:20b', digest: 'd', status: 'installed' }],
                observedAt: 0,
              },
            ],
            defaults: {
              '/w/app': { provider, model: 'opus' },
              '/w/other': { provider, model: 'opus' },
            },
          },
        });
        await tick();
        const dialog = window.document.querySelector('[role="dialog"]') as HTMLElement;
        const field = (label: string) =>
          dialog.querySelector(`select[aria-label="${label}"]`) as HTMLSelectElement | null;
        const choose = async (label: string, value: string) => {
          const target = field(label) as HTMLSelectElement;
          target.value = value;
          target.dispatchEvent(new window.Event('change', { bubbles: true }));
          await tick();
        };
        const submit = async () => {
          (dialog.querySelector('form') as HTMLFormElement).requestSubmit();
          await tick();
        };
        expect(field('model')?.value).toBe('opus');

        await choose('推論先', 'gpu');
        expect(field('model')).toBeNull();
        expect(field('effort')).toBeNull();
        const notice = dialog.querySelector('[data-local-inference-notice]')?.textContent;
        expect(notice).toContain('http://127.0.0.1:11434');
        expect(notice).toContain('未登録');
        // Codex本体の通信は、Codexのときだけ知らせる
        expect(notice?.includes('chatgpt.com')).toBe(provider === 'codex');
        await submit();
        expect(posted.some((m) => m.type === 'launch')).toBe(false);

        await choose('ローカルのモデル', 'gpt-oss:20b');
        // 選んでいる間は状態を聞き直し、選択を保ったまま表示を変える（Issue #2436）
        const optionText = () => field('ローカルのモデル')?.selectedOptions[0]?.textContent;
        expect(optionText()).toBe('gpt-oss:20b — 導入済み');
        deliver({
          type: 'reply',
          seq: posted.find((m) => m.type === 'localEndpoints')?.seq,
          ok: true,
          localEndpoints: [
            {
              id: 'gpu',
              label: 'GPUサーバー',
              baseUrl: 'http://127.0.0.1:11434',
              models: [{ id: 'gpt-oss:20b', digest: 'd', status: 'resident' }],
              observedAt: 0,
            },
          ],
        });
        await tick();
        expect(optionText()).toBe('gpt-oss:20b — 読み込み済み');
        // つながらなくなったら、最後に分かった状態を残して理由を出す
        await choose('推論先', '');
        await choose('推論先', 'gpu');
        deliver({
          type: 'reply',
          seq: posted.filter((m) => m.type === 'localEndpoints').at(-1)?.seq,
          ok: true,
          localEndpoints: [
            {
              id: 'gpu',
              label: 'GPUサーバー',
              baseUrl: 'http://127.0.0.1:11434',
              models: [],
              error: '接続できません',
              observedAt: 60_000,
            },
          ],
        });
        await tick();
        await choose('ローカルのモデル', 'gpt-oss:20b');
        expect(optionText()).toBe('gpt-oss:20b — 読み込み済み');
        const stale = dialog.querySelector('[data-local-inference-notice]')?.textContent;
        expect(stale).toContain('接続できません');
        expect(stale).toContain(`${new Date(0).toLocaleTimeString()}時点`);
        await choose('起動するrepo', '/w/other');
        await submit();
        const launched = posted.find((m) => m.type === 'launch');
        expect(launched).toMatchObject({
          cwd: '/w/other',
          provider,
          localEndpoint: 'gpu',
          localModel: 'gpt-oss:20b',
        });
        expect(launched?.model).toBeUndefined();
      },
    );

    it('effort非対応のプリセットに切り替えたら、選択済みのeffortを送らない', async () => {
      const { window, posted, deliver } = boot();
      await tick();
      deliver({ type: 'snapshot', snapshot: snapshot([]) });
      await tick();
      press(window, 'n');
      await tick();
      const choices = {
        models: [{ slug: 'fixed', label: 'fixed', efforts: [] }],
        efforts: ['high'],
        approvals: [],
        current: { model: '', effort: '', approval: '' },
      };
      deliver({
        type: 'reply',
        seq: posted.find((m) => m.type === 'launchOptions')?.seq,
        ok: true,
        repos: [{ path: '/w/app', key: '/w/app', label: 'app', source: 'session' }],
        choices: {
          providers: { codex: choices, claude: choices },
          presets: [{ name: 'p', provider: 'codex', model: 'fixed', effort: '', approval: '' }],
          defaults: {},
        },
      });
      await tick();
      const select = (label: string, value: string) => {
        const field = window.document.querySelector(
          `select[aria-label="${label}"]`,
        ) as HTMLSelectElement;
        field.value = value;
        field.dispatchEvent(new window.Event('change', { bubbles: true }));
        return field;
      };
      const effort = select('effort', 'high');
      await tick();
      expect(effort.value).toBe('high');
      select('プリセット', 'p');
      await tick();
      expect(effort.disabled).toBe(true);
      const request = posted.filter((m) => m.type === 'previewPreset').at(-1);
      expect(request?.preset).toBe('p');
      expect(request?.effort).toBeUndefined();
    });

    it('チェックボックスをアクセスキーで押した後も、次のアクセスキーが効く', async () => {
      const { window, posted, deliver } = boot();
      await tick();
      deliver({ type: 'snapshot', snapshot: snapshot([]) });
      await tick();
      press(window, 'n');
      await tick();
      const options = posted.find((m) => m.type === 'launchOptions');
      deliver({
        type: 'reply',
        seq: options?.seq,
        ok: true,
        repos: [{ path: '/w/app', key: '/w/app', label: 'app', source: 'session' }],
      });
      await tick();
      const dialog = window.document.querySelector('[role="dialog"]') as HTMLElement;
      // 開いた直後はrepoの選択欄にフォーカスがあり、英字は選択欄の文字入力になる。Escで出る
      press(window, 'Escape');
      await tick();
      const checkbox = dialog.querySelector('input[type="checkbox"]') as HTMLInputElement;
      const before = checkbox.checked;
      press(window, checkbox.dataset['akey'] ?? '');
      await tick();
      expect(checkbox.checked).toBe(!before);
      const textarea = dialog.querySelector('textarea') as HTMLTextAreaElement;
      press(window, textarea.dataset['akey'] ?? '');
      await tick();
      expect(window.document.activeElement).toBe(textarea);
    });
  });

  it('IMEで変換している途中のCtrl+Enterでは、全体のキー処理から送信しない（Issue #2152）', async () => {
    const { window, posted, deliver } = boot();
    await tick();
    deliver({ type: 'snapshot', snapshot: { ...snapshot([]), sessions: [runningSession] } });
    await tick();
    const input = window.document.querySelector('textarea.composer-input') as HTMLTextAreaElement;
    input.value = '変換中';
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
    await tick();
    const button = window.document.querySelector(
      'form.composer button[type="submit"]',
    ) as HTMLButtonElement;
    const press = (init: KeyboardEventInit & { keyCode?: number }): void => {
      button.dispatchEvent(
        new window.KeyboardEvent('keydown', {
          key: 'Enter',
          ctrlKey: true,
          bubbles: true,
          cancelable: true,
          ...init,
        }),
      );
    };
    press({ isComposing: true });
    press({ keyCode: 229 });
    await tick();
    expect(posted.filter((m) => m.action === 'send')).toHaveLength(0);
    press({});
    await tick();
    expect(posted.filter((m) => m.action === 'send')).toHaveLength(1);
  });

  it('詳細の会話を先頭まで遡り、会話内を検索して一致へ移り、ツール / diffをキーで開閉する（Issue #2157）', async () => {
    const { window, posted, deliver } = boot();
    // JSDOMにはscrollIntoViewが無い
    window.HTMLElement.prototype.scrollIntoView = () => undefined;
    const shiftKey = (k: string): void => {
      window.document.dispatchEvent(
        new window.KeyboardEvent('keydown', { key: k, shiftKey: true, bubbles: true }),
      );
    };
    const page = (from: number, to: number) =>
      Array.from({ length: to - from }, (_, i) =>
        from + i === 100
          ? { role: 'tool', text: '出力に needle', title: '$ npm test', truncated: false }
          : {
              role: 'user',
              text: `発言${from + i}${from + i === 5 ? ' needle' : ''}`,
              truncated: false,
            },
      );
    const answer = (before: number | undefined, from: number) => {
      const request = posted.filter((m) => m.action === 'recentTurns').at(-1);
      expect(request?.before).toBe(before);
      deliver({
        type: 'controlResult',
        seq: request?.seq,
        ok: true,
        turns: page(from, before ?? 130),
        turnStart: from,
        turnTotal: 130,
      });
    };
    await tick();
    deliver({ type: 'snapshot', snapshot: { ...snapshot([]), sessions: [runningSession] } });
    await tick();
    answer(undefined, 80);
    await tick();
    const doc = window.document;
    expect(doc.querySelectorAll('.turn-log .turn')).toHaveLength(50);
    expect(doc.body.textContent).toContain('あと80件');
    // ツール呼び出しは閉じて出し、Shift+Eで開く・もう一度で閉じる
    expect(doc.querySelector('.turn.tool .turn-output')).toBeNull();
    shiftKey('E');
    await tick();
    expect(doc.querySelector('.turn.tool .turn-output')?.textContent).toContain('出力に needle');
    shiftKey('E');
    await tick();
    expect(doc.querySelector('.turn.tool .turn-output')).toBeNull();
    // Shift+Oで古いやり取りを読み足す
    shiftKey('O');
    await tick();
    answer(80, 30);
    await tick();
    expect(doc.querySelectorAll('.turn-log .turn')).toHaveLength(100);
    // Shift+Sで検索欄へ移り、語を入れると先頭まで読み込んでから探す
    shiftKey('S');
    await tick();
    const search = doc.querySelector('.turn-search-input') as HTMLInputElement;
    expect(doc.activeElement).toBe(search);
    search.value = 'needle';
    search.dispatchEvent(new window.Event('input', { bubbles: true }));
    await tick();
    answer(30, 0);
    await tick();
    expect(doc.querySelectorAll('.turn-log .turn')).toHaveLength(130);
    expect(doc.body.textContent).toContain('会話の先頭');
    expect(doc.querySelector('.turn-search-count')?.textContent).toBe('1 / 2件');
    expect(doc.querySelector('.turn-match.current')?.closest('.turn')?.textContent).toContain(
      '発言5',
    );
    // 入力欄から出て、Shift+Nで次の一致へ。閉じていたツールの出力は開いて見せる
    search.blur();
    shiftKey('N');
    await tick();
    expect(doc.querySelector('.turn-search-count')?.textContent).toBe('2 / 2件');
    expect(doc.querySelector('.turn-match.current')?.closest('.turn-output')).not.toBeNull();
    shiftKey('P');
    await tick();
    expect(doc.querySelector('.turn-search-count')?.textContent).toBe('1 / 2件');
  });

  describe('履歴の検索結果から詳細を開く（Issue #2178の受入基準3）', () => {
    const historyItem = (overrides: Record<string, unknown>) => ({
      provider: 'codex',
      threadId: 't1',
      title: '無関係な見出し',
      repoKey: '/w/app',
      repoLabel: 'app',
      cwdFull: '/w/app',
      updatedAt: 1,
      archived: false,
      ...overrides,
    });
    const openHistory = async () => {
      const env = boot();
      env.window.HTMLElement.prototype.scrollIntoView = () => undefined;
      await tick();
      env.deliver({ type: 'snapshot', snapshot: snapshot([]) });
      await tick();
      env.key('h');
      await tick();
      const request = env.posted.find((m) => m.type === 'history');
      expect(request).toBeDefined();
      return { ...env, request };
    };
    const enter = (window: DOMWindow): void => {
      // 履歴のEnterは、ダイアログの中（検索欄）から上がってくるキーで受ける
      window.document
        .querySelector('.history-filter input[type=search]')
        ?.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    };

    it.each(['running', 'ended', 'unknown'])(
      '端末の状態%sに応じて復帰、閲覧、再開を区別する',
      async (status) => {
        const { window, posted, deliver, request } = await openHistory();
        const opening = {
          windowId: 'window',
          generation: 3,
          status,
          resumable: status !== 'running',
        };
        deliver({
          type: 'reply',
          seq: request?.seq,
          ok: true,
          history: [historyItem({ provider: 'antigravity', opening })],
        });
        await tick();
        const doc = window.document;
        expect(doc.body.textContent).toContain(
          status === 'running' ? '復帰（Enter）' : '履歴を開く（Enter）',
        );
        expect(posted.some((m) => m.type === 'openSession')).toBe(false);
        enter(window);
        await tick();
        const open = posted.find((m) => m.type === 'openSession');
        expect(open).toMatchObject({
          windowId: 'window',
          sessionId: 't1',
          generation: 3,
          mode: status === 'running' ? 'terminal' : 'history',
        });
        deliver({
          type: 'reply',
          seq: open?.seq,
          ok: true,
          opened: { kind: 'history', status: 'ended', text: '記録した応答' },
        });
        await tick();
        expect(doc.querySelector('pre')?.textContent).toContain('記録した応答');
        expect(posted.some((m) => m.type === 'historyOpen' || m.mode === 'resume')).toBe(false);
        if (status !== 'running') {
          Array.from(doc.querySelectorAll('button'))
            .find((b) => b.textContent === '再開')
            ?.click();
          await tick();
          expect(posted.filter((m) => m.mode === 'resume')).toHaveLength(1);
        }
      },
    );

    it('件数の上限で載せなかった古いセッションがあれば、その数と台帳の案内を出す', async () => {
      const { window, deliver, request } = await openHistory();
      deliver({
        type: 'reply',
        seq: request?.seq,
        ok: true,
        history: [historyItem({ threadId: 't1' })],
        historyOmitted: 42,
      });
      await tick();
      const text = window.document.body.textContent ?? '';
      expect(text).toContain('古い42件のセッションは履歴に載せていません');
      expect(text).toContain('handoff台帳（l）');
    });

    it('会話記録が残るセッションは、検索語で絞って開くと選ばれ、会話内検索へ語が入る', async () => {
      const { window, posted, deliver, request } = await openHistory();
      deliver({
        type: 'reply',
        seq: request?.seq,
        ok: true,
        history: [
          historyItem({ threadId: 't1', firstPrompt: '古いバグを直して' }),
          historyItem({ threadId: 't2', firstPrompt: '別の依頼' }),
        ],
      });
      await tick();
      const doc = window.document;
      expect(doc.querySelectorAll('[data-history]')).toHaveLength(2);
      const input = doc.querySelector('.history-filter input[type=search]') as HTMLInputElement;
      input.value = '古いバグ';
      input.dispatchEvent(new window.Event('input', { bubbles: true }));
      await tick();
      expect(doc.querySelectorAll('[data-history]')).toHaveLength(1);
      expect(doc.querySelector('[data-history]')?.textContent).toContain('古いバグを直して');
      enter(window);
      await tick();
      const open = posted.find((m) => m.type === 'historyOpen');
      expect(open).toMatchObject({ provider: 'codex', threadId: 't1' });
      deliver({ type: 'reply', seq: open?.seq, ok: true });
      await tick();
      deliver({ type: 'snapshot', snapshot: { ...snapshot([]), sessions: [runningSession] } });
      await tick();
      const turns = posted.filter((m) => m.action === 'recentTurns').at(-1);
      expect(turns).toBeDefined();
      deliver({
        type: 'controlResult',
        seq: turns?.seq,
        ok: true,
        turns: [{ role: 'user', text: '古いバグを直して', truncated: false }],
        turnStart: 0,
        turnTotal: 1,
      });
      await tick();
      const search = doc.querySelector('.turn-search-input') as HTMLInputElement | null;
      expect(search?.value).toBe('古いバグ');
    });

    it('会話記録が消えたセッションは、Enterでhandoff台帳が開き、台帳の条件にセッションidが入る', async () => {
      const { window, posted, deliver, request } = await openHistory();
      deliver({
        type: 'reply',
        seq: request?.seq,
        ok: true,
        history: [
          historyItem({
            threadId: 'gone-1',
            firstPrompt: '消えた会話',
            transcriptMissing: true,
            handoffCount: 2,
          }),
        ],
      });
      await tick();
      enter(window);
      await tick();
      expect(posted.some((m) => m.type === 'historyOpen')).toBe(false);
      // 台帳の要求は入力の落ち着き待ち（300ms）の後に出る
      await vi.advanceTimersByTimeAsync(400);
      const ledger = posted.find((m) => m.type === 'handoffLedger');
      expect(ledger).toBeDefined();
      expect((ledger?.query as { session: string }).session).toBe('gone-1');
    });
  });

  describe('詳細の会話（Issue #2157）', () => {
    const userPage = (from: number, to: number) =>
      Array.from({ length: to - from }, (_, i) => ({
        role: 'user',
        text: `発言${from + i}`,
        truncated: false,
      }));
    const setup = async () => {
      const env = boot();
      const scrolled: string[] = [];
      env.window.HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) {
        scrolled.push(this.textContent ?? '');
      };
      const shiftKey = (k: string): void => {
        env.window.document.dispatchEvent(
          new env.window.KeyboardEvent('keydown', { key: k, shiftKey: true, bubbles: true }),
        );
      };
      const lastRequest = () => env.posted.filter((m) => m.action === 'recentTurns').at(-1);
      const reply = (seq: unknown, turns: unknown[], start: number, total: number) => {
        env.deliver({
          type: 'controlResult',
          seq,
          ok: true,
          turns,
          turnStart: start,
          turnTotal: total,
        });
      };
      await tick();
      env.deliver({ type: 'snapshot', snapshot: { ...snapshot([]), sessions: [runningSession] } });
      await tick();
      return { ...env, scrolled, shiftKey, lastRequest, reply };
    };

    it('検索語を変えると同じやり取りの別位置へスクロールし直す', async () => {
      const { window, scrolled, lastRequest, reply } = await setup();
      const long = `aaa${'x'.repeat(5000)}bbb`;
      reply(lastRequest()?.seq, [{ role: 'agent', text: long, truncated: false }], 0, 1);
      await tick();
      const search = window.document.querySelector('.turn-search-input') as HTMLInputElement;
      search.value = 'aaa';
      search.dispatchEvent(new window.Event('input', { bubbles: true }));
      await tick();
      search.value = 'bbb';
      search.dispatchEvent(new window.Event('input', { bubbles: true }));
      await tick();
      expect(scrolled).toEqual(['aaa', 'bbb']);
    });

    it('読み足し中に再読込して末尾が先へ進んでも、遅れて届いた古い応答で末尾を消さない', async () => {
      const { window, posted, shiftKey, lastRequest, reply } = await setup();
      reply(lastRequest()?.seq, userPage(80, 130), 80, 130);
      await tick();
      shiftKey('O');
      await tick();
      const olderSeq = lastRequest()?.seq;
      expect(lastRequest()?.before).toBe(80);
      (
        Array.from(window.document.querySelectorAll('button')).find(
          (b) => b.textContent === '再読込',
        ) as HTMLButtonElement
      ).click();
      await tick();
      const reloadSeq = lastRequest()?.seq;
      expect(reloadSeq).not.toBe(olderSeq);
      reply(reloadSeq, userPage(90, 140), 90, 140);
      await tick();
      reply(olderSeq, userPage(30, 80), 30, 130);
      await tick();
      const texts = Array.from(window.document.querySelectorAll('.turn-log .turn')).map(
        (e) => e.textContent,
      );
      // 遅れて届いた古い範囲で、取り直した末尾（発言139）を消さない
      expect(texts).toHaveLength(50);
      expect(texts.at(-1)).toContain('発言139');
      // 取り直した後の古い応答では続きを取らない
      expect(posted.filter((m) => m.action === 'recentTurns').at(-1)?.seq).toBe(reloadSeq);
    });

    it('上端までスクロールすると古いやり取りを要求し、Shift+Oを繰り返して先頭まで届く', async () => {
      const { window, shiftKey, lastRequest, reply } = await setup();
      reply(lastRequest()?.seq, userPage(80, 130), 80, 130);
      await tick();
      const log = window.document.querySelector('.turn-log') as HTMLElement;
      log.scrollTop = 0;
      log.dispatchEvent(new window.Event('scroll'));
      await tick();
      expect(lastRequest()?.before).toBe(80);
      reply(lastRequest()?.seq, userPage(30, 80), 30, 130);
      await tick();
      shiftKey('O');
      await tick();
      expect(lastRequest()?.before).toBe(30);
      reply(lastRequest()?.seq, userPage(0, 30), 0, 130);
      await tick();
      const turns = window.document.querySelectorAll('.turn-log .turn');
      expect(turns).toHaveLength(130);
      expect(turns[0]?.textContent).toContain('発言0');
      expect(window.document.body.textContent).toContain('会話の先頭');
    });

    it('入力欄のEnter / Shift+Enterで移動、一致なし表示、パレットとヘルプに載る', async () => {
      const { window, key, lastRequest, reply } = await setup();
      reply(
        lastRequest()?.seq,
        [
          { role: 'user', text: 'foo one', truncated: false },
          { role: 'agent', text: 'foo two foo three', truncated: false },
        ],
        0,
        2,
      );
      await tick();
      const doc = window.document;
      const search = doc.querySelector('.turn-search-input') as HTMLInputElement;
      search.value = 'foo';
      search.dispatchEvent(new window.Event('input', { bubbles: true }));
      await tick();
      const count = () => doc.querySelector('.turn-search-count')?.textContent;
      expect(count()).toBe('1 / 3件');
      search.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await tick();
      expect(count()).toBe('2 / 3件');
      search.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await tick();
      search.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await tick();
      expect(count()).toBe('1 / 3件');
      search.dispatchEvent(
        new window.KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true }),
      );
      await tick();
      expect(count()).toBe('3 / 3件');
      search.value = 'zzz';
      search.dispatchEvent(new window.Event('input', { bubbles: true }));
      await tick();
      expect(count()).toBe('一致なし');
      search.blur();
      key(':');
      await tick();
      const palette = doc.body.textContent ?? '';
      for (const label of [
        '会話内を検索',
        '会話内の次の一致へ',
        '会話内の前の一致へ',
        'まとめて開く',
        '古いやり取りを読み足す',
      ]) {
        expect(palette).toContain(label);
      }
      const help = JSON.stringify(KEY_HELP);
      for (const k of ['Shift+s', 'Shift+n', 'Shift+p', 'Shift+e', 'Shift+o']) {
        expect(help.toLowerCase()).toContain(k.toLowerCase());
      }
    });

    it('クリックで1件ずつ開閉、Shift+Eでまとめて開閉（diffも）', async () => {
      const { window, shiftKey, lastRequest, reply } = await setup();
      reply(
        lastRequest()?.seq,
        [
          { role: 'tool', text: 'out1', title: '$ ls', truncated: false },
          { role: 'diff', text: '+a', title: 'update a.ts', truncated: false },
        ],
        0,
        2,
      );
      await tick();
      const doc = window.document;
      const outputs = () => doc.querySelectorAll('.turn-output').length;
      expect(outputs()).toBe(0);
      (doc.querySelector('.turn.diff .turn-fold') as HTMLButtonElement).click();
      await tick();
      expect(doc.querySelector('.turn.diff .turn-output')?.textContent).toContain('+a');
      expect(outputs()).toBe(1);
      shiftKey('E');
      await tick();
      expect(outputs()).toBe(2);
      shiftKey('E');
      await tick();
      expect(outputs()).toBe(0);
    });

    it('ツールの行に実行・待機を出し、長い処理を押すとその行を開く（#2412）', async () => {
      const { window, lastRequest, reply } = await setup();
      window.HTMLElement.prototype.scrollIntoView = () => undefined;
      reply(
        lastRequest()?.seq,
        [
          {
            role: 'tool',
            text: 'out1',
            title: '$ npm test',
            truncated: false,
            timing: {
              state: 'done',
              activeMs: 7000,
              waitingMs: 3000,
              segments: [
                { kind: 'active', startAt: 0, endAt: 2000 },
                { kind: 'waiting', startAt: 2000, endAt: 5000 },
                { kind: 'active', startAt: 5000, endAt: 10_000 },
              ],
            },
          },
          {
            role: 'tool',
            text: 'out2',
            title: '$ sleep',
            truncated: false,
            timing: { state: 'partial' },
          },
        ],
        0,
        2,
      );
      await tick();
      const doc = window.document;
      const labels = [...doc.querySelectorAll('.turn-timing')].map((e) => e.textContent);
      expect(labels).toEqual(['実行 7.0秒・待機 3.0秒', '未確定']);
      expect(doc.querySelector('.tool-timing-total')?.textContent).toContain('経過 7.0秒');
      expect(doc.querySelector('.tool-timing-total')?.textContent).toContain('未確定 1件');
      const jumps = doc.querySelectorAll('.tool-timing-jump');
      expect(jumps).toHaveLength(1);
      (jumps[0] as HTMLButtonElement).click();
      await tick();
      expect(doc.querySelector('.turn.tool .turn-output')?.textContent).toContain('out1');
    });

    it('記録の無い行は「記録なし」と出し、集計では未確定と分けて数える（#2700）', async () => {
      const { window, lastRequest, reply } = await setup();
      const tool = (title: string, timing: unknown) => ({
        role: 'tool' as const,
        text: '',
        title,
        truncated: false,
        timing,
      });
      reply(
        lastRequest()?.seq,
        [
          tool('$ old', { state: 'unrecorded' }),
          tool('$ new', {
            state: 'done',
            activeMs: 7000,
            waitingMs: 0,
            segments: [{ kind: 'active', startAt: 0, endAt: 7000 }],
          }),
        ],
        0,
        2,
      );
      await tick();
      const doc = window.document;
      const labels = [...doc.querySelectorAll('.turn-timing')].map((e) => e.textContent);
      expect(labels).toEqual(['記録なし', '実行 7.0秒']);
      const total = doc.querySelector('.tool-timing-total')?.textContent;
      expect(total).toContain('経過 7.0秒');
      expect(total).not.toContain('未確定');
      expect(doc.querySelector('.tool-timing-unrecorded')?.textContent).toContain('記録なし 1件');
    });

    it('すべての行に記録が無ければ、集計に0秒ではなく「記録なし」と出す（#2700）', async () => {
      const { window, lastRequest, reply } = await setup();
      reply(
        lastRequest()?.seq,
        [
          {
            role: 'tool',
            text: '',
            title: '$ old',
            truncated: false,
            timing: { state: 'unrecorded' },
          },
        ],
        0,
        1,
      );
      await tick();
      const doc = window.document;
      const total = doc.querySelector('.tool-timing-total')?.textContent;
      expect(total).toContain('記録なし');
      expect(total).not.toContain('経過');
      expect(doc.querySelectorAll('.tool-timing-jump')).toHaveLength(0);
    });

    it('ファイル変更の行に復元点を出し、開くと保存範囲と除外の理由を出す（#2419）', async () => {
      const { window, lastRequest, reply } = await setup();
      reply(
        lastRequest()?.seq,
        [
          {
            role: 'diff',
            text: '+a',
            title: 'update a.txt',
            truncated: false,
            checkpoint: { beforeAt: 0, afterAt: 1000, files: [{ path: 'a.txt' }], complete: true },
          },
          {
            role: 'diff',
            text: '+b',
            title: 'update .env',
            truncated: false,
            checkpoint: {
              files: [{ path: 'b.txt' }, { path: '.env', reason: 'secret' }],
              complete: false,
              incomplete: 'excluded',
            },
          },
        ],
        0,
        2,
      );
      await tick();
      const doc = window.document;
      const labels = [...doc.querySelectorAll('.turn-checkpoint')].map((e) => e.textContent);
      expect(labels).toEqual(['復元点 1件', '復元点 不完全（除外1件）']);
      expect(doc.querySelector('.turn-checkpoint.partial')).not.toBeNull();
      const folds = doc.querySelectorAll('.turn.diff .turn-fold');
      (folds[1] as HTMLButtonElement).click();
      await tick();
      const detail = doc.querySelector('.turn-checkpoint-detail')?.textContent ?? '';
      expect(detail).toContain('保存 b.txt');
      expect(detail).toContain('除外（秘密情報の可能性） .env');
      expect(detail).toContain('完全には戻せません');
    });

    describe('実行エラーを選んで原因を質問する（Issue #2401）', () => {
      const OUT = 'error A: first (a.ts:1)\nok\nerror B: second (b.ts:2)';
      const open = async () => {
        const base = await setup();
        base.reply(
          base.lastRequest()?.seq,
          [{ role: 'tool', text: OUT, title: '$ npm test', truncated: false }],
          0,
          1,
        );
        await tick();
        const doc = base.window.document;
        (doc.querySelector('.turn.tool .turn-fold') as HTMLButtonElement).click();
        await tick();
        const pre = doc.querySelector('.turn.tool .turn-output') as HTMLElement;
        const select = (start: number, end: number): void => {
          const text = pre.firstChild as Text;
          const range = doc.createRange();
          range.setStart(text, start);
          range.setEnd(text, end);
          const selection = base.window.getSelection();
          selection?.removeAllRanges();
          selection?.addRange(range);
        };
        const input = doc.querySelector('textarea.composer-input') as HTMLTextAreaElement;
        const type = (value: string): void => {
          input.value = value;
          input.setSelectionRange(value.length, value.length);
          input.dispatchEvent(new base.window.Event('input', { bubbles: true }));
        };
        const quoteButton = () => doc.querySelector('.turn-quote') as HTMLButtonElement;
        const button = (label: string) =>
          [...doc.querySelectorAll<HTMLButtonElement>('.quote-preview button')].find(
            (b) => b.textContent === label,
          ) as HTMLButtonElement;
        return { posted: base.posted, doc, select, input, type, quoteButton, button };
      };

      it('選んだエラーだけを、プレビュー後に入力した文章を残して挿入する', async () => {
        const { doc, select, input, type, quoteButton, button, posted } = await open();
        type('前置き');
        await tick();
        const start = OUT.indexOf('error B');
        select(start, OUT.length);
        quoteButton().click();
        await tick();
        const preview = doc.querySelector('.quote-preview')?.textContent ?? '';
        expect(preview).toContain('$ npm test（会話のやり取り1件目・表示中の出力の3行目）');
        expect(preview).toContain('error B: second (b.ts:2)');
        expect(preview).not.toContain('error A');
        // プレビュー中に打った文章を、古い下書きで上書きしない
        type('前置きと追記');
        await tick();
        const sends = posted.filter((m) => m.action === 'send').length;
        button('指示欄に入れる').click();
        await tick();
        expect(input.value.startsWith('前置きと追記\nこのエラーの原因を調べてください。')).toBe(
          true,
        );
        expect(input.value).toContain('error B: second (b.ts:2)');
        expect(input.value).not.toContain('error A');
        expect(doc.querySelector('.quote-preview')).toBeNull();
        // 挿入だけでは送らない
        expect(posted.filter((m) => m.action === 'send').length).toBe(sends);
      });

      it('2回続けて入れると、1回目の引用の後ろへ2回目を足す', async () => {
        const { select, input, quoteButton, button } = await open();
        select(0, 'error A: first (a.ts:1)'.length);
        quoteButton().click();
        await tick();
        button('指示欄に入れる').click();
        await tick();
        const start = OUT.indexOf('error B');
        select(start, OUT.length);
        quoteButton().click();
        await tick();
        button('指示欄に入れる').click();
        await tick();
        const first = input.value.indexOf('error A: first');
        const second = input.value.indexOf('error B: second');
        expect(first).toBeGreaterThanOrEqual(0);
        expect(second).toBeGreaterThan(first);
      });

      it('指示欄の文章の途中にカーソルがあれば、そこへ入れて後ろの文章を残す', async () => {
        const { select, input, type, quoteButton, button } = await open();
        type('前半後半');
        await tick();
        input.setSelectionRange(2, 2);
        for (const [from, to] of [
          [0, 'error A: first (a.ts:1)'.length],
          [OUT.indexOf('error B'), OUT.length],
        ]) {
          select(from ?? 0, to ?? 0);
          quoteButton().click();
          await tick();
          button('指示欄に入れる').click();
          await tick();
        }
        const value = input.value;
        expect(value.startsWith('前半\n')).toBe(true);
        expect(value.endsWith('後半')).toBe(true);
        expect(value.indexOf('error A: first')).toBeLessThan(value.indexOf('error B: second'));
      });

      it('送信中は指示欄へ入れず、理由を出す', async () => {
        const { doc, select, input, type, quoteButton, button, posted } = await open();
        type('続けて');
        await tick();
        (doc.querySelector('form.composer') as HTMLFormElement).requestSubmit();
        await tick();
        expect(posted.filter((m) => m.action === 'send')).toHaveLength(1);
        select(0, 7);
        quoteButton().click();
        await tick();
        button('指示欄に入れる').click();
        await tick();
        expect(doc.querySelector('.quote-preview')?.textContent).toContain('送信中です');
        expect(input.value).toBe('続けて');
      });

      it('取消では指示欄を変えず、選択が無ければ理由を出す', async () => {
        const { doc, select, input, type, quoteButton, button } = await open();
        quoteButton().click();
        await tick();
        expect(doc.body.textContent).toContain('引用するエラーの範囲を選んでから');
        expect(doc.querySelector('.quote-preview')).toBeNull();
        type('書きかけ');
        await tick();
        select(0, 7);
        quoteButton().click();
        await tick();
        button('取消').click();
        await tick();
        expect(doc.querySelector('.quote-preview')).toBeNull();
        expect(input.value).toBe('書きかけ');
      });
    });
  });

  describe('選んだセッションへの操作（Issue #2160）', () => {
    const otherWindowClaude = {
      ...runningSession,
      key: 's2',
      windowId: 'w2',
      threadId: 'c-2',
      provider: 'claude' as const,
      isCurrentWindow: false,
      title: '別ウィンドウの会話',
      activity: 'idle' as const,
    };
    const setup = async (sessions: Array<typeof runningSession | typeof otherWindowClaude>) => {
      const env = boot();
      env.window.HTMLElement.prototype.scrollIntoView = () => undefined;
      const shiftKey = (k: string): void => {
        env.window.document.dispatchEvent(
          new env.window.KeyboardEvent('keydown', { key: k, shiftKey: true, bubbles: true }),
        );
      };
      const reply = (action: string, result: Record<string, unknown>): void => {
        const request = env.posted.filter((m) => m.action === action).at(-1);
        env.deliver({ type: 'controlResult', seq: request?.seq, ok: true, ...result });
      };
      await tick();
      env.deliver({ type: 'snapshot', snapshot: { ...snapshot([]), sessions } });
      await tick();
      return { ...env, shiftKey, reply };
    };
    const ops = (posted: Array<Record<string, unknown>>) =>
      posted.filter(
        (m) =>
          m.type === 'control' &&
          [
            'rename',
            'clear',
            'rewindPreview',
            'rewind',
            'fork',
            'handoff',
            'pin',
            'unpin',
          ].includes(String(m.action)),
      );

    it('名前の変更は別ウィンドウの選んだセッションの宛先で送る', async () => {
      const { window, posted, shiftKey } = await setup([otherWindowClaude]);
      shiftKey('R');
      await tick();
      const input = window.document.querySelector('[aria-label="新しい名前"]') as HTMLInputElement;
      expect(input).not.toBeNull();
      input.value = '  新しい名前  ';
      input.dispatchEvent(new window.Event('input', { bubbles: true }));
      await tick();
      (input.closest('form') as HTMLFormElement).requestSubmit();
      await tick();
      expect(ops(posted)).toEqual([
        expect.objectContaining({
          action: 'rename',
          name: '新しい名前',
          windowId: 'w2',
          provider: 'claude',
          threadId: 'c-2',
        }),
      ]);
    });

    it('クリアは確認を出し、押すまで送らない。Escで閉じれば送らない', async () => {
      const { window, posted, shiftKey } = await setup([otherWindowClaude]);
      shiftKey('C');
      await tick();
      const dialog = window.document.querySelector('[aria-label="会話のクリア"]');
      expect(dialog?.textContent).toContain('進行中のターンは中断されます');
      expect(ops(posted)).toHaveLength(0);
      window.document.dispatchEvent(
        new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
      await tick();
      expect(window.document.querySelector('[aria-label="会話のクリア"]')).toBeNull();
      expect(ops(posted)).toHaveLength(0);
      shiftKey('C');
      await tick();
      (
        window.document.querySelector('[aria-label="会話のクリア"] [data-submit]') as HTMLElement
      ).click();
      await tick();
      expect(ops(posted)).toEqual([
        expect.objectContaining({ action: 'clear', windowId: 'w2', threadId: 'c-2' }),
      ]);
    });

    it('分岐・ピン留め・引き継ぎは、j / kで選び直したセッションへ送る', async () => {
      const { posted, shiftKey, key } = await setup([
        runningSession,
        { ...otherWindowClaude, pinned: true } as typeof otherWindowClaude,
      ]);
      const focusedThread = (): unknown => {
        shiftKey('B');
        return ops(posted).at(-1)?.threadId;
      };
      const first = focusedThread();
      await tick();
      key('j');
      await tick();
      const second = focusedThread();
      await tick();
      expect(new Set([first, second])).toEqual(new Set(['t1', 'c-2']));
      // 今選んでいるのはsecond。ピン留め済みのClaudeならunpin、Codexならpinを送る
      shiftKey('I');
      shiftKey('H');
      await tick();
      const last = ops(posted).slice(-2);
      expect(last.map((m) => m.threadId)).toEqual([second, second]);
      expect(last[0]?.action).toBe(second === 'c-2' ? 'unpin' : 'pin');
      expect(last[1]?.action).toBe('handoff');
    });

    it('Codexのセッションでは巻き戻しを出さない', async () => {
      const { window, posted, shiftKey } = await setup([runningSession]);
      shiftKey('Z');
      await tick();
      expect(window.document.querySelector('[aria-label="巻き戻し"]')).toBeNull();
      expect(window.document.querySelector('.toast')?.textContent).toContain('Claude');
      expect(ops(posted)).toHaveLength(0);
    });

    it('巻き戻しは発言の固定のidで確かめ、ファイルが無ければ巻き戻すボタンを出さない', async () => {
      const { window, posted, shiftKey, reply } = await setup([otherWindowClaude]);
      shiftKey('Z');
      await tick();
      reply('recentTurns', {
        turns: [
          { role: 'user', text: '古い発言', truncated: false, id: 'u-old' },
          { role: 'agent', text: '応答', truncated: false },
          { role: 'user', text: '新しい発言', truncated: false, id: 'u-new' },
        ],
      });
      await tick();
      const dialog = (): Element | null => window.document.querySelector('[aria-label="巻き戻し"]');
      expect(dialog()?.textContent).toContain('会話の履歴は変わりません');
      // 新しい順に並ぶ。↓で古い発言へ移ってEnterで確かめる
      const list = dialog()?.querySelector('[role="listbox"]') as HTMLElement;
      list.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
      await tick();
      list.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await tick();
      expect(ops(posted).at(-1)).toMatchObject({
        action: 'rewindPreview',
        messageId: 'u-old',
        threadId: 'c-2',
      });
      reply('rewindPreview', { rewindFiles: [] });
      await tick();
      expect(dialog()?.textContent).toContain('戻すファイルの変更はありません');
      expect(dialog()?.querySelector('[data-submit]')).toBeNull();
      // 選び直して、ファイルがある発言なら確認を経て送る
      (
        Array.from(dialog()?.querySelectorAll('button') ?? []).find(
          (b) => b.textContent === '選び直す',
        ) as HTMLElement
      ).click();
      await tick();
      (dialog()?.querySelector('[role="listbox"]') as HTMLElement).dispatchEvent(
        new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
      await tick();
      reply('rewindPreview', { rewindFiles: ['src/a.ts'] });
      await tick();
      expect(dialog()?.textContent).toContain('src/a.ts');
      expect(ops(posted).filter((m) => m.action === 'rewind')).toHaveLength(0);
      (dialog()?.querySelector('[data-submit]') as HTMLElement).click();
      await tick();
      expect(ops(posted).at(-1)).toMatchObject({
        action: 'rewind',
        messageId: ops(posted)
          .filter((m) => m.action === 'rewindPreview')
          .at(-1)?.messageId,
        windowId: 'w2',
        threadId: 'c-2',
      });
    });
  });

  describe('作業履歴カレンダー（Issue #2179）', () => {
    const pad = (n: number): string => String(n).padStart(2, '0');
    const dayKey = (d: Date): string =>
      `${String(d.getFullYear())}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    const calendarSession = (threadId: string, title: string) => ({
      provider: 'claude' as const,
      threadId,
      title,
      issue: undefined,
      branch: undefined,
      firstAt: 0,
      lastAt: 0,
      ended: threadId === 'c2',
      turns: 1,
      skills: [],
      costUsd: undefined,
      tokens: undefined,
    });
    /** フォーカスのある要素へキーを送る。 */
    const pressFocused = (window: DOMWindow, k: string): void => {
      const doc = window.document;
      (doc.activeElement ?? doc.body).dispatchEvent(
        new window.KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }),
      );
    };

    // 取得は年か月が変わるたびに走る。h / k は月の初めで、l は月末で前後の月へ出る
    it.each([
      { day: 1, requests: 6 },
      { day: 7, requests: 4 },
      { day: 8, requests: 2 },
      { day: 15, requests: 2 },
      { day: 30, requests: 4 },
    ])(
      '基準日が11月$day日なら、日・週・月の移動で取得要求が$requests件出る（Issue #2227）',
      async ({ day, requests }) => {
        const { window, posted, deliver, key } = boot(new Date(2026, 10, day, 12, 0));
        window.HTMLElement.prototype.scrollIntoView = () => undefined;
        await tick();
        deliver({ type: 'snapshot', snapshot: snapshot([]) });
        await tick();
        key('m');
        await tick();
        const before = posted.length;
        for (const k of ['h', 'l', 'l', 't', 'k', 'j', ']', '[']) {
          pressFocused(window, k);
          await tick();
        }
        expect(posted.slice(before).map((m) => m.type ?? m.action)).toEqual(
          Array<string>(requests).fill('workCalendar'),
        );
      },
    );

    it('ダイアログ内のh / l / k / j / t / n / p / [ / ]は日・月・セッションの移動にだけ使い、全体のキー（h=履歴、l=台帳、t=タブ）を発火させない', async () => {
      // 前後の日・週へ移っても月をまたがない日に固定する（Issue #2227）
      const now = new Date(2026, 10, 15, 12, 0);
      const { window, posted, deliver, key } = boot(now);
      window.HTMLElement.prototype.scrollIntoView = () => undefined;
      await tick();
      deliver({ type: 'snapshot', snapshot: snapshot([]) });
      await tick();
      key('m');
      await tick();
      const doc = window.document;
      const request = posted.filter((m) => m.type === 'workCalendar').at(-1);
      expect(request).toMatchObject({ year: now.getFullYear(), month: now.getMonth() + 1 });
      deliver({
        type: 'reply',
        seq: request?.seq,
        ok: true,
        calendar: {
          year: now.getFullYear(),
          month: now.getMonth() + 1,
          days: [
            {
              day: dayKey(now),
              sessionCount: 2,
              units: [],
              skills: [],
              costUsd: undefined,
              tokens: undefined,
              usage: [],
              sessions: [calendarSession('c1', '一つ目'), calendarSession('c2', '二つ目')],
            },
          ],
        },
      });
      await tick();
      const dialog = (): HTMLElement =>
        doc.querySelector('[aria-label="作業履歴カレンダー"]') as HTMLElement;
      const box = dialog().querySelector('.calendar-box') as HTMLElement;
      expect(doc.activeElement).toBe(box);
      const heading = (): string => dialog().querySelector('h3')?.textContent ?? '';
      const press = (k: string): void => pressFocused(window, k);
      const before = posted.length;
      expect(heading()).toBe(`${String(now.getMonth() + 1)}月${String(now.getDate())}日`);
      expect(dialog().querySelectorAll('[role="option"]')).toHaveLength(2);
      // 月表示のマスに日ごとの作業量（セッション数と塗りの段階）が出る
      const todayCell = dialog().querySelector('.calendar-cell.today');
      expect(todayCell?.textContent).toContain('2件');
      expect(todayCell?.classList.contains('level-4')).toBe(true);
      expect(dialog().querySelectorAll('.calendar-cell.level-0').length).toBeGreaterThan(0);
      // 閉じたセッションも並ぶ
      expect(dialog().querySelector('[data-calendar-session="1"]')?.textContent).toContain(
        '閉じた',
      );
      // n / pでその日のセッションを選ぶ
      press('n');
      await tick();
      expect(
        dialog().querySelector('[role="option"][aria-selected="true"]')?.textContent,
      ).toContain('二つ目');
      press('p');
      await tick();
      expect(
        dialog().querySelector('[role="option"][aria-selected="true"]')?.textContent,
      ).toContain('一つ目');
      // h / lで前後の日、k / jで前後の週、tで今日
      const shifted = (delta: number): string => {
        const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + delta);
        return `${String(d.getMonth() + 1)}月${String(d.getDate())}日`;
      };
      press('h');
      await tick();
      expect(heading()).toBe(shifted(-1));
      // キーは1つずつ別のタスクで届く（同じタスクで続けて送ると描画前の日から数える）
      press('l');
      await tick();
      press('l');
      await tick();
      expect(heading()).toBe(shifted(1));
      press('t');
      await tick();
      expect(heading()).toBe(shifted(0));
      press('k');
      await tick();
      expect(heading()).toBe(shifted(-7));
      press('j');
      await tick();
      expect(heading()).toBe(shifted(0));
      // [ / ]は月を替えて取り寄せ直す（全体の[ / ]の操作は走らない）
      press(']');
      await tick();
      press('[');
      await tick();
      expect(heading()).toBe(shifted(0));
      // 履歴・台帳・タブの切替は起きず、ダイアログはカレンダーの1つだけ
      const sent = posted.slice(before).map((m) => m.type ?? m.action);
      expect(sent).toEqual(['workCalendar', 'workCalendar']);
      expect(doc.querySelectorAll('[role="dialog"]')).toHaveLength(1);
      expect(dialog()).not.toBeNull();
      // フォーカスがダイアログの外へ出ていても、hとlで履歴・台帳は開かない
      box.blur();
      key('h');
      key('l');
      key('t');
      await tick();
      expect(posted.slice(before).map((m) => m.type ?? m.action)).toEqual([
        'workCalendar',
        'workCalendar',
      ]);
      expect(doc.querySelectorAll('[role="dialog"]')).toHaveLength(1);
    });
  });
  describe('期日付きのTodo（Issue #2180）', () => {
    const pad = (n: number): string => String(n).padStart(2, '0');
    const dayKey = (d: Date): string =>
      `${String(d.getFullYear())}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    // 画面とテストが別々に今日を求めると、間で日付が変わったときに落ちる。画面の現在日時を
    // この値に固定し、期日もここから作る（Issue #2231）
    const NOW = new Date(2026, 11, 1, 12, 0);
    const todo = (overrides: Record<string, unknown> = {}) => ({
      id: 't1',
      title: '設計を詰める',
      due: dayKey(NOW),
      skill: 'gitlab-develop',
      repo: '/w/app',
      provider: 'claude',
      done: false,
      createdAt: 1,
      updatedAt: 1,
      ...overrides,
    });

    it('カレンダーで追加したTodoが期日の日に出て、xで完了にできる', async () => {
      const { window, posted, deliver, key } = boot(NOW);
      window.HTMLElement.prototype.scrollIntoView = () => undefined;
      await tick();
      deliver({ type: 'snapshot', snapshot: snapshot([]) });
      await tick();
      key('m');
      await tick();
      const doc = window.document;
      const now = NOW;
      const calendarRequest = posted.filter((m) => m.type === 'workCalendar').at(-1);
      deliver({
        type: 'reply',
        seq: calendarRequest?.seq,
        ok: true,
        calendar: { year: now.getFullYear(), month: now.getMonth() + 1, days: [] },
      });
      const todosRequest = posted.filter((m) => m.type === 'todos').at(-1);
      expect(todosRequest).toBeDefined();
      deliver({ type: 'reply', seq: todosRequest?.seq, ok: true, todos: [] });
      await tick();
      const press = (k: string, init: Partial<KeyboardEventInit> = {}): void => {
        (doc.activeElement ?? doc.body).dispatchEvent(
          new window.KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...init }),
        );
      };
      // aで選んだ日（今日）を期日にしたフォームが開く
      press('a');
      await tick();
      const form = doc.querySelector('[aria-label="Todoを追加"]') as HTMLElement;
      expect(form).not.toBeNull();
      const inputs = form.querySelectorAll('input');
      expect((inputs[1] as HTMLInputElement).value).toBe(dayKey(now));
      const title = inputs[0] as HTMLInputElement;
      title.value = '設計を詰める';
      title.dispatchEvent(new window.Event('input', { bubbles: true }));
      const skill = inputs[2] as HTMLInputElement;
      skill.value = 'gitlab-develop';
      skill.dispatchEvent(new window.Event('input', { bubbles: true }));
      await tick();
      (form.querySelector('form') as HTMLFormElement).requestSubmit();
      await tick();
      const save = posted.filter((m) => m.type === 'todoSave').at(-1);
      expect(save?.todo).toMatchObject({
        title: '設計を詰める',
        due: dayKey(now),
        skill: 'gitlab-develop',
        provider: 'claude',
      });
      deliver({ type: 'reply', seq: save?.seq, ok: true, todos: [todo({ repo: '' })] });
      await tick();
      expect(doc.querySelector('[aria-label="Todoを追加"]')).toBeNull();
      const dialog = doc.querySelector('[aria-label="作業履歴カレンダー"]') as HTMLElement;
      // 期日の日のマスに件数、下の一覧に作業名が出る
      expect(dialog.querySelector('.calendar-cell.today')?.textContent).toContain('Todo 1');
      expect(dialog.querySelector('[data-todo-row="0"]')?.textContent).toContain('設計を詰める');
      // 別の日のマスには出ない
      const other = [...dialog.querySelectorAll('.calendar-cell:not(.outside)')].find(
        (cell) => !cell.classList.contains('today'),
      );
      expect(other?.textContent).not.toContain('Todo');
      // xで完了
      press('x');
      await tick();
      const done = posted.filter((m) => m.type === 'todoDone').at(-1);
      expect(done).toMatchObject({ id: 't1', done: true });
      deliver({ type: 'reply', seq: done?.seq, ok: true, todos: [todo({ done: true })] });
      await tick();
      expect(dialog.querySelector('[data-todo-row="0"]')?.textContent).toContain('完了');
      expect(dialog.querySelector('.calendar-cell.today')?.textContent).not.toContain('Todo 1');
      // Shift+Dは2回押して初めて削除する
      press('D', { shiftKey: true });
      await tick();
      expect(posted.some((m) => m.type === 'todoDelete')).toBe(false);
      // 押し続けたときの自動の繰り返しは2回目に数えない
      press('D', { shiftKey: true, repeat: true });
      await tick();
      expect(posted.some((m) => m.type === 'todoDelete')).toBe(false);
      press('D', { shiftKey: true });
      await tick();
      expect(posted.filter((m) => m.type === 'todoDelete').at(-1)).toMatchObject({ id: 't1' });
    });

    it('Todoからsで開く新規セッションは、作業名とskill名を送らずに入力欄へ入れる', async () => {
      const { window, posted, deliver, key } = boot(NOW);
      window.HTMLElement.prototype.scrollIntoView = () => undefined;
      await tick();
      deliver({ type: 'snapshot', snapshot: snapshot([]) });
      await tick();
      key('y');
      await tick();
      const doc = window.document;
      const todosRequest = posted.filter((m) => m.type === 'todos').at(-1);
      deliver({ type: 'reply', seq: todosRequest?.seq, ok: true, todos: [todo()] });
      await tick();
      const list = doc.querySelector('[aria-label="Todo"]') as HTMLElement;
      expect(list.querySelector('[data-todo-row="0"]')?.textContent).toContain('設計を詰める');
      (doc.activeElement ?? doc.body).dispatchEvent(
        new window.KeyboardEvent('keydown', { key: 's', bubbles: true, cancelable: true }),
      );
      await tick();
      expect(doc.querySelector('[aria-label="Todo"]')).toBeNull();
      const options = posted.filter((m) => m.type === 'launchOptions').at(-1);
      deliver({
        type: 'reply',
        seq: options?.seq,
        ok: true,
        repos: [{ path: '/w/other', key: '/w/other', label: 'other', source: 'history' }],
      });
      await tick();
      const dialog = doc.querySelector('[aria-label="新規セッション"]') as HTMLElement;
      expect((dialog.querySelector('select') as HTMLSelectElement).value).toBe('/w/app');
      expect((dialog.querySelector('textarea') as HTMLTextAreaElement).value).toBe(
        '/gitlab-develop 設計を詰める',
      );
      (dialog.querySelector('form') as HTMLFormElement).requestSubmit();
      await tick();
      expect(posted.filter((m) => m.type === 'launch').at(-1)).toMatchObject({
        cwd: '/w/app',
        provider: 'claude',
        prompt: '',
        draft: '/gitlab-develop 設計を詰める',
      });
    });

    it('別のCLIのプリセットを選ぶと、入力欄へ入れる文のskillの呼び方もそのCLIに合わせる', async () => {
      const { window, posted, deliver, key } = boot(NOW);
      window.HTMLElement.prototype.scrollIntoView = () => undefined;
      await tick();
      deliver({ type: 'snapshot', snapshot: snapshot([]) });
      await tick();
      key('y');
      await tick();
      const doc = window.document;
      const todosRequest = posted.filter((m) => m.type === 'todos').at(-1);
      deliver({
        type: 'reply',
        seq: todosRequest?.seq,
        ok: true,
        todos: [todo({ provider: 'codex' })],
      });
      await tick();
      (doc.activeElement ?? doc.body).dispatchEvent(
        new window.KeyboardEvent('keydown', { key: 's', bubbles: true, cancelable: true }),
      );
      await tick();
      const providerChoices = {
        models: [],
        efforts: [],
        approvals: [],
        current: { model: '', effort: '', approval: '' },
      };
      const options = posted.filter((m) => m.type === 'launchOptions').at(-1);
      deliver({
        type: 'reply',
        seq: options?.seq,
        ok: true,
        repos: [{ path: '/w/app', key: '/w/app', label: 'app', source: 'history' }],
        choices: {
          providers: { codex: providerChoices, claude: providerChoices },
          presets: [{ name: 'cl', provider: 'claude', model: '', effort: '', approval: '' }],
          defaults: {},
        },
      });
      await tick();
      const dialog = doc.querySelector('[aria-label="新規セッション"]') as HTMLElement;
      const draft = (): string => (dialog.querySelector('textarea') as HTMLTextAreaElement).value;
      expect(draft()).toBe('$gitlab-develop 設計を詰める');
      const preset = dialog.querySelector('select[aria-label="プリセット"]') as HTMLSelectElement;
      preset.value = 'cl';
      preset.dispatchEvent(new window.Event('change', { bubbles: true }));
      await tick();
      expect(draft()).toBe('/gitlab-develop 設計を詰める');
      const request = posted.filter((m) => m.type === 'previewPreset').at(-1);
      expect(request).toMatchObject({ provider: 'claude', preset: 'cl', prompt: '' });
      expect(dialog.querySelector('button[type=submit]')?.hasAttribute('disabled')).toBe(true);
      deliver({
        type: 'reply',
        seq: request?.seq,
        ok: true,
        preview: {
          revision: 'a'.repeat(64),
          rows: [
            {
              key: 'sandbox',
              requested: 'read-only',
              effective: '指定なし',
              reason: '未対応',
              source: '未適用',
            },
            {
              key: 'model',
              requested: 'opus',
              effective: 'opus',
              reason: '',
              source: 'プリセット',
            },
          ],
        },
      });
      await tick();
      expect(dialog.textContent).toContain('read-only → 指定なし（未対応');
      expect(dialog.querySelector('details')?.open).toBe(false);
      (dialog.querySelector('form') as HTMLFormElement).requestSubmit();
      await tick();
      expect(posted.filter((m) => m.type === 'launch').at(-1)).toMatchObject({
        provider: 'claude',
        preset: 'cl',
        previewRevision: 'a'.repeat(64),
        draft: '/gitlab-develop 設計を詰める',
      });
    });
  });

  describe('定型文（Issue #2415）', () => {
    const tpl = (over: Record<string, unknown>) => ({
      id: 'p1',
      title: 'レビュー依頼',
      body: '/clear\n次の行',
      scope: 'personal',
      revision: 1,
      updatedAt: 0,
      ...over,
    });
    const listing = [tpl({}), tpl({ id: 'q1', scope: 'project', body: 'プロジェクトの本文' })];
    const buttonByText = (root: ParentNode, text: string): HTMLButtonElement =>
      [...root.querySelectorAll('button')].find((b) => b.textContent === text) as HTMLButtonElement;

    const open = async () => {
      const ctx = boot();
      await tick();
      ctx.deliver({ type: 'snapshot', snapshot: { ...snapshot([]), sessions: [runningSession] } });
      await tick();
      const doc = ctx.window.document;
      const input = doc.querySelector('textarea.composer-input') as HTMLTextAreaElement;
      input.value = 'abcdef';
      input.dispatchEvent(new ctx.window.Event('input', { bubbles: true }));
      await tick();
      input.setSelectionRange(2, 4);
      buttonByText(doc, '定型文…').click();
      await tick();
      const request = ctx.posted.filter((m) => m.type === 'templates').at(-1);
      expect(request).toMatchObject({ repoKey: '/w/app' });
      ctx.deliver({
        type: 'reply',
        seq: request?.seq,
        ok: true,
        templates: listing,
        templateRepo: '/w/app',
      });
      await tick();
      const dialog = doc.querySelector('[role="dialog"][aria-label="定型文"]') as HTMLElement;
      return { ...ctx, doc, input, dialog };
    };

    it('同名の個人用とプロジェクト用を範囲つきで並べ、選んだ本文を選択範囲へ挿入して取り消せる', async () => {
      const { doc, input, dialog, posted, deliver } = await open();
      const titles = [...dialog.querySelectorAll('.row-title')].map((e) => e.textContent);
      expect(titles).toEqual(['レビュー依頼（個人用）', 'レビュー依頼（プロジェクト用）']);
      (dialog.querySelectorAll('[role="option"]')[0] as HTMLElement).click();
      await tick();
      buttonByText(dialog, '挿入').click();
      await tick();
      // 挿入の直前に最新の版と照合する
      const check = posted.filter((m) => m.type === 'templates').at(-1);
      deliver({
        type: 'reply',
        seq: check?.seq,
        ok: true,
        templates: listing,
        templateRepo: '/w/app',
      });
      await tick();
      expect(input.value).toBe('ab/clear\n次の行ef');
      expect(doc.querySelector('[aria-label="定型文"]')).toBeNull();
      // 挿入だけで送信しない（スラッシュコマンドも実行しない）
      expect(posted.some((m) => m.action === 'send')).toBe(false);
      buttonByText(doc, '挿入を取り消す').click();
      await tick();
      expect(input.value).toBe('abcdef');
      expect(buttonByText(doc, '挿入を取り消す')).toBeUndefined();
    });

    type Opened = Awaited<ReturnType<typeof open>>;
    /** 開いて1件目を挿入し、照合の応答まで返す。 */
    const openAndInsert = async () => {
      const ctx = await open();
      buttonByText(ctx.dialog, '挿入').click();
      await tick();
      const check = ctx.posted.filter((m) => m.type === 'templates').at(-1);
      ctx.deliver({
        type: 'reply',
        seq: check?.seq,
        ok: true,
        templates: listing,
        templateRepo: '/w/app',
      });
      await tick();
      expect(ctx.input.value).toBe('ab/clear\n次の行ef');
      return ctx;
    };
    const ctrlZ = (ctx: Opened): void => {
      ctx.input.dispatchEvent(
        new ctx.window.KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true }),
      );
    };
    /** VS Codeのwebviewが後から走らせる標準の取り消し。文を`value`にし、選択範囲を先頭へ崩す。 */
    const nativeUndo = (ctx: Opened, value: string): void => {
      ctx.input.value = value;
      ctx.input.setSelectionRange(0, 0);
      ctx.input.dispatchEvent(
        new ctx.window.InputEvent('input', { inputType: 'historyUndo', bubbles: true }),
      );
    };
    const selection = (input: HTMLTextAreaElement) => [input.selectionStart, input.selectionEnd];

    it('Ctrl+Zで取り消した後に標準の取り消しが走っても、文と選択範囲を戻し直す', async () => {
      const ctx = await openAndInsert();
      const { window, input, posted } = ctx;
      ctrlZ(ctx);
      await tick();
      expect(input.value).toBe('abcdef');
      expect(selection(input)).toEqual([2, 4]);
      nativeUndo(ctx, 'abcdef');
      await tick();
      expect(input.value).toBe('abcdef');
      expect(selection(input)).toEqual([2, 4]);
      // その後の通常の入力・標準の取り消しはそのまま受ける
      input.value = 'abcdefg';
      input.dispatchEvent(
        new window.InputEvent('input', { inputType: 'insertText', bubbles: true }),
      );
      await tick();
      expect(input.value).toBe('abcdefg');
      nativeUndo(ctx, 'abcdef');
      await tick();
      expect(input.value).toBe('abcdef');
      expect(selection(input)).toEqual([0, 0]);
      expect(posted.some((m) => m.action === 'send')).toBe(false);
    });

    it('ボタンで取り消した後や、別のキーを押した後の標準の取り消しは奪わない', async () => {
      const button = await openAndInsert();
      buttonByText(button.doc, '挿入を取り消す').click();
      await tick();
      expect(button.input.value).toBe('abcdef');
      nativeUndo(button, 'abc');
      await tick();
      expect(button.input.value).toBe('abc');

      const key = await openAndInsert();
      ctrlZ(key);
      await tick();
      key.input.dispatchEvent(
        new key.window.KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }),
      );
      nativeUndo(key, 'abc');
      await tick();
      expect(key.input.value).toBe('abc');
    });

    it('Ctrl+Zの後でもblur・クリック・1秒の経過の後の標準の取り消しは奪わない', async () => {
      const events: Array<(ctx: Opened) => Promise<void>> = [
        async (ctx) => {
          ctx.input.dispatchEvent(new ctx.window.FocusEvent('blur'));
        },
        async (ctx) => {
          ctx.input.dispatchEvent(new ctx.window.Event('pointerdown', { bubbles: true }));
        },
        async () => {
          await vi.advanceTimersByTimeAsync(1100);
        },
      ];
      for (const happen of events) {
        const ctx = await openAndInsert();
        ctrlZ(ctx);
        await tick();
        await happen(ctx);
        nativeUndo(ctx, 'abc');
        await tick();
        expect(ctx.input.value).toBe('abc');
      }
    });

    it('挿入の後で指示欄を変えていたら、Ctrl+Zは標準の取り消しに任せる', async () => {
      const ctx = await openAndInsert();
      ctx.input.value = 'ab/clear\n次の行efX';
      ctx.input.dispatchEvent(
        new ctx.window.InputEvent('input', { inputType: 'insertText', bubbles: true }),
      );
      await tick();
      ctrlZ(ctx);
      nativeUndo(ctx, 'ab/clear\n次の行ef');
      await tick();
      expect(ctx.input.value).toBe('ab/clear\n次の行ef');
    });

    it('一覧を読んだ後に保存し直されていたら挿入しない', async () => {
      const { input, dialog, posted, deliver } = await open();
      buttonByText(dialog, '挿入').click();
      await tick();
      const check = posted.filter((m) => m.type === 'templates').at(-1);
      deliver({
        type: 'reply',
        seq: check?.seq,
        ok: true,
        templates: [tpl({ revision: 2 }), listing[1]],
        templateRepo: '/w/app',
      });
      await tick();
      expect(input.value).toBe('abcdef');
      expect(dialog.textContent).toContain('別の画面で保存し直されました');
    });

    it('照合の応答を待つ間に閉じたら、届いた応答では挿入しない', async () => {
      const { window, doc, input, dialog, posted, deliver } = await open();
      buttonByText(dialog, '挿入').click();
      await tick();
      dialog.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await tick();
      expect(doc.querySelector('[aria-label="定型文"]')).toBeNull();
      const check = posted.filter((m) => m.type === 'templates').at(-1);
      deliver({
        type: 'reply',
        seq: check?.seq,
        ok: true,
        templates: listing,
        templateRepo: '/w/app',
      });
      await tick();
      expect(input.value).toBe('abcdef');
    });

    it('削除は2回押したときだけ送り、英字キーは背後の画面へ届けない', async () => {
      const { window, dialog, posted } = await open();
      const remove = buttonByText(dialog, '削除');
      remove.click();
      await tick();
      expect(posted.some((m) => m.type === 'templateDelete')).toBe(false);
      buttonByText(dialog, 'もう一度押すと削除').click();
      await tick();
      expect(posted.filter((m) => m.type === 'templateDelete').at(-1)).toMatchObject({
        repoKey: '/w/app',
        id: 'p1',
        scope: 'personal',
        revision: 1,
      });
      // ボタンの上の`n`（新規起動のキー）で新規起動の画面を開かない
      buttonByText(dialog, '閉じる').dispatchEvent(
        new window.KeyboardEvent('keydown', { key: 'n', bubbles: true }),
      );
      await tick();
      expect(posted.some((m) => m.type === 'launchOptions')).toBe(false);
    });

    it('保存が競合したら両方を並べ、上書きは保存されている版を指定して保存し直す', async () => {
      const { window, dialog, posted, deliver } = await open();
      buttonByText(dialog, '編集…').click();
      await tick();
      const body = dialog.querySelector('.template-form textarea') as HTMLTextAreaElement;
      body.value = '自分の編集';
      body.dispatchEvent(new window.Event('input', { bubbles: true }));
      await tick();
      buttonByText(dialog, '保存').click();
      await tick();
      const save = posted.filter((m) => m.type === 'templateSave').at(-1);
      expect(save).toMatchObject({
        repoKey: '/w/app',
        template: { id: 'p1', revision: 1, body: '自分の編集', scope: 'personal' },
      });
      const stored = tpl({ revision: 2, body: '別の画面の本文' });
      deliver({
        type: 'reply',
        seq: save?.seq,
        ok: false,
        error: '定型文は別の画面で保存し直されました',
        templateConflict: stored,
        templates: [stored, listing[1]],
        templateRepo: '/w/app',
      });
      await tick();
      const compare = dialog.querySelector('.template-compare') as HTMLElement;
      expect(compare.textContent).toContain('別の画面の本文');
      expect(compare.textContent).toContain('自分の編集');
      buttonByText(dialog, '自分の編集で上書きする').click();
      await tick();
      expect(posted.filter((m) => m.type === 'templateSave').at(-1)).toMatchObject({
        template: { id: 'p1', revision: 2, body: '自分の編集' },
      });
    });
  });

  describe('参照資料（Issue #2416）', () => {
    const ref = {
      id: 'r1',
      title: '設計メモ',
      body: '本文',
      source: { kind: 'manual', label: 'メモ' },
      allowed: [{ kind: 'conversation', provider: 'codex', threadId: 't1' }],
      expiresAt: Date.now() + 24 * 60 * 60 * 1000,
      revision: 1,
      updatedAt: 0,
      uses: [],
    };
    const citation = '[[ref:r1@1]] 設計メモ\n本文\n[[/ref:r1]]\n';
    const buttonByText = (root: ParentNode, text: string): HTMLButtonElement =>
      [...root.querySelectorAll('button')].find((b) => b.textContent === text) as HTMLButtonElement;

    const open = async (value: string, caret: number) => {
      const ctx = boot();
      await tick();
      ctx.deliver({ type: 'snapshot', snapshot: { ...snapshot([]), sessions: [runningSession] } });
      await tick();
      const doc = ctx.window.document;
      const input = doc.querySelector('textarea.composer-input') as HTMLTextAreaElement;
      input.value = value;
      input.dispatchEvent(new ctx.window.Event('input', { bubbles: true }));
      await tick();
      input.setSelectionRange(caret, caret);
      buttonByText(doc, '参照資料…').click();
      await tick();
      // 一覧はこの会話で使えるものだけを頼む
      const request = ctx.posted.filter((m) => m.type === 'references').at(-1);
      expect(request).toMatchObject({ usableBy: { provider: 'codex', threadId: 't1' } });
      ctx.deliver({ type: 'reply', seq: request?.seq, ok: true, references: [ref] });
      await tick();
      const dialog = doc.querySelector('[role="dialog"][aria-label="参照資料"]') as HTMLElement;
      return { ...ctx, doc, input, dialog };
    };

    it('ホストが照合した引用を行頭へ挿入し、送信はしない', async () => {
      const { doc, input, dialog, posted, deliver } = await open('前置き後書き', 3);
      buttonByText(dialog, '挿入').click();
      await tick();
      const cite = posted.filter((m) => m.type === 'referenceCite').at(-1);
      expect(cite).toMatchObject({ provider: 'codex', threadId: 't1', id: 'r1', revision: 1 });
      deliver({ type: 'reply', seq: cite?.seq, ok: true, citation });
      await tick();
      // 行の途中なので、境界行が行頭に来るよう改行を前に足す
      expect(input.value).toBe(`前置き\n${citation}後書き`);
      expect(doc.querySelector('[aria-label="参照資料"]')).toBeNull();
      expect(posted.some((m) => m.action === 'send')).toBe(false);
    });

    it('ホストが断った挿入は指示欄を変えずに理由を出す', async () => {
      const { input, dialog, posted, deliver } = await open('abc', 3);
      buttonByText(dialog, '挿入').click();
      await tick();
      const cite = posted.filter((m) => m.type === 'referenceCite').at(-1);
      deliver({
        type: 'reply',
        seq: cite?.seq,
        ok: false,
        error: 'この会話では使えない参照資料です（共有の取消・期限切れ・共有先の外）',
        references: [],
      });
      await tick();
      expect(input.value).toBe('abc');
      expect(dialog.querySelector('[role="alert"]')?.textContent).toContain('この会話では使えない');
    });

    it('送信前の照合で引用が外されたら、指示欄を外した下書きに置き換える', async () => {
      const { window, doc, posted, deliver } = await open('', 0);
      buttonByText(doc.querySelector('[aria-label="参照資料"]') as HTMLElement, '閉じる').click();
      await tick();
      const input = doc.querySelector('textarea.composer-input') as HTMLTextAreaElement;
      input.focus();
      input.value = `前置き\n${citation}後書き`;
      input.dispatchEvent(new window.Event('input', { bubbles: true }));
      await tick();
      input.dispatchEvent(
        new window.KeyboardEvent('keydown', {
          key: 'Enter',
          ctrlKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
      await tick();
      const send = posted.find((m) => m.action === 'send');
      expect(send).toMatchObject({ text: `前置き\n${citation}後書き` });
      deliver({
        type: 'controlResult',
        seq: send?.seq,
        ok: false,
        error: '送信を止め、使えない引用を下書きから外しました: 「設計メモ」（共有の取消）',
        citationDraft: '前置き\n後書き',
        citationsRemoved: [{ id: 'r1', title: '設計メモ', reason: 'revoked' }],
      });
      await tick();
      expect(input.value).toBe('前置き\n後書き');
      expect(doc.body.textContent).toContain('使えない引用を下書きから外しました');
    });
  });
});
