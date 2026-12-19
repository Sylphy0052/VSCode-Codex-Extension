import { describe, expect, it } from 'vitest';
import { listEndpointModels } from '../../src/localInference/endpointModels';
import { localModelRefOf } from '../../src/localInference/localSessions';
import { prepareLocalLaunch } from '../../src/localInference/launch';
import { modelLoads, ModelLoadTracker } from '../../src/localInference/modelState';
import type {
  InstalledModel,
  LocalInferenceRuntime,
  RunningModel,
  RuntimeResult,
} from '../../src/localInference/runtime';

const ENDPOINT = { id: 'gpu', label: 'GPUサーバー', baseUrl: 'http://127.0.0.1:11434' };

const installed = (id: string, digest: string | undefined): InstalledModel => ({
  id,
  digest,
  sizeBytes: undefined,
});
const running = (id: string, digest: string | undefined): RunningModel => ({
  id,
  digest,
  contextLength: 64_000,
  vramBytes: 0,
  expiresAt: undefined,
});
const ok = <T>(data: T): RuntimeResult<T> => ({ status: 'ok', data });
const failed = { status: 'failed', message: '応答がありません' } as const;

/** 1つの接続先へ聞き、モデル名→状態の表と、接続先の情報を返す。 */
async function statesOf(
  tags: RuntimeResult<InstalledModel[]>,
  ps: RuntimeResult<RunningModel[]>,
  loads = new ModelLoadTracker(),
) {
  const [endpoint] = await listEndpointModels(
    [ENDPOINT],
    () => ({
      listInstalled: () => Promise.resolve(tags),
      listRunning: () => Promise.resolve(ps),
    }),
    loads,
  );
  return {
    endpoint,
    states: Object.fromEntries((endpoint?.models ?? []).map((m) => [m.id, m.status])),
  };
}

describe('導入済みと読み込み済みの区別（Issue #2436）', () => {
  const tags = ok([installed('a:1', 'da'), installed('b:1', 'db')]);

  it('2件のうち1件だけを読み込むと、その1件だけが読み込み済みになる', async () => {
    expect((await statesOf(tags, ok([]))).states).toEqual({
      'a:1': 'installed',
      'b:1': 'installed',
    });
    expect((await statesOf(tags, ok([running('a:1', 'da')]))).states).toEqual({
      'a:1': 'resident',
      'b:1': 'installed',
    });
  });

  it.each([
    ['同じ名前の別の版', 'other', 'otherVersion'],
    ['接頭辞だけが違う同じ版', 'sha256:da', 'resident'],
    ['版が分からない', undefined, 'unknown'],
  ] as const)('%sが稼働中のとき', async (_label, digest, expected) => {
    expect((await statesOf(tags, ok([running('a:1', digest)]))).states).toEqual({
      'a:1': expected,
      'b:1': 'installed',
    });
  });

  it('差し替えの途中で新旧の版が両方稼働していれば、導入済みの版を読み込み済みとする', async () => {
    const both = ok([running('a:1', 'old'), running('a:1', 'da')]);
    expect((await statesOf(tags, both)).states['a:1']).toBe('resident');
  });

  it('同じ中身に付けた別名は、読み込んだ名前だけを読み込み済みにする', async () => {
    const aliases = ok([installed('a:1', 'da'), installed('alias:1', 'da')]);
    expect((await statesOf(aliases, ok([running('a:1', 'da')]))).states).toEqual({
      'a:1': 'resident',
      'alias:1': 'installed',
    });
  });

  it('稼働中の一覧を取れないときは、未読み込みと言わずに不明とし、理由を残す', async () => {
    const { endpoint, states } = await statesOf(tags, failed);
    expect(states).toEqual({ 'a:1': 'unknown', 'b:1': 'unknown' });
    expect(endpoint).toMatchObject({ runningError: '応答がありません' });
    expect(endpoint).not.toHaveProperty('error');
  });

  it('導入済みの一覧を取れないときは、稼働中の一覧からモデルを作らない', async () => {
    const { endpoint } = await statesOf(failed, ok([running('a:1', 'da')]));
    expect(endpoint).toMatchObject({ models: [], error: '応答がありません' });
  });

  it('頼んだ読み込みは、終わるまで該当する接続先・名前・版だけを読み込み中にする', async () => {
    const loads = new ModelLoadTracker();
    let finish = (): void => undefined;
    const target = { baseUrl: ENDPOINT.baseUrl, modelId: 'a:1', digest: 'da' };
    const loading = loads.track(target, () => new Promise<void>((resolve) => (finish = resolve)));

    // 読み込みの途中は、稼働中の一覧が時間切れになることがある
    expect((await statesOf(tags, failed, loads)).states).toEqual({
      'a:1': 'loading',
      'b:1': 'unknown',
    });
    expect(loads.isLoading(ENDPOINT.baseUrl, { id: 'a:1', digest: 'other' })).toBe(false);
    expect(loads.isLoading('http://127.0.0.1:9', { id: 'a:1', digest: 'da' })).toBe(false);

    finish();
    await loading;
    expect((await statesOf(tags, ok([running('a:1', 'da')]), loads)).states['a:1']).toBe(
      'resident',
    );
  });

  it('読み込みの失敗と例外のどちらでも、読み込み中を残さない', async () => {
    const loads = new ModelLoadTracker();
    const target = { baseUrl: ENDPOINT.baseUrl, modelId: 'a:1', digest: 'da' };
    await loads.track(target, () => Promise.resolve(failed));
    await expect(loads.track(target, () => Promise.reject(new Error('切断')))).rejects.toThrow();
    expect(loads.isLoading(ENDPOINT.baseUrl, { id: 'a:1', digest: 'da' })).toBe(false);
  });

  it('同じモデルの読み込みが重なったら、最後の1件が終わるまで読み込み中にする', async () => {
    const loads = new ModelLoadTracker();
    const target = { baseUrl: ENDPOINT.baseUrl, modelId: 'a:1', digest: 'da' };
    let finish = (): void => undefined;
    const slow = loads.track(target, () => new Promise<void>((resolve) => (finish = resolve)));
    await loads.track(target, () => Promise.resolve());
    expect(loads.isLoading(ENDPOINT.baseUrl, { id: 'a:1', digest: 'da' })).toBe(true);
    finish();
    await slow;
    expect(loads.isLoading(ENDPOINT.baseUrl, { id: 'a:1', digest: 'da' })).toBe(false);
  });
});

