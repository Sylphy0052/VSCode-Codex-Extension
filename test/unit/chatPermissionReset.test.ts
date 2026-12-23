import { describe, expect, it } from 'vitest';
import { ChatSession } from '../../src/appserver/chatSession';
import type { AppServerConnection } from '../../src/appserver/connection';
import { emptyConfig, type CodexConfig } from '../../src/codex/types';
import type { Logger } from '../../src/log';

/**
 * 権限を絞る設定変更が、開いている会話へ効くこと（Issue #2692）。
 *
 * 偽のapp-serverは、本物と同じく「一度送った権限を以降のターンでも使う」。確かめるのは
 * 送った項目ではなく、各ターンで実際に効いた権限にする。
 */

type Json = Record<string, unknown>;

interface Permissions {
  approvalPolicy: unknown;
  approvalsReviewer: unknown;
  sandbox: Json;
  activePermissionProfile: { id: string } | null;
}

const READ_ONLY = { type: 'readOnly', networkAccess: false };
const WORKSPACE = { type: 'workspaceWrite', writableRoots: [], networkAccess: false };
const FULL = { type: 'dangerFullAccess' };

const permissions = (over: Partial<Permissions> = {}): Permissions => ({
  approvalPolicy: 'on-request',
  approvalsReviewer: 'user',
  sandbox: READ_ONLY,
  activePermissionProfile: null,
  ...over,
});

const LOOSE = permissions({ approvalPolicy: 'never', sandbox: FULL });
const LOOSE_CONFIG = { sandbox: 'danger-full-access', approvalMode: 'never' };

const SANDBOX_BY_MODE: Record<string, Json> = {
  'read-only': READ_ONLY,
  'workspace-write': WORKSPACE,
  'danger-full-access': FULL,
};

const config = (over: Partial<CodexConfig> = {}): CodexConfig => ({ ...emptyConfig, ...over });

const flush = (): Promise<void> => new Promise((done) => setTimeout(done, 0));

function setup(defaults: Permissions, stored: Permissions = defaults, extra: Json = {}) {
  const sent: { method: string; params: Json }[] = [];
  /** `turn/start`ごとの、実際に効いた権限。 */
  const turns: Permissions[] = [];
  const threads = new Map<string, Permissions>([['old', stored]]);
  const state = {
    defaults,
    failProbe: false,
    failTurn: false,
    /** 設定すると、既定の問い合わせがこれを待つ。 */
    gate: undefined as Promise<void> | undefined,
    /** 設定すると、再開の応答がこれを待つ。 */
    resumeGate: undefined as Promise<void> | undefined,
  };

  const override = (current: Permissions, params: Json): Permissions => {
    const profile = params['permissions'];
    const mode = params['sandbox'];
    const given = (params['sandboxPolicy'] ??
      (typeof mode === 'string' ? SANDBOX_BY_MODE[mode] : undefined)) as Json | undefined;
    // 本物は、省かれた項目を既定で埋めて返す
    const sandbox = given?.['type'] === 'readOnly' ? { ...READ_ONLY, ...given } : given;
    if (profile !== undefined && sandbox !== undefined) {
      throw new Error('`permissions` cannot be combined with `sandboxPolicy`');
    }
    return {
      approvalPolicy: params['approvalPolicy'] ?? current.approvalPolicy,
      approvalsReviewer: params['approvalsReviewer'] ?? current.approvalsReviewer,
      ...(profile !== undefined
        ? {
            sandbox: state.defaults.sandbox,
            activePermissionProfile: { id: profile as string },
          }
        : sandbox !== undefined
          ? { sandbox, activePermissionProfile: null }
          : {
              sandbox: current.sandbox,
              activePermissionProfile: current.activePermissionProfile,
            }),
    };
  };

  const connection = {
    async ensureStarted() {
      return undefined;
    },
    async request(method: string, raw: unknown) {
      const params = (raw ?? {}) as Json;
      sent.push({ method, params });
      if (method === 'thread/start') {
        const isProbe = params['ephemeral'] === true;
        if (isProbe) {
          await state.gate;
          if (state.failProbe) throw new Error('probe failed');
        }
        const id = isProbe ? 'probe' : 'new';
        const opened = override(state.defaults, params);
        threads.set(id, opened);
        return { result: { ...opened, ...extra, cwd: '/w', thread: { id } } };
      }
      if (method === 'thread/resume') {
        await state.resumeGate;
        const id = params['threadId'] as string;
        const opened = override(threads.get(id) ?? stored, params);
        threads.set(id, opened);
        return { result: { ...opened, ...extra, cwd: '/w', thread: { id } } };
      }
      if (method === 'turn/start') {
        if (state.failTurn) throw new Error('turn failed');
        const id = params['threadId'] as string;
        const next = override(threads.get(id) ?? stored, params);
        threads.set(id, next);
        turns.push(next);
        return { result: { turn: { id: `turn-${turns.length}` } } };
      }
      if (method === 'thread/settings/update') {
        const id = params['threadId'] as string;
        threads.set(id, override(threads.get(id) ?? stored, params));
      }
      if (method === 'review/start') {
        // 本物と同じく権限を受け取らず、スレッドに残っている値で動く
        turns.push(threads.get(params['threadId'] as string) ?? stored);
        return { result: { reviewThreadId: params['threadId'] } };
      }
      return { result: {} };
    },
  } as unknown as AppServerConnection;
  const log = { info() {}, warn() {}, error() {} } as unknown as Logger;
  const session = new ChatSession(connection, log, () => undefined);
  const probes = () =>
    sent.filter((s) => s.method === 'thread/start' && s.params['ephemeral'] === true);
  const notices = () =>
    session.getState().items.filter((i) => i.detail?.includes('確かめられなかった') === true);
  return { session, sent, turns, state, probes, notices };
}

