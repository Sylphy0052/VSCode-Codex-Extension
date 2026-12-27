import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  configureHeadlessCliLog,
  resetHeadlessCliStateForTest,
  runHeadlessPromptDetailed,
  type HeadlessCliDeps,
} from '../../src/loop/headlessCli';
import { judge, type ReflexJudgeDeps, type ReflexRequest } from '../../src/reflex/reflexJudge';
import { selectSkill } from '../../src/reflex/skillSelect';
import { reflexAnswers } from '../helpers/reflexStub';

const { spawnMock } = vi.hoisted(() => ({ spawnMock: vi.fn() }));
vi.mock(import('node:child_process'), async (original) => ({
  ...(await original()),
  spawn: spawnMock,
}));

const FIVE_MINUTES_MS = 5 * 60_000;
const CACHE_LIMIT = 64;

/** CLIの応答を順に返す。最後の応答は以後も繰り返す。 */
function respondWith(...replies: { text: string; code?: number }[]): void {
  let next = 0;
  spawnMock.mockImplementation(() => {
    const reply = replies[Math.min(next, replies.length - 1)] as { text: string; code?: number };
    next += 1;
    const proc = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      pid: 1,
      kill: () => proc.emit('exit'),
    });
    queueMicrotask(() => {
      proc.stdout.write(
        JSON.stringify({
          type: 'result',
          result: reply.text,
          usage: {
            input_tokens: 2,
            cache_read_input_tokens: 30,
            cache_creation_input_tokens: 8,
            output_tokens: 4,
          },
        }),
      );
      proc.emit('close', reply.code ?? 0);
    });
    return proc;
  });
}

function answerText(...answers: Parameters<typeof reflexAnswers>): string {
  const outcome = reflexAnswers(...answers);
  if (!outcome.ok) {
    throw new Error('固定応答を作れない');
  }
  return outcome.text;
}

interface UsageRecord {
  outcome: string;
  launches: number;
  input: number | null;
  cacheRead: number | null;
  cacheWrite: number | null;
  output: number | null;
}

let usage: UsageRecord[];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  usage = [];
  configureHeadlessCliLog((line) => {
    if (line.startsWith('[auxUsage] ')) {
      usage.push(JSON.parse(line.slice('[auxUsage] '.length)) as UsageRecord);
    }
  });
});

afterEach(() => {
  configureHeadlessCliLog(undefined);
  resetHeadlessCliStateForTest();
  spawnMock.mockReset();
  vi.useRealTimers();
});

