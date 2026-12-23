import { afterEach, describe, expect, it } from 'vitest';
import type { ObservedModel } from '../../src/appserver/chatState';
import { ChatSession } from '../../src/appserver/chatSession';
import type { AppServerConnection } from '../../src/appserver/connection';
import { emptyConfig, type CodexConfig } from '../../src/codex/types';
import type { Logger } from '../../src/log';
import type { TurnUsageReport } from '../../src/provider/turnUsageReport';
import { setTurnUsageSink } from '../../src/provider/turnUsageSink';
import { shouldDiscardObservedModel } from '../../src/view/handoffModelVerify';

/** Issue #2665: 会話の途中でモデルを変えたとき、「実測」と利用量を変えた後のモデルにする。 */

const STARTED = 'gpt-6.3-astra';
const CHANGED = 'gpt-6-luna';

function startResult(modelProvider?: string) {
  return {
    thread: { id: 'th-1' },
    model: STARTED,
    approvalPolicy: 'on-request',
    sandbox: { type: 'workspaceWrite', writableRoots: [], networkAccess: false },
    ...(modelProvider === undefined ? {} : { modelProvider }),
  };
}

interface Harness {
  session: ChatSession;
  reports: TurnUsageReport[];
  requested: Array<Record<string, unknown>>;
  reads: string[];
}

/** `rollout`は、ターンIDごとに記録ファイルから読めるモデル。 */
function harness(
  options: { rollout?: Record<string, ObservedModel>; provider?: string } = {},
): Harness {
  const reports: TurnUsageReport[] = [];
  const requested: Array<Record<string, unknown>> = [];
  const reads: string[] = [];
  setTurnUsageSink((r) => reports.push(r));
  const connection = {
    async ensureStarted() {
      return undefined;
    },
    async request(method: string, params: Record<string, unknown>) {
      if (method === 'turn/start') {
        requested.push(params);
      }
      if (method === 'review/start') {
        return { result: { reviewThreadId: 'th-1' } };
      }
      return { result: method === 'thread/start' ? startResult(options.provider) : {} };
    },
  } as unknown as AppServerConnection;
  const log = { info() {}, warn() {}, error() {} } as unknown as Logger;
  const session = new ChatSession(connection, log, () => undefined);
  session.observedModelReader = async (turnId) => {
    reads.push(turnId);
    return options.rollout?.[turnId];
  };
  return { session, reports, requested, reads };
}

/** 累計と直近を、入力・出力とも差分が合うように作る（合わないと境界を確定できず欠測になる）。 */
function usage(totalInput: number, totalOutput: number, lastInput: number, lastOutput: number) {
  const part = (input: number, output: number) => ({
    totalTokens: input + output,
    inputTokens: input,
    cachedInputTokens: 0,
    outputTokens: output,
    reasoningOutputTokens: 0,
  });
  return {
    total: part(totalInput, totalOutput),
    last: part(lastInput, lastOutput),
    modelContextWindow: 200_000,
  };
}

/** 1ターンを、送信から完了まで流す。 */
async function runTurn(h: Harness, turnId: string, config: CodexConfig): Promise<void> {
  await h.session.send('指示', config);
  h.session.applyNotification('turn/started', { threadId: 'th-1', turn: { id: turnId } });
  h.session.applyNotification('thread/tokenUsage/updated', {
    threadId: 'th-1',
    turnId,
    tokenUsage: usage(99, 1, 99, 1),
  });
  h.session.applyNotification('turn/completed', {
    threadId: 'th-1',
    turn: { id: turnId, status: 'completed' },
  });
  // 記録ファイルの読み直しは非同期なので、待つ
  await new Promise((resolve) => setTimeout(resolve, 0));
}

const withModel = (model: string): CodexConfig => ({ ...emptyConfig, model });

afterEach(() => setTurnUsageSink(undefined));