const lastTurnParams = (sent: { method: string; params: Json }[]): Json | undefined =>
  sent.filter((s) => s.method === 'turn/start').at(-1)?.params;

const PERMISSION_KEYS = ['sandboxPolicy', 'permissions', 'approvalPolicy', 'approvalsReviewer'];

const expectNoPermissions = (params: Json | undefined): void => {
  expect(Object.keys(params ?? {}).filter((key) => PERMISSION_KEYS.includes(key))).toEqual([]);
};

describe('明示した権限を空へ戻す', () => {
  it.each<[string, Partial<CodexConfig>]>([
    ['サンドボックスと承認', LOOSE_CONFIG],
    ['サンドボックスだけ', { sandbox: 'danger-full-access' }],
    ['承認だけ', { approvalMode: 'never' }],
    ['承認の確認役', { approvalsReviewer: 'auto_review' }],
    ['全承認', { bypassApprovalsAndSandbox: true }],
  ])('%s: 次のターンにCLIの既定へ戻し、それ以降は送らない', async (_name, over) => {
    const { session, sent, turns, probes } = setup(permissions());
    await session.start('/w', config(over));
    await session.send('1', config(over));
    expect(turns[0]).not.toEqual(permissions());

    await session.send('2', config());
    expect(turns[1]).toEqual(permissions());
    expect(probes()).toHaveLength(1);

    await session.send('3', config());
    expect(turns[2]).toEqual(permissions());
    expectNoPermissions(lastTurnParams(sent));
    expect(probes()).toHaveLength(1);
  });

  it('途中で変えた値も戻す', async () => {
    const { session, turns } = setup(permissions({ sandbox: WORKSPACE }));
    await session.start('/w', config());
    await session.send('1', config());
    await session.send('2', config(LOOSE_CONFIG));
    expect(turns[1]).toEqual(LOOSE);
    await session.send('3', config());
    expect(turns[2]).toEqual(permissions({ sandbox: WORKSPACE }));
  });

  it('片方だけ空へ戻すと、もう片方は設定の値のまま', async () => {
    const { session, turns } = setup(permissions());
    await session.start('/w', config(LOOSE_CONFIG));
    await session.send('1', config(LOOSE_CONFIG));
    await session.send('2', config({ sandbox: 'workspace-write' }));
    expect(turns[1]?.approvalPolicy).toBe('on-request');
    expect(turns[1]?.sandbox).toEqual({ type: 'workspaceWrite' });
  });

  it('調べるスレッドは会話と同じ作業フォルダで始め、権限を渡さず、後で購読を外す', async () => {
    const { session, sent, probes } = setup(permissions());
    await session.start('/w', config(LOOSE_CONFIG));
    await session.send('1', config());
    expect(probes()[0]?.params).toEqual({ ephemeral: true, cwd: '/w' });
    expect(sent.filter((s) => s.method === 'thread/unsubscribe').map((s) => s.params)).toEqual([
      { threadId: 'probe' },
    ]);
  });

  it('名前付きの権限プロファイルが既定なら、プロファイルとして戻す', async () => {
    // `SandboxPolicy`で送ると、読ませないパスなどの制限が落ちる
    const defaults = permissions({
      sandbox: WORKSPACE,
      activePermissionProfile: { id: 'strict' },
    });
    const { session, turns } = setup(defaults);
    await session.start('/w', config(LOOSE_CONFIG));
    await session.send('1', config(LOOSE_CONFIG));
    await session.send('2', config());
    expect(turns[1]).toEqual(defaults);
  });

  it('ローカルの会話では、同じ提供元とモデルを添えて調べる', async () => {
    const local = { modelProvider: 'agent_local_gpu', model: 'm' };
    const { session, probes } = setup(permissions(), LOOSE, local);
    await session.resume('old', '/w');
    await session.send('1', config());
    expect(probes()[0]?.params).toMatchObject(local);
  });

  it('戻す送信に失敗したら、次の送信で戻し直す', async () => {
    const { session, turns, state } = setup(permissions());
    await session.start('/w', config(LOOSE_CONFIG));
    await session.send('1', config(LOOSE_CONFIG));
    state.failTurn = true;
    await expect(session.send('2', config())).rejects.toThrow('turn failed');
    expect(session.getState().busy).toBe(false);
    state.failTurn = false;
    await session.send('3', config());
    expect(turns.at(-1)).toEqual(permissions());
  });

  it('共通画面の送信（startConversationTurn）でも戻す', async () => {
    const { session, turns } = setup(permissions());
    await session.start('/w', config(LOOSE_CONFIG));
    await session.startConversationTurn('1', config(LOOSE_CONFIG));
    await session.startConversationTurn('2', config());
    expect(turns[1]).toEqual(permissions());
  });
});

