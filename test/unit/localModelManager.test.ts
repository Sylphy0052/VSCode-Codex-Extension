import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ModelManager,
  RECORD_FINISH_LIMIT_MS,
  type ModelManagerDeps,
} from '../../src/localInference/modelManager';
import { modelsDirFromEnviron } from '../../src/localInference/modelStorage';
import { OllamaRuntime } from '../../src/localInference/ollama';
import {
  fetchModelRelease,
  modelNameKey,
  parseModelName,
} from '../../src/localInference/ollamaRegistry';
import { PULL_HEARTBEAT_MS, PullRecordStore } from '../../src/localInference/pullRecord';
import type { InstalledModel, RunningModel, RuntimeResult } from '../../src/localInference/runtime';
import type { ServerSession } from '../../src/localInference/server';

const GPU = { id: 'gpu', label: 'GPU', baseUrl: 'http://127.0.0.1:11434' };
const SUB = { id: 'sub', label: 'SUB', baseUrl: 'http://127.0.0.1:11500' };
const V1 = 'a'.repeat(64);
const V2 = 'b'.repeat(64);

const ok = <T>(data: T): RuntimeResult<T> => ({ status: 'ok', data });
const failed = { status: 'failed', message: '応答なし' } as const;

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'model-manager-'));
});
afterEach(async () => {
  vi.useRealTimers();
  await rm(dir, { recursive: true, force: true });
});

/** 1つの保存先を持つ、偽の推論先。`managers`を増やすと、別のウィンドウになる。 */
class FakeHost {
  installed: InstalledModel[] = [];
  running: RuntimeResult<RunningModel[]> = ok([]);
  sessions: ServerSession[] = [];
  release = V1;
  installedAs: string | undefined;
  free: number | undefined = 10_000;
  storages: Record<string, string | undefined> = { [GPU.baseUrl]: '/models' };
  endpoints = [GPU];
  isUnreadable = false;
  now = 1_000_000;
  pulls = 0;
  deleted: string[] = [];
  /** 取得を途中で待たせる。 */
  gate: Promise<void> = Promise.resolve();
  /** 最後の取得に渡された中断の合図。 */
  signal: AbortSignal | undefined;

  manager(over: Partial<ModelManagerDeps> = {}): ModelManager {
    return new ModelManager({
      dir,
      endpoints: () => this.endpoints,
      sessions: () => this.sessions,
      isSessionStoreUnreadable: () => this.isUnreadable,
      findStorage: (baseUrl) => Promise.resolve(this.storages[baseUrl]),
      freeBytes: () => Promise.resolve(this.free),
      remainingBytes: () => Promise.resolve(1_000),
      fetchRelease: () =>
        Promise.resolve(
          ok({ digest: this.release, blobs: [{ digest: 'x', size: 1_000 }], totalBytes: 1_000 }),
        ),
      now: () => this.now,
      runtimeFor: () => ({
        listInstalled: () => Promise.resolve(ok(this.installed)),
        listRunning: () => Promise.resolve(this.running),
        pullModel: async (modelId, onProgress, signal) => {
          this.pulls += 1;
          this.signal = signal;
          onProgress({ digest: 'x', completedBytes: 400 });
          await this.gate;
          if (signal?.aborted === true) {
            return { status: 'failed', message: 'aborted' };
          }
          this.installed = [
            ...this.installed.filter(({ id }) => id !== modelId),
            { id: modelId, digest: this.installedAs ?? this.release, sizeBytes: 1_000 },
          ];
          return ok(undefined);
        },
        deleteModel: (modelId) => {
          this.deleted.push(modelId);
          return Promise.resolve(ok(undefined));
        },
      }),
      ...over,
    });
  }
}

const session = (over: Partial<ServerSession>): ServerSession => ({
  windowId: 'w',
  provider: 'codex',
  threadId: 't',
  title: '会話A',
  activity: 'idle',
  baseUrl: GPU.baseUrl,
  ...over,
});
const model = (id: string, digest = V1): InstalledModel => ({ id, digest, sizeBytes: 1_000 });
const yes = (): Promise<boolean> => Promise.resolve(true);
const never = new AbortController().signal;