describe('ChatSession: 途中でモデルを変えた会話の「実測」と利用量（Issue #2665）', () => {
  it('開始時と違うモデルで送ると、「実測」は記録ファイルのそのターンの値になり、利用量もそのモデルの分になる', async () => {
    const h = harness({
      rollout: { 'turn-1': { model: CHANGED, effort: 'low', source: 'rollout' } },
    });
    await h.session.start('/w', withModel(STARTED));
    expect(h.session.getState().observedModel?.model).toBe(STARTED);

    await runTurn(h, 'turn-1', withModel(CHANGED));

    expect(h.session.getState().observedModel).toEqual({
      model: CHANGED,
      effort: 'low',
      source: 'rollout',
    });
    expect(h.reads).toEqual(['turn-1']);
    expect(h.reports[0]!.models[0]!.model).toBe(CHANGED);
  });

  it('ターンの途中は、開始時の古いモデルを「実測」に残さない', async () => {
    const h = harness();
    await h.session.start('/w', withModel(STARTED));
    await h.session.send('指示', withModel(CHANGED));
    h.session.applyNotification('turn/started', { threadId: 'th-1', turn: { id: 'turn-1' } });
    expect(h.session.getState().observedModel).toBeUndefined();
  });

  it('記録ファイルから読めなかったときは、「実測」を空のままにする（古い値へ戻さない）', async () => {
    const h = harness({ rollout: {} });
    await h.session.start('/w', withModel(STARTED));
    await runTurn(h, 'turn-1', withModel(CHANGED));
    expect(h.session.getState().observedModel).toBeUndefined();
    expect(h.reports[0]!.models[0]!.model).toBe(CHANGED);
  });

  it('同じモデルで送ったターンは、「実測」を消さず、記録ファイルも読まない', async () => {
    const h = harness();
    await h.session.start('/w', withModel(STARTED));
    await runTurn(h, 'turn-1', withModel(STARTED));
    expect(h.session.getState().observedModel?.model).toBe(STARTED);
    expect(h.reads).toEqual([]);
    expect(h.reports[0]!.models[0]!.model).toBe(STARTED);
  });

  it('モデルを渡さない送信（CLIの既定に任せる）は、「実測」を変えない', async () => {
    const h = harness();
    await h.session.start('/w', withModel(STARTED));
    await runTurn(h, 'turn-1', withModel(''));
    expect(h.session.getState().observedModel?.model).toBe(STARTED);
    expect(h.reads).toEqual([]);
  });

  it('サーバーが振り替えたターンは、振り替え先が「実測」と利用量のモデルになる', async () => {
    const h = harness();
    await h.session.start('/w', withModel(STARTED));
    await h.session.send('指示', withModel(CHANGED));
    h.session.applyNotification('turn/started', { threadId: 'th-1', turn: { id: 'turn-1' } });
    h.session.applyNotification('model/rerouted', {
      threadId: 'th-1',
      fromModel: CHANGED,
      toModel: 'gpt-6-sol',
      reason: 'highRiskCyberActivity',
    });
    h.session.applyNotification('thread/tokenUsage/updated', {
      threadId: 'th-1',
      turnId: 'turn-1',
      tokenUsage: usage(99, 1, 99, 1),
    });
    h.session.applyNotification('turn/completed', {
      threadId: 'th-1',
      turn: { id: 'turn-1', status: 'completed' },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(h.session.getState().observedModel).toMatchObject({
      model: 'gpt-6-sol',
      source: 'rerouted',
    });
    expect(h.reads).toEqual([]);
    expect(h.reports[0]!.models[0]!.model).toBe('gpt-6-sol');
  });

  it('前のターンの振り替えが残っていても、次のターンで別のモデルを送れば古い振り替え先を出さない', async () => {
    const h = harness({ rollout: { 'turn-2': { model: CHANGED, source: 'rollout' } } });
    await h.session.start('/w', withModel(STARTED));
    await h.session.send('指示', withModel(STARTED));
    h.session.applyNotification('turn/started', { threadId: 'th-1', turn: { id: 'turn-1' } });
    h.session.applyNotification('model/rerouted', {
      threadId: 'th-1',
      fromModel: STARTED,
      toModel: 'gpt-6-sol',
      reason: 'x',
    });
    h.session.applyNotification('turn/completed', {
      threadId: 'th-1',
      turn: { id: 'turn-1', status: 'completed' },
    });
    await runTurn(h, 'turn-2', withModel(CHANGED));
    expect(h.session.getState().observedModel?.model).toBe(CHANGED);
  });

  it('応答中に次のターンを送っても、前のターンの利用量は前のモデルの分になる', async () => {
    const h = harness({ rollout: { 'turn-2': { model: CHANGED, source: 'rollout' } } });
    await h.session.start('/w', withModel(STARTED));
    await h.session.send('指示1', withModel(STARTED));
    await h.session.send('指示2', withModel(CHANGED));
    h.session.applyNotification('turn/started', { threadId: 'th-1', turn: { id: 'turn-1' } });
    h.session.applyNotification('thread/tokenUsage/updated', {
      threadId: 'th-1',
      turnId: 'turn-1',
      tokenUsage: usage(99, 1, 99, 1),
    });
    h.session.applyNotification('turn/completed', {
      threadId: 'th-1',
      turn: { id: 'turn-1', status: 'completed' },
    });
    h.session.applyNotification('turn/started', { threadId: 'th-1', turn: { id: 'turn-2' } });
    h.session.applyNotification('thread/tokenUsage/updated', {
      threadId: 'th-1',
      turnId: 'turn-2',
      tokenUsage: usage(298, 2, 199, 1),
    });
    h.session.applyNotification('turn/completed', {
      threadId: 'th-1',
      turn: { id: 'turn-2', status: 'completed' },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(h.reports.map((r) => r.models[0]!.model)).toEqual([STARTED, CHANGED]);
  });

  it('ローカルの推論先の会話は、送ったモデルが使われたモデルとは限らないので、何も変えない', async () => {
    const h = harness({ provider: 'agent_local_x' });
    await h.session.start('/w', withModel(STARTED));
    await runTurn(h, 'turn-1', withModel(CHANGED));
    expect(h.session.getState().observedModel?.model).toBe(STARTED);
    expect(h.reads).toEqual([]);
    expect(h.reports[0]!.models[0]!.model).toBe(STARTED);
  });

  it('送信が失敗したときは控えを取り消し、次のターンのモデルがずれない', async () => {
    const h = harness({ rollout: { 'turn-1': { model: CHANGED, source: 'rollout' } } });
    await h.session.start('/w', withModel(STARTED));
    const request = (h.session as unknown as { connection: { request: unknown } }).connection;
    const original = request.request as (m: string, p: unknown) => Promise<unknown>;
    request.request = async (method: string, params: unknown) => {
      if (method === 'turn/start') {
        throw new Error('接続切れ');
      }
      return original(method, params);
    };
    await expect(h.session.send('失敗', withModel('gpt-6-sol'))).rejects.toThrow('接続切れ');
    request.request = original;

    await runTurn(h, 'turn-1', withModel(CHANGED));
    expect(h.reports[0]!.models[0]!.model).toBe(CHANGED);
  });
});

describe('ChatSession: 設定のモデルを変えたとき（Issue #2665）', () => {
  it('次に送る前でも、前のモデルの「実測」を消す', async () => {
    const h = harness();
    await h.session.start('/w', withModel(STARTED));
    h.session.discardObservedModel();
    expect(h.session.getState().observedModel).toBeUndefined();
  });

  it('応答中に変えたら、その場で消し、ターンが終わっても前のモデルの値で埋め直さない', async () => {
    const h = harness({ rollout: { 'turn-1': { model: STARTED, source: 'rollout' } } });
    await h.session.start('/w', withModel(STARTED));
    await h.session.send('指示', withModel(STARTED));
    h.session.applyNotification('turn/started', { threadId: 'th-1', turn: { id: 'turn-1' } });
    expect(h.session.getState().busy).toBe(true);
    h.session.discardObservedModel();
    // 残すと、利用者が自分で変えただけなのに、応答が終わるまで「設定と違います」が出続ける
    expect(h.session.getState().observedModel).toBeUndefined();
    h.session.applyNotification('turn/completed', {
      threadId: 'th-1',
      turn: { id: 'turn-1', status: 'completed' },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.session.getState().observedModel).toBeUndefined();
    // 終わったターンの値は前のモデルのものなので、記録ファイルからも埋め直さない
    expect(h.reads).toEqual([]);
  });

  it('応答中に変えた後の次のターンは、そのターンの値で「実測」を埋める', async () => {
    const h = harness({ rollout: { 'turn-2': { model: CHANGED, source: 'rollout' } } });
    await h.session.start('/w', withModel(STARTED));
    await h.session.send('指示', withModel(STARTED));
    h.session.applyNotification('turn/started', { threadId: 'th-1', turn: { id: 'turn-1' } });
    h.session.discardObservedModel();
    h.session.applyNotification('turn/completed', {
      threadId: 'th-1',
      turn: { id: 'turn-1', status: 'completed' },
    });
    await runTurn(h, 'turn-2', withModel(CHANGED));
    expect(h.session.getState().observedModel?.model).toBe(CHANGED);
  });

  it('「実測」を読み直す前の応答中に変えたら、終わったターンの値を入れない', async () => {
    const h = harness({ rollout: { 'turn-1': { model: CHANGED, source: 'rollout' } } });
    await h.session.start('/w', withModel(STARTED));
    await h.session.send('指示', withModel(CHANGED));
    h.session.applyNotification('turn/started', { threadId: 'th-1', turn: { id: 'turn-1' } });
    // 開始時と違うモデルで送ったので、ここで「実測」は空になっている
    expect(h.session.getState().observedModel).toBeUndefined();
    h.session.discardObservedModel();
    h.session.applyNotification('turn/completed', {
      threadId: 'th-1',
      turn: { id: 'turn-1', status: 'completed' },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.session.getState().observedModel).toBeUndefined();
    expect(h.reads).toEqual([]);
  });

  it('`busy`が先に下りてから完了が届くまでの間に変えても、終わったターンの値を残さない', async () => {
    const h = harness({ rollout: { 'turn-1': { model: STARTED, source: 'rollout' } } });
    await h.session.start('/w', withModel(STARTED));
    await h.session.send('指示', withModel(STARTED));
    h.session.applyNotification('turn/started', { threadId: 'th-1', turn: { id: 'turn-1' } });
    // `thread/status/changed`は`turn/completed`より先に届く
    h.session.applyNotification('thread/status/changed', {
      threadId: 'th-1',
      status: { type: 'idle' },
    });
    expect(h.session.getState().busy).toBe(false);
    h.session.discardObservedModel();
    h.session.applyNotification('turn/completed', {
      threadId: 'th-1',
      turn: { id: 'turn-1', status: 'completed' },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.session.getState().observedModel).toBeUndefined();
    expect(h.reads).toEqual([]);
  });

  it('応答中に変えた後で振り替えの知らせが届いても、ターンが終わったら前のモデルの振り替え先を残さない', async () => {
    const h = harness();
    await h.session.start('/w', withModel(STARTED));
    await h.session.send('指示', withModel(STARTED));
    h.session.applyNotification('turn/started', { threadId: 'th-1', turn: { id: 'turn-1' } });
    h.session.discardObservedModel();
    h.session.applyNotification('model/rerouted', {
      threadId: 'th-1',
      turnId: 'turn-1',
      fromModel: STARTED,
      toModel: 'gpt-6-sol',
      reason: 'capacity',
    });
    h.session.applyNotification('turn/completed', {
      threadId: 'th-1',
      turn: { id: 'turn-1', status: 'completed' },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.session.getState().observedModel).toBeUndefined();
  });

  it('応答中に変えたターンが接続切れで終わっても、前のモデルの「実測」を残さない', async () => {
    const h = harness();
    await h.session.start('/w', withModel(STARTED));
    await h.session.send('指示', withModel(STARTED));
    h.session.applyNotification('turn/started', { threadId: 'th-1', turn: { id: 'turn-1' } });
    h.session.discardObservedModel();
    // 変えた後に届いた振り替え先も、前のモデルのターンのもの
    h.session.applyNotification('model/rerouted', {
      threadId: 'th-1',
      turnId: 'turn-1',
      fromModel: STARTED,
      toModel: 'gpt-6-sol',
      reason: 'capacity',
    });
    expect(h.session.getState().observedModel?.model).toBe('gpt-6-sol');
    h.session.markTurnFailed();
    expect(h.session.getState().observedModel).toBeUndefined();
  });

  it('記録ファイルを読んでいる途中で変えたら、読んだ値を入れない', async () => {
    const h = harness();
    await h.session.start('/w', withModel(STARTED));
    let release: (() => void) | undefined;
    h.session.observedModelReader = () =>
      new Promise((resolve) => {
        release = () => resolve({ model: CHANGED, source: 'rollout' });
      });
    await runTurn(h, 'turn-1', withModel(CHANGED));
    // 読み取りが終わる前に、設定を別のモデルへ変えた
    h.session.discardObservedModel();
    release?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.session.getState().observedModel).toBeUndefined();
  });

  it('応答中に変えた後で送信が失敗しても、次のターンの「実測」は埋める', async () => {
    const h = harness({ rollout: { 'turn-1': { model: CHANGED, source: 'rollout' } } });
    await h.session.start('/w', withModel(STARTED));
    const connection = (h.session as unknown as { connection: { request: unknown } }).connection;
    const original = connection.request as (m: string, p: unknown) => Promise<unknown>;
    let fail: ((e: Error) => void) | undefined;
    connection.request = (method: string, params: unknown) =>
      method === 'turn/start'
        ? new Promise((_resolve, reject) => {
            fail = reject;
          })
        : original(method, params);
    const sending = h.session.send('失敗', withModel(STARTED));
    // 送信の応答を待つ間（応答中の扱い）に、設定を変えた。このターンは始まらずに終わる
    h.session.discardObservedModel();
    fail?.(new Error('接続切れ'));
    await expect(sending).rejects.toThrow('接続切れ');
    connection.request = original;

    await runTurn(h, 'turn-1', withModel(CHANGED));
    expect(h.session.getState().observedModel?.model).toBe(CHANGED);
  });

  it('ローカルの推論先の会話は消さない', async () => {
    const h = harness({ provider: 'agent_local_x' });
    await h.session.start('/w', withModel(STARTED));
    h.session.discardObservedModel();
    expect(h.session.getState().observedModel?.model).toBe(STARTED);
  });
});

describe('ChatSession: 控えと実際のターンがずれたとき（Issue #2665）', () => {
  it('レビューのターンが先に始まっても、次の送信のモデルを取り違えない', async () => {
    const h = harness({ rollout: { 'turn-2': { model: CHANGED, source: 'rollout' } } });
    await h.session.start('/w', withModel(STARTED));
    await h.session.startReview({ type: 'uncommittedChanges' } as never, 'inline', emptyConfig);
    h.session.applyNotification('turn/started', { threadId: 'th-1', turn: { id: 'turn-1' } });
    h.session.applyNotification('turn/completed', {
      threadId: 'th-1',
      turn: { id: 'turn-1', status: 'completed' },
    });
    await runTurn(h, 'turn-2', withModel(CHANGED));
    expect(h.session.getState().observedModel?.model).toBe(CHANGED);
  });

  it('余った控えは、応答が終わった後の次の送信へ持ち越さない', async () => {
    const h = harness({ rollout: { 'turn-2': { model: CHANGED, source: 'rollout' } } });
    await h.session.start('/w', withModel(STARTED));
    // サーバーが受けたのに失敗扱いになった送信の控え（turn/startedは届かず、控えだけが残る）
    (h.session as unknown as { sentModels: unknown[] }).sentModels.push({
      model: 'gpt-6-sol',
      settled: true,
    });
    await runTurn(h, 'turn-2', withModel(CHANGED));
    expect(h.session.getState().observedModel?.model).toBe(CHANGED);
    expect(h.reports[0]!.models[0]!.model).toBe(CHANGED);
  });

  it('読み直しの間に会話の完了が進んだら、古い読み取りを捨てる', async () => {
    const h = harness();
    await h.session.start('/w', withModel(STARTED));
    const releases: Array<() => void> = [];
    h.session.observedModelReader = () =>
      new Promise((resolve) => {
        releases.push(() => resolve({ model: 'stale-model', source: 'rollout' }));
      });
    await runTurn(h, 'turn-1', withModel(CHANGED));
    // 読み取りの途中で、別のターンが終わった（このターンの読み取りも保留のまま）
    h.session.applyNotification('turn/started', { threadId: 'th-1', turn: { id: 'turn-2' } });
    h.session.applyNotification('turn/completed', {
      threadId: 'th-1',
      turn: { id: 'turn-2', status: 'completed' },
    });
    releases[0]?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.session.getState().observedModel).toBeUndefined();
  });

  it('レビューの送信が失敗したときは控えを取り消し、次のターンのモデルがずれない', async () => {
    const h = harness({ rollout: { 'turn-1': { model: CHANGED, source: 'rollout' } } });
    await h.session.start('/w', withModel(STARTED));
    const conn = (h.session as unknown as { connection: { request: unknown } }).connection;
    const original = conn.request as (m: string, p: unknown) => Promise<unknown>;
    conn.request = async (method: string, params: unknown) => {
      if (method === 'review/start') {
        throw new Error('接続切れ');
      }
      return original(method, params);
    };
    await expect(
      h.session.startReview({ type: 'uncommittedChanges' } as never, 'inline', emptyConfig),
    ).rejects.toThrow('接続切れ');
    conn.request = original;

    await runTurn(h, 'turn-1', withModel(CHANGED));
    expect(h.reports[0]!.models[0]!.model).toBe(CHANGED);
  });

  it('同じターンの`turn/started`が2回届いても、次のターンの控えを取らない', async () => {
    const h = harness();
    await h.session.start('/w', withModel(STARTED));
    await h.session.send('指示1', withModel(CHANGED));
    h.session.applyNotification('turn/started', { threadId: 'th-1', turn: { id: 'turn-1' } });
    h.session.applyNotification('turn/started', { threadId: 'th-1', turn: { id: 'turn-1' } });
    h.session.applyNotification('thread/tokenUsage/updated', {
      threadId: 'th-1',
      turnId: 'turn-1',
      tokenUsage: usage(99, 1, 99, 1),
    });
    h.session.applyNotification('turn/completed', {
      threadId: 'th-1',
      turn: { id: 'turn-1', status: 'completed' },
    });
    await h.session.send('指示2', withModel('gpt-6-sol'));
    h.session.applyNotification('turn/started', { threadId: 'th-1', turn: { id: 'turn-2' } });
    h.session.applyNotification('thread/tokenUsage/updated', {
      threadId: 'th-1',
      turnId: 'turn-2',
      tokenUsage: usage(298, 2, 199, 1),
    });
    h.session.applyNotification('turn/completed', {
      threadId: 'th-1',
      turn: { id: 'turn-2', status: 'completed' },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(h.reports.map((r) => r.models[0]!.model)).toEqual([CHANGED, 'gpt-6-sol']);
  });

  it('応答を待つ間に続けて送っても、先の送信の控えを捨てない', async () => {
    const h = harness();
    await h.session.start('/w', withModel(STARTED));
    const conn = (h.session as unknown as { connection: { request: unknown } }).connection;
    const original = conn.request as (m: string, p: unknown) => Promise<unknown>;
    // 1回目の応答を止めたまま、2回目を送る（どちらもまだ`turn/started`が来ていない）
    let releaseFirst: (() => void) | undefined;
    let calls = 0;
    conn.request = async (method: string, params: unknown) => {
      if (method !== 'turn/start') return original(method, params);
      calls += 1;
      if (calls === 1) {
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
      }
      return { result: { turn: { id: `turn-${calls}` } } };
    };
    const first = h.session.startConversationTurn('指示1', withModel(CHANGED));
    await h.session.startConversationTurn('指示2', withModel('gpt-6-sol'));
    releaseFirst?.();
    await first;
    conn.request = original;

    let total = 0;
    for (const turnId of ['turn-1', 'turn-2']) {
      total += 100;
      h.session.applyNotification('turn/started', { threadId: 'th-1', turn: { id: turnId } });
      h.session.applyNotification('thread/tokenUsage/updated', {
        threadId: 'th-1',
        turnId,
        tokenUsage: usage(total - total / 100, total / 100, 99, 1),
      });
      h.session.applyNotification('turn/completed', {
        threadId: 'th-1',
        turn: { id: turnId, status: 'completed' },
      });
    }
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(h.reports.map((r) => r.models[0]!.model)).toEqual([CHANGED, 'gpt-6-sol']);
  });

  it('記録ファイルの読み取りが例外を出しても、「実測」は空のままで落ちない', async () => {
    const h = harness();
    await h.session.start('/w', withModel(STARTED));
    h.session.observedModelReader = async () => {
      throw new Error('読めない');
    };
    await runTurn(h, 'turn-1', withModel(CHANGED));
    expect(h.session.getState().observedModel).toBeUndefined();
    expect(h.reports[0]!.models[0]!.model).toBe(CHANGED);
  });
  it('ターン開始の応答が返った後に失敗しても、そのターンの控えは残す', async () => {
    const h = harness();
    await h.session.start('/w', withModel(STARTED));
    // 応答は返ったが、ターンIDが読めない（サーバーはターンを始めている）
    await expect(h.session.startConversationTurn('指示', withModel(CHANGED))).rejects.toThrow(
      'ターンIDがありません',
    );
    h.session.applyNotification('turn/started', { threadId: 'th-1', turn: { id: 'turn-1' } });
    h.session.applyNotification('thread/tokenUsage/updated', {
      threadId: 'th-1',
      turnId: 'turn-1',
      tokenUsage: usage(99, 1, 99, 1),
    });
    h.session.applyNotification('turn/completed', {
      threadId: 'th-1',
      turn: { id: 'turn-1', status: 'completed' },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.reports[0]!.models[0]!.model).toBe(CHANGED);
  });

  it('会話を始め直したら、前の会話のターンのモデルを持ち越さない', async () => {
    const h = harness();
    await h.session.start('/w', withModel(STARTED));
    await h.session.send('指示', withModel(CHANGED));
    // 完了しないまま会話を始め直す
    h.session.applyNotification('turn/started', { threadId: 'th-1', turn: { id: 'turn-1' } });
    await h.session.start('/w', withModel(STARTED));
    const internal = h.session as unknown as { turnModels: Map<string, string> };
    expect(internal.turnModels.size).toBe(0);
  });
});

describe('shouldDiscardObservedModel: 設定のモデルを変えたときに「実測」を捨てるか（Issue #2665）', () => {
  const observed = (model?: string): ObservedModel => ({ model, source: 'rollout' });

  it('変えた後の設定と違うモデルの「実測」は捨てる', () => {
    expect(shouldDiscardObservedModel(CHANGED, observed(STARTED))).toBe(true);
  });

  it('変えた後の設定と同じモデル、日付付きの完全なID、別名の「実測」は残す', () => {
    expect(shouldDiscardObservedModel(STARTED, observed(STARTED))).toBe(false);
    expect(shouldDiscardObservedModel(STARTED, observed(`${STARTED}-20261001`))).toBe(false);
    expect(shouldDiscardObservedModel('opus', observed('claude-opus-5-5'))).toBe(false);
  });

  it('「実測」が空のときも捨てる側にする（これから入る値が前のモデルのものになる）', () => {
    expect(shouldDiscardObservedModel(CHANGED, undefined)).toBe(true);
    expect(shouldDiscardObservedModel(CHANGED, observed(undefined))).toBe(true);
  });

  it('設定が空（CLIの既定）なら、比べる相手が無いので捨てない', () => {
    expect(shouldDiscardObservedModel('', observed(STARTED))).toBe(false);
    expect(shouldDiscardObservedModel('  ', undefined)).toBe(false);
  });
});
