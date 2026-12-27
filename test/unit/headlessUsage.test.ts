import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { ChatSession } from '../../src/appserver/chatSession';
import type { ChatState } from '../../src/appserver/chatState';
import type { AppServerConnection } from '../../src/appserver/connection';
import { ClaudeStreamSession } from '../../src/claude/streamSession';
import { emptyClaudeConfig } from '../../src/claude/types';
import { emptyConfig } from '../../src/codex/types';
import type { Logger } from '../../src/log';
import { TurnUsageLog, turnUsageRefFor } from '../../src/provider/turnUsage';
import { ChatViewManager } from '../../src/view/chatView';
import { ClaudeChatViewManager } from '../../src/view/claudeChatView';
import { __mock } from '../mocks/vscode';
import { createFakeChildProcess } from '../helpers/fakeChildProcess';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  configureHeadlessCliLog,
  resetHeadlessCliStateForTest,
  runHeadlessPromptDetailed,
  type HeadlessCliDeps,
} from '../../src/loop/headlessCli';

const { spawnMock, mkdtempMock } = vi.hoisted(() => ({
  spawnMock: vi.fn(),
  mkdtempMock: vi.fn<(prefix: string) => Promise<string>>(),
}));
vi.mock(import('node:child_process'), async (original) => ({
  ...(await original()),
  spawn: spawnMock,
}));
vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>();
  return {
    ...actual,
    mkdtemp: mkdtempMock.mockImplementation((prefix) => actual.mkdtemp(prefix)),
  };
});

const deps: HeadlessCliDeps = {
  provider: 'claude',
  conversationInference: 'cloud',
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
  __mock.reset();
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

it('Codexの起動準備中に取り下げた要求は起動せず、起動後の取り下げは結果を返す', async () => {
  vi.useFakeTimers();
  const lines = collectUsage();
  mkdtempMock.mockImplementationOnce(async (prefix) => {
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
    return `${prefix}fixture-not-created`;
  });
  const cancel = new AbortController();
  const codex = { ...deps, provider: 'codex' as const, cancelBeforeLaunch: cancel.signal };
  const preparing = runHeadlessPromptDetailed(codex, 'fixture-preparing');
  await vi.advanceTimersByTimeAsync(20);
  cancel.abort();
  await vi.advanceTimersByTimeAsync(5);
  await expect(preparing).resolves.toMatchObject({ ok: false, superseded: true });
  await expect(runHeadlessPromptDetailed(codex, 'fixture-late')).resolves.toMatchObject({
    ok: false,
    superseded: true,
  });
  expect(spawnMock).not.toHaveBeenCalled();

  const running = new AbortController();
  delayedProcess(10, claudeResult(3));
  const launched = runHeadlessPromptDetailed(
    { ...deps, cancelBeforeLaunch: running.signal },
    'fixture-running',
  );
  await vi.advanceTimersByTimeAsync(5);
  running.abort();
  await vi.advanceTimersByTimeAsync(5);
  await expect(launched).resolves.toEqual({ ok: true, text: 'fixture-response' });
  expect(lines.map((line) => JSON.parse(line) as unknown)).toMatchObject([
    { outcome: 'coalesced', launches: 0, skipped: 1 },
    { outcome: 'coalesced', launches: 0, skipped: 1 },
    { outcome: 'ok', launches: 1, skipped: 0 },
  ]);
});

it('Codexの起動準備中に実行枠の譲渡と取り下げが重なっても、利用量を1回だけ記録する', async () => {
  vi.useFakeTimers();
  const lines = collectUsage();
  mkdtempMock.mockImplementationOnce(async (prefix) => {
    await new Promise<void>((resolve) => setTimeout(resolve, 5_000));
    return `${prefix}fixture-not-created`;
  });
  delayedProcess(10, claudeResult(4));
  const cancel = new AbortController();
  const preparing = runHeadlessPromptDetailed(
    { ...deps, provider: 'codex', cancelBeforeLaunch: cancel.signal },
    'fixture-preparing',
  );
  const human = runHeadlessPromptDetailed(
    { ...deps, kind: 'skillSelect', priority: 'human' },
    'fixture-human',
  );
  await vi.advanceTimersByTimeAsync(4_000);
  cancel.abort();
  await vi.advanceTimersByTimeAsync(2_000);
  await expect(preparing).resolves.toMatchObject({ ok: false, superseded: true });
  // 一時ディレクトリの片付け（実I/O）の後に、待っていた要求が起動する
  await vi.advanceTimersByTimeAsync(1_000);
  await expect(human).resolves.toMatchObject({ ok: true });
  expect(spawnMock).toHaveBeenCalledTimes(1);
  expect(lines.map((line) => JSON.parse(line) as unknown)).toMatchObject([
    { purpose: 'sessionPurpose', outcome: 'coalesced', launches: 0, skipped: 1 },
    { purpose: 'skillSelect', outcome: 'ok', launches: 1 },
  ]);
});

it.each([
  { cancel: true, outcome: 'aborted', waitMs: 20, runMs: 0, launches: 0 },
  { cancel: false, outcome: 'ok', waitMs: 25, runMs: 10, launches: 1 },
])('Codexの起動準備を実行時間と分ける (cancel=$cancel)', async ({ cancel, ...expected }) => {
  vi.useFakeTimers();
  const lines = collectUsage();
  const abort = new AbortController();
  const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  const dir = await fs.mkdtemp(join(tmpdir(), 'usage-fixture-'));
  mkdtempMock.mockImplementationOnce(async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
    return dir;
  });
  if (!cancel) {
    delayedProcess(
      10,
      JSON.stringify({
        type: 'item.completed',
        item: {
          type: 'agent_message',
          text: 'fixture-response',
        },
      }),
    );
  }
  const pending = runHeadlessPromptDetailed(
    { ...deps, provider: 'codex', signal: abort.signal },
    'fixture-prompt',
  );
  await vi.advanceTimersByTimeAsync(20);
  if (cancel) abort.abort();
  await vi.advanceTimersByTimeAsync(15);
  await pending;
  expect(spawnMock).toHaveBeenCalledTimes(expected.launches);
  expect(lines.map((line) => JSON.parse(line) as unknown)).toMatchObject([expected]);
});

