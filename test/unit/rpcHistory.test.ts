import { mkdirSync, writeFileSync } from 'node:fs';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { listAntigravity, readAntigravity } from '../../src/core/adapters/antigravityHistory';
import { listCodex, readCodex } from '../../src/core/adapters/codexHistory';
import { askFolder, forkFile } from '../../src/core/adapters/antigravityGuard';
import { withRpc, type Connect } from '../../src/core/adapters/rpc';
import { temporaryDir } from './helpers';

// やり取りの形は、Codex 0.179.0とAntigravity CLI 1.6.5の実際の応答から取った
type Raw = Record<string, unknown>;
type Reply = (params: Raw, push: (message: Raw) => void) => Raw | Error | undefined;
const CWD = '/work';
/** `reply`で応えるCLI。Errorなら断り、undefinedなら応えずに止まる。 */
function cli(reply: Reply) {
  const calls: Raw[] = [];
  let stops = 0;
  const connect: Connect = ({ onMessage, onExit }) => ({
    send: (message) => {
      const { id, method, params } = message as { id?: number; method: string; params: Raw };
      if (id === undefined) return true;
      calls.push(params);
      const result = method === 'initialize' ? {} : reply(params, onMessage);
      queueMicrotask(() => {
        if (result === undefined) onExit({ reason: 'CLIが止まった', code: 1 });
        else if (result instanceof Error) onMessage({ id, error: { message: result.message } });
        else onMessage({ id, result });
      });
      return true;
    },
    stop: () => void (stops += 1),
  });
  const guard = { folder: temporaryDir(), script: 'hook.js' };
  const hook = 'codexHook.js';
  const { folder } = guard;
  return {
    calls,
    stops: () => stops,
    options: { command: () => 'cli', connect, guard, hook, folder },
  };
}

describe('Codexの前の会話', () => {
  const thread = (id: string, updatedAt: number, more: Raw = {}): Raw => ({
    ...{ id, updatedAt, cwd: CWD, name: null, preview: `${id}の依頼` },
    ...more,
  });

  it('このフォルダーの会話を最後の頁まで読み、発言の無い会話を除く', async () => {
    const pages: Record<string, Raw> = {
      first: { data: [thread('a', 30, { name: '題' }), thread('b', 20)], nextCursor: 'next' },
      next: { data: [thread('c', 10, { preview: '' }), thread('d', 5)], nextCursor: null },
    };
    const { options, calls, stops } = cli(({ cursor }) =>
      cursor === 'next' ? pages['next'] : pages['first'],
    );
    const { sessions, hasMore } = await listCodex(options, [CWD]);
    expect(sessions).toEqual([
      { ref: 'a', cwd: CWD, title: '題', updatedAt: '1970-01-01T00:00:30.000Z' },
      { ref: 'b', cwd: CWD, title: 'bの依頼', updatedAt: '1970-01-01T00:00:20.000Z' },
      { ref: 'd', cwd: CWD, title: 'dの依頼', updatedAt: '1970-01-01T00:00:05.000Z' },
    ]);
    expect(hasMore).toBe(false);
    expect(calls[1]).toMatchObject({ cwd: [CWD], sortKey: 'updated_at' });
    // 種類を選ぶと、裏の`codex exec`や下位のエージェントが混ざる
    expect(calls[1]).not.toHaveProperty('sourceKinds');
    expect(stops()).toBe(1);
  });

  it('新しい順に届く頁を、古い順のやり取りに直す', async () => {
    const talk = (text: string): Raw => ({
      items: [
        { type: 'userMessage', content: [{ type: 'localImage' }, { type: 'text', text }] },
        { type: 'reasoning', text: '考え' },
        { type: 'commandExecution', command: 'ls', exitCode: 1, aggregatedOutput: '無い' },
        { type: 'agentMessage', text: `${text}の答え` },
      ],
    });
    const { options } = cli(({ cursor }) =>
      cursor === null
        ? { data: [talk('3'), talk('2')], nextCursor: 'old' }
        : { data: [talk('1')], nextCursor: null },
    );
    const { items } = await readCodex(options, { cwd: CWD, ref: 'a' });
    expect(items.slice(0, 3)).toEqual([
      { kind: 'user', text: '［画像］\n1' },
      { kind: 'tool', title: 'Bash: ls', detail: 'ls', output: '無い', status: 'failed' },
      { kind: 'text', text: '1の答え' },
    ]);
    const answers = items.flatMap((i) => (i.kind === 'text' ? i.text : []));
    expect(answers).toEqual(['1の答え', '2の答え', '3の答え']);
  });

  it('画像の生成は、中身を写さずに、道具の1行にする', async () => {
    const made = { type: 'imageGeneration', status: 'completed', revisedPrompt: '青い丸' };
    const failure = { type: 'usageLimitExceeded', limitId: 'i', resetsAt: null };
    const items = [
      { ...made, result: 'iVBORw0KGgo=', failure: null },
      { ...made, status: 'failed', result: '', failure },
    ];
    const { options } = cli(() => ({ data: [{ items }], nextCursor: null }));
    const tool = { kind: 'tool', title: '画像の生成', detail: '青い丸' };
    expect((await readCodex(options, { cwd: CWD, ref: 'a' })).items).toEqual([
      { ...tool, status: 'done' },
      { ...tool, status: 'failed', output: 'Codexの利用枠が残っていない' },
    ]);
  });

  it.each([
    ['断られたら', new Error('thread not loaded'), 'thread not loaded'],
    ['CLIが止まったら', undefined, 'CLIが止まった'],
  ])('%s、0件にせず失敗にし、CLIを残さない', async (_name, result, reason) => {
    const { options, stops } = cli(() => result);
    await expect(readCodex(options, { cwd: CWD, ref: 'a' })).rejects.toThrow(reason);
    await expect(listCodex(options, [CWD])).rejects.toThrow(reason);
    expect(stops()).toBe(2);
  });
});

