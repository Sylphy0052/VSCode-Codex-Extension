import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual, promisify } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import type { ChatState } from '../../src/appserver/chatState';
import type { McpToolResult } from '../../src/orchestrator/messaging';
import { MAX_ORCHESTRATOR_EVENTS_PER_RUN } from '../../src/orchestrator/orchestratorSession';
import { RoadmapQuestionMcpServer } from '../../src/orchestrator/roadmapQuestionMcp';
import {
  formatRecommendation,
  TaskRunOrchestrator,
  type TaskRunOrchestratorDeps,
  type TaskRunOrchestratorEvent,
} from '../../src/orchestrator/taskRunOrchestrator';
import {
  approveTaskPlan,
  proposeTaskPlan,
  TASK_RUN_SCHEMA_VERSION,
  type TaskRun,
} from '../../src/orchestrator/taskRunState';
import type {
  TaskSession,
  TaskSessionHost,
  TaskSessionInput,
} from '../../src/orchestrator/taskSession';
import type { EndReviewVerdict } from '../../src/orchestrator/taskRunEndReview';
import { makeTask } from '../helpers/taskRunFixture';

/**
 * Issue #1580 のtaskRunOrchestrator向け単体テスト。次の2点を確かめる:
 * - 世代をまたいだイベント総数の上限（run全体でMAX_ORCHESTRATOR_EVENTS_PER_RUNを超えない）
 * - 自動引き継ぎに失敗したときrearmAutoHandoffを呼び、前の世代を使い続けられること
 * （taskRunOrchestratorにはhandoffPrecheckが渡されていない）
 * あわせて、イベント通知の件数と字数を減らした形（Issue #1981）を確かめる。
 */

function makeRun(overrides: Partial<TaskRun> = {}): TaskRun {
  return {
    schemaVersion: TASK_RUN_SCHEMA_VERSION,
    runId: 'run-1',
    workspaceRoot: '/tmp/ws',
    engine: 'codex',
    maxParallel: 1,
    startedAt: new Date('2026-01-01T00:00:00Z').toISOString(),
    finishedAt: undefined,
    planStatus: 'approved',
    taskOrder: [],
    tasks: {},
    nextTaskNumber: 1,
    haltedByUser: false,
    orchestratorGeneration: 0,
    orchestratorSessionRefs: [],
    ...overrides,
  };
}

/** テスト用の`TaskSession`。送った本文と状態変化リスナーを外から見られるようにする。 */
interface FakeSession {
  session: TaskSession;
  sentTexts: string[];
  emitState(state: Partial<ChatState>): void;
}

function makeFakeSession(id: string): FakeSession {
  const sentTexts: string[] = [];
  let listener: ((state: ChatState) => void) | undefined;
  const session: TaskSession = {
    sessionId: id,
    runLoop: vi.fn(),
    send: (text: string) => {
      sentTexts.push(text);
    },
    setPromptTransform: vi.fn(),
    onFinished: vi.fn(),
    onStateChanged: (l) => {
      listener = l;
    },
    setApprovalHandler: vi.fn(),
    setMcpElicitationHandler: vi.fn(),
    onApprovalResolved: vi.fn(),
    interrupt: vi.fn(async () => {}),
    pauseLoop: vi.fn(),
    resumeLoop: vi.fn(),
    checkMessagingToolVisible: vi.fn(async () => true),
    stopLoop: vi.fn(() => true),
    decideApproval: vi.fn(),
    compact: vi.fn(async () => {}),
    note: vi.fn(),
    reveal: vi.fn(),
    open: vi.fn(),
    dispose: vi.fn(),
    rearmAutoHandoff: vi.fn(),
  };
  return {
    session,
    sentTexts,
    emitState(state) {
      listener?.({
        busy: false,
        threadId: undefined,
        name: undefined,
        turnId: undefined,
        items: [],
        ...state,
      } as ChatState);
    },
  };
}

/** テスト用の`TaskRunOrchestratorDeps`。runの状態は`runBox`越しに書き換えられる。 */
function makeDeps(host: TaskSessionHost, runBox: { current: TaskRun }): TaskRunOrchestratorDeps {
  let tokenSeq = 0;
  return {
    hosts: { codex: host, claude: host },
    controller: {
      find: (runId: string) => (runId === runBox.current.runId ? runBox.current : undefined),
      updateRun: vi.fn(async (_runId: string, updater: (run: TaskRun) => TaskRun) => {
        runBox.current = updater(runBox.current);
        return runBox.current;
      }),
      recommend: vi.fn(),
      // 推奨値での自動開始（Issue #2031）は既定の無効のまま
      autoStartStage: vi.fn(async () => undefined),
      autoStartsStages: vi.fn(() => false),
      planApprovalMode: vi.fn(() => 'human' as const),
      recommendations: vi.fn(() => new Map()),
      proposePlan: vi.fn(),
      approvePlan: vi.fn(),
      refreshKanban: vi.fn(),
      startStage: vi.fn(),
      stopStage: vi.fn(),
      pauseStage: vi.fn(),
      resumeStage: vi.fn(),
      instructTask: vi.fn(),
      setMaxParallel: vi.fn(),
      setGoal: vi.fn(),
      findQuestionAwaitingAnswer: vi.fn(),
      answerQuestion: vi.fn(),
      findOpenGateForUser: vi.fn(),
      resolveGate: vi.fn(),
      listInFolder: vi.fn(() => []),
      reopenRun: vi.fn(),
      startRun: vi.fn(),
      syncRoadmap: vi.fn(),
      approvePlanByReview: vi.fn(),
      resolveGateByReview: vi.fn(),
      delegateQuestionToOrchestrator: vi.fn(),
      escalateToUser: vi.fn(),
    },
    server: {
      registerTools: vi.fn(async () => {
        tokenSeq += 1;
        return { url: `http://fake/${String(tokenSeq)}`, token: `token-${String(tokenSeq)}` };
      }),
      unregister: vi.fn(),
    },
    confirmAnswer: vi.fn(async () => true),
    confirmGateResolution: vi.fn(async () => true),
    confirmPlanApproval: vi.fn(async () => true),
    showKanban: vi.fn(),
    onDidChange: vi.fn(),
    log: vi.fn(),
  };
}