it.each([
  { scenario: '起動前の譲渡', preparationMs: 750, firstInput: null, launched: false },
  { scenario: '起動後の譲渡（利用量あり）', preparationMs: 0, firstInput: 3, launched: true },
  { scenario: '起動後の譲渡（利用量欠測）', preparationMs: 0, firstInput: null, launched: true },
])('Codexの$scenarioを固定再生する (#2305)', async ({ preparationMs, firstInput, launched }) => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const lines = collectUsage();
  const completedState = {};
  const main = new TurnUsageLog().line(
    'codex',
    'completed',
    {
      inputTokens: 20,
      cachedInputTokens: 0,
      cacheWriteInputTokens: undefined,
      outputTokens: 4,
      totalTokens: 24,
      totalInputTokens: 20,
    },
    completedState,
  );
  const turnUsageRef = turnUsageRefFor(completedState);
  expect(turnUsageRef).toBeDefined();

  const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  const dir = await fs.mkdtemp(join(tmpdir(), 'usage-fixture-'));
  mkdtempMock.mockImplementationOnce(async () => {
    if (preparationMs > 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, preparationMs));
    }
    return dir;
  });
  const completion = (input: number) =>
    JSON.stringify({
      type: 'turn.completed',
      usage: { input_tokens: input, cached_input_tokens: 0, output_tokens: 1 },
    });
  if (launched) {
    delayedProcess(50, firstInput === null ? '' : completion(firstInput) + '\n', null);
  }
  fakeProcess(claudeResult(4));
  fakeProcess(completion(8));

  const background = runHeadlessPromptDetailed(
    { ...deps, provider: 'codex', kind: 'endSummary', turnUsageRef },
    'fixture-background',
  );
  await vi.advanceTimersByTimeAsync(100);
  expect(spawnMock).toHaveBeenCalledTimes(Number(launched));
  const human = runHeadlessPromptDetailed(
    { ...deps, kind: 'skillSelect', priority: 'human' },
    'fixture-human',
  );
  await vi.advanceTimersByTimeAsync(400);
  if (preparationMs > 500) await vi.advanceTimersByTimeAsync(preparationMs - 500);
  const outcomes = await Promise.all([background, human]);

  if (process.env['USAGE_REPLAY'] === '1') {
    process.stdout.write([main, ...lines.map((line) => `[auxUsage] ${line}`)].join('\n') + '\n');
  }
  expect(outcomes).toMatchObject([{ ok: true }, { ok: true }]);
  expect(spawnMock).toHaveBeenCalledTimes(launched ? 3 : 2);
  const rows = lines.map((line) => JSON.parse(line) as { request: string });
  expect(rows).toMatchObject([
    {
      ...turnUsageRef,
      purpose: 'endSummary',
      outcome: 'preempted',
      waitMs: launched ? 0 : 500,
      runMs: launched ? 500 : 0,
      launches: Number(launched),
      skipped: Number(!launched),
      interrupted: Number(launched),
      retries: 0,
      totalInput: firstInput,
    },
    { purpose: 'skillSelect', outcome: 'ok', launches: 1, retries: 0 },
    {
      ...turnUsageRef,
      purpose: 'endSummary',
      outcome: 'ok',
      launches: 1,
      skipped: 0,
      retries: 1,
      totalInput: 8,
    },
  ]);
  expect(rows[2]?.request).toBe(rows[0]?.request);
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