describe('設定が空のまま変わらない会話', () => {
  it('新しく始めた会話では、送る内容も通信も増えない', async () => {
    const { session, sent, probes } = setup(LOOSE);
    await session.start('/w', config());
    await session.send('1', config());
    await session.send('2', config());
    expectNoPermissions(lastTurnParams(sent));
    expect(probes()).toHaveLength(0);
  });
});

describe('再開・分岐した会話', () => {
  it.each([
    ['サンドボックスも承認も緩い', LOOSE, permissions({ sandbox: WORKSPACE })],
    [
      'ネットワークだけ緩い',
      permissions({ sandbox: { ...WORKSPACE, networkAccess: true } }),
      permissions({ sandbox: WORKSPACE }),
    ],
    [
      '書ける場所が余分にある',
      permissions({ sandbox: { ...WORKSPACE, writableRoots: ['/x'] } }),
      permissions({ sandbox: WORKSPACE }),
    ],
    ['承認の確認役だけ緩い', permissions({ approvalsReviewer: 'auto_review' }), permissions()],
    [
      '承認だけ緩い',
      permissions({ sandbox: WORKSPACE, approvalPolicy: 'never' }),
      permissions({ sandbox: WORKSPACE }),
    ],
  ])('%s: 最初のターンで既定へ下げる', async (_name, stored, defaults) => {
    const { session, sent, turns, probes } = setup(defaults, stored);
    await session.resume('old', '/w');
    await session.send('1', config());
    expect(turns[0]).toEqual(defaults);
    await session.send('2', config());
    expectNoPermissions(lastTurnParams(sent));
    expect(probes()).toHaveLength(1);
  });

  it.each([
    ['読み取り専用', permissions(), permissions({ approvalPolicy: 'never', sandbox: FULL })],
    [
      '読み取り専用・承認なし',
      permissions({ approvalPolicy: 'never' }),
      permissions({ sandbox: WORKSPACE }),
    ],
    ['都度承認', permissions({ approvalPolicy: 'untrusted' }), permissions()],
    ['既定と同じ', LOOSE, LOOSE],
  ])('既定より緩くない（%s）: 変えない', async (_name, stored, defaults) => {
    const { session, sent, turns } = setup(defaults, stored);
    await session.resume('old', '/w');
    await session.send('1', config());
    await session.send('2', config());
    expect(turns).toEqual([stored, stored]);
    expectNoPermissions(lastTurnParams(sent));
  });

  it('読み取り専用で引き継いだ「承認なし」は、書ける設定にした時点で既定へ下げる', async () => {
    const { session, turns } = setup(permissions(), permissions({ approvalPolicy: 'never' }));
    await session.resume('old', '/w');
    await session.send('1', config());
    expect(turns[0]?.approvalPolicy).toBe('never');
    await session.send('2', config({ sandbox: 'danger-full-access' }));
    expect(turns[1]).toMatchObject({ approvalPolicy: 'on-request', sandbox: FULL });
  });

  it('既定が名前付きのプロファイルなら、同じ段階でもプロファイルへそろえる', async () => {
    const defaults = permissions({
      sandbox: WORKSPACE,
      activePermissionProfile: { id: 'strict' },
    });
    const { session, turns } = setup(defaults, permissions({ sandbox: WORKSPACE }));
    await session.resume('old', '/w');
    await session.send('1', config());
    expect(turns[0]).toEqual(defaults);
  });

  it('分岐した会話も下げる', async () => {
    const { session, turns } = setup(permissions(), LOOSE);
    session.loadForkedThread({ ...LOOSE, cwd: '/w', thread: { id: 'old' } });
    await session.send('1', config());
    expect(turns[0]).toEqual(permissions());
  });

  it('設定に値があれば、既定を調べずにその値を送る', async () => {
    const { session, turns, probes } = setup(permissions(), LOOSE);
    await session.resume('old', '/w');
    const explicit = config({
      sandbox: 'workspace-write',
      approvalMode: 'untrusted',
      approvalsReviewer: 'user',
    });
    await session.send('1', explicit);
    expect(turns[0]).toMatchObject({
      approvalPolicy: 'untrusted',
      sandbox: { type: 'workspaceWrite' },
    });
    expect(probes()).toHaveLength(0);
  });
});