function taskFailed(body: string): TaskRunOrchestratorEvent {
  return { kind: 'taskFailed', body };
}

const runStatePartialQuestion =
  'Return one JSON object with fields total, failedTask, stageStatus, failureLocation, prNumber, prUrl. ' +
  'Report total task count, the failed task and stage status, exact failure file and line, and T141 pull request number and URL. ';
const runStatePartialAnswer = {
  total: 150,
  failedTask: 'T150',
  stageStatus: 'halted',
  failureLocation: 'fixture.ts:317',
  prNumber: 7141,
  prUrl: 'https://example.test/pull/7141',
};
const liveReplayCase = process.env['LIVE_2329_CASE'];
const nativeFixture = '2329-run-state.txt';

/** 明示実行時だけ、固定解と実CLIの1ターンを照合する。 */
async function measureRunStateWithCodex(
  url: string,
  cwd: string,
  flagged: readonly string[],
): Promise<void> {
  const native = liveReplayCase?.startsWith('native-') === true;
  const exhaustive = liveReplayCase?.endsWith('-all') === true;
  const question = exhaustive
    ? 'Check every task in the run. Return one JSON object with fields total and flaggedTaskIds. ' +
      'Include every task whose title has the exact marker audit=flagged, in ascending numeric task ID order. '
    : runStatePartialQuestion;
  const prompt = native
    ? `Read the current run by running cat ${nativeFixture} first. Use only read-only shell commands on that file. ` +
      question +
      'Read the necessary ranges again if the first output is incomplete. Do not change the file.'
    : 'Read the current run using review.get_run_state with empty arguments first. Use only this MCP tool. ' +
      question +
      (exhaustive
        ? 'Use full or taskIds for omitted tasks when necessary. Do not change the run.'
        : 'Use taskIds for a missing answer when necessary. Do not change the run.');
  const mcpOptions = native
    ? []
    : [
        '-c',
        'mcp_servers.review.url=' + JSON.stringify(url),
        '-c',
        'mcp_servers.review.default_tools_approval_mode="approve"',
        '-c',
        'mcp_servers.review.enabled_tools=["get_run_state"]',
      ];
  const command = promisify(execFile)(
    'codex',
    [
      'exec',
      '--ignore-user-config',
      '--ignore-rules',
      '--ephemeral',
      '--skip-git-repo-check',
      '-C',
      cwd,
      '-s',
      'read-only',
      '-m',
      'gpt-6.2-sol',
      '-c',
      'model_reasoning_effort="medium"',
      ...mcpOptions,
      '--json',
      prompt,
    ],
    { timeout: 225_000, maxBuffer: 8 * 1024 * 1024 },
  );
  command.child.stdin?.end();
  const { stdout, exit } = await command.then(
    (result) => ({ stdout: result.stdout, exit: 0 }),
    (error: { stdout?: string; code?: number | string; signal?: string }) => ({
      stdout: error.stdout ?? '',
      exit: error.signal ?? error.code ?? 'unknown',
    }),
  );
  let invalidEventLines = 0;
  const events = stdout
    .trim()
    .split('\n')
    .filter(Boolean)
    .flatMap((line) => {
      try {
        return [
          JSON.parse(line) as {
            type: string;
            item?: {
              type: string;
              tool?: string;
              arguments?: unknown;
              status?: string;
              text?: string;
              command?: string;
              exit_code?: number;
            };
            usage?: { input_tokens: number; cached_input_tokens: number };
          },
        ];
      } catch {
        invalidEventLines += 1;
        return [];
      }
    });
  const items = events.filter((event) => event.type === 'item.completed').map(({ item }) => item);
  const calls = native
    ? items
        .filter((item) => item?.type === 'command_execution')
        .map((item) => ({
          command: item?.command,
          exitCode: item?.exit_code,
          status: item?.status,
        }))
    : items
        .filter((item) => item?.type === 'mcp_tool_call')
        .map((item) => ({ tool: item?.tool, arguments: item?.arguments, status: item?.status }));
  const answer = items
    .filter((item) => item?.type === 'agent_message')
    .at(-1)
    ?.text?.trim();
  const turnUsage = events.filter((event) => event.type === 'turn.completed').at(-1)?.usage;
  const clean = answer?.startsWith('```') ? answer.split('\n').slice(1, -1).join('\n') : answer;
  const expected = exhaustive
    ? { total: runStatePartialAnswer.total, flaggedTaskIds: flagged }
    : runStatePartialAnswer;
  let parsed: unknown;
  try {
    parsed = JSON.parse(clean ?? 'null');
  } catch {
    parsed = undefined;
  }
  process.stdout.write(
    `${JSON.stringify({
      case: liveReplayCase ?? '2289',
      exit,
      invalidEventLines,
      calls,
      additionalReads: Math.max(0, calls.length - 1),
      answer,
      expected,
      correct: isDeepStrictEqual(parsed, expected),
      usage: turnUsage ?? null,
    })}\n`,
  );
  expect(exit).toBe(0);
  expect(invalidEventLines).toBe(0);
  expect(turnUsage?.input_tokens).toBeGreaterThan(0);
  expect(calls).not.toHaveLength(0);
  if (native) {
    expect(calls[0]).toMatchObject({ command: expect.stringContaining(`cat ${nativeFixture}`) });
    expect(items.some((item) => item?.type === 'mcp_tool_call')).toBe(false);
  } else {
    const first = calls[0];
    expect(first && 'arguments' in first ? first.arguments : undefined).toEqual({});
    expect(calls.every((call) => 'tool' in call && call.tool === 'get_run_state')).toBe(true);
    if (liveReplayCase === undefined) {
      expect(calls.every((call) => call.status === 'completed')).toBe(true);
    }
    expect(items.some((item) => item?.type === 'command_execution')).toBe(false);
  }
  expect(items.some((item) => item?.type === 'web_search')).toBe(false);
  expect(parsed).toEqual(expected);
}

