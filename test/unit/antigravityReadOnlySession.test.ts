import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  AntigravityReadOnlySession,
  CONTINUE_PROMPT,
  type ReviewPort,
  type ReviewTurn,
} from '../../src/antigravity/readOnlySession';
import { findPermissionGrant, jailArgs } from '../../src/antigravity/reviewJail';

const chunk = (text: string) => ({
  sessionUpdate: 'agent_message_chunk',
  content: { type: 'text', text },
});
const tool = { sessionUpdate: 'tool_call', toolCallId: 't', title: 'ls' };
const request = {
  options: [
    { kind: 'allow_once', optionId: 'yes' },
    { kind: 'reject_once', optionId: 'no' },
  ],
};
const done: ReviewTurn = { stopReason: 'end_turn', totalTokens: 10 };

function setup(
  reply: (session: AntigravityReadOnlySession, count: number) => ReviewTurn | Promise<ReviewTurn>,
  port: Partial<ReviewPort> = {},
) {
  const sent: string[] = [];
  const cancel = vi.fn();
  const session: AntigravityReadOnlySession = new AntigravityReadOnlySession({
    sessionId: 's',
    mode: () => 'default',
    blocked: () => undefined,
    cancel,
    prompt: (text) => {
      sent.push(text);
      return Promise.resolve(reply(session, sent.length));
    },
    ...port,
  });
  return { session, sent, cancel, ask: () => session.ask('依頼', { timeoutMs: 1000 }) };
}

describe('Antigravityの変更を拒否する会話（Issue #2636）', () => {
  it('最後のツールの呼び出しより後の本文を結果にする', async () => {
    const t = setup((session) => {
      session.observe(chunk('まず読みます'));
      session.observe(tool);
      session.observe(chunk('指摘'));
      session.observe(chunk('なし'));
      return done;
    });
    await expect(t.ask()).resolves.toEqual({ ok: true, text: '指摘なし', totalTokens: 10 });
    expect(t.sent).toEqual(['依頼']);
  });

  it('子の操作が本文の途中に届いても、結果の本文を捨てない（Issue #2713）', async () => {
    const child = '00000002-0000-4000-8000-000000000000:call_1';
    const t = setup((session) => {
      session.observe(chunk('指摘'));
      session.observe({ ...tool, toolCallId: child });
      session.observe(chunk('なし'));
      return done;
    });
    await expect(t.ask()).resolves.toMatchObject({ ok: true, text: '指摘なし' });
  });

  it('承認の要求は許可の選択肢があっても断り、数える', () => {
    const { session } = setup(() => done);
    expect(session.deny(request)).toBe('no');
    expect(session.deny({ options: [{ kind: 'allow_once', optionId: 'yes' }] })).toBeUndefined();
    expect(session.deniedCount()).toBe(2);
  });

  it('拒否で途切れたら1回だけ続けさせ、トークンを合計する', async () => {
    const t = setup((session, count) => {
      if (count === 1) {
        session.observe(chunk('一覧を見ます'));
        session.observe(tool);
        session.deny(request);
      } else session.observe(chunk('指摘なし'));
      return done;
    });
    await expect(t.ask()).resolves.toEqual({ ok: true, text: '指摘なし', totalTokens: 20 });
    expect(t.sent).toEqual(['依頼', CONTINUE_PROMPT]);
  });

  it('続けさせてもまた途切れたら、3回目は送らずに失敗する', async () => {
    const t = setup((session) => {
      session.observe(tool);
      session.deny(request);
      return done;
    });
    await expect(t.ask()).resolves.toMatchObject({ ok: false, kind: 'failed' });
    expect(t.sent).toHaveLength(2);
  });

  it('続行の指示を送る前にモードが変わっていたら、2回目を送らない', async () => {
    let mode = 'default';
    const t = setup(
      (session) => {
        session.observe(tool);
        session.deny(request);
        mode = 'accept-edits';
        return done;
      },
      { mode: () => mode },
    );
    await expect(t.ask()).resolves.toMatchObject({ ok: false, kind: 'failed' });
    expect(t.sent).toEqual(['依頼']);
  });

  it('拒否の後に本文を出して終わったら、続けさせずにその本文を結果にする', async () => {
    const t = setup((session) => {
      session.observe(tool);
      session.deny(request);
      session.observe(chunk('指摘なし'));
      return done;
    });
    await expect(t.ask()).resolves.toMatchObject({ ok: true, text: '指摘なし' });
    expect(t.sent).toEqual(['依頼']);
  });

  it('拒否が無いのに本文が空なら、続けさせずに失敗する', async () => {
    const t = setup(() => done);
    await expect(t.ask()).resolves.toMatchObject({ ok: false, kind: 'failed' });
    expect(t.sent).toHaveLength(1);
  });

  it.each(['accept-edits', 'auto', ''])('モードが「%s」なら送らない', async (mode) => {
    const t = setup(() => done, { mode: () => mode });
    await expect(t.ask()).resolves.toMatchObject({ ok: false, kind: 'failed' });
    expect(t.sent).toEqual([]);
  });

  it('送る直前に許可の設定が見つかったら送らない', async () => {
    const t = setup(() => done, { blocked: () => '許可の設定がある' });
    await expect(t.ask()).resolves.toMatchObject({ ok: false, reason: '許可の設定がある' });
    expect(t.sent).toEqual([]);
  });

  it('応答中にモードが変わったら止めて失敗し、その会話では続けて問わない', async () => {
    const t = setup((session) => {
      session.observe({ sessionUpdate: 'current_mode_update', currentModeId: 'accept-edits' });
      return new Promise<ReviewTurn>(() => undefined);
    });
    await expect(t.ask()).resolves.toMatchObject({ ok: false, kind: 'failed' });
    expect(t.cancel).toHaveBeenCalledOnce();
    await expect(t.ask()).resolves.toMatchObject({ ok: false, kind: 'failed' });
    expect(t.sent).toHaveLength(1);
  });

  it('期限切れと取り消しでは応答を止める', async () => {
    const never = () => new Promise<ReviewTurn>(() => undefined);
    const late = setup(never);
    await expect(late.session.ask('依頼', { timeoutMs: 5 })).resolves.toMatchObject({
      kind: 'timeout',
    });
    expect(late.cancel).toHaveBeenCalledOnce();
    const stopped = setup(never);
    const abort = new AbortController();
    const result = stopped.session.ask('依頼', { timeoutMs: 1000, signal: abort.signal });
    abort.abort();
    await expect(result).resolves.toMatchObject({ kind: 'cancelled' });
    expect(stopped.cancel).toHaveBeenCalledOnce();
  });

  it('取り消した後に拒否で終わっても、続行の指示を送らない', async () => {
    let finish: (turn: ReviewTurn) => void = () => undefined;
    const t = setup((session) => {
      session.deny(request);
      return new Promise<ReviewTurn>((resolve) => (finish = resolve));
    });
    const abort = new AbortController();
    const result = t.session.ask('依頼', { timeoutMs: 1000, signal: abort.signal });
    await Promise.resolve();
    abort.abort();
    await result;
    finish(done);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(t.sent).toEqual(['依頼']);
  });

  it('応答の途中で接続が切れたら失敗にする', async () => {
    const t = setup((session) => {
      session.closed('切れた');
      return new Promise<ReviewTurn>(() => undefined);
    });
    await expect(t.ask()).resolves.toMatchObject({ ok: false, reason: '切れた' });
  });
});