async function planOf(manager: ModelManager, name = 'qwen3:0.6b') {
  const planned = await manager.planPull(GPU, name);
  if (!planned.ok) {
    throw new Error(planned.message);
  }
  return planned.plan;
}

describe('モデルの名前', () => {
  it('省略した部分と大文字の違いを、同じモデルとして扱う', () => {
    for (const name of ['Qwen3', 'library/qwen3:latest', 'registry.ollama.ai/library/qwen3']) {
      expect(modelNameKey(name)).toBe('qwen3:latest');
    }
    expect(modelNameKey('me/qwen3')).not.toBe(modelNameKey('qwen3'));
  });

  it('別の配布元、パスを抜け出す名前、クラウドのモデルを断る', () => {
    for (const name of ['hf.co/me/model', '../x', 'a/..', 'a b', '', 'x:cloud', 'x:20b-cloud']) {
      expect(parseModelName(name).ok, name).toBe(false);
    }
    expect(parseModelName('me/model')).toEqual({
      ok: true,
      name: { namespace: 'me', model: 'model', tag: 'latest' },
    });
  });
});

describe('配布元の目録', () => {
  const name = { namespace: 'library', model: 'm', tag: 't' };
  const blob = (char: string, size: number) => ({ digest: `sha256:${char.repeat(64)}`, size });
  const read = (body: string, status = 200) =>
    fetchModelRelease(name, () => Promise.resolve(new Response(body, { status })));

  it('版は目録のsha256、容量は重複を除いたファイルの合計になる', async () => {
    const body = JSON.stringify({ layers: [blob('1', 10), blob('1', 10)], config: blob('2', 5) });
    expect(await read(body)).toMatchObject({
      status: 'ok',
      data: { digest: createHash('sha256').update(body).digest('hex'), totalBytes: 15 },
    });
  });

  it('容量の分からないファイルがある目録と、複数の版を持つ目録は使わない', async () => {
    expect(await read(JSON.stringify({ layers: [{ digest: 'x' }] }))).toMatchObject({
      status: 'failed',
    });
    expect(await read(JSON.stringify({ manifests: [{}] }))).toMatchObject({
      status: 'unsupported',
    });
    expect(await read('', 404)).toMatchObject({ status: 'failed' });
  });

  it('大きすぎる目録は、最後まで読まずに断る', async () => {
    const cancel = vi.fn();
    const endless = new ReadableStream<Uint8Array>({
      pull: (controller) => controller.enqueue(new Uint8Array(1024 * 1024)),
      cancel,
    });
    const result = await fetchModelRelease(name, () => Promise.resolve(new Response(endless)));
    expect(result).toMatchObject({ status: 'failed' });
    expect(cancel).toHaveBeenCalled();
  });
});

describe('Ollamaへの取得の要求', () => {
  const pull = (lines: string) => {
    const onProgress = vi.fn();
    const runtime = new OllamaRuntime(GPU, () => Promise.resolve(new Response(lines)));
    return runtime.pullModel('m:t', onProgress).then((result) => ({ result, onProgress }));
  };

  it('進み具合を渡し、最後に成功の行が届いたときだけ成功とする', async () => {
    const progress = '{"status":"pulling","digest":"d","total":9,"completed":4}\n';
    const done = await pull(`${progress}{"status":"success"}`);
    expect(done.result.status).toBe('ok');
    expect(done.onProgress).toHaveBeenCalledWith({ digest: 'd', completedBytes: 4 });
    expect((await pull(progress)).result.status).toBe('failed');
  });

  it('HTTP 200の本文で届く失敗を、失敗として返す', async () => {
    expect((await pull('{"error":"no space left on device"}\n')).result).toMatchObject({
      status: 'failed',
      message: expect.stringContaining('no space left') as string,
    });
  });

  it('行や文字の途中で分かれて届いても読む', async () => {
    const bytes = new TextEncoder().encode(
      '{"status":"取得","digest":"d","completed":4}\n{"status":"success"}\n',
    );
    const onProgress = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => {
        bytes.forEach((byte) => controller.enqueue(Uint8Array.of(byte)));
        controller.close();
      },
    });
    const runtime = new OllamaRuntime(GPU, () => Promise.resolve(new Response(body)));
    expect(await runtime.pullModel('m:t', onProgress)).toMatchObject({ status: 'ok' });
    expect(onProgress.mock.calls).toEqual([[{ digest: 'd', completedBytes: 4 }]]);
  });

  it('成功の後に別の行が続いても成功とし、成功の行が途中で切れていれば失敗とする', async () => {
    expect((await pull('{"status":"success"}\n{"status":"x"}\n')).result.status).toBe('ok');
    expect((await pull('{"status":"succ')).result.status).toBe('failed');
  });

  it('知らせが続く間は待ち、途絶えたら失敗とする', async () => {
    vi.useFakeTimers();
    let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
    const runtime = new OllamaRuntime(GPU, (_url, init) => {
      const body = new ReadableStream<Uint8Array>({
        start: (controller) => {
          stream = controller;
          init.signal?.addEventListener('abort', () => controller.error(init.signal?.reason));
        },
      });
      return Promise.resolve(new Response(body));
    });
    const settled = vi.fn();
    const result = runtime.pullModel('m:t', () => undefined);
    void result.then(settled);
    for (let i = 0; i < 3; i += 1) {
      await vi.advanceTimersByTimeAsync(9 * 60_000);
      stream?.enqueue(new TextEncoder().encode('{"status":"pulling"}\n'));
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(11 * 60_000);
    expect(await result).toMatchObject({
      status: 'failed',
      message: expect.stringContaining('途絶え') as string,
    });
  });
});