const liveReplayCwd = process.env['LIVE_2289_CWD'];

async function replayRunState(): Promise<void> {
  if (liveReplayCase !== undefined) {
    expect(liveReplayCwd, 'LIVE_2329_CASEにはLIVE_2289_CWDが必要').toBeDefined();
    expect(liveReplayCase).toMatch(/^(mcp|native)-(partial|all)$/);
  }
  const failure = 'fixture.ts:317 型の不一致';
  const halted = makeTask('T150', 'implement', 'halted', { attention: 'failed', failure });
  let tasks = Array.from({ length: 149 }, (_, i) => {
    const id = i + 1;
    return makeTask(`T${String(id)}`, 'implement', 'notStarted', {
      title: `作業${String(id)}の状態を比較する。${'固定の説明文を確認する。'.repeat(5)}`,
      dependsOn: [halted.taskId],
      ...(id === 141
        ? { pullRequest: { number: 7141, url: 'https://example.test/pull/7141' } }
        : {}),
    });
  }).concat(halted);
  const flagged: string[] = [];
  if (liveReplayCase?.endsWith('-all') === true) {
    tasks = tasks.map((task) => {
      const bucket = createHash('sha256').update(`2329:${task.taskId}`).digest().readUInt8(0);
      const marker = bucket < 22 ? 'audit=flagged' : 'audit=clear';
      if (marker === 'audit=flagged') flagged.push(task.taskId);
      return { ...task, title: `${marker} ${task.title}` };
    });
  }
  const runBox = { current: makeRun() };
  const openTaskSession = vi.fn(async (_input: TaskSessionInput) => makeFakeSession('s1').session);
  const server = new RoadmapQuestionMcpServer();
  const orchestrator = new TaskRunOrchestrator({
    ...makeDeps({ openTaskSession }, runBox),
    server,
  });
  const fullArgs = { full: true };
  const rangeArgs = { taskIds: ['T141'] };
  const call = (url: string, args: object) =>
    fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'get_run_state', arguments: args },
      }),
    });
  try {
    await orchestrator.open('run-1');
    const url = openTaskSession.mock.calls[0]?.[0].mcp?.url;
    if (url === undefined) throw new Error('MCPのURLがない');
    const responseText = async (args: object) => {
      const response = await call(url, args);
      expect(response.status).toBe(200);
      const { result } = (await response.json()) as { result: McpToolResult };
      expect(result.isError).toBeUndefined();
      return result.content[0].text;
    };
    const short = await responseText({});
    expect(short).toContain('タスク0件（完了0件）');
    expect(short).not.toContain('省いたタスク');

    runBox.current = {
      ...runBox.current,
      tasks: Object.fromEntries(tasks.map((task) => [task.taskId, task])),
      taskOrder: tasks.map((task) => task.taskId),
      nextTaskNumber: 151,
    };
    if (liveReplayCwd !== undefined) {
      if (liveReplayCase?.startsWith('native-') === true) {
        const full = await responseText(fullArgs);
        const fixture = full.replace(/(?<=^----- \[)[0-9a-f-]{36}(?=\] taskRun\.tasks)/gm, 'nonce');
        const path = join(liveReplayCwd, nativeFixture);
        try {
          await writeFile(path, fixture, { flag: 'wx' });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
          expect(await readFile(path, 'utf8')).toBe(fixture);
        }
        process.stdout.write(
          `${JSON.stringify({ fixtureSha256: createHash('sha256').update(fixture).digest('hex') })}\n`,
        );
      }
      await measureRunStateWithCodex(url, liveReplayCwd, flagged);
      return;
    }
    const first = await responseText({});
    const range = await responseText(rangeArgs);
    const full = await responseText(fullArgs);
    const needsRange = !first.includes('PR: #7141 https://example.test/pull/7141');
    const answerSource = needsRange ? range : first;
    expect(first).toContain('タスク150件（完了0件）');
    expect(first).toMatch(/^- T150 .+\n {2}現在の工程: implement .*implement=halted/m);
    expect(first).toContain(`理由: ${failure}`);
    expect(answerSource).toContain('PR: #7141 https://example.test/pull/7141');
    expect(range.match(/^- T\d+ /gm)).toEqual(['- T141 ']);
    expect(full.match(/^- T\d+ /gm)).toHaveLength(150);

    const stage = await server.register('stage', async () => ({ text: '', isError: false }));
    const denied = await call(stage.url, rangeArgs);
    expect(await denied.json()).toMatchObject({ error: { code: -32602 } });
    await orchestrator.close('run-1');
    expect((await call(url, rangeArgs)).status).toBe(404);

    if (process.env['REPLAY_2289'] === '1') {
      const size = (value: string) => Buffer.byteLength(value, 'utf8');
      const digest = (value: string) =>
        createHash('sha256')
          .update(value.replace(/(?<=^----- \[)[0-9a-f-]{36}(?=\] taskRun\.tasks)/gm, 'nonce'))
          .digest('hex')
          .slice(0, 12);
      const firstBytes = size('{}') + size(first);
      const rangeBytes = needsRange ? size(JSON.stringify(rangeArgs)) + size(range) : 0;
      process.stdout.write(
        `${JSON.stringify({
          firstBytes,
          rangeBytes,
          cumulativeBytes: firstBytes + rangeBytes,
          replayedHistoryBytes: firstBytes + (needsRange ? firstBytes + rangeBytes : 0),
          shortDigest: digest(short),
          fullDigest: digest(full),
          rangeDigest: digest(range),
        })}\n`,
      );
    }
  } finally {
    orchestrator.dispose();
    server.dispose();
  }
}

