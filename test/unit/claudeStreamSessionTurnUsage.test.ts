import { afterEach, describe, expect, it } from 'vitest';
import {
  ClaudeStreamSession,
  type ClaudeSpawnPort,
  type LaunchInference,
} from '../../src/claude/streamSession';
import { emptyClaudeConfig } from '../../src/claude/types';
import type { Logger } from '../../src/log';
import { setTurnUsageSink } from '../../src/provider/turnUsageSink';
import type { TurnUsageReport } from '../../src/provider/turnUsageReport';
import { createFakeChildProcess, type FakeChildProcess } from '../helpers/fakeChildProcess';

const fakeLogger: Logger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  show: () => undefined,
};

const SESSION_ID = '22222222-2222-4222-8222-222222222222';

function setup(inference: LaunchInference = 'cloud'): {
  session: ClaudeStreamSession;
  proc: FakeChildProcess;
  reports: TurnUsageReport[];
} {
  const reports: TurnUsageReport[] = [];
  setTurnUsageSink((r) => reports.push(r));
  const procs: FakeChildProcess[] = [];
  const spawnProcess: ClaudeSpawnPort = () => {
    const fake = createFakeChildProcess();
    procs.push(fake);
    return fake.proc;
  };
  const session = new ClaudeStreamSession(
    () => 'claude',
    fakeLogger,
    () => undefined,
    () => undefined,
    () => undefined,
    undefined,
    spawnProcess,
  );
  session.setLocalInferenceResolver(() => inference);
  session.start({
    cwd: '/w',
    target: { kind: 'new' },
    sessionId: SESSION_ID,
    config: emptyClaudeConfig,
  });
  return { session, proc: procs[0]!, reports };
}

function result(uuid: string, input: number, output: number, costUSD: number): string {
  return JSON.stringify({
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: 'ok',
    uuid,
    session_id: SESSION_ID,
    modelUsage: {
      'claude-sonnet-5-5': {
        inputTokens: input,
        outputTokens: output,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
        costUSD,
      },
    },
  });
}

afterEach(() => setTurnUsageSink(undefined));

