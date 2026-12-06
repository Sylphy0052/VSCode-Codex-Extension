import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { ChatSession } from '../../src/appserver/chatSession';
import type { ChatState } from '../../src/appserver/chatState';
import type { AppServerConnection } from '../../src/appserver/connection';
import { ClaudeStreamSession } from '../../src/claude/streamSession';
import { emptyClaudeConfig } from '../../src/claude/types';
import { emptyConfig } from '../../src/codex/types';
import type { Logger } from '../../src/log';
import { EndSummaryRunner } from '../../src/view/endSummary';
import { createFakeChildProcess } from '../helpers/fakeChildProcess';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  configureHeadlessCliLog,
  resetHeadlessCliStateForTest,
  runHeadlessPromptDetailed,
  type HeadlessCliDeps,
} from '../../src/loop/headlessCli';

const { spawnMock } = vi.hoisted(() => ({ spawnMock: vi.fn() }));
vi.mock('node:child_process', () => ({ spawn: spawnMock }));

const deps: HeadlessCliDeps = {
  provider: 'claude',
  executable: 'fixture',
  model: 'auto',
  timeoutMs: 2_000,
  kind: 'sessionPurpose',
};

function fakeProcess(output: string | undefined, code = 0, signal?: AbortController): void {
  spawnMock.mockImplementationOnce(() => {
    const proc = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      pid: 1,
      kill: () => proc.emit('exit'),
    });
    if (output !== undefined) {
      queueMicrotask(() => {
        proc.stdout.write(output);
        signal?.abort();
        proc.emit('close', code);
      });
    }
    return proc;
  });
}

function collectUsage(): string[] {
  const lines: string[] = [];
  configureHeadlessCliLog((line) => {
    if (line.startsWith('[auxUsage] ')) {
      lines.push(line.slice('[auxUsage] '.length));
    }
  });
  return lines;
}

afterEach(() => {
  configureHeadlessCliLog(undefined);
  resetHeadlessCliStateForTest();
  spawnMock.mockReset();
  vi.useRealTimers();
});

