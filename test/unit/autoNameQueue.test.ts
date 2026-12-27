import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChatItem, ChatState } from '../../src/appserver/chatState';
import {
  configureHeadlessCliLog,
  resetHeadlessCliStateForTest,
  runHeadlessPromptDetailed,
  type HeadlessOutcome,
  type HeadlessPriority,
} from '../../src/loop/headlessCli';
import { ChatViewManager } from '../../src/view/chatView';
import { ClaudeChatViewManager } from '../../src/view/claudeChatView';
import { ManuallyNamedSessionStore } from '../../src/view/sessionAutoName';
import { __mock } from '../mocks/vscode';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * 不要になったタブ名の要約を起動しないこと（Issue #2330）。
 *
 * 両ViewManagerの発火判定と、短命CLIの順番待ちは実物を使い、CLIのプロセスだけを差し替える。
 */

const { spawnMock } = vi.hoisted(() => ({ spawnMock: vi.fn() }));
vi.mock(import('node:child_process'), async (original) => ({
  ...(await original()),
  spawn: spawnMock,
}));
// Codexの一時ディレクトリの実I/Oを挟むと、完了までの待ちが定まらない
vi.mock('node:fs/promises', async (original) => ({
  ...(await original<typeof import('node:fs/promises')>()),
  mkdtemp: async (prefix: string) => `${prefix}fixture`,
  readFile: async () => '',
  rm: async () => undefined,
}));

interface FakeProcess {
  prompt: string;
  finish(result: string, code?: number): void;
}

const processes: FakeProcess[] = [];
const usage: { purpose: string; outcome: string; launches: number }[] = [];

function url(issue: number): string {
  return `https://github.com/acme/project/issues/${issue}`;
}

/** 起動したタブ名の要約が、最新のターンとして渡されたIssueの番号。起動した順。 */
function launchedIssues(): number[] {
  return processes
    .filter((p) => p.prompt.includes('タブ') && p.prompt.includes('/issues/'))
    .map((p) => Number([...p.prompt.matchAll(/\/issues\/(\d+)/gu)].at(-1)?.[1]));
}

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

function occupy(priority: HeadlessPriority): Promise<HeadlessOutcome> {
  return runHeadlessPromptDetailed(
    {
      provider: 'claude',
      conversationInference: 'cloud',
      executable: 'fixture',
      model: 'auto',
      timeoutMs: 60_000,
      kind: 'blocker',
      priority,
    },
    'blocker',
  );
}

const providers = [
  { provider: 'codex' as const, managerClass: ChatViewManager },
  { provider: 'claude' as const, managerClass: ClaudeChatViewManager },
];

function createPanel({ provider, managerClass }: (typeof providers)[number]) {
  const names = new Map<string, string>();
  const items: ChatItem[] = [];
  const values = new Map<string, unknown>();
  const marks = new ManuallyNamedSessionStore({
    get: <T>(key: string, fallback: T) => (values.get(key) as T | undefined) ?? fallback,
    update: async (key: string, value: unknown) => void values.set(key, value),
  } as ConstructorParameters<typeof ManuallyNamedSessionStore>[0]);
  const noop = () => undefined;
  let tabName: string | undefined;
  const session = {
    threadId: 'session-1',
    getState: () => ({ items: [...items], name: tabName }) as unknown as ChatState,
    setName: async (name: string) => {
      tabName = name;
    },
    getProfile: noop,
    dispose: noop,
  };
  const entry = {
    session,
    disposed: false,
    persistModelSettings: true,
    loop: { running: false, observe: noop, stop: noop },
    cwd: undefined,
    lastTurnCompletionSeq: 0,
    stateListeners: [],
  };
  const manager = Object.assign(
    Object.create(managerClass.prototype) as {
      maybeAutoName(target: object, state: ChatState): void;
      applyName(target: object, id: string, name: string): Promise<void>;
      teardown(target: object): void;
      onSessionChange(target: object, state: ChatState): void;
    },
    {
      onActivity: noop,
      shouldStopTurnAfterHandoff: () => false,
      trackConversation: noop,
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
      autoName: { marks },
      autoNamers: new WeakMap(),
      log: { info: noop, warn: noop, error: noop, show: noop },
      store: {
        getName: (id: string) => names.get(id),
        rename: async (id: string, name: string) => void names.set(id, name),
      },
      conversationInferenceFor: () => 'cloud',
      claudePath: () => 'fixture',
      panels: new Map(),
      panelsChanged: { fire: noop },
      onTeardown: noop,
    },
  );
  return {
    provider,
    entry,
    tabName: () => tabName,
    completeTurn: (text: string) => {
      items.push(
        { id: `u${items.length}`, kind: 'userMessage', text } as ChatItem,
        { id: `a${items.length}`, kind: 'agentMessage', text: '対応しました' } as ChatItem,
      );
      manager.maybeAutoName(entry, session.getState());
    },
    rename: (name: string) => manager.applyName(entry, session.threadId, name),
    close: () => manager.teardown(entry),
    switchSession: () => {
      session.threadId = 'session-2';
      // 切替の検出だけを通す。続きの状態更新は、この再生では使わない
      entry.lastTurnCompletionSeq = 0;
      manager.onSessionChange(entry, {
        ...session.getState(),
        turnCompletionSeq: 0,
        queued: [],
      });
    },
  };
}