describe('保存先', () => {
  it('OLLAMA_MODELSを優先し、無ければHOMEから求め、相対パスは分からないとする', () => {
    expect(modelsDirFromEnviron('HOME=/h\0OLLAMA_MODELS="/data"\0')).toBe('/data');
    expect(modelsDirFromEnviron('HOME=/h\0')).toBe('/h/.ollama/models');
    expect(modelsDirFromEnviron('HOME=/h\0OLLAMA_MODELS=data\0')).toBeUndefined();
    expect(modelsDirFromEnviron('')).toBeUndefined();
  });
});

describe('取得', () => {
  it('2つのウィンドウから同時に求めても1回だけ取得し、終わると一覧に出る', async () => {
    const host = new FakeHost();
    let open = (): void => undefined;
    host.gate = new Promise((resolve) => (open = resolve));
    const [a, b] = [host.manager(), host.manager()];
    const plans = [await planOf(a), await planOf(b)] as const;
    const first = a.pull(plans[0], () => undefined, never);
    await vi.waitFor(() => expect(host.pulls).toBe(1));

    expect(await b.pull(plans[1], () => undefined, never)).toMatchObject({ ok: false });
    expect(await b.inventory(GPU)).toMatchObject({
      data: { models: [], active: [{ modelId: 'qwen3:0.6b' }] },
    });
    open();
    expect(await first).toMatchObject({ ok: true });
    expect(host.pulls).toBe(1);
    expect(await b.inventory(GPU)).toMatchObject({
      data: { models: [{ id: 'qwen3:0.6b' }], active: [], interrupted: [] },
    });
  });

  it('空きが足りなければ始めず、確認の間に減っても始めない', async () => {
    const host = new FakeHost();
    const manager = host.manager();
    const plan = await planOf(manager);
    host.free = 999;
    expect(await manager.planPull(GPU, 'qwen3:0.6b')).toMatchObject({ ok: false });
    expect(await manager.pull(plan, () => undefined, never)).toMatchObject({ ok: false });
    expect(host.pulls).toBe(0);
  });

  it('中断すると進み具合を残し、再開して終わると記録が消える', async () => {
    const host = new FakeHost();
    const manager = host.manager();
    const stop = new AbortController();
    stop.abort();
    await manager.pull(await planOf(manager), () => undefined, stop.signal);
    expect(await manager.inventory(GPU)).toMatchObject({
      data: { models: [], active: [], interrupted: [{ completedBytes: 400, digest: V1 }] },
    });

    const plan = await planOf(manager);
    expect(plan.previous).toBeDefined();
    expect(await manager.pull(plan, () => undefined, never)).toMatchObject({ ok: true });
    expect(await manager.inventory(GPU)).toMatchObject({ data: { interrupted: [] } });
  });

  it('更新の途絶えた取得は、中断したものとして再開できる', async () => {
    const host = new FakeHost();
    let open = (): void => undefined;
    host.gate = new Promise((resolve) => (open = resolve));
    const lost = host.manager();
    const running = lost.pull(await planOf(lost), () => undefined, never);
    await vi.waitFor(() => expect(host.pulls).toBe(1));
    host.now += 60_000;
    expect(await host.manager().inventory(GPU)).toMatchObject({
      data: { active: [], interrupted: [{ modelId: 'qwen3:0.6b' }] },
    });
    open();
    await running;
  });

  const recordFiles = async (): Promise<string[]> =>
    (await readdir(dir)).filter((name) => name.endsWith('.json'));

  it('取得が続く間は記録を更新し、ほかのウィンドウから取得中と分かる', async () => {
    const host = new FakeHost();
    let open = (): void => undefined;
    host.gate = new Promise((resolve) => (open = resolve));
    const manager = host.manager();
    const plan = await planOf(manager);
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const running = manager.pull(plan, () => undefined, never);
    await vi.waitFor(() => expect(host.pulls).toBe(1));
    host.now += 60_000;
    vi.advanceTimersByTime(PULL_HEARTBEAT_MS);
    await vi.waitFor(async () =>
      expect(await host.manager().inventory(GPU)).toMatchObject({
        data: { active: [{ completedBytes: 400 }], interrupted: [] },
      }),
    );
    expect(host.signal?.aborted).toBe(false);
    open();
    expect(await running).toMatchObject({ ok: true });
  });

  it.each<[string, (host: FakeHost) => Promise<unknown>]>([
    [
      '途絶えたとみなされ、別のウィンドウが取得を始めた',
      async (host) => {
        const other = host.manager();
        host.now += 60_000;
        const plan = await planOf(other);
        const gate = host.gate;
        host.gate = Promise.resolve();
        await other.pull(plan, () => undefined, AbortSignal.abort());
        host.gate = gate;
      },
    ],
    ['記録が消えた', async () => Promise.all((await recordFiles()).map((f) => rm(join(dir, f))))],
    [
      '記録が壊れた',
      async () => Promise.all((await recordFiles()).map((f) => writeFile(join(dir, f), '{'))),
    ],
  ])('%sら、自分の取得を止める', async (_label, disturb) => {
    const host = new FakeHost();
    let open = (): void => undefined;
    host.gate = new Promise((resolve) => (open = resolve));
    const manager = host.manager();
    const plan = await planOf(manager);
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const running = manager.pull(plan, () => undefined, never);
    await vi.waitFor(() => expect(host.pulls).toBe(1));
    const { signal } = host;
    await disturb(host);
    vi.advanceTimersByTime(PULL_HEARTBEAT_MS);
    await vi.waitFor(() => expect(signal?.aborted).toBe(true));
    open();
    expect(await running).toMatchObject({
      ok: false,
      message: expect.stringContaining('記録を更新できなくなった') as string,
    });
  });

  it('記録の更新の失敗は、短い間なら続け、失効する前に取得を止める', async () => {
    const host = new FakeHost();
    let open = (): void => undefined;
    host.gate = new Promise((resolve) => (open = resolve));
    const records = join(dir, 'records');
    const manager = host.manager({ dir: records });
    const plan = await planOf(manager);
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const running = manager.pull(plan, () => undefined, never);
    await vi.waitFor(() => expect(host.pulls).toBe(1));
    await rm(records, { recursive: true });
    await writeFile(records, '');
    const beat = async (): Promise<void> => {
      vi.advanceTimersByTime(PULL_HEARTBEAT_MS);
      await new Promise((resolve) => setTimeout(resolve, 50));
    };
    await beat();
    host.now += 9_000;
    await beat();
    expect(host.signal?.aborted).toBe(false);
    host.now += 2_000;
    await beat();
    expect(host.signal?.aborted).toBe(true);
    open();
    expect(await running).toMatchObject({ ok: false });
  });

  it('記録の更新が終わらないまま長引いたら、失効する前に取得を止める', async () => {
    const host = new FakeHost();
    let open = (): void => undefined;
    host.gate = new Promise((resolve) => (open = resolve));
    const manager = host.manager();
    const plan = await planOf(manager);
    let finish = (_isOwn: boolean): void => undefined;
    const update = vi
      .spyOn(PullRecordStore.prototype, 'update')
      .mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const running = manager.pull(plan, () => undefined, never);
    await vi.waitFor(() => expect(host.pulls).toBe(1));
    vi.advanceTimersByTime(PULL_HEARTBEAT_MS);
    host.now += 9_000;
    vi.advanceTimersByTime(PULL_HEARTBEAT_MS);
    expect(host.signal?.aborted).toBe(false);
    host.now += 2_000;
    vi.advanceTimersByTime(PULL_HEARTBEAT_MS);
    expect(host.signal?.aborted).toBe(true);
    finish(true);
    open();
    expect(await running).toMatchObject({ ok: false });
    update.mockRestore();
  });

  it.each([
    { name: '途中の更新が戻らないまま失効する', stuck: 'update', isLost: true, ok: false },
    { name: '取得が終わった後の記録の削除が戻らない', stuck: 'remove', isLost: false, ok: true },
  ] as const)('$nameときも、結果を返す', async ({ stuck, isLost, ok }) => {
    const host = new FakeHost();
    let open = (): void => undefined;
    host.gate = new Promise((resolve) => (open = resolve));
    const manager = host.manager();
    const plan = await planOf(manager);
    const spy = vi
      .spyOn(PullRecordStore.prototype, stuck)
      .mockReturnValue(new Promise<never>(() => undefined));
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
    let result: unknown;
    void manager.pull(plan, () => undefined, never).then((value) => (result = value));
    await vi.waitFor(() => expect(host.pulls).toBe(1));
    if (isLost) {
      vi.advanceTimersByTime(PULL_HEARTBEAT_MS);
      host.now += 11_000;
      vi.advanceTimersByTime(PULL_HEARTBEAT_MS);
      expect(host.signal?.aborted).toBe(true);
    }
    open();
    await vi.waitFor(async () => {
      await vi.advanceTimersByTimeAsync(RECORD_FINISH_LIMIT_MS);
      expect(result).toMatchObject({ ok });
    });
    if (isLost) {
      expect(result).toMatchObject({
        message: expect.stringContaining('取得の記録を更新できなくなった') as string,
      });
    }
    spy.mockRestore();
  });

  it('スリープから復帰しても、自分の記録が残っていれば取得を続ける', async () => {
    const host = new FakeHost();
    let open = (): void => undefined;
    host.gate = new Promise((resolve) => (open = resolve));
    const manager = host.manager();
    const plan = await planOf(manager);
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const running = manager.pull(plan, () => undefined, never);
    await vi.waitFor(() => expect(host.pulls).toBe(1));
    host.now += 3_600_000;
    vi.advanceTimersByTime(PULL_HEARTBEAT_MS * 3);
    await new Promise((resolve) => setTimeout(resolve, 50));
    vi.advanceTimersByTime(PULL_HEARTBEAT_MS);
    expect(host.signal?.aborted).toBe(false);
    open();
    expect(await running).toMatchObject({ ok: true });
  });

  it('ほかのウィンドウの操作が終わらなければ、やり直すよう案内する', async () => {
    const host = new FakeHost();
    const manager = host.manager();
    const plan = await planOf(manager);
    await writeFile(join(dir, 'models.lock'), `${process.pid}-${randomUUID()}`);
    vi.useFakeTimers({ toFake: ['Date'] });
    const pulling = manager.pull(plan, () => undefined, never);
    await new Promise((resolve) => setTimeout(resolve, 100));
    vi.setSystemTime(Date.now() + 60_000);
    expect(await pulling).toMatchObject({
      ok: false,
      message: expect.stringContaining('少し待ってからやり直してください') as string,
    });
    expect(host.pulls).toBe(0);
  });

  it('保存先の分からない接続先で取得中なら、別の接続先のモデルを置き換えない', async () => {
    const host = new FakeHost();
    host.endpoints = [GPU, SUB];
    host.installed = [model('qwen3:0.6b')];
    let open = (): void => undefined;
    host.gate = new Promise((resolve) => (open = resolve));
    const manager = host.manager();
    const other = await manager.planPull(SUB, 'other:1b');
    if (!other.ok) {
      throw new Error(other.message);
    }
    const pulling = manager.pull(other.plan, () => undefined, never);
    await vi.waitFor(() => expect(host.pulls).toBe(1));
    expect(await manager.planPull(GPU, 'new:1b')).toMatchObject({ ok: true });
    host.release = V2;
    expect(await manager.planPull(GPU, 'qwen3:0.6b')).toMatchObject({
      ok: false,
      message: expect.stringContaining('other:1b') as string,
    });
    open();
    await pulling;
  });

  it('記録を読めなければ、取得も削除も始めない', async () => {
    const host = new FakeHost();
    host.installed = [model('m:latest')];
    const notDirectory = join(dir, 'file');
    await writeFile(notDirectory, '');
    const manager = host.manager({ dir: notDirectory });
    expect(await manager.planPull(GPU, 'qwen3:0.6b')).toMatchObject({ ok: false });
    expect(await manager.delete(GPU, 'm:latest', V1, yes)).toMatchObject({ ok: false });
    expect(host.deleted).toEqual([]);
  });

  it('取得の後に一覧を読めなければ、成功としない', async () => {
    const host = new FakeHost();
    const manager = host.manager();
    const plan = await planOf(manager);
    let lists = 0;
    const flaky = host.manager({
      runtimeFor: () => ({
        // 1回目は始める前の確認、2回目は取得の後の照合
        listInstalled: () => Promise.resolve((lists += 1) === 1 ? ok([]) : failed),
        listRunning: () => Promise.resolve(ok([])),
        pullModel: () => Promise.resolve(ok(undefined)),
        deleteModel: () => Promise.resolve(ok(undefined)),
      }),
    });
    expect(await flaky.pull(plan, () => undefined, never)).toMatchObject({
      ok: false,
      message: expect.stringContaining('確かめられません') as string,
    });
  });

  it('中断した後にターミナルなどで取得し終えた記録は、一覧を出すときに消す', async () => {
    const host = new FakeHost();
    const manager = host.manager();
    await manager.pull(await planOf(manager), () => undefined, AbortSignal.abort());
    expect(await recordFiles()).toHaveLength(1);
    host.installed = [model('qwen3:0.6b')];
    expect(await manager.inventory(GPU)).toMatchObject({ data: { interrupted: [] } });
    expect(await recordFiles()).toEqual([]);
  });

  it('確かめた版と違う版で導入されたら、成功としない', async () => {
    const host = new FakeHost();
    host.installedAs = V2;
    const manager = host.manager();
    expect(await manager.pull(await planOf(manager), () => undefined, never)).toMatchObject({
      ok: false,
      message: expect.stringContaining('違う版') as string,
    });
  });

  it('導入済みの版は取得せず、使用中のモデルは別の版に置き換えない', async () => {
    const host = new FakeHost();
    host.installed = [model('qwen3:0.6b')];
    expect(await host.manager().planPull(GPU, 'qwen3:0.6b')).toMatchObject({ ok: false });
    host.release = V2;
    expect(await host.manager().planPull(GPU, 'qwen3:0.6b')).toMatchObject({
      ok: true,
      plan: { replaces: { version: V1 } },
    });
    host.sessions = [session({ modelId: 'qwen3:0.6b' })];
    expect(await host.manager().planPull(GPU, 'qwen3:0.6b')).toMatchObject({ ok: false });
  });
});