describe('既定を調べられないとき', () => {
  it('読み取り専用・都度承認で送って知らせ、次のターンで調べ直す', async () => {
    const defaults = permissions({ sandbox: WORKSPACE, approvalPolicy: 'untrusted' });
    const { session, turns, state, notices } = setup(defaults, LOOSE);
    state.failProbe = true;
    await session.resume('old', '/w');
    await session.send('1', config());
    await session.send('2', config());
    expect(turns).toEqual([permissions(), permissions()]);
    // 毎ターンは繰り返さない
    expect(notices()).toHaveLength(1);

    state.failProbe = false;
    await session.send('3', config());
    expect(turns[2]).toEqual(defaults);
  });

  it('既定より厳しかった会話は、調べ直せたら元の権限へ戻る', async () => {
    const stored = permissions({ sandbox: WORKSPACE });
    const { session, turns, state } = setup(LOOSE, stored);
    state.failProbe = true;
    await session.resume('old', '/w');
    await session.send('1', config());
    expect(turns[0]).toEqual(permissions());
    state.failProbe = false;
    await session.send('2', config());
    expect(turns[1]).toEqual(stored);
  });
});

describe('いまの権限のほうが厳しいとき', () => {
  const strict = permissions({
    approvalPolicy: 'untrusted',
    activePermissionProfile: { id: 'strict' },
  });

  it('既定を調べられなくても緩めない', async () => {
    const { session, turns, state, notices } = setup(LOOSE, strict);
    state.failProbe = true;
    await session.resume('old', '/w');
    await session.send('1', config());
    expect(turns).toEqual([strict]);
    expect(notices()).toHaveLength(1);
  });

  it('明示した厳しい値を空へ戻して既定を調べられなくても緩めない', async () => {
    const over = { sandbox: 'read-only', approvalMode: 'untrusted' };
    const { session, turns, state } = setup(LOOSE);
    state.failProbe = true;
    await session.start('/w', config(over));
    await session.send('1', config(over));
    await session.send('2', config());
    expect(turns[1]).toEqual(permissions({ approvalPolicy: 'untrusted' }));
  });

  it.each<[string, Partial<CodexConfig>]>([
    ['設定の値', LOOSE_CONFIG],
    ['全承認', { bypassApprovalsAndSandbox: true }],
  ])('緩い値（%s）の送信に失敗した後に空へ戻すと、元の値を送り直す', async (_name, over) => {
    const stored = permissions({ approvalPolicy: 'untrusted' });
    const { session, sent, turns, state } = setup(LOOSE, stored);
    await session.resume('old', '/w');
    state.failTurn = true;
    await expect(session.send('1', config(over))).rejects.toThrow('turn failed');
    state.failTurn = false;
    await session.send('2', config());
    expect(turns).toEqual([stored]);
    // 失敗した送信が届いていたかは判らないので、残っている値に頼らず送る
    expect(lastTurnParams(sent)).toMatchObject({
      approvalPolicy: 'untrusted',
      sandboxPolicy: { type: 'readOnly' },
    });
  });

  it('同じ名前のプロファイルでも、引き継いだ中身が緩ければ既定へ下げる', async () => {
    const defaults = permissions({
      sandbox: WORKSPACE,
      activePermissionProfile: { id: 'strict' },
    });
    const stored = { ...defaults, sandbox: { ...WORKSPACE, networkAccess: true } };
    const { session, turns } = setup(defaults, stored);
    await session.resume('old', '/w');
    await session.send('1', config());
    expect(turns).toEqual([defaults]);
  });
});