describe('短命CLIの結果の再利用 (#2331)', () => {
  const base: HeadlessCliDeps = {
    provider: 'claude',
    conversationInference: 'cloud',
    executable: 'fixture',
    model: 'sonnet',
    timeoutMs: 2_000,
    kind: 'fixture',
    cacheable: () => true,
  };
  const run = (deps: HeadlessCliDeps, prompt = 'prompt') => runHeadlessPromptDetailed(deps, prompt);

  it('同じ入力は起動1回で返し、再利用した分の入力を計上しない', async () => {
    respondWith({ text: 'first' }, { text: 'second' });
    await run(base);
    await expect(run(base)).resolves.toEqual({ ok: true, text: 'first' });
    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(usage).toMatchObject([
      { outcome: 'ok', launches: 1, input: 2, cacheRead: 30, cacheWrite: 8, output: 4 },
      {
        outcome: 'cache',
        launches: 0,
        input: null,
        cacheRead: null,
        cacheWrite: null,
        output: null,
      },
    ]);
  });

  it.each<[string, Partial<HeadlessCliDeps>, string]>([
    ['モデル', { model: 'opus' }, 'prompt'],
    ['推論の強さ', { effort: 'low' }, 'prompt'],
    ['実行ファイル', { executable: 'other' }, 'prompt'],
    ['入力の末尾', {}, 'prompt。'],
  ])('%sが違えば再利用しない', async (_label, change, prompt) => {
    respondWith({ text: 'first' }, { text: 'second' });
    await run(base);
    await expect(run({ ...base, ...change }, prompt)).resolves.toEqual({
      ok: true,
      text: 'second',
    });
    expect(spawnMock).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['直前', FIVE_MINUTES_MS - 1, 1],
    ['ちょうど', FIVE_MINUTES_MS, 1],
    ['直後', FIVE_MINUTES_MS + 1, 2],
  ])('保存から5分の%s（%i ms後）に呼ぶと、CLIの起動は計%i回', async (_label, elapsed, launches) => {
    respondWith({ text: 'first' });
    await run(base);
    vi.setSystemTime(Date.now() + elapsed);
    await run(base);
    expect(spawnMock).toHaveBeenCalledTimes(launches);
  });

  it('再利用しても期限は延びない', async () => {
    respondWith({ text: 'first' }, { text: 'second' });
    await run(base);
    vi.setSystemTime(Date.now() + FIVE_MINUTES_MS - 1);
    await expect(run(base)).resolves.toEqual({ ok: true, text: 'first' });
    vi.setSystemTime(Date.now() + 2);
    await expect(run(base)).resolves.toEqual({ ok: true, text: 'second' });
  });

  it('CLIが違えば再利用しない', async () => {
    respondWith({ text: 'first' });
    await run(base);
    await run({ ...base, provider: 'codex' });
    expect(spawnMock).toHaveBeenCalledTimes(2);
  });

  it('上限を1件超えて保存すると、最も古い1件だけを捨てる', async () => {
    respondWith({ text: 'reply' });
    const saved = CACHE_LIMIT + 1;
    for (let i = 1; i <= saved; i += 1) {
      await run(base, `prompt-${String(i)}`);
    }
    expect(spawnMock).toHaveBeenCalledTimes(saved);
    await run(base, 'prompt-2');
    expect(spawnMock).toHaveBeenCalledTimes(saved);
    await run(base, 'prompt-1');
    expect(spawnMock).toHaveBeenCalledTimes(saved + 1);
  });

  it('失敗した結果は再利用しない', async () => {
    respondWith({ text: 'broken', code: 1 }, { text: 'recovered' });
    await expect(run(base)).resolves.toMatchObject({ ok: false });
    await expect(run(base)).resolves.toEqual({ ok: true, text: 'recovered' });
    expect(spawnMock).toHaveBeenCalledTimes(2);
  });
});

describe('Reflexの判定の再利用 (#2331)', () => {
  const deps: ReflexJudgeDeps = {
    provider: 'claude',
    conversationInference: 'cloud',
    executable: 'fixture',
    logWarn: () => undefined,
  };
  // 状態が空のときだけ、毎回変わる区切りが付かず、2回の入力が一致する
  const request: ReflexRequest = {
    situation: '固定の前提',
    state: '',
    questions: [
      { kind: 'noul', question: '1つ目か' },
      { kind: 'noul', question: '2つ目か' },
    ],
  };
  const complete = answerText({ p: 0.9 }, { p: 0.1 });
  const completeAnswers = [
    { kind: 'noul', yes: 0.9 },
    { kind: 'noul', yes: 0.1 },
  ];

  it('全ての質問に答えた応答は再利用する', async () => {
    respondWith({ text: complete }, { text: answerText({ p: 0.5 }, { p: 0.5 }) });
    await judge(deps, request);
    await expect(judge(deps, request)).resolves.toEqual(completeAnswers);
    expect(spawnMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['答えが無い', '{"answers":[]}'],
    ['1問だけ答えた', answerText({ p: 0.9 })],
    [
      '同じidが2回ある',
      '{"answers":[{"id":"q1","p":0.9},{"id":"q2","p":0.1},{"id":"q2","p":0.8}]}',
    ],
    ['確率が範囲外', answerText({ p: 0.9 }, { p: 1.5 })],
    ['JSONとして読めない', 'yes'],
  ])('%s応答は再利用せず、次の判定で聞き直す', async (_label, text) => {
    respondWith({ text }, { text: complete });
    await judge(deps, request);
    await expect(judge(deps, request)).resolves.toEqual(completeAnswers);
    expect(spawnMock).toHaveBeenCalledTimes(2);
  });

  it('skill選択は同じ依頼と候補でも毎回判定する', async () => {
    respondWith({ text: answerText({ p: 0.9 }) }, { text: answerText({ p: 0.1 }) });
    const candidates = [{ name: 'review', description: 'コードレビュー' }];
    await expect(selectSkill(deps, 'レビューして', candidates, 0.6)).resolves.toMatchObject({
      kind: 'selected',
    });
    await expect(selectSkill(deps, 'レビューして', candidates, 0.6)).resolves.toEqual({
      kind: 'none',
    });
    expect(spawnMock).toHaveBeenCalledTimes(2);
  });
});
