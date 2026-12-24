import type { LocalInferenceEndpoint } from './endpoint';

/** Ollamaは値を見ないが、空だとCLIが認証を求めるため固定の文字列を渡す。 */
const PLACEHOLDER_TOKEN = 'ollama';

/** 推論先へはプロキシを通さない。プロキシへ流すと、会話の本文がその管理者に見える。 */
const LOOPBACK_NO_PROXY = ['127.0.0.1', 'localhost', '::1'];

/**
 * 別の提供元（Bedrockなど）へ切り替える指定。有効だと`ANTHROPIC_BASE_URL`は無視される。
 * 利用者の`settings.json`にあっても打ち消せるよう、空の値で上書きする。
 */
const PROVIDER_SWITCHES = [
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
  'CLAUDE_CODE_USE_ANTHROPIC_AWS',
  'CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD',
  'CLAUDE_CODE_USE_GATEWAY',
  'CLAUDE_CODE_USE_MANTLE',
];

/**
 * モデルを選ぶ環境変数。どの場面で選ばれても同じモデルへ届くよう、すべてそろえる。
 * `ANTHROPIC_SMALL_FAST_MODEL`は`ANTHROPIC_DEFAULT_HAIKU_MODEL`の古い名前で、古い版のCLIのために残す。
 */
const MODEL_VARIABLES = [
  'ANTHROPIC_MODEL',
  'ANTHROPIC_SMALL_FAST_MODEL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'ANTHROPIC_DEFAULT_FABLE_MODEL',
  'CLAUDE_CODE_SUBAGENT_MODEL',
];

export interface LocalModelTarget {
  endpoint: LocalInferenceEndpoint;
  modelId: string;
  /** 推論先が実際に読み込む文脈の上限（トークン）。分からなければ`undefined`。 */
  contextTokens?: number | undefined;
}

/** 利用者の除外指定を残したまま、ループバックを足す。`*`（すべて除外）は単独でだけ効くため触らない。 */
function noProxyWithLoopback(inherited: Readonly<NodeJS.ProcessEnv>): string {
  const current = (inherited['NO_PROXY'] ?? inherited['no_proxy'] ?? '').trim();
  if (current === '*') {
    return current;
  }
  const hosts = current.split(',').map((host) => host.trim());
  return [...new Set([...hosts, ...LOOPBACK_NO_PROXY])].filter((host) => host !== '').join(',');
}

/**
 * ループバックをプロキシの対象から外した環境。`undefined`（継承）なら、今の環境へ足す。
 *
 * `codex app-server`は全会話で1つのプロセスを共有するため、ローカルの会話を始める前から付けておく。
 * 付けないと、プロキシの環境変数があるとき、127.0.0.1宛ての会話の本文がプロキシへ流れる
 * （実測: codex-cli 0.177.3）。
 */
export function withLoopbackNoProxy(inherited: NodeJS.ProcessEnv | undefined): NodeJS.ProcessEnv {
  const base = inherited ?? process.env;
  const noProxy = noProxyWithLoopback(base);
  return { ...base, NO_PROXY: noProxy, no_proxy: noProxy };
}

/**
 * Claude Codeを推論先へ向ける環境変数（実測: claude 2.1.351）。
 *
 * 呼び出し側は、認証の環境変数を除いた環境へこれを足したうえで、`claudeLocalSettings`も
 * 併せて渡す。利用者の`settings.json`の`env`は起動時の環境変数より優先されるため、
 * 環境変数だけでは別の接続先へ送られうる。
 *
 * `inherited`にはCLIへ渡す元の環境を渡す。プロキシの除外指定（`NO_PROXY`）を引き継ぐために使う。
 */
export function claudeLocalEnv(
  target: LocalModelTarget,
  inherited: Readonly<NodeJS.ProcessEnv>,
): Record<string, string> {
  const noProxy = noProxyWithLoopback(inherited);
  return {
    ...Object.fromEntries(PROVIDER_SWITCHES.map((name) => [name, ''])),
    NO_PROXY: noProxy,
    no_proxy: noProxy,
    ANTHROPIC_BASE_URL: target.endpoint.baseUrl,
    ANTHROPIC_AUTH_TOKEN: PLACEHOLDER_TOKEN,
    ANTHROPIC_API_KEY: '',
    // 利用者が別の接続先向けに設定したヘッダー（鍵を含みうる）を推論先へ送らない
    ANTHROPIC_CUSTOM_HEADERS: '',
    ...Object.fromEntries(MODEL_VARIABLES.map((name) => [name, target.modelId])),
    // 接続先を変えても残る`api.anthropic.com`への通信を止める
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    // 渡さないと、知らないモデルの上限を100万トークンと仮定して圧縮が働かない
    ...(target.contextTokens === undefined
      ? {}
      : { CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(target.contextTokens) }),
  };
}