it('一覧の形が変わって1つも読めなければ、0件にせず失敗にする', async () => {
  const codex = (page: Raw) => listCodex(cli(() => page).options, [CWD]);
  await expect(codex({ threads: [] })).rejects.toThrow('dataが無い');
  await expect(codex({ data: [{ id: 'a', preview: '依頼', updatedAt: '今' }] })).rejects.toThrow(
    '形が変わっていて読めない',
  );
  await expect(codex({ data: [{ id: 'a', summary: '依頼', updatedAt: 1 }] })).rejects.toThrow(
    '形が変わっていて読めない',
  );
  expect((await codex({ data: [] })).sessions).toEqual([]);
  const antigravity = (page: Raw) => listAntigravity(cli(() => page).options, [CWD]);
  await expect(antigravity({})).rejects.toThrow('sessionsが無い');
  await expect(antigravity({ sessions: [{ id: 'a', cwd: CWD }] })).rejects.toThrow(
    '形が変わっていて読めない',
  );
  const moved = { sessionId: 'a', updatedAt: '2026-12-20T10:00:00Z', folder: CWD };
  await expect(antigravity({ sessions: [moved] })).rejects.toThrow('形が変わっていて読めない');
  expect((await antigravity({ sessions: [] })).sessions).toEqual([]);
});

it('CLIを動かせないときは、すぐ失敗にし、後から打ち切りの失敗を出さない', async () => {
  vi.useFakeTimers();
  onTestFinished(() => void vi.useRealTimers());
  const connect: Connect = () => {
    throw new Error('動かせない');
  };
  const options = { command: () => 'cli', args: [], cwd: CWD, connect };
  await expect(withRpc(options, () => Promise.resolve(1))).rejects.toThrow('動かせない');
  expect(vi.getTimerCount()).toBe(0);
});

describe('Antigravityの前の会話', () => {
  it('ほかのフォルダーの会話を除き、新しい順に並べる', async () => {
    const session = (sessionId: string, updatedAt: string, cwd = CWD): Raw => ({
      ...{ sessionId, updatedAt, cwd, title: `${sessionId}の題` },
    });
    const { options } = cli(() => ({
      sessions: [
        session('a', '2026-12-20T10:00:00Z'),
        session('b', '2026-12-30T10:00:00Z', '/other'),
        session('c', '2026-12-29T10:00:00Z'),
      ],
    }));
    const { sessions } = await listAntigravity(options, [CWD]);
    expect(sessions.map(({ title }) => title)).toEqual(['cの題', 'aの題']);
    // フォルダーごとに聞くので、全部の分が2回届く
    const both = await listAntigravity(options, [CWD, '/other']);
    expect(both.sessions.map(({ title }) => title)).toEqual(['bの題', 'cの題', 'aの題']);
  });

  it('質問のために複製した会話を除く', async () => {
    const session = (sessionId: string): Raw => ({
      ...{ sessionId, updatedAt: '2026-12-20T10:00:00Z', cwd: CWD, title: `${sessionId}の題` },
    });
    const { options } = cli(() => ({ sessions: [session('a'), session('b')] }));
    const folder = askFolder(options.guard.folder);
    mkdirSync(folder, { recursive: true });
    writeFileSync(forkFile(folder, 'b'), '');
    const { sessions } = await listAntigravity(options, [CWD]);
    expect(sessions.map(({ title }) => title)).toEqual(['aの題']);
  });

  it('会話を開くと流れてくるやり取りを、分かれた文をつないで出す', async () => {
    const say = (kind: string, text: string, messageId?: string): Raw => ({
      ...{ sessionUpdate: `${kind}_message_chunk`, content: { type: 'text', text }, messageId },
    });
    const tool = { toolCallId: 't', name: 'run_command', args: { CommandLine: 'ls' } };
    const updates: Raw[] = [
      say('user', '/plan'),
      say('user', '直して'),
      { sessionUpdate: 'agent_thought_chunk', content: { text: '考え' } },
      say('agent', '調べ', 'm1'),
      say('agent', 'ます', 'm1'),
      say('agent', '次', 'm2'),
      { ...tool, sessionUpdate: 'tool_call', status: 'in_progress' },
      { ...tool, sessionUpdate: 'tool_call_update', status: 'completed', rawOutput: 'a.ts' },
      say('user', '続けて'),
    ];
    const { options, calls } = cli((_params, push) => {
      for (const update of updates) push({ method: 'session/update', params: { update } });
      return { sessionId: 'a' };
    });
    const { items } = await readAntigravity(options, { cwd: CWD, ref: 'a' });
    expect(calls.at(-1)).toMatchObject({ sessionId: 'a', cwd: CWD });
    expect(items).toEqual([
      { kind: 'user', text: '/plan\n直して' },
      { kind: 'text', text: '調べます' },
      { kind: 'text', text: '次' },
      { kind: 'tool', title: 'Bash: ls', detail: 'ls', output: 'a.ts', status: 'done' },
      { kind: 'user', text: '続けて' },
    ]);
  });
});
