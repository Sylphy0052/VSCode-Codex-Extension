import type { LocalInferenceEndpoint } from './endpoint';
import { OllamaRuntime } from './ollama';
import type { LocalInferenceRuntime } from './runtime';

/** 起動画面に出す、接続先1件の情報。 */
export interface LocalEndpointModels extends LocalInferenceEndpoint {
  /** 導入済みのモデルの名前。 */
  models: string[];
  /** 一覧を取れなかった理由。 */
  error?: string;
}

/** 停止中の接続先があっても、起動画面を長く待たせない。 */
const LIST_TIMEOUT_MS = 2_000;

/** 接続先ごとに、導入済みのモデルを並行して聞く。1件の失敗で他の接続先を消さない。 */
export function listEndpointModels(
  endpoints: readonly LocalInferenceEndpoint[],
  runtimeFor: (endpoint: LocalInferenceEndpoint) => Pick<LocalInferenceRuntime, 'listInstalled'> = (
    endpoint,
  ) => new OllamaRuntime(endpoint, undefined, LIST_TIMEOUT_MS),
): Promise<LocalEndpointModels[]> {
  return Promise.all(
    endpoints.map(async (endpoint) => {
      const installed = await runtimeFor(endpoint).listInstalled();
      return installed.status === 'ok'
        ? { ...endpoint, models: installed.data.map((model) => model.id) }
        : { ...endpoint, models: [], error: installed.message };
    }),
  );
}
