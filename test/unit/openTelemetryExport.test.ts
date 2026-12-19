import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isToolTurnKind } from '../../src/provider/childHistory';
import { AcpRunSpans } from '../../src/telemetry/acpRunSpans';
import { isPlaintextRemote, parseEndpoint, toOtlpSpans } from '../../src/telemetry/otlp';
import { setRunSpanSink } from '../../src/telemetry/runSpanSink';
import {
  groupStages,
  normalizeCallResult,
  RunSpanRecorder,
  type CallInterval,
  type RunInterval,
  type RunObservation,
} from '../../src/telemetry/runSpans';
import {
  FLUSH_DELAY_MS,
  MAX_QUEUED_RUNS,
  RETRY_DELAYS_MS,
  SpanExporter,
} from '../../src/telemetry/spanExporter';

const MARKER = 'FAKE-VALUE-do-not-send';
const T0 = 1_800_000_000_000;

const call = (startAt: number, endAt: number): CallInterval => ({
  kind: 'command',
  result: 'ok',
  startAt: T0 + startAt,
  endAt: T0 + endAt,
  activeMs: endAt - startAt,
  waitingMs: 0,
});

/** 区間が3つ（実行・工程・呼び出し）のターン */
const sampleRun = (): RunInterval => ({
  provider: 'codex',
  result: 'ok',
  startAt: T0,
  endAt: T0 + 100,
  stages: groupStages([call(10, 20)]),
  unmeasuredCalls: 0,
});

const idle: RunObservation = {
  items: [],
  approvals: [],
  prompts: [],
  busy: false,
  turnFailed: false,
  turnCompletionSeq: 0,
};

function recorder(provider: 'codex' | 'claude' = 'codex') {
  const runs: RunInterval[] = [];
  const spans = new RunSpanRecorder(provider, isToolTurnKind, (run) => runs.push(run));
  return { runs, spans };
}