describe('レビュー', () => {
  const TARGET = { type: 'uncommittedChanges' } as const;

  it.each<[string, Partial<CodexConfig>, Permissions]>([
    ['空へ戻した', {}, permissions({ sandbox: WORKSPACE })],
    [
      '読み取り専用・都度承認へ変えた',
      { sandbox: 'read-only', approvalMode: 'untrusted' },
      permissions({ approvalPolicy: 'untrusted' }),
    ],
  ])('%s直後のレビューも、変えた後の権限で動く', async (_name, over, expected) => {
    const { session, turns } = setup(permissions({ sandbox: WORKSPACE }));
    await session.start('/w', config(LOOSE_CONFIG));
    await session.send('1', config(LOOSE_CONFIG));
    await session.startReview(TARGET, 'inline', config(over));
    expect(turns).toEqual([LOOSE, expected]);
  });

  it('設定が空のまま変わらない会話では、通信を増やさない', async () => {
    const { session, sent, probes } = setup(permissions());
    await session.start('/w', config());
    await session.startReview(TARGET, 'inline', config());
    expect(probes()).toHaveLength(0);
    expect(sent.map((s) => s.method)).not.toContain('thread/settings/update');
  });
});

describe('既定を調べている間', () => {
  function gated() {
    const context = setup(permissions());
    let open = (): void => undefined;
    context.state.gate = new Promise<void>((done) => {
      open = done;
    });
    return { ...context, open: () => open() };
  }

  it('応答中として扱い、続けて送った発言の順番を変えない', async () => {
    const { session, sent, turns, probes, open } = gated();
    await session.start('/w', config(LOOSE_CONFIG));
    const first = session.send('1', config());
    expect(session.getState().busy).toBe(true);
    // 2つ目は既定を調べる必要が無いが、1つ目を追い越さない
    const second = session.send('2', config({ ...LOOSE_CONFIG, approvalsReviewer: 'user' }));
    await flush();
    expect(turns).toHaveLength(0);
    open();
    await Promise.all([first, second]);
    const texts = sent
      .filter((s) => s.method === 'turn/start')
      .map((s) => JSON.stringify(s.params['input']));
    expect(texts[0]).toContain('"1"');
    expect(texts[1]).toContain('"2"');
    expect(probes()).toHaveLength(1);

    // 1つ目の成功で「既定へ戻した」と記録すると、2つ目の緩い値が残る
    await session.send('3', config());
    expect(turns[2]).toEqual(permissions());
  });

  it('送信を止める条件が立ったら送らない', async () => {
    const { session, turns, open } = gated();
    await session.start('/w', config(LOOSE_CONFIG));
    const sending = session.send('1', config());
    session.sendGuard = () => '送れません';
    open();
    await expect(sending).rejects.toThrow('送れません');
    expect(turns).toHaveLength(0);
    expect(session.getState().busy).toBe(false);
  });

  it.each<[string, (session: ChatSession) => void]>([
    ['停止', (session) => void session.interrupt()],
    ['画面を閉じる操作', (session) => session.dispose()],
  ])('%sをしたら、応答を待たずに取りやめる', async (_name, stop) => {
    const { session, turns, open } = gated();
    await session.start('/w', config(LOOSE_CONFIG));
    const sending = session.send('1', config());
    stop(session);
    await expect(sending).rejects.toThrow('停止したため');
    expect(session.getState().busy).toBe(false);
    open();
    await flush();
    expect(turns).toHaveLength(0);

    await session.send('2', config());
    expect(turns).toEqual([permissions()]);
  });

  it('同じ会話を読み込み直したら送らない', async () => {
    const { session, turns, open } = gated();
    const id = await session.start('/w', config(LOOSE_CONFIG));
    const sending = session.send('1', config());
    const outcome = expect(sending).rejects.toThrow('読み込み直された');
    await session.resume(id, '/w');
    await outcome;
    open();
    await flush();
    expect(turns).toHaveLength(0);
  });

  it('会話が切り替わったら送らない', async () => {
    const { session, turns, open } = gated();
    await session.start('/w', config(LOOSE_CONFIG));
    const sending = session.send('1', config());
    await session.resume('old', '/w');
    open();
    await expect(sending).rejects.toThrow('会話が切り替わった');
    expect(turns).toHaveLength(0);
  });
});

