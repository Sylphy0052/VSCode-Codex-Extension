import { describe, expect, it } from 'vitest';
import { listEndpointModels } from '../../src/localInference/endpointModels';
import { modelMemory, type ModelMemoryKey } from '../../src/localInference/modelMemory';
import { ModelLoadTracker } from '../../src/localInference/modelState';
import type { InstalledModel, RunningModel, RuntimeResult } from '../../src/localInference/runtime';

const NOW = Date.parse('2026-12-19T10:00:00Z');
const GIB = 1024 ** 3;

const KEY: ModelMemoryKey = {
  endpointRef: 'http://127.0.0.1:11434',
  modelId: 'gpt-oss:20b',
  deviceId: undefined,
  generation: 'sha256:aaa',
};

const running = (over: Partial<RunningModel> = {}): RunningModel => ({
  id: 'gpt-oss:20b',
  digest: 'aaa',
  contextLength: 8192,
  vramBytes: 14 * GIB,
  expiresAt: '2026-12-19T10:05:00Z',
  ...over,
});

describe('モデルのVRAM使用量と解放予定（Issue #2437）', () => {
  it('予定時刻が先なら、使用量と時刻を返し、予定ありとする', () => {
    expect(modelMemory([running()], KEY, NOW)).toEqual({
      ...KEY,
      bytes: 14 * GIB,
      expiresAt: '2026-12-19T10:05:00.000Z',
      residency: 'scheduled',
    });
  });

  it('タイムゾーン付き・小数秒の長い時刻も、未来なら予定として読む', () => {
    const memory = modelMemory(
      [running({ expiresAt: '2026-12-19T19:05:00.123456789+09:00' })],
      KEY,
      NOW,
    );
    expect(memory).toMatchObject({
      residency: 'scheduled',
      expiresAt: '2026-12-19T10:05:00.123Z',
    });
  });

  it('保持期間が無期限のとき（約292年先）は、予定の時刻を出さず常駐とする', () => {
    const memory = modelMemory([running({ expiresAt: '2318-12-19T10:00:00Z' })], KEY, NOW);
    expect(memory).toMatchObject({ residency: 'indefinite', expiresAt: undefined });
  });

  it('1年先の予定は、常駐でなく予定として出す', () => {
    const memory = modelMemory([running({ expiresAt: '2027-12-19T10:00:00Z' })], KEY, NOW);
    expect(memory?.residency).toBe('scheduled');
  });

  it.each([
    ['無い', undefined],
    ['零時刻', '0001-01-01T00:00:00Z'],
    ['過去', '2026-12-19T09:59:59Z'],
    ['ちょうど今', '2026-12-19T10:00:00Z'],
    ['読めない値', 'never'],
  ])('予定が%sときは、常駐と断定せず不明とする', (_name, expiresAt) => {
    const memory = modelMemory([running({ expiresAt })], KEY, NOW);
    expect(memory).toMatchObject({ residency: 'unknown', expiresAt: undefined, bytes: 14 * GIB });
  });

  it('使用量の報告が無いとき0とせず不明とし、0の報告は0のまま返す', () => {
    expect(modelMemory([running({ vramBytes: undefined })], KEY, NOW)?.bytes).toBeUndefined();
    expect(modelMemory([running({ vramBytes: 0 })], KEY, NOW)?.bytes).toBe(0);
  });

  it('稼働中の一覧に無い（解放済み）モデルには、以前の値を返さない', () => {
    expect(modelMemory([running()], KEY, NOW)).toBeDefined();
    expect(modelMemory([], KEY, NOW)).toBeUndefined();
    expect(modelMemory([running({ id: 'qwen3' })], KEY, NOW)).toBeUndefined();
  });

  it('同じ名前でも中身（digest）が違う読み込みの値は、この版の値としない', () => {
    expect(modelMemory([running({ digest: 'bbb' })], KEY, NOW)).toBeUndefined();
  });

  it('digestの`sha256:`の有無が違っても、同じ中身なら同じ版として扱う', () => {
    expect(
      modelMemory([running({ digest: 'sha256:aaa' })], { ...KEY, generation: 'aaa' }, NOW),
    ).toBeDefined();
    expect(modelMemory([running({ digest: 'aaa' })], KEY, NOW)).toBeDefined();
  });

  it('版を比べられないとき（読み込み側・指定側のどちらかのdigestが無い）は値を返さない', () => {
    expect(modelMemory([running({ digest: undefined })], KEY, NOW)).toBeUndefined();
    expect(modelMemory([running()], { ...KEY, generation: undefined }, NOW)).toBeUndefined();
  });

  it('デバイスを指定されても、デバイス別の量を返さない実行環境の合計値を、そのデバイスの値としない', () => {
    expect(modelMemory([running()], { ...KEY, deviceId: 'GPU-0' }, NOW)).toBeUndefined();
  });

  it('同じモデルが2つの実行単位で読み込まれているとき、使用量は合計し、予定は遅い方にする', () => {
    const memory = modelMemory(
      [
        running({ vramBytes: 10 * GIB, expiresAt: '2026-12-19T10:05:00Z' }),
        running({ vramBytes: 4 * GIB, expiresAt: '2026-12-19T10:30:00Z' }),
      ],
      KEY,
      NOW,
    );
    expect(memory).toMatchObject({
      bytes: 14 * GIB,
      expiresAt: '2026-12-19T10:30:00.000Z',
      residency: 'scheduled',
    });
  });

  it('2つの実行単位の一方でも使用量が不明なら、合計を断定しない', () => {
    const memory = modelMemory([running(), running({ vramBytes: undefined })], KEY, NOW);
    expect(memory?.bytes).toBeUndefined();
  });

  it('合計が桁あふれするときは、使用量を不明とする', () => {
    const huge = running({ vramBytes: Number.MAX_VALUE });
    expect(modelMemory([huge, huge], KEY, NOW)?.bytes).toBeUndefined();
  });

  it('2つの実行単位の一方でも予定が読めないなら、解放の時刻を断定しない', () => {
    const memory = modelMemory([running(), running({ expiresAt: undefined })], KEY, NOW);
    expect(memory).toMatchObject({ residency: 'unknown', expiresAt: undefined });
  });

  it('2つの実行単位の一方が無期限なら常駐とする', () => {
    const memory = modelMemory(
      [running(), running({ expiresAt: '2318-01-01T00:00:00Z' })],
      KEY,
      NOW,
    );
    expect(memory?.residency).toBe('indefinite');
  });

  it('返す値に、どの接続先・モデル・版・デバイスの値かを含める', () => {
    expect(modelMemory([running()], KEY, NOW)).toMatchObject(KEY);
  });
});