describe('処理の区間（#2433）', () => {
  it('承認待ちを除いた実行時間と待機時間を、呼び出しごとに分ける', () => {
    const { runs, spans } = recorder();
    const running = { id: 'a', kind: 'commandExecution', status: 'inProgress' };
    const busy = { ...idle, busy: true, items: [running] };
    const approvals = [{ requestId: 1, itemId: 'a', toolItemId: 'a' }];
    spans.observe(idle, T0, 1);
    spans.observe({ ...idle, busy: true }, T0 + 1_000, 1);
    spans.observe(busy, T0 + 2_000, 1);
    spans.observe({ ...busy, approvals }, T0 + 4_000, 1);
    spans.observe(busy, T0 + 7_000, 1);
    const items = [{ ...running, status: 'exit 1' }];
    spans.observe({ ...busy, items }, T0 + 12_000, 1);
    expect(runs).toEqual([]);
    const ended = { ...idle, items, turnCompletionSeq: 1, successfulTurnSeq: 1 };
    spans.observe(ended, T0 + 13_000, 1);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ result: 'ok', startAt: T0 + 1_000, endAt: T0 + 13_000 });
    expect(runs[0]?.stages.flatMap((s) => s.calls)).toEqual([
      {
        kind: 'command',
        result: 'error',
        startAt: T0 + 2_000,
        endAt: T0 + 12_000,
        activeMs: 7_000,
        waitingMs: 3_000,
      },
    ]);
  });

  it('応答が終わった後に届いた結果を使い、時刻は応答の終わりのままにする', () => {
    const { runs, spans } = recorder();
    spans.observe({ ...idle, busy: true }, T0, 1);
    spans.observe(idle, T0 + 100, 1);
    expect(runs).toEqual([]);
    spans.observe({ ...idle, turnFailed: true, turnCompletionSeq: 1 }, T0 + 500, 1);
    expect(runs).toMatchObject([{ result: 'error', endAt: T0 + 100 }]);
  });

  it('成功の印も失敗の印も無い終わりは、成功にしない', () => {
    const { runs, spans } = recorder();
    spans.observe({ ...idle, busy: true }, T0, 1);
    spans.observe({ ...idle, turnCompletionSeq: 1 }, T0 + 100, 1);
    expect(runs).toMatchObject([{ result: 'incomplete' }]);
  });

  it('応答中のまま番号だけが進んだら、2つのターンに分ける', () => {
    const { runs, spans } = recorder();
    const next = { ...idle, busy: true, turnCompletionSeq: 1, successfulTurnSeq: 1 };
    spans.observe({ ...idle, busy: true }, T0, 1);
    spans.observe(next, T0 + 100, 1);
    spans.observe({ ...idle, turnCompletionSeq: 2, successfulTurnSeq: 2 }, T0 + 300, 1);
    expect(runs).toMatchObject([
      { result: 'ok', startAt: T0, endAt: T0 + 100 },
      { result: 'ok', startAt: T0 + 100, endAt: T0 + 300 },
    ]);
  });

  it('開始か終了を観測できない呼び出しは、時間を作らず件数に数える', () => {
    const { runs, spans } = recorder();
    const items = [
      { id: 'short', kind: 'fileRead', status: 'completed' },
      { id: 'open', kind: 'webSearch', status: 'inProgress' },
      { id: 'talk', kind: 'agentMessage', status: undefined },
    ];
    spans.observe(idle, T0, 1);
    spans.observe({ ...idle, busy: true }, T0 + 100, 1);
    spans.observe({ ...idle, busy: true, items }, T0 + 200, 1);
    spans.observe({ ...idle, items, turnCompletionSeq: 1 }, T0 + 300, 1);
    expect(runs).toMatchObject([{ stages: [], unmeasuredCalls: 2 }]);
  });

  it('前のターンの呼び出しを、次のターンへ混ぜない', () => {
    const { runs, spans } = recorder();
    const running = { id: 'a', kind: 'fileRead', status: 'running' };
    const items = [{ ...running, status: 'completed' }];
    spans.observe({ ...idle, busy: true }, T0, 1);
    spans.observe({ ...idle, busy: true, items: [running] }, T0 + 10, 1);
    spans.observe({ ...idle, items, turnCompletionSeq: 1 }, T0 + 20, 1);
    spans.observe({ ...idle, busy: true, items, turnCompletionSeq: 1 }, T0 + 30, 1);
    spans.observe({ ...idle, items, turnCompletionSeq: 2 }, T0 + 40, 1);
    expect(runs.map((r) => r.stages.length)).toEqual([1, 0]);
    expect(runs[1]?.unmeasuredCalls).toBe(0);
  });

  it('無効の間は作らず、応答の途中で有効にしてもそのターンは作らない', () => {
    const { runs, spans } = recorder();
    spans.observe(idle, T0, undefined);
    spans.observe({ ...idle, busy: true }, T0 + 1, undefined);
    spans.observe({ ...idle, busy: true }, T0 + 2, 1);
    spans.observe({ ...idle, turnCompletionSeq: 1 }, T0 + 3, 1);
    expect(runs).toEqual([]);
    spans.observe({ ...idle, busy: true, turnCompletionSeq: 1 }, T0 + 4, 1);
    spans.observe({ ...idle, turnCompletionSeq: 2 }, T0 + 5, 1);
    expect(runs).toHaveLength(1);
  });

  it('応答の途中で設定が変わったら、状態の変化が無くてもそのターンは作らない', () => {
    const { runs, spans } = recorder();
    spans.observe({ ...idle, busy: true }, T0, 1);
    spans.observe({ ...idle, turnCompletionSeq: 1 }, T0 + 1, 2);
    expect(runs).toEqual([]);
  });

  it('同じターンのまま応答中へ戻ったら、1つの実行として続ける', () => {
    const { runs, spans } = recorder();
    const turn = { ...idle, turnId: 't1' };
    spans.observe(idle, T0, 1);
    spans.observe({ ...idle, busy: true }, T0 + 1_000, 1);
    spans.observe({ ...turn, busy: true }, T0 + 2_000, 1);
    spans.observe(turn, T0 + 3_000, 1);
    spans.observe({ ...turn, busy: true }, T0 + 4_000, 1);
    spans.observe({ ...idle, turnCompletionSeq: 1, successfulTurnSeq: 1 }, T0 + 9_000, 1);
    expect(runs).toMatchObject([{ result: 'ok', startAt: T0 + 1_000, endAt: T0 + 9_000 }]);
  });

  it('結果が届かないまま別のターンが始まったら、前を未完了として分ける', () => {
    const { runs, spans } = recorder();
    spans.observe(idle, T0, 1);
    spans.observe({ ...idle, busy: true, turnId: 't1' }, T0 + 1_000, 1);
    spans.observe({ ...idle, turnId: 't1' }, T0 + 2_000, 1);
    spans.observe({ ...idle, busy: true, turnId: 't2' }, T0 + 5_000, 1);
    spans.observe({ ...idle, turnCompletionSeq: 1, successfulTurnSeq: 1 }, T0 + 6_000, 1);
    expect(runs).toMatchObject([
      { result: 'incomplete', startAt: T0 + 1_000, endAt: T0 + 2_000 },
      { result: 'ok', startAt: T0 + 5_000, endAt: T0 + 6_000 },
    ]);
  });

  it('重なった呼び出しは同じ工程、終わりと同時に始まった呼び出しは別の工程にする', () => {
    const stages = groupStages([call(30, 40), call(0, 20), call(10, 30)]);
    expect(stages.map((s) => [s.startAt - T0, s.endAt - T0, s.calls.length])).toEqual([
      [0, 30, 2],
      [30, 40, 1],
    ]);
  });

  it.each([
    ['completed', 'ok'],
    ['exit 0', 'ok'],
    ['exit 137', 'error'],
    ['エラー', 'error'],
    ['failed', 'error'],
    ['declined', 'declined'],
    ['interrupted', 'cancelled'],
    ['background', 'background'],
    [MARKER, 'unknown'],
    [undefined, 'unknown'],
  ])('状態%sの結果コードは%s', (status, expected) => {
    expect(normalizeCallResult(status)).toBe(expected);
  });
});

