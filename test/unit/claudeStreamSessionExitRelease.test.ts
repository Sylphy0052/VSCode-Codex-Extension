import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { ClaudeStreamSession, type ClaudeSpawnPort } from '../../src/claude/streamSession';
import { emptyClaudeConfig } from '../../src/claude/types';
import type { Logger } from '../../src/log';
import { createFakeChildProcess } from '../helpers/fakeChildProcess';

const fakeLogger: Logger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  show: () => undefined,
};

/** `start()` まで済ませたセッションと、フェイクプロセスを返す。 */
function createStartedSession(log: Logger = fakeLogger): {
  session: ClaudeStreamSession;
  proc: ChildProcessWithoutNullStreams;
  writes: string[];
} {
  const { proc, writes } = createFakeChildProcess();
  const spawnProcess: ClaudeSpawnPort = () => proc;
  const session = new ClaudeStreamSession(
    () => 'claude',
    log,
    () => undefined,
    () => undefined,
    () => undefined,
    undefined,
    spawnProcess,
  );
  session.start({
    cwd: '/w',
    target: { kind: 'new' },
    sessionId: '11111111-1111-1111-1111-111111111111',
    config: emptyClaudeConfig,
  });
  return { session, proc, writes };
}

// `ensureProcess()`（Issue #1835）を待ってから書き込むため、応答待ちが積まれるまで待つ
async function flushPendingWrites(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

function canUseToolLine(requestId: string): string {
  return `${JSON.stringify({
    type: 'control_request',
    request_id: requestId,
    request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'ls' } },
  })}\n`;
}

describe('ClaudeStreamSession: exit/errorハンドラからの応答待ち解放（issue #355）', () => {
  it('exit時にrewindWaitingの待ち元が解決される（放置すると永久ハング）', async () => {
    const { session, proc } = createStartedSession();

    const pending = session.previewRewindFiles('msg-1');
    await flushPendingWrites();
    proc.emit('exit', 1);

    await expect(pending).resolves.toEqual({
      ok: false,
      filesChanged: [],
      insertions: undefined,
      deletions: undefined,
      error: 'セッションが終了しました',
    });
  });

  it('exit時にmcpStatusWaitingの待ち元が解決される', async () => {
    const { session, proc } = createStartedSession();

    const pending = session.checkMcpStatus();
    await flushPendingWrites();
    proc.emit('exit', 1);

    await expect(pending).resolves.toBeUndefined();
  });

  it('exit時にskillsWaitingの待ち元が解決される', async () => {
    const { session, proc } = createStartedSession();

    const pending = session.reloadSkills();
    proc.emit('exit', 1);

    await expect(pending).resolves.toBeUndefined();
  });

  it('exit時に承認待ち（waiting）が解放され、承認カードが消える', async () => {
    const { session, proc } = createStartedSession();
    session.receive(canUseToolLine('ask-1'));
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(session.getState().approvals).toHaveLength(1);

    proc.emit('exit', 1);

    expect(session.getState().approvals).toHaveLength(0);
  });

  it('error時（起動直後のクラッシュ）にもrewindWaitingが解放される', async () => {
    const { session, proc } = createStartedSession();

    const pending = session.previewRewindFiles('msg-1');
    await flushPendingWrites();
    proc.emit('error', new Error('spawn failed'));

    await expect(pending).resolves.toMatchObject({ ok: false });
  });

  it('start()の再呼び出し前に、前回分の応答待ちがMapに積み上がらず解決される', async () => {
    // クラッシュしたがexit/errorが届く前に（何らかの理由で）同一インスタンスへ
    // 再度start()が呼ばれるケースを模す。プロセスは呼ぶたびに新しいものを返す
    // （実際の`spawn()`と同じ）。releasePendingWaiters()がstart()の冒頭で呼ばれるため、
    // 前回分の応答待ちはここで解決され、Mapへ積み上がらない
    const spawnProcess: ClaudeSpawnPort = () => createFakeChildProcess().proc;
    const session = new ClaudeStreamSession(
      () => 'claude',
      fakeLogger,
      () => undefined,
      () => undefined,
      () => undefined,
      undefined,
      spawnProcess,
    );
    const startOptions = {
      cwd: '/w',
      target: { kind: 'new' as const },
      sessionId: '11111111-1111-1111-1111-111111111111',
      config: emptyClaudeConfig,
    };
    session.start(startOptions);

    const pending = session.previewRewindFiles('msg-1');
    await flushPendingWrites();

    session.start({ ...startOptions, sessionId: '22222222-2222-2222-2222-222222222222' });

    await expect(pending).resolves.toMatchObject({
      ok: false,
      error: 'セッションが終了しました',
    });
  });
});

describe('ClaudeStreamSession: ターンの結果が確定した回数（issue #939）', () => {
  /** そのターンの結果を返す `result` イベント。 */
  const resultLine = (text: string): string =>
    `${JSON.stringify({ type: 'result', subtype: 'success', result: text })}\n`;

  it('走行中のターンがある間にプロセスが落ちれば、失敗として確定させる', () => {
    const { session, proc } = createStartedSession();
    session.send('直して');
    const before = session.getState().turnCompletionSeq;

    proc.emit('exit', 1);

    const state = session.getState();
    expect(state.turnFailed).toBe(true);
    expect(state.turnCompletionSeq).toBe(before + 1);
  });

  it('resultを受け取った後にプロセスが落ちても、確定を重ねない', () => {
    const { session, proc } = createStartedSession();
    session.send('直して');
    session.receive(resultLine('直しました'));
    const before = session.getState().turnCompletionSeq;
    expect(session.getState().busy).toBe(false);

    proc.emit('exit', 1);

    // `result` で既に確定している。無かった完了をもう1つ作らない
    expect(session.getState().turnCompletionSeq).toBe(before);
  });

  it('1ターンも送らないまま起動に失敗しても、確定を作らない', () => {
    const { session, proc } = createStartedSession();
    const before = session.getState().turnCompletionSeq;

    proc.emit('error', new Error('spawn ENOENT'));

    expect(session.getState().turnCompletionSeq).toBe(before);
  });

  it('走行中の中断は確定させ、応答中でない中断は確定させない', () => {
    const { session } = createStartedSession();
    session.send('直して');
    const before = session.getState().turnCompletionSeq;

    session.interrupt();
    expect(session.getState().turnCompletionSeq).toBe(before + 1);

    // 応答が終わっている状態でもう一度押されても、無かった完了を作らない
    session.interrupt();
    expect(session.getState().turnCompletionSeq).toBe(before + 1);
  });
});

describe('Claude Codeの欠測と中断の利用量再生 (#2287)', () => {
  const missing = {
    input: null,
    cacheRead: null,
    cacheWrite: null,
    output: null,
    total: null,
    totalInput: null,
  };
  const identity = { session: expect.any(String), turn: expect.any(String) };
  const fixture = () => {
    const usage: unknown[] = [];
    const started = createStartedSession({
      ...fakeLogger,
      info: (line) => {
        if (line.startsWith('[turnUsage] ')) {
          usage.push(JSON.parse(line.slice('[turnUsage] '.length)) as unknown);
        }
      },
    });
    return { ...started, usage };
  };
  const result = (uuid: string, input: number) =>
    JSON.stringify({
      type: 'result',
      subtype: 'success',
      uuid,
      result: 'fixture-response',
      usage: {
        input_tokens: input,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
        output_tokens: 0,
      },
    }) + '\n';
  const echo = (uuid: string) =>
    JSON.stringify({
      type: 'user',
      isReplay: true,
      uuid,
      message: { content: [{ type: 'text', text: 'fixture-next' }] },
    }) + '\n';

  it('result前のCLI終了を欠測1件として集計する', () => {
    const { session, proc, usage } = fixture();
    session.send('fixture-prompt');
    proc.emit('exit', 1);
    proc.emit('exit', 1);
    expect(usage).toEqual([{ provider: 'claude', ...identity, outcome: 'failed', ...missing }]);
  });

  it('中断後にresultが無い場合を欠測とし、次のターンの実測0と分ける', () => {
    const { session, usage } = fixture();
    session.send('fixture-prompt');
    session.interrupt();
    session.send('fixture-next', [], 'echo-next');
    session.receive(echo('echo-next'));
    session.receive(result('result-next', 0));
    expect(usage).toEqual([
      { provider: 'claude', ...identity, outcome: 'interrupted', ...missing },
      {
        provider: 'claude',
        ...identity,
        outcome: 'completed',
        input: 0,
        cacheRead: 0,
        cacheWrite: 0,
        output: 0,
        total: 0,
        totalInput: 0,
      },
    ]);
  });

  it('中断したターンのresultが届いたら内訳を1回だけ集計する', () => {
    const { session, proc, usage } = fixture();
    session.send('fixture-prompt');
    session.interrupt();
    session.send('fixture-next', [], 'echo-next');
    session.receive(result('result-interrupted', 9));
    session.receive(result('result-interrupted', 9));
    session.receive(echo('echo-next'));
    session.receive(result('result-next', 3));
    proc.emit('exit', 1);
    expect(usage).toEqual([
      {
        provider: 'claude',
        ...identity,
        outcome: 'interrupted',
        input: 9,
        cacheRead: 0,
        cacheWrite: 0,
        output: 0,
        total: 9,
        totalInput: 9,
      },
      {
        provider: 'claude',
        ...identity,
        outcome: 'completed',
        input: 3,
        cacheRead: 0,
        cacheWrite: 0,
        output: 0,
        total: 3,
        totalInput: 3,
      },
    ]);
  });

  it.each([false, true])('中断応答とエコーの順序が逆でも欠測を確定する (%s)', (echoFirst) => {
    const { session, usage, writes } = fixture();
    session.send('fixture-prompt');
    session.sendOrQueue('fixture-next');
    session.flushQueue();
    session.interrupt();
    const request = JSON.parse(writes.at(-1) ?? '{}') as { request_id: string };
    const held = session.getState().held[0];
    expect(held).toBeDefined();
    if (echoFirst) {
      session.receive(echo(held?.uuid ?? ''));
    }
    session.receive(
      JSON.stringify({
        type: 'control_response',
        response: {
          request_id: request.request_id,
          response: { still_queued: [held?.uuid] },
        },
      }) + '\n',
    );
    if (!echoFirst) {
      expect(usage).toEqual([]);
      session.receive(echo(held?.uuid ?? ''));
    }
    session.receive(result('result-held', 7));
    expect(usage).toEqual([
      { provider: 'claude', ...identity, outcome: 'interrupted', ...missing },
      {
        provider: 'claude',
        ...identity,
        outcome: 'completed',
        input: 7,
        cacheRead: 0,
        cacheWrite: 0,
        output: 0,
        total: 7,
        totalInput: 7,
      },
    ]);
  });

  it('中断後の次の入力がエコーされる前にCLIが落ちたら欠測を2件記録する', () => {
    const { session, proc, usage } = fixture();
    session.send('fixture-prompt');
    session.interrupt();
    session.send('fixture-next');
    proc.emit('exit', 1);
    expect(usage).toEqual([
      { provider: 'claude', ...identity, outcome: 'interrupted', ...missing },
      { provider: 'claude', ...identity, outcome: 'failed', ...missing },
    ]);
  });

  it('中断したターンの遅延resultを計上しても次のターンの失敗は記録する', () => {
    const { session, proc, usage } = fixture();
    session.send('fixture-prompt');
    session.interrupt();
    session.send('fixture-next', [], 'echo-next');
    session.receive(result('result-interrupted', 9));
    session.receive(echo('echo-next'));
    proc.emit('exit', 1);
    expect(usage).toEqual([
      {
        provider: 'claude',
        ...identity,
        outcome: 'interrupted',
        input: 9,
        cacheRead: 0,
        cacheWrite: 0,
        output: 0,
        total: 9,
        totalInput: 9,
      },
      { provider: 'claude', ...identity, outcome: 'failed', ...missing },
    ]);
  });
});