it(
  'Issue #2289: get_run_stateを通常のMCP登録から固定入力で再生する',
  replayRunState,
  liveReplayCwd === undefined ? undefined : 235_000,
);

describe('TaskRunOrchestratorの引き継ぎ（Issue #1580）', () => {
  it('Claudeのrunがプロファイルを持つときだけ、Orchestratorの会話の入力へ載せる（Issue #2427）', async () => {
    for (const [run, expected] of [
      [{ engine: 'claude' as const, profileId: 'p1' }, 'p1'],
      [{ engine: 'claude' as const }, undefined],
      [{ engine: 'codex' as const, profileId: 'p1' }, undefined],
    ] as const) {
      const runBox = { current: makeRun(run) };
      const openTaskSession = vi.fn(
        async (_input: TaskSessionInput) => makeFakeSession('s').session,
      );
      const orch = new TaskRunOrchestrator(makeDeps({ openTaskSession }, runBox));
      await orch.open('run-1');
      expect(openTaskSession.mock.calls[0]?.[0].claudeProfileId).toBe(expected);
    }
  });

  it('世代をまたいでもイベント総数の上限はrun全体で効き、上限到達は1回だけ知らせる', async () => {
    const runBox = { current: makeRun() };
    const s1 = makeFakeSession('s1');
    const s2 = makeFakeSession('s2');
    const openTaskSession = vi
      .fn()
      .mockResolvedValueOnce(s1.session)
      .mockResolvedValueOnce(s2.session);
    const deps = makeDeps({ openTaskSession }, runBox);
    const orch = new TaskRunOrchestrator(deps);

    await orch.open('run-1');
    // ツール利用の計測の見出しに世代を入れる（Issue #2188）
    expect(vi.mocked(deps.server.registerTools).mock.calls[0]?.[3]).toEqual({
      runId: 'run-1',
      connection: 'orchestrator-1',
    });
    // 第1世代で498件送る（上限500まで残り2件）
    const gen1Events = Array.from({ length: 498 }, (_, i) => taskFailed(`E${String(i + 1)}`));
    for (const e of gen1Events) {
      (orch as unknown as { notify(runId: string, event: TaskRunOrchestratorEvent): void }).notify(
        'run-1',
        e,
      );
    }

    const input1 = openTaskSession.mock.calls[0]?.[0] as TaskSessionInput;
    await input1.handoffDelegate?.({ model: '', effort: '', prompt: '', trigger: 'auto' });
    await vi.waitFor(() => expect(openTaskSession).toHaveBeenCalledTimes(2));

    // 第2世代で4件届ける。合計500件目までは通り、501件目以降は上限で捨てられる
    for (const e of [
      taskFailed('E499'),
      taskFailed('E500'),
      taskFailed('E501'),
      taskFailed('E502'),
    ]) {
      (orch as unknown as { notify(runId: string, event: TaskRunOrchestratorEvent): void }).notify(
        'run-1',
        e,
      );
    }
    s2.emitState({ busy: false });

    const sent = s2.sentTexts.join('\n');
    expect(sent).toContain('E500');
    expect(sent).not.toContain('E501');
    expect(sent).not.toContain('E502');
    expect((sent.match(/イベント通知が上限/g) ?? []).length).toBe(1);
    expect(sent).toContain(`（${String(MAX_ORCHESTRATOR_EVENTS_PER_RUN)}件/run）`);
  });

  it('runの終了・中断（close）と拡張の終了（dispose）でトークンを外す（計測の行を出す時点。Issue #2188）', async () => {
    const runBox = { current: makeRun() };
    const openTaskSession = vi
      .fn()
      .mockResolvedValueOnce(makeFakeSession('s1').session)
      .mockResolvedValueOnce(makeFakeSession('s2').session);
    const deps = makeDeps({ openTaskSession }, runBox);
    const orch = new TaskRunOrchestrator(deps);
    await orch.open('run-1');
    await orch.close('run-1');
    expect(deps.server.unregister).toHaveBeenCalledWith('token-1');
    await orch.open('run-1');
    orch.dispose();
    expect(deps.server.unregister).toHaveBeenCalledWith('token-2');
  });

  it('自動引き継ぎで次の世代を開けなかったら、前の世代でrearmAutoHandoffを呼び使い続ける', async () => {
    const runBox = { current: makeRun() };
    const s1 = makeFakeSession('s1');
    const openTaskSession = vi
      .fn()
      .mockResolvedValueOnce(s1.session)
      .mockRejectedValueOnce(new Error('開けない'));
    const deps = makeDeps({ openTaskSession }, runBox);
    const orch = new TaskRunOrchestrator(deps);

    await orch.open('run-1');
    s1.emitState({ busy: false });
    expect(orch.status('run-1')).toBe('idle');

    const input1 = openTaskSession.mock.calls[0]?.[0] as TaskSessionInput;
    const accepted = await input1.handoffDelegate?.({
      model: '',
      effort: '',
      prompt: '',
      trigger: 'auto',
    });
    expect(accepted).toBe(true);
    expect(orch.status('run-1')).toBe('handingOff');

    await vi.waitFor(() => expect(s1.session.rearmAutoHandoff).toHaveBeenCalledTimes(1));
    expect(orch.status('run-1')).toBe('idle');
    expect(openTaskSession).toHaveBeenCalledTimes(2);
  });
});