describe('3つのCLIの記録（#2433）', () => {
  let runs: RunInterval[];
  beforeEach(() => {
    vi.useFakeTimers({ now: T0 });
    runs = [];
    setRunSpanSink({ activeGeneration: () => 1, accept: (run) => runs.push(run) });
  });
  afterEach(() => {
    setRunSpanSink(undefined);
    vi.useRealTimers();
  });

  /** CLIの種類と乱数のIDを除いた、送る内容 */
  const shapeOf = (run: RunInterval | undefined) =>
    run === undefined
      ? undefined
      : toOtlpSpans(run).map((s) => ({
          name: s.name,
          start: s.startTimeUnixNano,
          end: s.endTimeUnixNano,
          status: s.status,
          attributes: s.attributes.filter((a) => a.key !== 'agent.provider'),
        }));

  /** 1秒で呼び出しが始まって3秒承認を待ち、11秒で終わるターンを、Antigravityの通知で流す */
  async function runAntigravity(): Promise<void> {
    const spans = new AcpRunSpans((p) => p.sessionId === 'own');
    const permission = async (_params: object, _id: unknown): Promise<string> => {
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      return 'allow';
    };
    const handlers = spans.wrap({ update: vi.fn(), permission });
    const update = (sessionId: string, fields: Record<string, unknown>): void =>
      handlers.update({ sessionId, update: fields });

    spans.begin();
    vi.advanceTimersByTime(1_000);
    update('own', {
      sessionUpdate: 'tool_call',
      toolCallId: MARKER,
      title: MARKER,
      kind: 'execute',
      status: 'pending',
      rawInput: { command: MARKER },
    });
    update('other', {
      sessionUpdate: 'tool_call',
      toolCallId: 'x',
      kind: 'read',
      status: 'in_progress',
    });
    const answer = handlers.permission({ sessionId: 'own', toolCall: { toolCallId: MARKER } }, 1);
    await vi.advanceTimersByTimeAsync(3_000);
    await expect(answer).resolves.toBe('allow');
    vi.advanceTimersByTime(7_000);
    update('own', { sessionUpdate: 'tool_call_update', toolCallId: MARKER, status: 'completed' });
    spans.end('ok');
  }

  it.each([
    ['codex', 'inProgress'],
    ['claude', 'running'],
  ] as const)('%sとAntigravityで同じ記録になり、生の値は出ない', async (provider, status) => {
    await runAntigravity();
    expect(runs).toHaveLength(1);
    expect(runs[0]?.stages.flatMap((s) => s.calls)).toMatchObject([
      { kind: 'command', result: 'ok', activeMs: 7_000, waitingMs: 3_000 },
    ]);

    const other = recorder(provider);
    const item = { id: MARKER, kind: 'commandExecution', status };
    const busy = { ...idle, busy: true, items: [item] };
    const approvals = [{ requestId: 1, itemId: MARKER, toolItemId: MARKER }];
    const items = [{ ...item, status: 'completed' }];
    const ended = { ...idle, items, turnCompletionSeq: 1, successfulTurnSeq: 1 };
    other.spans.observe({ ...idle, busy: true }, T0, 1);
    other.spans.observe(busy, T0 + 1_000, 1);
    other.spans.observe({ ...busy, approvals }, T0 + 1_000, 1);
    other.spans.observe(busy, T0 + 4_000, 1);
    other.spans.observe(ended, T0 + 11_000, 1);

    expect(shapeOf(other.runs[0])).toEqual(shapeOf(runs[0]));
    const sent = [...runs, ...other.runs].map((run) => toOtlpSpans(run));
    expect(JSON.stringify(sent)).not.toContain(MARKER);
  });

  it.each([
    ['ok', 'ok', 'ok'],
    ['error', 'ok', 'error'],
    ['ok', 'incomplete', 'incomplete'],
    ['error', 'incomplete', 'error'],
  ] as const)('重ねた送信が%sと%sなら、1つの実行の%sにする', (first, second, expected) => {
    const spans = new AcpRunSpans(() => true);
    spans.begin();
    spans.begin();
    spans.end(first);
    expect(runs).toEqual([]);
    spans.end(second);
    // 対応する送信の無い終了は数えない
    spans.end('error');
    expect(runs).toMatchObject([{ result: expected }]);
  });

  it('受け口の例外は、待ちの記録を閉じたうえで元の呼び出し元へ返す', async () => {
    const spans = new AcpRunSpans(() => true);
    const handlers = spans.wrap({
      update: vi.fn(),
      permission: (_params: object, _id: unknown) => Promise.reject(new Error('閉じた')),
    });
    spans.begin();
    await expect(handlers.permission({ toolCall: {} }, 1)).rejects.toThrow('閉じた');
    spans.end('error');
    expect(runs).toMatchObject([{ result: 'error', stages: [] }]);
  });
});