describe('会話の開始と状態のつながり（Issue #2436）', () => {
  it('会話を始めるための読み込みの間だけ、読み込み中になる', async () => {
    const model = { id: 'a:1', digest: 'da' };
    const isLoading = () => modelLoads.isLoading(ENDPOINT.baseUrl, model);
    const seen: boolean[] = [];
    let loaded = false;
    const runtime = {
      status: () => Promise.resolve(ok({ version: '0.40.24', isCloudDisabled: true })),
      listInstalled: () => Promise.resolve(ok([installed('a:1', 'da')])),
      describeModel: () => Promise.resolve(ok({ capabilities: ['tools'], remoteHost: undefined })),
      listRunning: () => {
        seen.push(isLoading());
        return Promise.resolve(ok(loaded ? [running('a:1', 'da')] : []));
      },
      loadModel: () => {
        seen.push(isLoading());
        loaded = true;
        return Promise.resolve(ok(undefined));
      },
    } as unknown as LocalInferenceRuntime;

    const result = await prepareLocalLaunch(
      { endpointId: 'gpu', modelId: 'a:1' },
      { endpoints: [ENDPOINT], createRuntime: () => runtime },
    );

    expect(result.ok).toBe(true);
    expect(seen).toEqual([false, true, false]);
  });

  it.each<[string, (signal: AbortSignal | undefined) => Promise<RuntimeResult<void>>]>([
    ['読み込めなかった', () => Promise.resolve(failed)],
    [
      '取り消された',
      (signal) =>
        new Promise((resolve) => {
          signal?.addEventListener('abort', () => resolve(failed));
        }),
    ],
  ])('会話を始めるための読み込みが%sとき、読み込み中を残さない', async (_label, loadModel) => {
    const model = { id: 'a:1', digest: 'da' };
    const controller = new AbortController();
    let wasLoading = false;
    const runtime = {
      status: () => Promise.resolve(ok({ version: '0.40.24', isCloudDisabled: true })),
      listInstalled: () => Promise.resolve(ok([installed('a:1', 'da')])),
      describeModel: () => Promise.resolve(ok({ capabilities: ['tools'], remoteHost: undefined })),
      listRunning: () => Promise.resolve(ok([])),
      loadModel: (_id: string, signal?: AbortSignal) => {
        wasLoading = modelLoads.isLoading(ENDPOINT.baseUrl, model);
        const loading = loadModel(signal);
        controller.abort();
        return loading;
      },
    } as unknown as LocalInferenceRuntime;

    const result = await prepareLocalLaunch(
      { endpointId: 'gpu', modelId: 'a:1' },
      { endpoints: [ENDPOINT], signal: controller.signal, createRuntime: () => runtime },
    );

    expect(result.ok).toBe(false);
    expect(wasLoading).toBe(true);
    expect(modelLoads.isLoading(ENDPOINT.baseUrl, model)).toBe(false);
  });

  it('照合の前は保存した指定を、照合の後は接続先のURLも渡す', () => {
    const selection = { endpointId: 'gpu', modelId: 'a:1', modelDigest: 'da' };
    const launch = { endpoint: ENDPOINT, modelId: 'a:1', modelDigest: 'da', contextTokens: 1 };
    expect(localModelRefOf(undefined, undefined)).toBeUndefined();
    expect(localModelRefOf(undefined, selection)).toEqual(selection);
    expect(localModelRefOf(launch, selection)).toEqual({ ...selection, baseUrl: ENDPOINT.baseUrl });
  });
});