function notifyChatView(
  managerClass: typeof ChatViewManager | typeof ClaudeChatViewManager,
  log: Logger,
  session: ChatSession | ClaudeStreamSession,
): { notify: (state: ChatState) => void; deactivate: () => void } {
  // 描画や別の補助処理だけ差し替え、両ViewManagerの完了判定と要約起動は実物を使う。
  const noop = () => undefined;
  const manager = Object.assign(
    Object.create(managerClass.prototype) as {
      onSessionChange: (entry: object, state: ChatState) => void;
      active: object | undefined;
    },
    {
      log,
      onActivity: noop,
      shouldStopTurnAfterHandoff: () => false,
      trackConversation: noop,
      recordLoopCommands: noop,
      notifyTurnComplete: noop,
      maybeAutoName: noop,
      recordSessionPurposeMaterial: noop,
      notifyNewApprovals: noop,
      maybeAutoAnswerAskUserQuestion: noop,
      onUsage: noop,
      refreshUsage: noop,
      scheduleIdleShutdown: noop,
      scheduleLimitAutoResume: noop,
      maybeSwitchOnLimit: noop,
      maybeAutoHandoff: noop,
      maybeAutoReply: noop,
      observeOrdinaryCloseHint: noop,
      postState: noop,
      local: { mustStayLocal: () => false },
      claudePath: () => '/fixture-private-path/claude',
    },
  );
  const entry = {
    session,
    title: 'fixture',
    lastTurnCompletionSeq: session.getState().turnCompletionSeq,
    loop: { running: false, observe: noop },
    stateListeners: [],
  };
  manager.active = entry;
  return {
    notify: (state) => manager.onSessionChange(entry, state),
    deactivate: () => {
      manager.active = undefined;
    },
  };
}

function enableClaudeEndSummary(): void {
  __mock.setConfig('agent', {
    'chat.endSummary.enabled': true,
    'chat.endSummary.provider': 'claude',
  });
}

function codexMessage(
  session: ChatSession,
  turnId: string,
  kind: 'userMessage' | 'agentMessage',
  text: string,
): void {
  session.applyNotification('item/completed', {
    turnId,
    item: {
      id: `${turnId}-${kind}`,
      type: kind,
      ...(kind === 'userMessage' ? { content: [{ type: 'text', text }] } : { text }),
    },
  });
}

function claudeUser(session: ClaudeStreamSession, id: string): void {
  session.receive(
    JSON.stringify({
      type: 'user',
      uuid: id,
      message: { role: 'user', content: [{ type: 'text', text: 'fixture-prompt' }] },
    }) + '\n',
  );
}