describe('補助処理の固定イベント再生 (#2287)', () => {
  it('Claudeのresultを1回計上し、キャッシュ再利用には利用量を繰り返さない', async () => {
    vi.useFakeTimers();
    const lines = collectUsage();
    fakeProcess(
      JSON.stringify({
        type: 'result',
        result: 'fixture-response',
        usage: {
          input_tokens: 0,
          cache_read_input_tokens: 32,
          cache_creation_input_tokens: 8,
          output_tokens: 4,
        },
      }),
    );
    const options = { ...deps, cacheable: () => true };
    await expect(runHeadlessPromptDetailed(options, 'fixture-prompt')).resolves.toEqual({
      ok: true,
      text: 'fixture-response',
    });
    await runHeadlessPromptDetailed(options, 'fixture-prompt');

    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(lines.map((line) => JSON.parse(line) as unknown)).toEqual([
      {
        provider: 'claude',
        purpose: 'sessionPurpose',
        outcome: 'ok',
        launches: 1,
        skipped: 0,
        interrupted: 0,
        retries: 0,
        input: 0,
        cacheRead: 32,
        cacheWrite: 8,
        output: 4,
        total: 44,
        totalInput: 40,
        request: expect.any(String),
        session: null,
        turn: null,
        waitMs: 0,
        runMs: expect.any(Number),
      },
      {
        provider: 'claude',
        purpose: 'sessionPurpose',
        outcome: 'cache',
        launches: 0,
        skipped: 1,
        interrupted: 0,
        retries: 0,
        input: null,
        cacheRead: null,
        cacheWrite: null,
        output: null,
        total: null,
        totalInput: null,
        request: expect.any(String),
        session: null,
        turn: null,
        waitMs: 0,
        runMs: 0,
      },
    ]);
    expect(lines.join()).not.toMatch(/fixture-(response|prompt)/u);
  });

  it('Codexの重複した完了イベントを足さず、CLIが補った全0は欠測として扱う', async () => {
    const lines = collectUsage();
    const agent = {
      type: 'item.completed',
      item: { type: 'agent_message', text: 'fixture-response' },
    };
    const usage = {
      input_tokens: 70,
      cached_input_tokens: 25,
      cache_write_input_tokens: 0,
      output_tokens: 6,
    };
    const completion = { type: 'turn.completed', usage };
    fakeProcess([agent, completion, completion].map((event) => JSON.stringify(event)).join('\n'));
    const options = { ...deps, provider: 'codex' as const, kind: 'evaluator' };
    await expect(runHeadlessPromptDetailed(options, 'fixture-prompt')).resolves.toEqual({
      ok: true,
      text: 'fixture-response',
    });
    fakeProcess(
      JSON.stringify({
        type: 'turn.completed',
        usage: {
          input_tokens: 0,
          cached_input_tokens: 0,
          cache_write_input_tokens: 0,
          output_tokens: 0,
        },
      }),
    );
    await runHeadlessPromptDetailed(options, 'fixture-prompt');
    expect(lines.map((line) => JSON.parse(line) as unknown)).toMatchObject([
      {
        provider: 'codex',
        purpose: 'evaluator',
        launches: 1,
        input: 45,
        cacheRead: 25,
        cacheWrite: 0,
        output: 6,
        total: 76,
        totalInput: 70,
      },
      {
        provider: 'codex',
        purpose: 'evaluator',
        launches: 1,
        input: null,
        cacheRead: null,
        cacheWrite: null,
        output: null,
        total: null,
      },
    ]);
    expect(lines.join()).not.toMatch(/fixture-(response|prompt)/u);
  });

  it('優先処理に譲った後の再起動と消費を用途ごとに1回ずつ記録する', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const lines = collectUsage();
    fakeProcess(undefined);
    fakeProcess(JSON.stringify({ result: 'fixture-response', usage: { input_tokens: 4 } }));
    fakeProcess(JSON.stringify({ result: 'fixture-response', usage: { input_tokens: 6 } }));
    const background = runHeadlessPromptDetailed(deps, 'background-prompt');
    const human = runHeadlessPromptDetailed(
      { ...deps, kind: 'skillSelect', priority: 'human' },
      'human-prompt',
    );
    await vi.advanceTimersByTimeAsync(500);
    await Promise.all([background, human]);
    expect(spawnMock).toHaveBeenCalledTimes(3);
    expect(lines.map((line) => JSON.parse(line) as unknown)).toMatchObject([
      {
        purpose: 'sessionPurpose',
        outcome: 'preempted',
        launches: 1,
        interrupted: 1,
        retries: 0,
        input: null,
      },
      { purpose: 'skillSelect', outcome: 'ok', launches: 1, interrupted: 0, retries: 0, input: 4 },
      {
        purpose: 'sessionPurpose',
        outcome: 'ok',
        launches: 1,
        interrupted: 0,
        retries: 1,
        input: 6,
      },
    ]);
  });

  it('起動後の中断を記録し、起動前の中断を消費に含めない', async () => {
    const lines = collectUsage();
    const signal = new AbortController();
    fakeProcess('', 1, signal);
    const options = { ...deps, signal: signal.signal };
    await runHeadlessPromptDetailed(options, 'fixture-prompt');
    await runHeadlessPromptDetailed(options, 'fixture-prompt');
    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(lines.map((line) => JSON.parse(line) as unknown)).toMatchObject([
      { outcome: 'aborted', launches: 1, interrupted: 1, skipped: 0, input: null },
      { outcome: 'aborted', launches: 0, interrupted: 0, skipped: 1, input: null },
    ]);
  });

  it('待ち行列で集約した要求を起動に含めず、後から来た要求を1回だけ起動する', async () => {
    const lines = collectUsage();
    fakeProcess(JSON.stringify({ result: 'fixture-response', usage: { input_tokens: 4 } }));
    fakeProcess(JSON.stringify({ result: 'fixture-response', usage: { input_tokens: 6 } }));
    const busy = runHeadlessPromptDetailed({ ...deps, kind: 'skillSelect' }, 'fixture-active');
    const options = { ...deps, coalesceKey: 'fixture-key' };
    const skipped = runHeadlessPromptDetailed(options, 'fixture-superseded');
    const kept = runHeadlessPromptDetailed(options, 'fixture-new');
    await Promise.all([busy, skipped, kept]);
    expect(spawnMock).toHaveBeenCalledTimes(2);
    expect(lines.map((line) => JSON.parse(line) as unknown)).toMatchObject([
      { purpose: 'sessionPurpose', outcome: 'coalesced', launches: 0, skipped: 1, input: null },
      { purpose: 'skillSelect', outcome: 'ok', launches: 1, skipped: 0, input: 4 },
      { purpose: 'sessionPurpose', outcome: 'ok', launches: 1, skipped: 0, input: 6 },
    ]);
  });
});

function claudeResult(input: number, cacheRead = 0, cacheWrite = 0, output = 0): string {
  return JSON.stringify({
    type: 'result',
    result: 'fixture-response',
    session_id: 'fixture-claude-session',
    usage: {
      input_tokens: input,
      cache_read_input_tokens: cacheRead,
      cache_creation_input_tokens: cacheWrite,
      output_tokens: output,
    },
  });
}