/**
 * `--settings`へ渡す値。利用者・プロジェクトの`settings.json`より優先される。`apiKeyHelper`は
 * 残すと、利用者の鍵が`x-api-key`として推論先へ送られる（実測）ため、空で打ち消す。
 */
export function claudeLocalSettings(
  target: LocalModelTarget,
  inherited: Readonly<NodeJS.ProcessEnv>,
): { env: Record<string, string>; apiKeyHelper: string } {
  return { env: claudeLocalEnv(target, inherited), apiKeyHelper: '' };
}

/** 推論先・モデルの指定を上書きしうるため、付いていればローカルの会話を断る起動引数。 */
const CONFLICTING_FLAGS: ReadonlySet<string> = new Set([
  // 拡張機能も渡すので2つになる。どちらが効くかを確かめていないため、安全側で断る
  '--settings',
  '--managed-settings',
  '--model',
  '--fallback-model',
  // 会話をこの端末の外で動かす
  '--cloud',
  '--remote',
  '--teleport',
  // 会話を端末の外の画面へ中継する
  '--remote-control',
  '--rc',
]);

/** 利用者が足した起動引数のうち、ローカルの会話と両立しないもの。 */
export function conflictingLocalArgs(additionalArgs: readonly unknown[]): string[] {
  const flags = additionalArgs.flatMap((arg) =>
    typeof arg === 'string' ? [arg.split('=')[0] ?? ''] : [],
  );
  return [...new Set(flags)].filter((flag) => CONFLICTING_FLAGS.has(flag));
}

/**
 * Codexの起動引数のうち、ローカルの会話と両立しないもの（Issue #2759）。`--code-mode-host`は、
 * この端末の代わりに指定先のホストを使う。`-c`で書いた推論先とモデルは、スレッドごとの指定が
 * 優先されるため断らない（実測: codex-cli 0.179.0）。
 */
export function conflictingCodexArgs(args: readonly string[]): string[] {
  const flags = args.map((arg) => arg.split('=')[0] ?? '');
  return [...new Set(flags)].filter((flag) => flag === '--code-mode-host');
}

const CODEX_PROVIDER_PREFIX = 'agent_local_';

/** Codexの`model_providers`に足すキー。利用者が`config.toml`に書いた提供元と混ざらない名前にする。 */
export function codexProviderKey(endpoint: Pick<LocalInferenceEndpoint, 'id'>): string {
  return `${CODEX_PROVIDER_PREFIX}${endpoint.id}`;
}

/** app-serverが返したスレッドの提供元が、拡張機能の足したローカルの推論先か。 */
export function isCodexLocalProvider(modelProvider: unknown): boolean {
  return typeof modelProvider === 'string' && modelProvider.startsWith(CODEX_PROVIDER_PREFIX);
}

/** 文脈の上限に対する、自動圧縮を始める割合。 */
const AUTO_COMPACT_RATIO = 0.9;

export interface CodexLocalThreadParams {
  model: string;
  modelProvider: string;
  approvalsReviewer: 'user';
  config: Record<string, unknown>;
}

const asObject = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};

/**
 * `thread/start`・`thread/resume`・`thread/fork`のすべてへ渡す指定（実測: codex-cli 0.177.3）。
 *
 * `thread/fork`は提供元を渡さないと、元のスレッドの提供元を引き継がずに`openai`の既定モデルへ
 * 切り替わり、発言を送る前から`api.openai.com`へつなぐ。`thread/resume`は提供元だけを渡すと
 * モデル名が既定へ戻る。3つとも省かない。
 */
export function codexLocalThreadParams(
  target: LocalModelTarget,
  threadConfig: Readonly<Record<string, unknown>> = {},
): CodexLocalThreadParams {
  const key = codexProviderKey(target.endpoint);
  const { contextTokens } = target;
  return {
    model: target.modelId,
    modelProvider: key,
    // 自動レビューは同じ推論先のモデルが判定する。承認を任せられる性能か分からないため、人に聞く
    approvalsReviewer: 'user',
    config: {
      ...threadConfig,
      // 推論先の側で動く検索で、Ollamaには無い
      web_search: 'disabled',
      features: {
        ...asObject(threadConfig['features']),
        // サブエージェントは、照合していない名前のモデルを選べる
        multi_agent: false,
        multi_agent_v2: false,
      },
      // 会話の記録を、後から別の会話のモデルに読ませる機能の対象から外す
      memories: {
        ...asObject(threadConfig['memories']),
        generate_memories: false,
        use_memories: false,
      },
      // 知らないモデルの文脈の上限を、Codexの仮定に任せない
      ...(contextTokens === undefined
        ? {}
        : {
            model_context_window: contextTokens,
            model_auto_compact_token_limit: Math.floor(contextTokens * AUTO_COMPACT_RATIO),
          }),
      model_providers: {
        ...asObject(threadConfig['model_providers']),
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
  const { model, modelProvider } = asObject(response);
  return model === target.modelId && modelProvider === codexProviderKey(target.endpoint);
}