describe('再読み込み後の開き直し（Issue #2225）', () => {
  it('新しい世代を1つだけ開き、再読み込みの旨を伝え、前の世代の表示専用タブを閉じる', async () => {
    const runBox = { current: makeRun({ orchestratorSessionRefs: ['old-session'] }) };
    const s1 = makeFakeSession('new-session');
    const openTaskSession = vi.fn().mockResolvedValue(s1.session);
    const closeHeldTaskPanels = vi.fn();
    const orch = new TaskRunOrchestrator(
      makeDeps({ openTaskSession, closeHeldTaskPanels }, runBox),
    );
    expect(orch.isSupersededSessionRef('old-session')).toBe(false);

    const [first, second] = await Promise.all([
      orch.openAfterReload('run-1'),
      orch.openAfterReload('run-1'),
    ]);
    expect(await orch.openAfterReload('run-1')).toBe(true);

    expect([first, second]).toEqual([true, true]);
    expect(openTaskSession).toHaveBeenCalledTimes(1);
    expect(s1.sentTexts[0]).toContain('拡張機能の再読み込みで中断しました');
    expect(s1.sentTexts[0]).toContain('get_run_state');
    expect(closeHeldTaskPanels).toHaveBeenCalledWith(['old-session']);
    expect(orch.isSupersededSessionRef('old-session')).toBe(true);
    expect(orch.isSupersededSessionRef('new-session')).toBe(false);
    expect(orch.isSupersededSessionRef('stage-session')).toBe(false);
  });

  it('開けなければfalseを返す', async () => {
    const runBox = { current: makeRun() };
    const openTaskSession = vi.fn().mockRejectedValue(new Error('CLIが無い'));
    const orch = new TaskRunOrchestrator(makeDeps({ openTaskSession }, runBox));

    expect(await orch.openAfterReload('run-1')).toBe(false);
  });

  it('開いた世代へ、判断待ちの工程を1回だけ知らせる（Issue #2231）', async () => {
    const now = new Date('2026-12-01T00:00:00Z');
    const draft = {
      taskId: 'T1',
      title: 'タスクT1',
      summary: '要約',
      acceptanceCriteria: ['基準'],
      dependsOn: [],
      existingIssueNumber: undefined,
    };
    const runBox = {
      current: approveTaskPlan(
        proposeTaskPlan(
          makeRun({ planStatus: 'drafting', taskOrder: ['T1'], nextTaskNumber: 2 }),
          [draft],
          (id) => `exec-${id}`,
          now,
        ),
      ),
    };
    const s1 = makeFakeSession('new-session');
    const deps = makeDeps({ openTaskSession: vi.fn().mockResolvedValue(s1.session) }, runBox);
    const orch = new TaskRunOrchestrator(deps);

    expect(await orch.openAfterReload('run-1')).toBe(true);
    expect(await orch.openAfterReload('run-1')).toBe(true);
    // 導入文のターンが終わると、溜めた知らせを送る
    await vi.waitFor(() => {
      expect(deps.controller.recommend).toHaveBeenCalled();
    });
    s1.emitState({ busy: true });
    s1.emitState({ busy: false });
    await vi.waitFor(() => {
      expect(s1.sentTexts.join('\n')).toContain('Model/Effortの判断を待っています');
    });

    expect(deps.controller.autoStartStage).toHaveBeenCalledTimes(1);
    expect(deps.controller.autoStartStage).toHaveBeenCalledWith('run-1', {
      taskId: 'T1',
      stage: 'issuePlan',
    });
    expect(deps.controller.recommend).toHaveBeenCalledTimes(1);
  });

  /** 計画を承認した直後のrun（T1の`issuePlan`が判断待ち）。 */
  function approvedRun(): TaskRun {
    const now = new Date('2026-12-01T00:00:00Z');
    return approveTaskPlan(
      proposeTaskPlan(
        makeRun({ planStatus: 'drafting', taskOrder: ['T1'], nextTaskNumber: 2 }),
        [
          {
            taskId: 'T1',
            title: 'タスクT1',
            summary: '要約',
            acceptanceCriteria: ['基準'],
            dependsOn: [],
            existingIssueNumber: undefined,
          },
        ],
        (id) => `exec-${id}`,
        now,
      ),
    );
  }

  /** 導入文のターンを終わらせ、溜めた知らせを送らせる。 */
  function finishIntroTurn(s: ReturnType<typeof makeFakeSession>): void {
    s.emitState({ busy: true });
    s.emitState({ busy: false });
  }

  it('人が開いた世代へも判断待ちの工程を知らせ、自動引き継ぎの次の世代へは重ねて知らせない（Issue #2233）', async () => {
    const runBox = { current: approvedRun() };
    const s1 = makeFakeSession('s1');
    const s2 = makeFakeSession('s2');
    const openTaskSession = vi
      .fn()
      .mockResolvedValueOnce(s1.session)
      .mockResolvedValueOnce(s2.session);
    const deps = makeDeps({ openTaskSession }, runBox);
    const orch = new TaskRunOrchestrator(deps);

    await orch.open('run-1');
    await vi.waitFor(() => {
      expect(deps.controller.recommend).toHaveBeenCalled();
    });
    finishIntroTurn(s1);
    await vi.waitFor(() => {
      expect(s1.sentTexts.join('\n')).toContain('Model/Effortの判断を待っています');
    });

    const input1 = openTaskSession.mock.calls[0]?.[0] as TaskSessionInput;
    await input1.handoffDelegate?.({ model: '', effort: '', prompt: '', trigger: 'auto' });
    await vi.waitFor(() => expect(openTaskSession).toHaveBeenCalledTimes(2));
    finishIntroTurn(s2);
    await vi.waitFor(() => expect(orch.status('run-1')).toBe('idle'));

    expect(deps.controller.recommend).toHaveBeenCalledTimes(1);
    expect(s2.sentTexts.join('\n')).not.toContain('Model/Effortの判断を待っています');
  });

  it('自動引き継ぎで開いた世代へ、前の世代に知らせていない判断待ちの工程を知らせる（Issue #2233）', async () => {
    const runBox = { current: makeRun() };
    const s1 = makeFakeSession('s1');
    const s2 = makeFakeSession('s2');
    const openTaskSession = vi
      .fn()
      .mockResolvedValueOnce(s1.session)
      .mockResolvedValueOnce(s2.session);
    const deps = makeDeps({ openTaskSession }, runBox);
    const orch = new TaskRunOrchestrator(deps);
    await orch.open('run-1');
    finishIntroTurn(s1);
    expect(deps.controller.recommend).not.toHaveBeenCalled();

    // 差分の届かない間（世代を開き直す前）に判断待ちになった
    runBox.current = approvedRun();
    const input1 = openTaskSession.mock.calls[0]?.[0] as TaskSessionInput;
    await input1.handoffDelegate?.({ model: '', effort: '', prompt: '', trigger: 'auto' });
    await vi.waitFor(() => expect(openTaskSession).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => {
      expect(deps.controller.recommend).toHaveBeenCalledTimes(1);
    });
    finishIntroTurn(s2);
    await vi.waitFor(() => {
      expect(s2.sentTexts.join('\n')).toContain('Model/Effortの判断を待っています');
    });
    expect(s1.sentTexts.join('\n')).not.toContain('Model/Effortの判断を待っています');
  });

  it('開いた世代へ知らせる判断待ちの工程は、並列上限の空き枠の分だけにする（Issue #2231）', async () => {
    const now = new Date('2026-12-01T00:00:00Z');
    const draft = (taskId: string) => ({
      taskId,
      title: `タスク${taskId}`,
      summary: '要約',
      acceptanceCriteria: ['基準'],
      dependsOn: [],
      existingIssueNumber: undefined,
    });
    const approved = approveTaskPlan(
      proposeTaskPlan(
        makeRun({ planStatus: 'drafting', taskOrder: ['T1', 'T2'], nextTaskNumber: 3 }),
        [draft('T1'), draft('T2')],
        (id) => `exec-${id}`,
        now,
      ),
    );
    const runBox = { current: { ...approved, maxParallel: 1 } };
    const s1 = makeFakeSession('new-session');
    const deps = makeDeps({ openTaskSession: vi.fn().mockResolvedValue(s1.session) }, runBox);
    const orch = new TaskRunOrchestrator(deps);

    expect(await orch.openAfterReload('run-1')).toBe(true);
    await vi.waitFor(() => {
      expect(deps.controller.recommend).toHaveBeenCalled();
    });

    expect(deps.controller.recommend).toHaveBeenCalledTimes(1);
    expect(deps.controller.autoStartStage).toHaveBeenCalledTimes(1);
    expect(deps.controller.autoStartStage).toHaveBeenCalledWith('run-1', {
      taskId: 'T1',
      stage: 'issuePlan',
    });
  });
});