describe('削除', () => {
  const hostWith = (over: Partial<FakeHost>): FakeHost =>
    Object.assign(new FakeHost(), { installed: [model('m:latest')] }, over);
  const remove = (host: FakeHost, confirm = yes) =>
    host.manager().delete(GPU, 'm:latest', V1, confirm);

  it('確認した未使用のモデルだけを消し、取りやめたら消さない', async () => {
    const host = hostWith({});
    await remove(host, () => Promise.resolve(false));
    expect(host.deleted).toEqual([]);
    expect(await remove(host)).toMatchObject({ ok: true });
    expect(host.deleted).toEqual(['m:latest']);
  });

  const loaded = (id: string, digest: string): RunningModel => ({
    id,
    digest,
    contextLength: undefined,
    vramBytes: undefined,
    expiresAt: undefined,
  });

  it.each<[string, Partial<FakeHost>]>([
    ['待機中の会話が使う', { sessions: [session({ modelId: 'M' })] }],
    ['会話のモデルが分からない', { sessions: [session({})] }],
    [
      '会話の接続先が分からない',
      { sessions: [session({ baseUrl: undefined, isEndpointUnknown: true, modelId: 'm' })] },
    ],
    ['会話の記録を読めない', { isUnreadable: true }],
    ['読み込み済み', { running: ok([loaded('m:latest', V1)]) }],
    ['別の名前で読み込み済み', { running: ok([loaded('alias:latest', V1)]) }],
    ['読み込み済みか確かめられない', { running: failed }],
    ['版が変わった', { installed: [model('m:latest', V2)] }],
    [
      '保存先を共有する別の接続先の会話が使う',
      {
        endpoints: [GPU, SUB],
        storages: { [GPU.baseUrl]: '/models', [SUB.baseUrl]: '/models' },
        sessions: [session({ baseUrl: SUB.baseUrl, modelId: 'm' })],
      },
    ],
  ])('%sときは、確認も出さずに断る', async (_label, over) => {
    const host = hostWith(over);
    const confirm = vi.fn(yes);
    expect(await remove(host, confirm)).toMatchObject({ ok: false });
    expect(confirm).not.toHaveBeenCalled();
    expect(host.deleted).toEqual([]);
  });

  it('別のモデル、別の保存先、クラウドの会話は妨げにならない', async () => {
    const host = hostWith({
      endpoints: [GPU, SUB],
      storages: { [GPU.baseUrl]: '/models', [SUB.baseUrl]: '/other' },
      sessions: [
        session({ modelId: 'other' }),
        session({ baseUrl: SUB.baseUrl, modelId: 'm' }),
        session({ baseUrl: undefined }),
      ],
    });
    expect(await remove(host)).toMatchObject({ ok: true });
  });

  it('確認の間に会話が始まったら消さない', async () => {
    const host = hostWith({});
    const result = await remove(host, () => {
      host.sessions = [session({ modelId: 'm' })];
      return Promise.resolve(true);
    });
    expect(result).toMatchObject({ ok: false });
    expect(host.deleted).toEqual([]);
  });

  it('同じ保存先で別のモデルを取得している間は消さない', async () => {
    const host = hostWith({});
    let open = (): void => undefined;
    host.gate = new Promise((resolve) => (open = resolve));
    const manager = host.manager();
    const pulling = manager.pull(await planOf(manager), () => undefined, never);
    await vi.waitFor(() => expect(host.pulls).toBe(1));
    expect(await remove(host)).toMatchObject({ ok: false });
    open();
    await pulling;
    expect(host.deleted).toEqual([]);
  });

  it.each<[string, string | undefined, boolean]>([
    ['分からない', undefined, false],
    ['違う', '/other', true],
  ])('別の接続先で取得中、その保存先が%sとき', async (_label, storage, isDeleted) => {
    const host = hostWith({ endpoints: [GPU, SUB] });
    host.storages[SUB.baseUrl] = storage;
    let open = (): void => undefined;
    host.gate = new Promise((resolve) => (open = resolve));
    const manager = host.manager();
    const planned = await manager.planPull(SUB, 'qwen3:0.6b');
    if (!planned.ok) {
      throw new Error(planned.message);
    }
    const pulling = manager.pull(planned.plan, () => undefined, never);
    await vi.waitFor(() => expect(host.pulls).toBe(1));
    expect(await remove(host)).toMatchObject({ ok: isDeleted });
    expect(host.deleted).toEqual(isDeleted ? ['m:latest'] : []);
    open();
    await pulling;
  });

  it('推論先が削除に失敗したら、理由を添えて失敗とする', async () => {
    const host = hostWith({});
    const manager = host.manager({
      runtimeFor: () => ({
        listInstalled: () => Promise.resolve(ok(host.installed)),
        listRunning: () => Promise.resolve(host.running),
        pullModel: () => Promise.resolve(ok(undefined)),
        deleteModel: () => Promise.resolve(failed),
      }),
    });
    expect(await manager.delete(GPU, 'm:latest', V1, yes)).toEqual({
      ok: false,
      message: '応答なし',
    });
  });
});