describe('ClaudeStreamSession: ターンごとの利用量の受け渡し（Issue #2432）', () => {
  it('resultごとに、累計との差を1ターン分として確定値で渡す', () => {
    const { session, proc, reports } = setup();
    session.send('1回目');
    proc.emitStdout(result('turn-1', 100, 10, 0.5));
    session.send('2回目');
    proc.emitStdout(result('turn-2', 160, 25, 0.8));
    const finals = reports.filter((r) => r.status === 'final');
    expect(finals.map((r) => r.turnId)).toEqual(['turn-1', 'turn-2']);
    expect(finals.every((r) => r.cli === 'claude' && r.conversation === SESSION_ID)).toBe(true);
    // 2ターン目は累計の差（60/15）で、累計そのものではない
    expect(JSON.stringify(finals[1]!.models)).toContain('60');
    expect(JSON.stringify(finals[1]!.models)).not.toContain('160');
  });

  it.each<{ name: string; inference: LaunchInference; costUsd: number | undefined }>([
    { name: '外部のモデル', inference: 'cloud', costUsd: 0.5 },
    {
      name: 'ローカルのモデル',
      inference: {
        endpoint: { id: 'gpu', label: 'GPU', baseUrl: 'http://127.0.0.1:11434' },
        modelId: 'gpt-oss:20b',
        contextTokens: 65_536,
        modelDigest: 'sha-1',
      },
      costUsd: undefined,
    },
  ])('$nameの会話の費用は$costUsdとし、トークン数は渡す（Issue #2422）', (c) => {
    const { session, proc, reports } = setup(c.inference);
    session.refreshSessionCost();
    const request = proc.writes
      .map((w) => JSON.parse(w) as { request_id?: string; request?: { subtype?: string } })
      .find((w) => w.request?.subtype === 'get_usage');
    proc.emitStdout(
      JSON.stringify({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: request?.request_id,
          response: { session: { total_cost_usd: c.costUsd ?? 0.5, model_usage: {} } },
        },
      }),
    );
    expect(session.getState().sessionCost?.totalCostUsd).toBe(c.costUsd);

    session.send('1回目');
    proc.emitStdout(result('turn-1', 100, 10, 0.5));
    const models = reports.find((r) => r.turnId === 'turn-1')?.models;
    expect(models).toHaveLength(1);
    expect(models?.[0]).toMatchObject({ inputTokens: 100, outputTokens: 10 });
    expect(models?.[0]?.costUsd).toBe(c.costUsd);
  });

  /** 会話の累計費用が入ったresult。 */
  function costResult(uuid: string, totalCostUsd: unknown, subtype = 'success'): string {
    const base = JSON.parse(result(uuid, 100, 10, 0.5)) as Record<string, unknown>;
    return JSON.stringify({
      ...base,
      subtype,
      is_error: subtype !== 'success',
      total_cost_usd: totalCostUsd,
    });
  }

  it('resultを受けた時点で、問い合わせの返事を待たずに会話の費用へ反映する（Issue #2819）', () => {
    const { session, proc } = setup();
    session.send('1回目');
    proc.emitStdout(costResult('turn-1', 0.42));
    expect(session.getState().sessionCost?.totalCostUsd).toBe(0.42);

    // 費用が読めないresultでは、前の値を0や空にしない
    session.send('2回目');
    proc.emitStdout(costResult('turn-2', undefined));
    expect(session.getState().sessionCost?.totalCostUsd).toBe(0.42);
  });

  it('中断したターンの費用も、遅れて届いたresultから反映する（Issue #2819）', () => {
    const { session, proc } = setup();
    session.send('途中で止める');
    session.interrupt();
    expect(session.getState().busy).toBe(false);
    proc.emitStdout(costResult('turn-1', 0.13, 'error_during_execution'));
    expect(session.getState().sessionCost?.totalCostUsd).toBe(0.13);
  });

  it('次の指示を送った後に中断分のresultが届いても、費用だけを反映する（Issue #2819）', () => {
    const { session, proc } = setup();
    session.send('途中で止める');
    session.interrupt();
    session.send('次の指示');
    proc.emitStdout(costResult('turn-1', 0.13, 'error_during_execution'));
    expect(session.getState().sessionCost?.totalCostUsd).toBe(0.13);
    expect(session.getState().busy).toBe(true);
  });

  it('ローカルのモデルの会話では、resultの費用を出さない（Issue #2819）', () => {
    const { session, proc } = setup({
      endpoint: { id: 'gpu', label: 'GPU', baseUrl: 'http://127.0.0.1:11434' },
      modelId: 'gpt-oss:20b',
      contextTokens: 65_536,
      modelDigest: 'sha-1',
    });
    session.send('1回目');
    proc.emitStdout(costResult('turn-1', 0.42));
    expect(session.getState().sessionCost).toBeUndefined();
  });

  it('同じresultが再送されても二重に渡さない', () => {
    const { session, proc, reports } = setup();
    session.send('1回目');
    proc.emitStdout(result('turn-1', 100, 10, 0.5));
    proc.emitStdout(result('turn-1', 100, 10, 0.5));
    expect(reports.filter((r) => r.turnId === 'turn-1')).toHaveLength(1);
  });

  it('応答中にCLIが終了したら、欠測として渡す', () => {
    const { session, proc, reports } = setup();
    session.send('途中');
    proc.emitExit(1);
    const missing = reports.filter((r) => r.status === 'missing');
    expect(missing).toHaveLength(1);
    expect(missing[0]!.models).toEqual([]);
  });

  it('同じプロセスで会話IDが替わったら（/clear）、起点を0へ戻して全量を1ターン分にする', () => {
    const { session, proc, reports } = setup();
    const init = (id: string): string =>
      JSON.stringify({ type: 'system', subtype: 'init', session_id: id });
    session.send('1回目');
    proc.emitStdout(init(SESSION_ID));
    proc.emitStdout(result('turn-1', 100, 10, 0.5));
    session.send('/clear');
    proc.emitStdout(init('33333333-3333-4333-8333-333333333333'));
    // 新しい会話の累計は150。減っていないので、起点が残っていると50にしかならない
    proc.emitStdout(result('turn-2', 150, 12, 0.7));
    const second = reports.filter((r) => r.status === 'final')[1]!;
    expect(second.conversation).toBe('33333333-3333-4333-8333-333333333333');
    expect(second.models[0]).toMatchObject({ inputTokens: 150 });
  });

  it('会話IDが同じなら、累計との差のまま', () => {
    const { session, proc, reports } = setup();
    session.send('1回目');
    proc.emitStdout(result('turn-1', 100, 10, 0.5));
    session.send('2回目');
    proc.emitStdout(result('turn-2', 150, 12, 0.7));
    expect(reports.filter((r) => r.status === 'final')[1]!.models[0]).toMatchObject({
      inputTokens: 50,
    });
  });
});
