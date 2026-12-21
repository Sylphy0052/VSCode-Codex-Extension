import type { LocalInferenceEndpoint } from './endpoint';
import { reasonOf } from './errorText';
import type {
  InstalledModel,
  LocalInferenceRuntime,
  ModelDetail,
  PullProgress,
  RunningModel,
  RuntimeResult,
  RuntimeStatus,
} from './runtime';

/** 一覧・状態の問い合わせは推論を伴わず、すぐ返る。返らなければ使えない接続先とみなす。 */
const REQUEST_TIMEOUT_MS = 5_000;
/** 大きいモデルをディスクから読み込む時間を見込む。 */
const LOAD_TIMEOUT_MS = 300_000;
/** 大きいファイルの削除にかかる時間を見込む。 */
const DELETE_TIMEOUT_MS = 60_000;
/**
 * 取得の知らせが途絶えてから、つながっていないとみなすまでの時間。
 * 大きいファイルの検証の間は知らせが来ないため、長めに取る。
 */
const PULL_IDLE_TIMEOUT_MS = 600_000;
/** 取得の知らせの1行は数百バイト。改行の来ない応答をため込まない。 */
const MAX_LINE_CHARS = 1024 * 1024;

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

/** 応答の本文を1行ずつ読む。最後の改行が無い行も渡す。 */
export async function* readLines(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let rest = '';
  for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
    const lines = (rest + decoder.decode(chunk, { stream: true })).split('\n');
    rest = lines.pop() ?? '';
    if (rest.length > MAX_LINE_CHARS) {
      throw new Error('応答の行が長すぎます');
    }
    yield* lines;
  }
  yield rest + decoder.decode();
}

/** JSONとして読めない行は`undefined`。切断で途中までしか届かなかった行など。 */
function parseLine(line: string): JsonRecord | undefined {
  try {
    return asRecord(JSON.parse(line));
  } catch {
    return undefined;
  }
}

/** 失敗の応答に付く説明。 */
async function readErrorText(response: Response): Promise<string | undefined> {
  try {
    return asText(asRecord(await response.json())?.['error']);
  } catch {
    return undefined;
  }
}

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

  async pullModel(
    modelId: string,
    onProgress: (progress: PullProgress) => void,
    signal?: AbortSignal,
  ): Promise<RuntimeResult<void>> {
    // 大きいモデルでは数時間かかるため、全体の時間ではなく、知らせが途絶えた時間に上限を付ける
    const idle = new AbortController();
    const idleTimer = setTimeout(
      () => idle.abort(new Error('推論先からの知らせが途絶えました')),
      PULL_IDLE_TIMEOUT_MS,
    );
    try {
      const response = await this.fetchImpl(`${this.endpoint.baseUrl}/api/pull`, {
        redirect: 'error',
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: modelId, stream: true }),
        signal: signal === undefined ? idle.signal : AbortSignal.any([signal, idle.signal]),
      });
      if (!response.ok || response.body === null) {
        const reason = (await readErrorText(response)) ?? `HTTP ${response.status}`;
        return { status: 'failed', message: `モデルを取得できませんでした（${reason}）` };
      }
      let isDone = false;
      for await (const line of readLines(response.body)) {
        idleTimer.refresh();
        const item = parseLine(line);
        // 始まった後の失敗は、HTTPの状態ではなく本文の行で届く
        const error = asText(item?.['error']);
        if (error !== undefined) {
          return { status: 'failed', message: `モデルを取得できませんでした（${error}）` };
        }
        const digest = asText(item?.['digest']);
        if (digest !== undefined) {
          onProgress({ digest, completedBytes: asCount(item?.['completed']) ?? 0 });
        }
        isDone ||= item?.['status'] === 'success';
      }
      return isDone
        ? { status: 'ok', data: undefined }
        : { status: 'failed', message: 'モデルの取得が、完了の知らせの前に終わりました' };
    } catch (error) {
      return { status: 'failed', message: `モデルの取得が途切れました（${reasonOf(error)}）` };
    } finally {
      clearTimeout(idleTimer);
    }
  }

  async deleteModel(modelId: string, signal?: AbortSignal): Promise<RuntimeResult<void>> {
    const timeout = AbortSignal.timeout(DELETE_TIMEOUT_MS);
    try {
      const response = await this.fetchImpl(`${this.endpoint.baseUrl}/api/delete`, {
        redirect: 'error',
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: modelId }),
        signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout]),
      });
      if (response.ok) {
        return { status: 'ok', data: undefined };
      }
      const reason = (await readErrorText(response)) ?? `HTTP ${response.status}`;
      return { status: 'failed', message: `モデルを削除できませんでした（${reason}）` };
    } catch (error) {
      // 応答を受け取れなかっただけで、消えていることもある
      return {
        status: 'failed',
        message: `モデルの削除の結果を受け取れませんでした（${reasonOf(error)}）。一覧で確かめてください`,
      };
    }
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
      return { status: 'failed', message: `${path}へ接続できませんでした（${reasonOf(error)}）` };
    }
  }
}
