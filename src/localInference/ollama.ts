import type { LocalInferenceEndpoint } from './endpoint';
import type {
  InstalledModel,
  LocalInferenceRuntime,
  ModelDetail,
  RunningModel,
  RuntimeResult,
  RuntimeStatus,
} from './runtime';

/** 一覧・状態の問い合わせは推論を伴わず、すぐ返る。返らなければ使えない接続先とみなす。 */
const REQUEST_TIMEOUT_MS = 5_000;
/** 大きいモデルをディスクから読み込む時間を見込む。 */
const LOAD_TIMEOUT_MS = 300_000;

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as JsonRecord)
    : undefined;
}

function asText(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function asCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** `models`配列を読む。名前の無い要素は、指定に使えないため捨てる。 */
function readModels<T>(body: unknown, read: (id: string, item: JsonRecord) => T): T[] | undefined {
  const models = asRecord(body)?.['models'];
  if (!Array.isArray(models)) {
    return undefined;
  }
  return models.flatMap((value) => {
    const item = asRecord(value);
    const id = asText(item?.['name']);
    return item === undefined || id === undefined ? [] : [read(id, item)];
  });
}

const readInstalled = (id: string, item: JsonRecord): InstalledModel => ({
  id,
  digest: asText(item['digest']),
  sizeBytes: asCount(item['size']),
});

const readRunning = (id: string, item: JsonRecord): RunningModel => ({
  id,
  digest: asText(item['digest']),
  contextLength: asCount(item['context_length']),
  vramBytes: asCount(item['size_vram']),
  expiresAt: asText(item['expires_at']),
});

function readDetail(body: unknown): ModelDetail | undefined {
  const record = asRecord(body);
  if (record === undefined) {
    return undefined;
  }
  const capabilities = record['capabilities'];
  return {
    capabilities: Array.isArray(capabilities)
      ? capabilities.filter((value): value is string => typeof value === 'string')
      : undefined,
    // 送り先が空でも、外部のモデル名があれば外部で動くモデルとみなす
    remoteHost: asText(record['remote_host']) ?? asText(record['remote_model']),
  };
}

const unsupported = (operation: string): Promise<RuntimeResult<void>> =>
  Promise.resolve({ status: 'unsupported', message: `${operation}には対応していません` });

/** OllamaのHTTP APIへ問い合わせる（実測: Ollama 0.40.24）。 */
export class OllamaRuntime implements LocalInferenceRuntime {
  constructor(
    private readonly endpoint: Pick<LocalInferenceEndpoint, 'baseUrl'>,
    private readonly fetchImpl: FetchLike = fetch,
    private readonly timeoutMs: number = REQUEST_TIMEOUT_MS,
  ) {}

  async status(signal?: AbortSignal): Promise<RuntimeResult<RuntimeStatus>> {
    const version = await this.request(
      '/api/version',
      (body) => asText(asRecord(body)?.['version']),
      {
        signal,
      },
    );
    if (version.status !== 'ok') {
      return version;
    }
    // `/api/status`が無い古い版では、クラウド機能の有無を確認できない
    const cloud = await this.request(
      '/api/status',
      (body) => {
        const disabled = asRecord(asRecord(body)?.['cloud'])?.['disabled'];
        return typeof disabled === 'boolean' ? disabled : undefined;
      },
      { signal },
    );
    return {
      status: 'ok',
      data: {
        version: version.data,
        isCloudDisabled: cloud.status === 'ok' ? cloud.data : undefined,
      },
    };
  }

  listInstalled(signal?: AbortSignal): Promise<RuntimeResult<InstalledModel[]>> {
    return this.request('/api/tags', (body) => readModels(body, readInstalled), { signal });
  }

  listRunning(signal?: AbortSignal): Promise<RuntimeResult<RunningModel[]>> {
    return this.request('/api/ps', (body) => readModels(body, readRunning), { signal });
  }

  describeModel(modelId: string, signal?: AbortSignal): Promise<RuntimeResult<ModelDetail>> {
    return this.request('/api/show', readDetail, { signal, body: { model: modelId } });
  }

  async loadModel(modelId: string, signal?: AbortSignal): Promise<RuntimeResult<void>> {
    // 指示文を付けない`/api/generate`は、推論をせずに読み込みだけを行う
    const loaded = await this.request(
      '/api/generate',
      (body) => (asRecord(body)?.['done'] === true ? true : undefined),
      { signal, body: { model: modelId, stream: false }, timeoutMs: LOAD_TIMEOUT_MS },
    );
    return loaded.status === 'ok' ? { status: 'ok', data: undefined } : loaded;
  }

  pullModel(): Promise<RuntimeResult<void>> {
    return unsupported('モデルの取得');
  }

  deleteModel(): Promise<RuntimeResult<void>> {
    return unsupported('モデルの削除');
  }

  startServer(): Promise<RuntimeResult<void>> {
    return unsupported('推論サーバーの起動');
  }

  stopServer(): Promise<RuntimeResult<void>> {
    return unsupported('推論サーバーの停止');
  }

  private async request<T>(
    path: string,
    read: (body: unknown) => T | undefined,
    options: { signal?: AbortSignal | undefined; body?: unknown; timeoutMs?: number },
  ): Promise<RuntimeResult<T>> {
    const timeout = AbortSignal.timeout(options.timeoutMs ?? this.timeoutMs);
    const signal =
      options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout]);
    try {
      const response = await this.fetchImpl(`${this.endpoint.baseUrl}${path}`, {
        // ループバックの外へ転送する応答には従わない
        redirect: 'error',
        signal,
        ...(options.body === undefined
          ? {}
          : {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(options.body),
            }),
      });
      if (!response.ok) {
        return { status: 'failed', message: `${path}がHTTP ${response.status}を返しました` };
      }
      const data = read(await response.json());
      return data === undefined
        ? { status: 'failed', message: `${path}の応答を読めませんでした` }
        : { status: 'ok', data };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return { status: 'failed', message: `${path}へ接続できませんでした（${reason}）` };
    }
  }
}