describe('OTLPへの変換（#2433）', () => {
  it('実行・工程・呼び出しを親子にし、時刻を桁落ちの無いナノ秒の文字列にする', () => {
    const spans = toOtlpSpans(sampleRun());
    const [run, stage, leaf] = spans;
    expect(spans.map((s) => s.name)).toEqual(['agent.run', 'agent.stage', 'agent.call']);
    expect(run?.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(run?.spanId).toMatch(/^[0-9a-f]{16}$/);
    expect(run?.parentSpanId).toBeUndefined();
    expect(stage?.parentSpanId).toBe(run?.spanId);
    expect(leaf?.parentSpanId).toBe(stage?.spanId);
    expect(leaf?.traceId).toBe(run?.traceId);
    expect(leaf?.startTimeUnixNano).toBe('1800000000010000000');
  });

  it.each([
    ['http://localhost:4318', 'http://localhost:4318/v1/traces'],
    ['https://otel.example/base/', 'https://otel.example/base/v1/traces'],
    ['https://otel.example/v1/traces', 'https://otel.example/v1/traces'],
    ['', undefined],
    ['localhost:4318', undefined],
    ['file:///tmp/x', undefined],
    ['https://user:pw@otel.example', undefined],
    ['https://otel.example/?key=x', undefined],
  ])('送信先%sは%sになる', (raw, expected) => {
    expect(parseEndpoint(raw)).toBe(expected);
  });

  it('この端末の外への平文の送信を見分ける', () => {
    expect(isPlaintextRemote('http://127.0.0.1:4318/v1/traces')).toBe(false);
    expect(isPlaintextRemote('http://[::1]:4318/v1/traces')).toBe(false);
    expect(isPlaintextRemote('https://otel.example/v1/traces')).toBe(false);
    expect(isPlaintextRemote('http://127.0.0.1.example/v1/traces')).toBe(true);
  });
});

describe('送信（#2433）', () => {
  const endpoint = 'http://localhost:4318';
  const LONG_ENOUGH_MS = 600_000;
  beforeEach(() => {
    vi.useFakeTimers({ now: T0 });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function exporter(respond: (init: RequestInit) => Promise<Response>) {
    const fetch = vi.fn((_url: string, init: RequestInit) => respond(init));
    const warn = vi.fn();
    const target = new SpanExporter({ fetch, now: Date.now, warn });
    return { fetch, warn, target };
  }
  const respondWith = (status: number, body: string | null) => async () =>
    new Response(body, { status });

  it('既定・無効・使えない送信先では送らない', async () => {
    const { fetch, target } = exporter(respondWith(200, '{}'));
    target.accept(sampleRun());
    target.configure({ enabled: false, endpoint });
    target.accept(sampleRun());
    target.configure({ enabled: true, endpoint: '' });
    target.accept(sampleRun());
    await vi.advanceTimersByTimeAsync(LONG_ENOUGH_MS);
    expect(fetch).not.toHaveBeenCalled();
    expect(target.status().state).toBe('invalidEndpoint');
  });

  it('一時的な失敗は同じ内容で送り直し、上限で捨てる', async () => {
    const { fetch, target } = exporter(respondWith(503, ''));
    target.configure({ enabled: true, endpoint });
    target.accept(sampleRun());
    await vi.advanceTimersByTimeAsync(LONG_ENOUGH_MS);
    expect(fetch).toHaveBeenCalledTimes(1 + RETRY_DELAYS_MS.length);
    expect(new Set(fetch.mock.calls.map(([, init]) => init.body)).size).toBe(1);
    expect(target.status()).toMatchObject({
      sent: 0,
      dropped: 3,
      queuedRuns: 0,
      lastResult: { ok: false, error: 'http503' },
    });
  });

  it.each([302, 400, 500])('応答コード%iは送り直さない', async (status) => {
    const { fetch, target } = exporter(respondWith(status, null));
    target.configure({ enabled: true, endpoint });
    target.accept(sampleRun());
    await vi.advanceTimersByTimeAsync(LONG_ENOUGH_MS);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0]?.[1].redirect).toBe('manual');
    expect(target.status().dropped).toBe(3);
  });

  it('一部だけ拒否された件数を、送れた数から除く', async () => {
    const body = '{"partialSuccess":{"rejectedSpans":"2"}}';
    const { target } = exporter(respondWith(200, body));
    target.configure({ enabled: true, endpoint });
    target.accept(sampleRun());
    await vi.advanceTimersByTimeAsync(FLUSH_DELAY_MS);
    expect(target.status()).toMatchObject({ sent: 1, dropped: 2 });
  });

  it('巨大な応答は途中で受け取りをやめ、送れたものとして続ける', async () => {
    const CHUNK_BYTES = 32 * 1024;
    let pulled = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull: (controller) => {
        pulled++;
        controller.enqueue(new Uint8Array(CHUNK_BYTES));
      },
    });
    const { target } = exporter(async () => new Response(endless));
    target.configure({ enabled: true, endpoint });
    target.accept(sampleRun());
    await vi.advanceTimersByTimeAsync(FLUSH_DELAY_MS);
    expect(target.status()).toMatchObject({ sent: 3, dropped: 0 });
    expect(pulled).toBeLessThan(10);
  });

  it('待ち行列の上限を超えたら捨て、同じ警告を重ねない', () => {
    const { target, warn } = exporter(respondWith(200, '{}'));
    target.configure({ enabled: true, endpoint });
    for (let i = 0; i < MAX_QUEUED_RUNS + 2; i++) target.accept(sampleRun());
    expect(target.status()).toMatchObject({ queuedRuns: MAX_QUEUED_RUNS, dropped: 6 });
    expect(warn).toHaveBeenCalledTimes(1);
  });

  describe.each([
    ['無効化', { enabled: false, endpoint }],
    ['送信先の変更', { enabled: true, endpoint: 'http://localhost:9999' }],
  ])('%s', (_name, next) => {
    it('送信待ちの分を送らない', async () => {
      const { fetch, target } = exporter(respondWith(200, '{}'));
      target.configure({ enabled: true, endpoint });
      target.accept(sampleRun());
      target.configure(next);
      await vi.advanceTimersByTimeAsync(LONG_ENOUGH_MS);
      expect(fetch).not.toHaveBeenCalled();
    });

    it('再試行待ちの分を送り直さない', async () => {
      const { fetch, target } = exporter(respondWith(503, ''));
      target.configure({ enabled: true, endpoint });
      target.accept(sampleRun());
      await vi.advanceTimersByTimeAsync(FLUSH_DELAY_MS);
      target.configure(next);
      await vi.advanceTimersByTimeAsync(LONG_ENOUGH_MS);
      expect(fetch).toHaveBeenCalledTimes(1);
    });

    it('送信中の要求を中断し、その後の記録は新しい設定に従う', async () => {
      const { fetch, target } = exporter(
        (init) =>
          new Promise<Response>((_resolve, reject) => {
            init.signal?.addEventListener('abort', () => reject(new Error('abort')));
          }),
      );
      target.configure({ enabled: true, endpoint });
      target.accept(sampleRun());
      await vi.advanceTimersByTimeAsync(FLUSH_DELAY_MS);
      target.configure(next);
      await vi.advanceTimersByTimeAsync(0);
      expect(fetch.mock.calls[0]?.[1].signal?.aborted).toBe(true);
      expect(target.status()).toMatchObject({ sent: 0, dropped: 0, queuedRuns: 0 });
      target.accept(sampleRun());
      await vi.advanceTimersByTimeAsync(FLUSH_DELAY_MS);
      expect(fetch.mock.calls.slice(1).map(([url]) => url)).toEqual(
        next.enabled ? ['http://localhost:9999/v1/traces'] : [],
      );
    });
  });

  it('例外の文をログにも状態にも出さない', async () => {
    const { target, warn } = exporter(() => Promise.reject(new Error(MARKER)));
    target.configure({ enabled: true, endpoint });
    target.accept(sampleRun());
    await vi.advanceTimersByTimeAsync(LONG_ENOUGH_MS);
    expect(target.status().lastResult).toMatchObject({ ok: false, error: 'network' });
    expect(warn).toHaveBeenCalled();
    expect(JSON.stringify([warn.mock.calls, target.status()])).not.toContain(MARKER);
  });
});