function finishLatest(issue: number): void {
  processes.at(-1)?.finish(`{"issue": ${issue}, "mr": null, "pr": null, "slug": "作業"}`);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  configureHeadlessCliLog((line) => {
    if (line.startsWith('[auxUsage] ')) {
      usage.push(JSON.parse(line.slice('[auxUsage] '.length)) as (typeof usage)[number]);
    }
  });
  spawnMock.mockImplementation((_command: string, args: string[]) => {
    const proc = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      pid: 1,
      kill: () => proc.emit('exit'),
    });
    const record: FakeProcess = {
      prompt: '',
      finish: (result, code = 0) => {
        proc.stdout.write(
          args[0] === 'exec'
            ? JSON.stringify({
                type: 'item.completed',
                item: { type: 'agent_message', text: result },
              })
            : JSON.stringify({ type: 'result', result }),
        );
        proc.emit('close', code);
      },
    };
    proc.stdin.on('data', (chunk: Buffer) => {
      record.prompt += chunk.toString('utf8');
    });
    processes.push(record);
    return proc;
  });
});

afterEach(() => {
  configureHeadlessCliLog(undefined);
  resetHeadlessCliStateForTest();
  processes.length = 0;
  usage.length = 0;
  spawnMock.mockReset();
  vi.useRealTimers();
  __mock.reset();
});

/** 1件目の要約が起動していない状態を作る。`release`で実行枠を空ける。 */
const phases = [
  {
    phase: '順番待ち',
    staleLaunches: 0,
    hold: async (start: () => void) => {
      void occupy('background');
      await settle();
      start();
      await settle();
    },
  },
  {
    phase: '実行枠の譲渡後',
    staleLaunches: 1,
    hold: async (start: () => void) => {
      start();
      await settle();
      void occupy('human');
      await vi.advanceTimersByTimeAsync(1_000);
      await settle();
    },
  },
] as const;

const cases = providers.flatMap((p) => phases.map((phase) => ({ ...p, ...phase })));

describe.each(cases)('$provider・$phaseのタブ名の要約', ({ hold, staleLaunches, ...target }) => {
  /** 譲る前に1回起動している場合、その1件を先頭に足した期待値。 */
  const launches = (...issues: number[]) => [...(staleLaunches === 1 ? [1] : []), ...issues];

  async function start(): Promise<ReturnType<typeof createPanel>> {
    const panel = createPanel(target);
    await hold(() => panel.completeTurn(`${url(1)} を実装`));
    expect(processes.at(-1)?.prompt).toBe('blocker');
    expect(launchedIssues()).toEqual(launches());
    return panel;
  }

  async function release(): Promise<void> {
    processes.at(-1)?.finish('blocker-done');
    await vi.advanceTimersByTimeAsync(1_000);
    await settle();
  }

  it('別の作業へ続けて移ったら、最新の1件だけを起動する', async () => {
    const panel = await start();
    panel.completeTurn(`${url(2)} を実装`);
    await settle();
    panel.completeTurn(`${url(3)} を実装`);
    await settle();
    await release();
    expect(launchedIssues()).toEqual(launches(3));
    finishLatest(3);
    await settle();
    expect(launchedIssues()).toEqual(launches(3));
    expect(panel.tabName()).toBe('#3 作業');
  });

  it('元の作業へ戻ったら、戻った時点の会話で1回だけ起動する', async () => {
    const panel = await start();
    panel.completeTurn(`${url(2)} を実装`);
    await settle();
    panel.completeTurn(`${url(1)} の続き`);
    await settle();
    await release();
    expect(processes.at(-1)?.prompt).toContain('の続き');
    finishLatest(1);
    await settle();
    expect(launchedIssues()).toEqual(launches(1));
    expect(panel.tabName()).toBe('#1 作業');
  });

  it.each([
    ['再言及', ['このIssueにテストを足す']],
    ['続けての再言及', ['このIssueにテストを足す', 'このIssueの文書も直す']],
    ['番号に触れない追記を挟む再言及', ['テストも直して', 'このIssueの文書も直す']],
    ['対象を特定できない依頼', ['別のIssueに着手']],
  ])('%sでは取り下げず、待ち順を保つ', async (_case, messages) => {
    const panel = await start();
    for (const message of messages) {
      panel.completeTurn(message);
      await settle();
    }
    expect(usage.filter((u) => u.outcome === 'coalesced')).toHaveLength(0);
    await release();
    expect(processes.at(-1)?.prompt).toContain(`${url(1)} を実装`);
    expect(launchedIssues()).toEqual(launches(1));
    finishLatest(1);
    await settle();
    expect(panel.tabName()).toBe('#1 作業');
  });

  it('続けての再言及の後に別の作業へ移ったら、最新の1件だけを起動する', async () => {
    const panel = await start();
    panel.completeTurn('このIssueにテストを足す');
    await settle();
    panel.completeTurn(`${url(2)} を実装`);
    await settle();
    await release();
    expect(launchedIssues()).toEqual(launches(2));
  });

  it('手で名前を変えたら起動せず、手の名前を残す', async () => {
    const panel = await start();
    await panel.rename('手の名前');
    await release();
    expect(launchedIssues()).toEqual(launches());
    expect(panel.tabName()).toBe('手の名前');
  });

  it('タブを閉じたら起動しない', async () => {
    const panel = await start();
    panel.close();
    await release();
    expect(launchedIssues()).toEqual(launches());
  });

  it('会話が切り替わったら起動しない', async () => {
    const panel = await start();
    panel.switchSession();
    await release();
    expect(launchedIssues()).toEqual(launches());
  });

  it('要約に失敗しても、次の依頼で付け直す', async () => {
    const panel = await start();
    await release();
    processes.at(-1)?.finish('', 1);
    await settle();
    expect(panel.tabName()).toBeUndefined();
    panel.completeTurn(`${url(1)} を再開`);
    await vi.advanceTimersByTimeAsync(1_000);
    await settle();
    finishLatest(1);
    await settle();
    expect(panel.tabName()).toBe('#1 作業');
  });
});