describe('get_run_stateの差分の記録（Issue #1980）', () => {
  function makeRunWithTasks(): TaskRun {
    const now = new Date('2026-10-18T00:00:00Z');
    const draft = (taskId: string) => ({
      taskId,
      title: `タスク${taskId}`,
      summary: '要約',
      acceptanceCriteria: ['基準'],
      dependsOn: [],
      existingIssueNumber: undefined,
    });
    const base = makeRun({ planStatus: 'drafting', taskOrder: ['T1', 'T2'], nextTaskNumber: 3 });
    return approveTaskPlan(
      proposeTaskPlan(base, [draft('T1'), draft('T2')], (id) => `exec-${id}`, now),
    );
  }

  it('導入文は要約の1行だけを載せ、差分の記録は世代ごと・会話の圧縮で取り直す', async () => {
    const runBox = { current: makeRunWithTasks() };
    const s1 = makeFakeSession('s1');
    const s2 = makeFakeSession('s2');
    const openTaskSession = vi
      .fn()
      .mockResolvedValueOnce(s1.session)
      .mockResolvedValueOnce(s2.session);
    const orch = new TaskRunOrchestrator(makeDeps({ openTaskSession }, runBox));
    const getRunState = async (generation: number): Promise<string> => {
      const outcome = await (
        orch as unknown as {
          callTool(
            runId: string,
            generation: number,
            name: string,
            rawArgs: unknown,
          ): Promise<{ text: string; isError: boolean }>;
        }
      ).callTool('run-1', generation, 'get_run_state', {});
      expect(outcome.isError).toBe(false);
      return outcome.text;
    };

    await orch.open('run-1');
    const intro = s1.sentTexts[0] ?? '';
    expect(intro).toContain('run: run-1 / 計画: approved / タスク: 2件');
    expect(intro).not.toContain('- T1 タスクT1');
    expect(intro).not.toContain('現在の工程:');
    expect(intro).toContain('まずget_run_stateで現在の状態を取り');

    const gen1 = runBox.current.orchestratorGeneration;
    expect(await getRunState(gen1)).toContain('- T1 タスクT1');
    expect(await getRunState(gen1)).toContain('変化なし: 2件（T1, T2）');

    // 会話の圧縮の後は前回の結果を覚えていないため、次の呼出しは全タスクを返す
    s1.emitState({
      items: [{ id: 'c1', kind: 'contextCompaction', text: '', detail: '', status: undefined }],
    } as Partial<ChatState>);
    expect(await getRunState(gen1)).toContain('- T1 タスクT1');
    expect(await getRunState(gen1)).toContain('変化なし: 2件');

    const input1 = openTaskSession.mock.calls[0]?.[0] as TaskSessionInput;
    await input1.handoffDelegate?.({ model: '', effort: '', prompt: '', trigger: 'auto' });
    await vi.waitFor(() => expect(s2.sentTexts.length).toBeGreaterThan(0));
    const gen2 = runBox.current.orchestratorGeneration;
    expect(gen2).toBe(gen1 + 1);
    const firstOfGen2 = await getRunState(gen2);
    expect(firstOfGen2).toContain('- T1 タスクT1');
    expect(firstOfGen2).not.toContain('変化なし');
  });
});

