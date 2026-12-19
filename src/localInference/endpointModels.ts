import type { LocalInferenceEndpoint } from './endpoint';
import {
  modelLoads,
  resolveModelStates,
  type LocalModelState,
  type ModelLoadTracker,
} from './modelState';
import { OllamaRuntime } from './ollama';
import type { LocalInferenceRuntime } from './runtime';

/** 画面に出す、接続先1件の情報。 */
export interface LocalEndpointModels extends LocalInferenceEndpoint {
  /** 導入済みのモデルと、読み込みの状態（Issue #2436）。 */
  models: LocalModelState[];
  /** 導入済みの一覧を取れなかった理由。 */
  error?: string;
  /** 稼働中の一覧だけを取れなかった理由。 */
  runningError?: string;
  /** 2つの一覧を受け取った時刻（ミリ秒）。 */
  observedAt: number;
}

/** 停止中の接続先があっても、起動画面を長く待たせない。 */
const LIST_TIMEOUT_MS = 2_000;

type ListingRuntime = Pick<LocalInferenceRuntime, 'listInstalled' | 'listRunning'>;

/**
 * 接続先ごとに、導入済みと稼働中のモデルを並行して聞く。1件の失敗で他の接続先を消さない。
 *
 * 2つの一覧は毎回取り直し、前回の値と組み合わせない。推論先の再起動の前後が混ざるのを防ぐ。
 */
export function listEndpointModels(
  endpoints: readonly LocalInferenceEndpoint[],
  runtimeFor: (endpoint: LocalInferenceEndpoint) => ListingRuntime = (endpoint) =>
    new OllamaRuntime(endpoint, undefined, LIST_TIMEOUT_MS),
  loads: Pick<ModelLoadTracker, 'isLoading'> = modelLoads,
): Promise<LocalEndpointModels[]> {
  return Promise.all(
    endpoints.map(async (endpoint) => {
      const runtime = runtimeFor(endpoint);
      const [installed, running] = await Promise.all([
        runtime.listInstalled(),
        runtime.listRunning(),
      ]);
      const observedAt = Date.now();
      if (installed.status !== 'ok') {
        return {
          ...endpoint,
          models: [],
          error: installed.message,
          observedAt,
        };
      }
      // 読み込みの記録は応答の後に見る。問い合わせの間に終わった読み込みを、読み込み中としない
      const models = resolveModelStates(installed.data, running, (model) =>
        loads.isLoading(endpoint.baseUrl, model),
      );
      return {
        ...endpoint,
        models,
        ...(running.status === 'ok' ? {} : { runningError: running.message }),
        observedAt,
      };
    }),
  );
}