describe.each(providers)('$providerの保存済みの名前', (target) => {
  it('別の作業から起動前に戻ったら、付け直さない', async () => {
    const panel = createPanel(target);
    panel.completeTurn(`${url(1)} を実装`);
    await settle();
    finishLatest(1);
    await settle();
    expect(panel.tabName()).toBe('#1 作業');

    void occupy('background');
    await settle();
    panel.completeTurn(`${url(2)} を実装`);
    await settle();
    panel.completeTurn(`${url(1)} の続き`);
    await settle();
    processes.at(-1)?.finish('blocker-done');
    await vi.advanceTimersByTimeAsync(1_000);
    await settle();
    expect(launchedIssues()).toEqual([1]);
    expect(panel.tabName()).toBe('#1 作業');
  });

  it('対象を調べ終える前に別の作業へ移っても、古い要約を起動しない', async () => {
    const panel = createPanel(target);
    // 間を空けずに完了させ、1件目がリポジトリの確認を待つ間に2件目を届ける
    panel.completeTurn(`${url(1)} を実装`);
    panel.completeTurn(`${url(2)} を実装`);
    await settle();
    expect(launchedIssues()).toEqual([2]);
    finishLatest(2);
    await settle();
    expect(launchedIssues()).toEqual([2]);
    expect(panel.tabName()).toBe('#2 作業');
  });

  it('実行中に別の作業へ移り、その後に実行枠を譲ったら、古い要約を起動し直さない', async () => {
    const panel = createPanel(target);
    panel.completeTurn(`${url(1)} を実装`);
    await settle();
    panel.completeTurn(`${url(2)} を実装`);
    void occupy('human');
    await vi.advanceTimersByTimeAsync(1_000);
    await settle();
    processes.at(-1)?.finish('blocker-done');
    await vi.advanceTimersByTimeAsync(1_000);
    await settle();
    expect(launchedIssues()).toEqual([1, 2]);
    finishLatest(2);
    await settle();
    expect(launchedIssues()).toEqual([1, 2]);
    expect(panel.tabName()).toBe('#2 作業');
    expect(usage.filter((u) => u.purpose !== 'blocker')).toMatchObject([
      { outcome: 'preempted', launches: 1 },
      { outcome: 'coalesced', launches: 0 },
      { outcome: 'ok', launches: 1 },
    ]);
  });

  it('起動した後に別の作業へ移っても、実行中のCLIは止めない', async () => {
    const panel = createPanel(target);
    panel.completeTurn(`${url(1)} を実装`);
    await settle();
    panel.completeTurn(`${url(2)} を実装`);
    await settle();
    finishLatest(1);
    await settle();
    expect(usage).toMatchObject([{ outcome: 'ok', launches: 1 }]);
    expect(panel.tabName()).toBe('#1 作業');
    finishLatest(2);
    await settle();
    expect(launchedIssues()).toEqual([1, 2]);
    expect(panel.tabName()).toBe('#2 作業');
  });
});
