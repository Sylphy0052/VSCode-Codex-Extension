import { afterEach, describe, expect, it } from 'vitest';
import { ClaudeStreamSession, type ClaudeSpawnPort } from '../../src/claude/streamSession';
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

function setup(): {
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