describe('承認なしで操作を通す設定の検出', () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'agy-home-'));
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));
  const put = (path: string, value: unknown): void => {
    const file = join(home, '.gemini', path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
  };
  const MAIN = 'antigravity-cli/settings.json';
  const PROJECT = 'config/projects/default-cli-project.json';

  it('許可ルールが無ければ使える。空のファイルと、読み取りだけの許可も妨げない', () => {
    expect(findPermissionGrant(home)).toBeUndefined();
    put(MAIN, { trustedWorkspaces: ['/w'], permissions: { allow: ['read_file(*)'], deny: ['x'] } });
    put('config/config.json', '');
    put(PROJECT, { id: 'p', name: 'n', projectResources: {} });
    expect(findPermissionGrant(home)).toBeUndefined();
  });

  it.each(['request-review', 'strict'])('承認を求める設定「%s」は妨げない', (toolPermission) => {
    put(MAIN, { toolPermission });
    expect(findPermissionGrant(home)).toBeUndefined();
  });

  it.each([
    [MAIN, { permissions: { allow: ['command(*)'] } }],
    [MAIN, { permissions: { allow: ['read_file(*)', 'mcp(gate/*)'] } }],
    [MAIN, { permissions: { allow: ['write_file(*)'] } }],
    [MAIN, { toolPermission: 'always-proceed' }],
    [MAIN, { toolPermission: 'proceed-in-sandbox' }],
    [MAIN, { toolPermission: '知らない値' }],
    ['config/config.json', { userSettings: { globalPermissionGrants: { allow: ['mcp(a/*)'] } } }],
    [PROJECT, { permissionGrants: { permissionGrants: { allow: ['command(*)'] } } }],
    [PROJECT, { permissionGrants: { allow: ['command(*)'] } }],
    [PROJECT, { permissionGrants: { autoApprove: true } }],
  ])('%sの許可を見つける: %j', (path, value) => {
    put(path, value);
    expect(findPermissionGrant(home)).toContain('承認なしで操作を通す設定がある');
  });

  it.each([
    [MAIN, '{壊れている'],
    [MAIN, '[]'],
    [MAIN, { permissions: 'all' }],
    ['config/config.json', { userSettings: [] }],
  ])('%sが読めないか想定と違う形なら使わない: %j', (path, value) => {
    put(path, value);
    expect(findPermissionGrant(home)).toBeDefined();
  });

  it('全体を読み取り専用にし、書ける置き場の中でも設定と実行物は読み取り専用で重ねる', () => {
    const args = jailArgs('/h/state', '/t/x');
    const at = (...part: string[]): number =>
      args.findIndex((_, i) => part.every((p, j) => args[i + j] === p));
    expect(args.slice(0, 3)).toEqual(['--ro-bind', '/', '/']);
    const writable = at('--bind', '/h/state', '/h/state');
    expect(writable).toBeGreaterThan(0);
    expect(at('--ro-bind', '/h/state/settings.json')).toBeGreaterThan(writable);
    for (const name of ['bin', 'builtin', 'updater', 'mcp', 'skills']) {
      expect(at('--ro-bind-try', `/h/state/${name}`)).toBeGreaterThan(writable);
    }
    // Dockerなどのソケットを通して、隔離の外へ書けないようにする
    const hidden = at('--tmpfs', '/run');
    expect(hidden).toBeGreaterThan(0);
    // 先に重ねると、名前解決の置き場まで隠れる
    for (const path of ['/run/systemd/resolve', '/run/resolvconf', '/run/NetworkManager']) {
      expect(at('--ro-bind-try', path, path)).toBeGreaterThan(hidden);
    }
    expect(args.filter((a) => a === '--bind')).toHaveLength(2);
  });
});
