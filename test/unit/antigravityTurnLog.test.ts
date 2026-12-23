/** Antigravityの会話のやり取りとツールの時間（Issue #2712）。期待値は#2412の時間の定義から決める。 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AntigravityTurnLog } from '../../src/antigravity/turnLog';
import { runAntigravityTurns } from '../../src/view/antigravityTurns';

vi.mock('vscode', () => ({
  EventEmitter: class {
    event = vi.fn();
    fire = vi.fn();
  },
  workspace: { getConfiguration: () => ({ get: (_key: string, fallback: unknown) => fallback }) },
  window: {},
}));

const target = { threadId: 'a1', cwd: '/w/app' };
const START = 1_000_000;
let now: number;
let log: AntigravityTurnLog;

beforeEach(() => {
  now = START;
  log = new AntigravityTurnLog(() => now);
});

const tool = (fields: object, isReplay = false): void =>
  log.update({ sessionUpdate: 'tool_call_update', toolCallId: 't1', ...fields }, isReplay);
const begin = (fields: object = {}): void =>
  tool({
    sessionUpdate: 'tool_call',
    kind: 'execute',
    title: 'ls',
    status: 'in_progress',
    ...fields,
  });
const say = (text: string, fields: object = {}): void =>
  log.update(
    { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text }, ...fields },
    false,
  );
const read = async (range: object = { limit: 50 }) => {
  const port = () => log.source();
  const reply = await runAntigravityTurns({ ...target, ...range }, port, { warn: vi.fn() });
  if (!reply.ok) throw new Error(reply.error);
  return reply;
};
const timing = async () =>
  (await read()).turns.find((t) => t.role === 'tool' || t.role === 'diff')?.timing;

describe('ツールの時間', () => {
  it('開始から終了まで10秒、うち承認待ち3秒なら、実行7秒・待機3秒になる', async () => {
    begin();
    now += 2_000;
    let allow = (_: string): void => undefined;
    const waiting = log.wait({ toolCallId: 't1' }, () => new Promise<string>((r) => (allow = r)));
    now += 3_000;
    allow('ok');
    await expect(waiting).resolves.toBe('ok');
    now += 5_000;
    tool({ status: 'completed' });
    expect(await timing()).toMatchObject({ state: 'done', activeMs: 7_000, waitingMs: 3_000 });
  });

  it('承認の要求が呼出しの通知より先に届いても、待った時間を数える', async () => {
    const waiting = log.wait({ toolCallId: 't1', kind: 'execute', title: 'ls' }, async () => {
      now += 3_000;
    });
    await waiting;
    begin();
    now += 1_000;
    tool({ status: 'completed' });
    expect(await timing()).toMatchObject({ state: 'done', activeMs: 1_000, waitingMs: 3_000 });
  });

  it('対象の書かれていない質問の待ちは、実行中の1件に付ける。断られても待機を閉じる', async () => {
    begin();
    const failed = log.wait({}, () => {
      now += 4_000;
      return Promise.reject(new Error('x'));
    });
    await expect(failed).rejects.toThrow('x');
    now += 1_000;
    tool({ status: 'failed' });
    expect(await timing()).toMatchObject({ state: 'done', activeMs: 1_000, waitingMs: 4_000 });
  });

  it('終了の通知が無いまま応答が終わったら、記録なしにする', async () => {
    begin();
    now += 5_000;
    expect(await timing()).toMatchObject({ state: 'running' });
    log.settle();
    expect(await timing()).toEqual({ state: 'unrecorded' });
  });

  it('終了が開始より先に届いたら、未確定にする', async () => {
    tool({ status: 'completed', kind: 'execute', title: 'ls' });
    now += 5_000;
    begin();
    expect(await timing()).toEqual({ state: 'partial' });
    log.settle();
    expect(await timing()).toEqual({ state: 'partial' });
  });

  it('開始の通知が無い呼出しと、履歴の再生で読んだ呼出しは、0秒ではなく記録なしにする', async () => {
    tool({ status: 'completed', kind: 'execute', title: 'ls' });
    expect(await timing()).toEqual({ state: 'unrecorded' });
    log = new AntigravityTurnLog(() => now);
    tool({ sessionUpdate: 'tool_call', kind: 'execute', title: 'ls', status: 'in_progress' }, true);
    tool({ status: 'completed' }, true);
    expect(await timing()).toEqual({ state: 'unrecorded' });
  });
});

describe('やり取り', () => {
  it('画像を添えた指示には枚数を出す（Issue #2717）', async () => {
    log.sent('見て', 2);
    expect((await read()).turns.map(({ text }) => text)).toEqual(['見て\n\n（画像2枚）']);
  });

  it('発言とツールを届いた順に並べ、ツールを挟んだ応答は分ける', async () => {
    log.sent('依頼');
    say('調べ');
    say('ます');
    begin({ content: [{ type: 'content', content: { type: 'text', text: 'a.txt' } }] });
    tool({ status: 'completed' });
    say('終わり');
    expect((await read()).turns.map(({ role, text, title }) => [role, text, title])).toEqual([
      ['user', '依頼', undefined],
      ['agent', '調べます', undefined],
      ['tool', 'a.txt', '$ ls'],
      ['agent', '終わり', undefined],
    ]);
  });

  it('こちらが送った指示の通知は二重に載せず、履歴の再生では載せる', async () => {
    const echo = { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '依頼' } };
    log.update(echo, false);
    expect((await read()).turns).toEqual([]);
    log.update(echo, true);
    expect((await read()).turns).toMatchObject([{ role: 'user', text: '依頼' }]);
  });

  it('差分が届いた編集は変更として出し、時間も付ける', async () => {
    begin({ kind: 'edit', title: 'Edit a.txt' });
    expect((await read()).turns).toMatchObject([{ role: 'tool', title: 'ツール: Edit a.txt' }]);
    now += 2_000;
    tool({
      status: 'completed',
      content: [{ type: 'diff', path: 'a.txt', oldText: '旧', newText: '新' }],
    });
    expect((await read()).turns).toMatchObject([
      { role: 'diff', text: '-旧\n+新', title: 'update a.txt', timing: { activeMs: 2_000 } },
    ]);
  });

  it('やり取りが変わるたびに版が増え、読むだけでは変わらない', async () => {
    const seen = [log.revision];
    const step = (act: () => void): void => {
      act();
      seen.push(log.revision);
    };
    step(() => log.sent('依頼'));
    step(() => begin());
    step(() => tool({ status: 'completed' }));
    expect(new Set(seen).size).toBe(seen.length);
    await read();
    expect(log.revision).toBe(seen.at(-1));
  });

  it('範囲を指定して、古い側を読める', async () => {
    for (const text of ['1', '2', '3']) log.sent(text);
    expect(await read({ limit: 2 })).toMatchObject({ turnStart: 1, turnTotal: 3 });
    expect((await read({ limit: 2, before: 1 })).turns).toMatchObject([{ text: '1' }]);
  });
});

describe('要求の受け口', () => {
  const warn = vi.fn();
  it.each([
    { ...target, threadId: '', limit: 1 },
    { ...target, cwd: '', limit: 1 },
    { ...target },
    { ...target, limit: 1, before: '0' },
  ])('形の合わない要求%jは、会話を読まずに断る', async (message) => {
    const port = vi.fn();
    expect(await runAntigravityTurns(message, port, { warn })).toMatchObject({ ok: false });
    expect(port).not.toHaveBeenCalled();
  });

  it('会話が見つからない理由を返す', async () => {
    const port = () => {
      throw new Error('タブが見つかりません');
    };
    expect(await runAntigravityTurns({ ...target, limit: 1 }, port, { warn })).toEqual({
      ok: false,
      error: 'タブが見つかりません',
    });
  });
});