describe('実際のHTTPでの停止と再開（#2433）', () => {
  let server: Server | undefined;
  const requests: { line: string; body: string }[] = [];

  async function listen(port: number): Promise<number> {
    const next = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk: unknown) => {
        body += String(chunk);
      });
      req.on('end', () => {
        const type = String(req.headers['content-type']);
        requests.push({ line: `${String(req.method)} ${String(req.url)} ${type}`, body });
        res.writeHead(200, { connection: 'close' });
        res.end('{}');
      });
    });
    server = next;
    await new Promise<void>((resolve) => next.listen(port, '127.0.0.1', resolve));
    return (next.address() as AddressInfo).port;
  }
  async function stopServer(): Promise<void> {
    const current = server;
    server = undefined;
    if (current) await new Promise((resolve) => current.close(resolve));
  }
  afterEach(stopServer);

  it('送信先が止まっていても受け付けは待たせず、再開後に送り直す', async () => {
    const port = await listen(0);
    await stopServer();
    const target = new SpanExporter({ fetch, now: Date.now, warn: vi.fn() });
    target.configure({ enabled: true, endpoint: `http://127.0.0.1:${String(port)}` });
    expect(target.accept(sampleRun())).toBeUndefined();
    await vi.waitFor(
      () => expect(target.status().lastResult).toMatchObject({ ok: false, error: 'network' }),
      { timeout: 5_000 },
    );

    await listen(port);
    await vi.waitFor(() => expect(target.status().sent).toBe(3), { timeout: 8_000 });
    target.dispose();
    expect(requests.map((r) => r.line)).toEqual(['POST /v1/traces application/json']);
    const names = [...(requests[0]?.body ?? '').matchAll(/"name":"(agent\.\w+)"/g)];
    expect(names.map((m) => m[1])).toEqual(['agent.run', 'agent.stage', 'agent.call']);
  }, 20_000);
});