it('Codexが次のturn/started前に切断した時、前の要約材料を失敗ターンに配賦しない', async () => {
  enableClaudeEndSummary();
  const lines = collectUsage();
  const main: string[] = [];
  const log: Logger = {
    info: (line) => {
      if (line.startsWith('[turnUsage] ')) main.push(line.slice('[turnUsage] '.length));
    },
    warn() {},
    error() {},
    show() {},
  };
  const connection = {
    async ensureStarted() {},
    async request(method: string) {
      return {
        result: method === 'thread/start' ? { thread: { id: 'fixture-codex-session' } } : {},
      };
    },
  } as unknown as AppServerConnection;
  const codex = new ChatSession(connection, log, (state) => view.notify(state));
  const view = notifyChatView(ChatViewManager, log, codex);
  await codex.start('/fixture-private-path', emptyConfig);

  fakeProcess(claudeResult(1));
  fakeProcess(claudeResult(2));
  const turnId = 'fixture-codex-first';
  codex.applyNotification('turn/started', { turn: { id: turnId } });
  codexMessage(codex, turnId, 'userMessage', 'fixture-previous-prompt');
  codexMessage(codex, turnId, 'agentMessage', 'fixture-previous-response');
  codex.applyNotification('turn/completed', { turn: { id: turnId, status: 'completed' } });
  await new Promise<void>((resolve) => setImmediate(resolve));

  await codex.send('fixture-next-prompt', emptyConfig);
  codex.markTurnFailed();
  await new Promise<void>((resolve) => setImmediate(resolve));
  const [first, failed] = main.map((line) => JSON.parse(line) as { turn: string });
  expect(first?.turn).not.toBe(failed?.turn);
  expect(lines.map((line) => JSON.parse(line) as unknown)).toMatchObject([
    { outcome: 'ok', totalInput: 1, turn: first?.turn },
    { outcome: 'ok', totalInput: 2, session: null, turn: null },
  ]);
});

it('CodexとClaude Codeを並行させて主会話と終了時要約を固定再生する (#2301)', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  enableClaudeEndSummary();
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
  const codex = new ChatSession(connection, log, (state) => codexView.notify(state));
  const codexView = notifyChatView(ChatViewManager, log, codex);
  await codex.start('/fixture-private-path', emptyConfig);
  const { proc } = createFakeChildProcess({ syncExitOnKill: true });
  const claude = new ClaudeStreamSession(
    () => '/fixture-private-path/claude',
    log,
    (state) => claudeView.notify(state),
    () => undefined,
    () => undefined,
    undefined,
    () => proc,
  );
  const claudeView = notifyChatView(ClaudeChatViewManager, log, claude);
  claude.start({
    cwd: '/fixture-private-path',
    target: { kind: 'new' },
    sessionId: '11111111-1111-1111-1111-111111111111',
    config: emptyClaudeConfig,
  });

  const codexTurn = (id: string, input: number, cached: number, output: number, status: string) => {
    codex.applyNotification('turn/started', { turn: { id } });
    codexMessage(
      codex,
      id,
      'userMessage',
      'fixture-prompt /fixture-private-path Authorization: Bearer fixture-credential',
    );
    if (status === 'failed') codexMessage(codex, id, 'agentMessage', 'fixture-response');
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
  claudeUser(claude, 'fixture-claude-user-1');
  codexTurn('fixture-codex-first', 50, 10, 3, 'failed');
  codexView.deactivate();
  await vi.advanceTimersByTimeAsync(30);
  claudeTurn('fixture-claude-first', claudeResult(0, 12, 4, 2), false);
  claude.send('fixture-retry-prompt');
  claudeUser(claude, 'fixture-claude-user-2');
  await vi.advanceTimersByTimeAsync(40);
  claudeTurn('fixture-claude-second', claudeResult(8, 0, 2, 0), true);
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
  if (process.env['USAGE_REPLAY_BASELINE'] === '1') return;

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
