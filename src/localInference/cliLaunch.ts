import type { LocalInferenceEndpoint } from './endpoint';

/** Ollamaは値を見ないが、空だとCLIが認証を求めるため固定の文字列を渡す。 */
const PLACEHOLDER_TOKEN = 'ollama';

export interface LocalModelTarget {
  endpoint: LocalInferenceEndpoint;
  modelId: string;
}

/**
 * Claude Codeを推論先へ向ける環境変数（実測: claude 2.1.351）。
 *
 * 呼び出し側は、認証の環境変数を除いた環境へこれを足したうえで、`claudeLocalSettings`も
 * 併せて渡す。利用者の`settings.json`の`env`は起動時の環境変数より優先されるため、
 * 環境変数だけでは別の接続先へ送られうる。
 */
export function claudeLocalEnv(target: LocalModelTarget): Record<string, string> {
  return {
    ANTHROPIC_BASE_URL: target.endpoint.baseUrl,
    ANTHROPIC_AUTH_TOKEN: PLACEHOLDER_TOKEN,
    ANTHROPIC_API_KEY: '',
    ANTHROPIC_MODEL: target.modelId,
    // 会話の裏で使う小さいモデルやsubagentも、同じモデルへそろえる
    ANTHROPIC_SMALL_FAST_MODEL: target.modelId,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: target.modelId,
    ANTHROPIC_DEFAULT_SONNET_MODEL: target.modelId,
    ANTHROPIC_DEFAULT_OPUS_MODEL: target.modelId,
    ANTHROPIC_DEFAULT_FABLE_MODEL: target.modelId,
    CLAUDE_CODE_SUBAGENT_MODEL: target.modelId,
    // 接続先を変えても残る`api.anthropic.com`への通信を止める
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  };
}

/** `--settings`へ渡す値。利用者・プロジェクトの`settings.json`の`env`より優先される。 */
export function claudeLocalSettings(target: LocalModelTarget): { env: Record<string, string> } {
  return { env: claudeLocalEnv(target) };
}

/** Codexの`model_providers`に足すキー。利用者が`config.toml`に書いた提供元と混ざらない名前にする。 */
export function codexProviderKey(endpoint: Pick<LocalInferenceEndpoint, 'id'>): string {
  return `agent_local_${endpoint.id}`;
}

export interface CodexLocalThreadParams {
  model: string;
  modelProvider: string;
  config: Record<string, unknown>;
}

/**
 * `thread/start`・`thread/resume`・`thread/fork`のすべてへ渡す指定（実測: codex-cli 0.177.3）。
 *
 * `thread/fork`は提供元を渡さないと、元のスレッドの提供元を引き継がずに`openai`の既定モデルへ
 * 切り替わる。`thread/resume`は提供元だけを渡すとモデル名が既定へ戻る。3つとも省かない。
 */
export function codexLocalThreadParams(
  target: LocalModelTarget,
  threadConfig: Readonly<Record<string, unknown>> = {},
): CodexLocalThreadParams {
  const key = codexProviderKey(target.endpoint);
  const existing = threadConfig['model_providers'];
  return {
    model: target.modelId,
    modelProvider: key,
    config: {
      ...threadConfig,
      model_providers: {
        ...(typeof existing === 'object' && existing !== null ? existing : {}),
        [key]: {
          name: target.endpoint.label,
          base_url: `${target.endpoint.baseUrl}/v1`,
          wire_api: 'responses',
          requires_openai_auth: false,
        },
      },
    },
  };
}

/** 応答が指定どおりの提供元とモデルか。違えば、1件も送らずにスレッドを捨てる。 */
export function isCodexLocalThread(response: unknown, target: LocalModelTarget): boolean {
  if (typeof response !== 'object' || response === null) {
    return false;
  }
  const { model, modelProvider } = response as Record<string, unknown>;
  return model === target.modelId && modelProvider === codexProviderKey(target.endpoint);
}