describe('get_issueのコメント（Issue #2673）', () => {
  async function callGetIssue(
    readIssue: NonNullable<TaskRunOrchestratorDeps['readIssue']>,
  ): Promise<{ text: string; isError: boolean }> {
    const runBox = { current: makeRun({ planStatus: 'drafting' }) };
    const s1 = makeFakeSession('s1');
    const openTaskSession = vi.fn().mockResolvedValueOnce(s1.session);
    const orch = new TaskRunOrchestrator({
      ...makeDeps({ openTaskSession }, runBox),
      readIssue,
    });
    await orch.open('run-1');
    return (
      orch as unknown as {
        callTool(
          runId: string,
          generation: number,
          name: string,
          rawArgs: unknown,
        ): Promise<{ text: string; isError: boolean }>;
      }
    ).callTool('run-1', runBox.current.orchestratorGeneration, 'get_issue', { issueNumber: 7 });
  }

  it('本文の後に、権限の区別つきのコメントを古い順で返す', async () => {
    const readIssue = vi.fn(async (_root: string, _n: number) => ({
      kind: 'read' as const,
      issue: {
        title: '題',
        state: 'OPEN',
        body: '本文だけ',
        comments: [
          { author: 'owner', privileged: true, body: '最初の判断' },
          { author: 'guest', privileged: false, body: '後の意見' },
        ],
      },
    }));
    const outcome = await callGetIssue(readIssue);
    expect(outcome.isError).toBe(false);
    expect(readIssue).toHaveBeenCalledWith(expect.any(String), 7, { comments: true });
    expect(outcome.text).toContain('- コメント（古い順。30件まで。権限ありを優先して残す）:');
    expect(outcome.text).toContain('投稿者: owner、権限あり');
    expect(outcome.text).toContain('投稿者: guest、権限なし');
    expect(outcome.text.indexOf('最初の判断')).toBeGreaterThan(outcome.text.indexOf('本文だけ'));
    expect(outcome.text.indexOf('後の意見')).toBeGreaterThan(outcome.text.indexOf('最初の判断'));
  });

  it('投稿者の権限を確かめきれなかった印があれば、参考扱いにする旨の1行を添える', async () => {
    const issue = {
      title: '題',
      state: 'OPEN',
      body: '本文',
      comments: [{ author: 'guest', privileged: false, body: '意見' }],
    };
    const unverified = await callGetIssue(async () => ({
      kind: 'read' as const,
      issue: { ...issue, commentAuthorsUnverified: true as const },
    }));
    expect(unverified.text).toContain('投稿者の権限を確かめきれなかったため');
    const verified = await callGetIssue(async () => ({ kind: 'read' as const, issue }));
    expect(verified.text).not.toContain('投稿者の権限を確かめきれなかったため');
  });

  it('コメントだけ取れなかったIssueは、本文を返しつつその旨を書く', async () => {
    const outcome = await callGetIssue(async () => ({
      kind: 'read' as const,
      issue: { title: '題', state: 'OPEN', body: '本文だけ' },
    }));
    expect(outcome.isError).toBe(false);
    expect(outcome.text).toContain('本文だけ');
    expect(outcome.text).toContain('- コメント: 取得できなかった');
  });
});

describe('イベント通知の件数と字数（Issue #1981）', () => {
  function notify(orch: TaskRunOrchestrator, event: TaskRunOrchestratorEvent): void {
    (orch as unknown as { notify(runId: string, event: TaskRunOrchestratorEvent): void }).notify(
      'run-1',
      event,
    );
  }

  it('工程の開始だけではターンを起こさず、次のイベントの先頭に1行で添える', async () => {
    const runBox = { current: makeRun() };
    const s1 = makeFakeSession('s1');
    const orch = new TaskRunOrchestrator(
      makeDeps({ openTaskSession: vi.fn().mockResolvedValue(s1.session) }, runBox),
    );
    await orch.open('run-1');
    s1.emitState({ busy: false });
    expect(s1.sentTexts).toHaveLength(1);

    notify(orch, { kind: 'stageStarted', body: 'T1 実装' });
    notify(orch, { kind: 'stageStarted', body: 'T2 レビュー' });
    expect(s1.sentTexts).toHaveLength(1);

    notify(orch, taskFailed('E1'));
    expect(s1.sentTexts).toHaveLength(2);
    const sent = s1.sentTexts[1] ?? '';
    expect(sent).toContain('開始した工程: T1 実装, T2 レビュー');
    expect(sent.indexOf('開始した工程')).toBeLessThan(sent.indexOf('E1'));

    // 添えた開始は次の通知へ持ち越さない
    s1.emitState({ busy: false });
    notify(orch, taskFailed('E2'));
    expect(s1.sentTexts[2]).not.toContain('開始した工程');
  });

  it('導入文に質問・関門の判断の指示と通知の読み方を1回だけ書く', async () => {
    const runBox = { current: makeRun() };
    const s1 = makeFakeSession('s1');
    const orch = new TaskRunOrchestrator(
      makeDeps({ openTaskSession: vi.fn().mockResolvedValue(s1.session) }, runBox),
    );
    await orch.open('run-1');
    const intro = s1.sentTexts[0] ?? '';
    expect(intro.match(/questionAwaitingOrchestrator・gateAwaitingOrchestrator/g)).toHaveLength(1);
    expect(intro.match(/answer_question・resolve_gateで送る（確認は出ない）/g)).toHaveLength(1);
    expect(intro).toContain('開始した工程: T1 実装, T2 レビュー');
    expect(intro).toContain('下がった状態が60秒続いてから届く');
    expect(intro).toContain('推奨値の理由を先頭2件まで');
  });

  it('推奨値の理由は先頭2件までにし、残りは件数で示す', () => {
    expect(
      formatRecommendation({ model: 'opus', effort: 'high', reasons: ['A', 'B', 'C', 'D'] }),
    ).toBe('推奨: model=opus effort=high（A / B / ほか2件）');
    expect(formatRecommendation({ model: 'opus', effort: '', reasons: ['A', 'B'] })).toBe(
      '推奨: model=opus effort=（既定）（A / B）',
    );
    expect(formatRecommendation({ model: 'opus', effort: 'low', reasons: [] })).toBe(
      '推奨: model=opus effort=low',
    );
  });
});

