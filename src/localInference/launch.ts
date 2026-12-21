import type { LocalModelTarget } from './cliLaunch';
import type { LocalInferenceEndpoint } from './endpoint';
import { modelLoads, type LoadingModel } from './modelState';
import { OllamaRuntime } from './ollama';
import { checkLocalModel } from './preflight';
import type { LocalInferenceRuntime } from './runtime';

/** 利用者が選んだ推論先とモデル。 */
export interface LocalInferenceChoice {
  endpointId: string;
  modelId: string;
}

/** 照合を終えた、起動に使う指定。 */
export interface LocalLaunch extends LocalModelTarget {
  contextTokens: number;
  modelDigest: string;
  /** モデルが画像を受け付けると申告しているか（Ollamaの`vision`）。無ければ受け付けないとみなす。 */
  acceptsImages?: boolean;
  /** 推論サーバーが答えた版（Ollamaの`/api/version`）。 */
  serverVersion?: string;
}

export type LocalLaunchResult = { ok: true; launch: LocalLaunch } | { ok: false; message: string };

/**
 * Claude Codeを使うときにOllamaが勧める文脈の下限。下回ると、長い会話の前半が黙って
 * 切り捨てられやすい。始められなくはないため、断らずに知らせる。
 */
export const RECOMMENDED_CONTEXT_TOKENS = 64_000;

const refuse = (message: string): LocalLaunchResult => ({ ok: false, message });

/** 読み込み済みのモデルの文脈の上限。読み込まれていなければ読み込んでから聞く。 */
async function readContextTokens(
  runtime: LocalInferenceRuntime,
  target: LoadingModel,
  signal: AbortSignal | undefined,
): Promise<number | string> {
  const { modelId } = target;
  const find = async (): Promise<number | undefined> => {
    const running = await runtime.listRunning(signal);
    return running.status === 'ok'
      ? running.data.find((model) => model.id === modelId)?.contextLength
      : undefined;
  };
  const current = await find();
  if (current !== undefined && current > 0) {
    return current;
  }
  const loaded = await modelLoads.track(target, () => runtime.loadModel(modelId, signal));
  if (loaded.status !== 'ok') {
    return `モデル「${modelId}」を読み込めません。${loaded.message}`;
  }
  const context = await find();
  return context !== undefined && context > 0
    ? context
    : `モデル「${modelId}」の文脈の上限を確認できません`;
}

/**
 * ローカルの会話を始める・再開する前の照合をまとめて行う。1つでも確かめられなければ断り、
 * クラウドの既定へは切り替えない。`expectedDigest`は再開・分岐・引き継ぎで保存値を渡す。
 */
export async function prepareLocalLaunch(
  choice: LocalInferenceChoice,
  options: {
    endpoints: readonly LocalInferenceEndpoint[];
    expectedDigest?: string | undefined;
    signal?: AbortSignal;
    createRuntime?: (endpoint: LocalInferenceEndpoint) => LocalInferenceRuntime;
  },
): Promise<LocalLaunchResult> {
  const endpoint = options.endpoints.find((candidate) => candidate.id === choice.endpointId);
  if (endpoint === undefined) {
    return refuse(
      `ローカル推論の接続先「${choice.endpointId}」が設定（agent.localInference.endpoints）にありません`,
    );
  }
  const runtime = (options.createRuntime ?? ((target) => new OllamaRuntime(target)))(endpoint);
  const checked = await checkLocalModel(runtime, choice.modelId, {
    expectedDigest: options.expectedDigest,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  if (!checked.ok) {
    return refuse(checked.message);
  }
  const contextTokens = await readContextTokens(
    runtime,
    { baseUrl: endpoint.baseUrl, modelId: choice.modelId, digest: checked.modelDigest },
    options.signal,
  );
  if (typeof contextTokens === 'string') {
    return refuse(contextTokens);
  }
  return {
    ok: true,
    launch: {
      endpoint,
      modelId: choice.modelId,
      contextTokens,
      modelDigest: checked.modelDigest,
      acceptsImages: checked.capabilities.includes('vision'),
      serverVersion: checked.version,
    },
  };
}

/** 会話の先頭へ残す、内容の届く先と残る外部通信の説明。 */
export function describeLocalLaunch(launch: LocalLaunch): string {
  const { endpoint, modelId, contextTokens } = launch;
  const runsOn =
    endpoint.runsOn === undefined
      ? '推論が動く場所は未登録です'
      : `推論が動く場所（利用者の申告）: ${endpoint.runsOn}`;
  const small =
    contextTokens < RECOMMENDED_CONTEXT_TOKENS
      ? `\n文脈の上限が${contextTokens.toLocaleString('en-US')}トークンと小さいため、長い会話では前半が失われます。拡張機能から推論サーバーを起動するなら設定 agent.localInference.contextLength、それ以外はOllamaの環境変数 OLLAMA_CONTEXT_LENGTH で増やせます`
      : '';
  return [
    `ローカルの推論先「${endpoint.label}」（${endpoint.baseUrl}）のモデル ${modelId} で動いています。${runsOn}`,
    `文脈の上限: ${contextTokens.toLocaleString('en-US')}トークン。WebFetchなどのツール、MCP、hook、pluginは外部へ通信することがあります${small}`,
  ].join('\n');
}