describe('接続先の一覧への使用量の載せ方（Issue #2437）', () => {
  const ENDPOINT = { id: 'gpu', label: 'GPUサーバー', baseUrl: 'http://127.0.0.1:11434' };
  const installed = (id: string, digest: string): InstalledModel => ({
    id,
    digest,
    sizeBytes: undefined,
  });
  const ok = <T>(data: T): RuntimeResult<T> => ({ status: 'ok', data });

  async function modelsOf(
    ps: RuntimeResult<RunningModel[]>,
    loads = new ModelLoadTracker(),
  ): Promise<Record<string, unknown>> {
    const [endpoint] = await listEndpointModels(
      [ENDPOINT],
      () => ({
        listInstalled: () =>
          Promise.resolve(ok([installed('gpt-oss:20b', 'aaa'), installed('qwen3', 'ccc')])),
        listRunning: () => Promise.resolve(ps),
      }),
      loads,
    );
    return Object.fromEntries((endpoint?.models ?? []).map((m) => [m.id, m.memory]));
  }

  it('読み込み済みのモデルにだけ、接続先のURLと版を添えた使用量を載せる', async () => {
    const memory = await modelsOf(ok([running({ expiresAt: '2318-01-01T00:00:00Z' })]));
    expect(memory['gpt-oss:20b']).toMatchObject({
      endpointRef: ENDPOINT.baseUrl,
      modelId: 'gpt-oss:20b',
      generation: 'aaa',
      bytes: 14 * GIB,
      residency: 'indefinite',
    });
    expect(memory['qwen3']).toBeUndefined();
  });

  it('解放された後の一覧には、以前の使用量を残さない', async () => {
    expect((await modelsOf(ok([running()])))['gpt-oss:20b']).toBeDefined();
    expect((await modelsOf(ok([])))['gpt-oss:20b']).toBeUndefined();
  });

  it('別の版が読み込み済みのときと、稼働中の一覧を取れないときは、使用量を載せない', async () => {
    expect((await modelsOf(ok([running({ digest: 'bbb' })])))['gpt-oss:20b']).toBeUndefined();
    const failed: RuntimeResult<RunningModel[]> = { status: 'failed', message: '応答がありません' };
    expect((await modelsOf(failed))['gpt-oss:20b']).toBeUndefined();
  });
});