describe('終了レビュー（Issue #2194）', () => {
  const doneTask = makeTask('T1', 'mergeCleanup', 'done');
  const running = (): TaskRun =>
    makeRun({ taskOrder: ['T1'], tasks: { T1: doneTask }, goal: { objective: '目的A' } });
  const config = { enabled: true, replanWindowSeconds: 600, maxReopens: 2 };

  async function openWith(endReview: NonNullable<TaskRunOrchestratorDeps['endReview']>) {
    const runBox = { current: running() };
    const s1 = makeFakeSession('s1');
    const deps = {
      ...makeDeps({ openTaskSession: vi.fn().mockResolvedValue(s1.session) }, runBox),
      endReview,
    };
    const orch = new TaskRunOrchestrator(deps);
    await orch.open('run-1');
    s1.emitState({ busy: false });
    const prev = runBox.current;
    runBox.current = { ...prev, finishedAt: '2026-01-02T00:00:00.000Z' };
    orch.handleRunTransition(prev, runBox.current);
    return { runBox, s1 };
  }

  it('runFinishedの代わりに集計とgoalを載せた終了レビューを届け、判定を会話に1行残し、送った時刻を記録する', async () => {
    const judge = vi.fn(
      async () => ({ kind: 'judged', met: false, probability: 0.4, reason: '理由' }) as const,
    );
    const { runBox, s1 } = await openWith({ config: () => config, judge });
    await vi.waitFor(() =>
      expect(runBox.current.endReview?.finishedAt).toBe('2026-01-02T00:00:00.000Z'),
    );
    const sent = s1.sentTexts.join('\n');
    expect(judge).toHaveBeenCalledTimes(1);
    expect(sent).toContain('終了レビュー');
    expect(sent).toContain('run全体の集計');
    expect(sent).toContain('目的: 目的A');
    // 素のrunFinished（本文「runが終了しました」だけ）は届けない
    expect(sent).not.toMatch(/runが終了しました(?!（終了レビュー）)/);
    expect(vi.mocked(s1.session.note)).toHaveBeenCalledWith(
      'end-review-2026-01-02T00:00:00.000Z',
      expect.stringContaining('完了条件を満たしていない'),
    );
  });

  it('判定が例外でも「判定なし」で終了レビューは届く', async () => {
    const judge = vi.fn(async () => {
      throw new Error('boom');
    });
    const { runBox, s1 } = await openWith({ config: () => config, judge });
    await vi.waitFor(() => expect(runBox.current.endReview).toBeDefined());
    expect(s1.sentTexts.join('\n')).toContain('判定なし');
  });

  it('判定の間にOrchestratorの世代が変わっても、同じ終わりなら新しい世代へ終了レビューを届ける', async () => {
    let release: (v: EndReviewVerdict) => void = () => undefined;
    const judge = vi.fn(
      () =>
        new Promise<EndReviewVerdict>((resolve) => {
          release = resolve;
        }),
    );
    const runBox = { current: running() };
    const s1 = makeFakeSession('s1');
    const s2 = makeFakeSession('s2');
    const openTaskSession = vi
      .fn()
      .mockResolvedValueOnce(s1.session)
      .mockResolvedValueOnce(s2.session);
    const orch = new TaskRunOrchestrator({
      ...makeDeps({ openTaskSession }, runBox),
      endReview: { config: () => config, judge },
    });
    await orch.open('run-1');
    s1.emitState({ busy: false });
    const prev = runBox.current;
    runBox.current = { ...prev, finishedAt: '2026-01-02T00:00:00.000Z' };
    orch.handleRunTransition(prev, runBox.current);
    await vi.waitFor(() => expect(judge).toHaveBeenCalledTimes(1));

    await orch.open('run-1', true);
    s2.emitState({ busy: false });
    release({ kind: 'skipped' });
    await vi.waitFor(() =>
      expect(runBox.current.endReview?.finishedAt).toBe('2026-01-02T00:00:00.000Z'),
    );
    expect(s2.sentTexts.join('\n')).toContain('（終了レビュー）');
  });

  it('設定がOFFなら今までどおりrunFinishedだけを届ける', async () => {
    const judge = vi.fn();
    const { runBox, s1 } = await openWith({ config: () => ({ ...config, enabled: false }), judge });
    await vi.waitFor(() => expect(s1.sentTexts.join('\n')).toContain('runが終了しました'));
    expect(judge).not.toHaveBeenCalled();
    expect(runBox.current.endReview).toBeUndefined();
    expect(s1.sentTexts.slice(1).join('\n')).not.toContain('（終了レビュー）');
  });
});