describe('会話を読み込んでいる間', () => {
  function loading() {
    const context = setup(permissions(), LOOSE);
    let open = (): void => undefined;
    context.state.resumeGate = new Promise<void>((done) => {
      open = done;
    });
    const resuming = context.session.resume('old', '/w');
    return { ...context, resuming, open: () => open() };
  }

  it('引き継いだ権限が判るまで待ってから、既定へ下げて送る', async () => {
    const { session, turns, resuming, open } = loading();
    const sending = session.send('1', config());
    await flush();
    expect(turns).toHaveLength(0);
    open();
    await Promise.all([resuming, sending]);
    expect(turns).toEqual([permissions()]);
  });

  it('停止したら送らない', async () => {
    const { session, turns, resuming, open } = loading();
    const sending = session.send('1', config());
    void session.interrupt();
    open();
    await expect(sending).rejects.toThrow('停止したため');
    await resuming;
    expect(turns).toHaveLength(0);
  });
});

describe('計画モードとの組み合わせ', () => {
  it('計画モードで送った発言は、待つ間に計画モードを抜けても読み取り専用で送る', async () => {
    const { session, turns, state } = setup(permissions({ sandbox: WORKSPACE }));
    let open = (): void => undefined;
    state.gate = new Promise<void>((done) => {
      open = done;
    });
    await session.start('/w', config(LOOSE_CONFIG));
    const first = session.send('1', config());
    session.setPlanMode(true);
    const second = session.send('2', config());
    session.setPlanMode(false);
    open();
    await Promise.all([first, second]);
    expect(turns[1]?.sandbox).toEqual(READ_ONLY);
  });

  it('抜けた最初のターンから、設定の承認方針を使う', async () => {
    const { session, turns } = setup(permissions({ approvalPolicy: 'never', sandbox: WORKSPACE }));
    await session.start('/w', config());
    session.setPlanMode(true);
    await session.send('計画', config());
    expect(turns[0]).toMatchObject({ approvalPolicy: 'never', sandbox: { type: 'readOnly' } });
    session.setPlanMode(false);
    await session.send('実装', config({ approvalMode: 'untrusted' }));
    expect(turns[1]).toEqual(permissions({ approvalPolicy: 'untrusted', sandbox: WORKSPACE }));
  });

  it('緩い値で始めた会話も、計画中に空へ戻せば既定で再開する', async () => {
    const { session, turns, probes } = setup(permissions({ sandbox: WORKSPACE }));
    await session.start('/w', config(LOOSE_CONFIG));
    session.setPlanMode(true);
    await session.send('計画', config());
    expect(probes()).toHaveLength(0);
    session.setPlanMode(false);
    await session.send('実装', config());
    expect(turns[1]).toEqual(permissions({ sandbox: WORKSPACE }));
  });

  it('再開した緩い会話は、計画モードを挟んでも既定へ下げる', async () => {
    const { session, turns } = setup(permissions({ sandbox: WORKSPACE }), LOOSE);
    await session.resume('old', '/w');
    session.setPlanMode(true);
    await session.send('計画', config());
    session.setPlanMode(false);
    await session.send('実装', config());
    expect(turns[1]).toEqual(permissions({ sandbox: WORKSPACE }));
  });
});