function delayedProcess(delay: number, output: string, code: number | null = 0): void {
  spawnMock.mockImplementationOnce(() => {
    const proc = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      pid: 1,
      kill: () => proc.emit('exit'),
    });
    setTimeout(() => {
      proc.stdout.write(output);
      if (code !== null) proc.emit('close', code);
    }, delay);
    return proc;
  });
}

it('CodexとClaude Codeを並行させて主会話と終了時要約を固定再生する (#2301)', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const lines: string[] = [];
  const log: Logger = {
    info: (line) => {
      if (line.startsWith('[turnUsage] ')) lines.push(line);
    },
    warn() {},
    error() {},
    show() {},
  };
  configureHeadlessCliLog((line) => lines.push(line));

  const connection = {
    async ensureStarted() {},
    async request(method: string) {
      return {
        result: method === 'thread/start' ? { thread: { id: 'fixture-codex-session' } } : {},
      };
    },
  } as unknown as AppServerConnection;
  const codex = new ChatSession(connection, log, () => undefined);
  await codex.start('/fixture-private-path', emptyConfig);
  const { proc } = createFakeChildProcess({ syncExitOnKill: true });
  const claude = new ClaudeStreamSession(
    () => '/fixture-private-path/claude',
    log,
    () => undefined,
    () => undefined,
    () => undefined,
    undefined,
    () => proc,
  );
  claude.start({
    cwd: '/fixture-private-path',
    target: { kind: 'new' },
    sessionId: '11111111-1111-1111-1111-111111111111',
    config: emptyClaudeConfig,
  });

  // 基準コミットでも同じイベントを再生できるよう、所属を取り出すAPIだけ追加有無を確認する。
  const { turnUsageRefFor } = await vi.importActual<{
    turnUsageRefFor?: (state: ChatState) => { session: string; turn: string } | undefined;
  }>('../../src/provider/turnUsage');
  const summarize = (runner: EndSummaryRunner, state: ChatState) => {
    runner.start({
      host: 'claude',
      settings: { enabled: true, provider: 'inherit', model: 'auto', effort: '' },
      executableFor: () => '/fixture-private-path/claude',
      note: () => undefined,
      material: {
        user: 'fixture-prompt Authorization: Bearer fixture-credential',
        response: 'fixture-response',
        commands: [],
        editedFiles: ['/fixture-private-path'],
      },
      ...{ turnUsageRef: turnUsageRefFor?.(state) },
    });
  };
  const codexSummary = new EndSummaryRunner();
  const claudeSummary = new EndSummaryRunner();
  const codexTurn = (id: string, input: number, cached: number, output: number, status: string) => {
    codex.applyNotification('turn/started', { turn: { id } });
    const counters = (inputTokens: number, cachedInputTokens: number, outputTokens: number) => ({
      inputTokens,
      cachedInputTokens,
      outputTokens,
      totalTokens: inputTokens + outputTokens,
    });
    codex.applyNotification('thread/tokenUsage/updated', {
      threadId: 'fixture-codex-session',
      turnId: id,
      tokenUsage: {
        total: counters(input, cached, output),
        last: id === 'fixture-codex-first' ? counters(input, cached, output) : counters(20, 0, 4),
      },
    });
    codex.applyNotification('turn/completed', { turn: { id, status } });
  };
  const claudeTurn = (id: string, usage: string, isError: boolean) => {
    claude.receive(
      usage.replace(
        '"type":"result"',
        `"type":"result","uuid":"${id}","is_error":${String(isError)}`,
      ) + '\n',
    );
  };
  delayedProcess(50, claudeResult(3, 0, 0, 1), null); // resultは届くが終了前に枠を譲る
  delayedProcess(20, claudeResult(4));
  delayedProcess(20, claudeResult(6, 2, 0, 1));
  delayedProcess(30, claudeResult(5, 0, 1, 2));
  delayedProcess(15, JSON.stringify({ result: 'fixture-response' }));

  claude.send('fixture-prompt');
  codexTurn('fixture-codex-first', 50, 10, 3, 'failed');
  summarize(codexSummary, codex.getState());
  await vi.advanceTimersByTimeAsync(30);
  claudeTurn('fixture-claude-first', claudeResult(0, 12, 4, 2), false);
  summarize(claudeSummary, claude.getState());
  claude.send('fixture-retry-prompt');
  await vi.advanceTimersByTimeAsync(40);
  claudeTurn('fixture-claude-second', claudeResult(8, 0, 2, 0), true);
  summarize(claudeSummary, claude.getState());
  await vi.advanceTimersByTimeAsync(10);

  const purposeOptions = { ...deps, coalesceKey: 'fixture-key', cacheable: () => true };
  const coalesced = runHeadlessPromptDetailed(purposeOptions, 'fixture-old');
  await vi.advanceTimersByTimeAsync(10);
  const kept = runHeadlessPromptDetailed(purposeOptions, 'fixture-new');
  await vi.advanceTimersByTimeAsync(10);
  const human = runHeadlessPromptDetailed(
    { ...deps, kind: 'skillSelect', priority: 'human' },
    'fixture-human',
  );
  await vi.advanceTimersByTimeAsync(460);
  codexTurn('fixture-codex-second', 70, 10, 7, 'completed');
  await vi.advanceTimersByTimeAsync(25);
  await Promise.all([coalesced, kept, human]);
  await runHeadlessPromptDetailed(purposeOptions, 'fixture-new');

  expect(spawnMock).toHaveBeenCalledTimes(5);
  expect(lines.join('\n')).not.toMatch(/fixture-|11111111/u);
  if (process.env['USAGE_REPLAY'] === '1') process.stdout.write(lines.join('\n') + '\n');
  if (turnUsageRefFor === undefined && process.env['USAGE_REPLAY_BASELINE'] === '1') return;

  type UsageRow = {
    provider: string;
    session: string | null;
    turn: string | null;
    request?: string;
    purpose?: string;
    outcome: string;
    launches?: number;
    retries?: number;
    waitMs?: number;
    runMs?: number;
    input: number | null;
    cacheRead: number | null;
    cacheWrite: number | null;
    output: number | null;
    totalInput: number | null;
  };
  const rows = (prefix: string) =>
    lines
      .filter((line) => line.startsWith(prefix))
      .map((line) => JSON.parse(line.slice(prefix.length)) as UsageRow);
  const main = rows('[turnUsage] ');
  const aux = rows('[auxUsage] ');
  const [codexFailed, claudeCompleted, claudeFailed, codexCompleted] = main;
  expect(main).toHaveLength(4);
  expect(codexFailed?.session).toBe(codexCompleted?.session);
  expect(claudeFailed?.session).toBe(claudeCompleted?.session);
  expect(codexFailed?.session).not.toBe(claudeFailed?.session);
  expect(new Set(main.map((row) => row.turn)).size).toBe(4);
  const ownership = (row: UsageRow) => {
    if (row.session === null && row.turn === null) return null;
    return main.findIndex((turn) => turn.session === row.session && turn.turn === row.turn);
  };
  expect(
    aux.map((row) => [
      row.purpose,
      row.outcome,
      ownership(row),
      row.waitMs,
      row.runMs,
      row.launches,
      row.retries,
      row.input,
      row.cacheRead,
      row.cacheWrite,
      row.output,
      row.totalInput,
    ]),
  ).toEqual([
    ['endSummary', 'aborted', 1, 40, 0, 0, 0, null, null, null, null, null],
    ['sessionPurpose', 'coalesced', null, 10, 0, 0, 0, null, null, null, null, null],
    ['endSummary', 'preempted', 0, 0, 500, 1, 0, 3, 0, 0, 1, 3],
    ['skillSelect', 'ok', null, 400, 20, 1, 0, 4, 0, 0, 0, 4],
    ['endSummary', 'ok', 0, 20, 20, 1, 1, 6, 2, 0, 1, 8],
    ['endSummary', 'ok', 2, 470, 30, 1, 0, 5, 0, 1, 2, 6],
    ['sessionPurpose', 'ok', null, 480, 15, 1, 0, null, null, null, null, null],
    ['sessionPurpose', 'cache', null, 0, 0, 0, 0, null, null, null, null, null],
  ]);
  expect(aux[2]?.request).toMatch(/^[a-f0-9-]{36}$/u);
  expect(aux[2]?.request).toBe(aux[4]?.request);
  expect(new Set(aux.map((row) => row.request)).size).toBe(7);
  expect(
    main.map((row) => [
      row.provider,
      row.outcome,
      row.input,
      row.cacheRead,
      row.cacheWrite,
      row.output,
      row.totalInput,
    ]),
  ).toEqual([
    ['codex', 'failed', 40, 10, null, 3, 50],
    ['claude', 'completed', 0, 12, 4, 2, 16],
    ['claude', 'failed', 8, 0, 2, 0, 10],
    ['codex', 'completed', 20, 0, null, 4, 20],
  ]);
  // 固定シナリオの成功は各セッション1件。失敗した主会話と中断した補助試行も分子に含む。
  const scored = (session: string | null | undefined) =>
    [
      ...main.filter((row) => row.session === session),
      ...aux.filter((row) => row.session === session && row.launches === 1),
    ].map((row) => row.totalInput);
  expect(scored(codexFailed?.session)).toEqual([50, 20, 3, 8]);
  expect(scored(claudeFailed?.session)).toEqual([16, 10, 6]);
});
