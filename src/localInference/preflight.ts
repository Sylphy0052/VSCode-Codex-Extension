import type { LocalInferenceRuntime } from './runtime';

export type PreflightFailure =
  | 'unreachable'
  | 'cloud-not-disabled'
  | 'model-missing'
  | 'model-changed'
  | 'model-unidentified'
  | 'model-remote'
  | 'tools-unsupported';

export type PreflightResult =
  | { ok: true; modelDigest: string; version: string; capabilities: readonly string[] }
  | { ok: false; reason: PreflightFailure; message: string };

const fail = (reason: PreflightFailure, message: string): PreflightResult => ({
  ok: false,
  reason,
  message,
});

/**
 * 会話を始める・再開する前に、選んだモデルが推論先の中だけで動くことを照合する（Issue #2422）。
 *
 * 確認できない項目は「問題なし」とみなさず、開始を断る。`tools`に対応すると申告するモデルでも、
 * CLIから使うとツール要求が文章のまま返ることがある（実測: qwen3-coder:30bとClaude Code）。
 * ここで分かるのは申告の有無まで。
 *
 * `expectedDigest`は再開時に保存値を渡す。同じ名前のまま中身が替わっていれば断る。
 */
export async function checkLocalModel(
  runtime: LocalInferenceRuntime,
  modelId: string,
  options: { expectedDigest?: string | undefined; signal?: AbortSignal } = {},
): Promise<PreflightResult> {
  const { expectedDigest, signal } = options;
  const status = await runtime.status(signal);
  if (status.status !== 'ok') {
    return fail('unreachable', `ローカルの推論先に接続できません。${status.message}`);
  }
  if (status.data.isCloudDisabled !== true) {
    return fail(
      'cloud-not-disabled',
      'Ollamaのクラウド機能が無効だと確認できません。環境変数 OLLAMA_NO_CLOUD=1 を付けて起動し直してください',
    );
  }
  const installed = await runtime.listInstalled(signal);
  if (installed.status !== 'ok') {
    return fail('unreachable', `モデルの一覧を取得できません。${installed.message}`);
  }
  const model = installed.data.find((candidate) => candidate.id === modelId);
  if (model === undefined) {
    return fail('model-missing', `モデル「${modelId}」が推論先にありません`);
  }
  if (model.digest === undefined) {
    return fail(
      'model-unidentified',
      `モデル「${modelId}」の中身を表す値（digest）を取得できません。再開時に差し替えを見分けられないため使えません`,
    );
  }
  if (expectedDigest !== undefined && model.digest !== expectedDigest) {
    return fail(
      'model-changed',
      `モデル「${modelId}」の中身が、会話を始めたときから変わっています`,
    );
  }
  const detail = await runtime.describeModel(modelId, signal);
  if (detail.status !== 'ok') {
    return fail('unreachable', `モデルの詳細を取得できません。${detail.message}`);
  }
  if (detail.data.remoteHost !== undefined) {
    return fail(
      'model-remote',
      `モデル「${modelId}」は推論を外部（${detail.data.remoteHost}）へ送るため使えません`,
    );
  }
  if (detail.data.capabilities?.includes('tools') !== true) {
    return fail('tools-unsupported', `モデル「${modelId}」はツールの呼び出しに対応していません`);
  }
  return {
    ok: true,
    modelDigest: model.digest,
    version: status.data.version,
    capabilities: detail.data.capabilities,
  };
}
