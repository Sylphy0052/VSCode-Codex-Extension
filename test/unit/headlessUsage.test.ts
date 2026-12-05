import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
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
