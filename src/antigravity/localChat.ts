import { agyConversationsDir } from './forkParents';
import { existsSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { LocalInferenceChoice, LocalLaunch } from '../localInference/launch';
import { LocalSessions, type LocalSessionsDeps } from '../localInference/localSessions';
import { isLocalHomeName } from '../localInference/sessionStore';
import {
  agyLocalPaths,
  copyAgyHome,
  removeAgyHome,
  startAgyLocalRuntime,
  type AgyLocalPaths,
  type AgyLocalRuntime,
} from './localRuntime';

/**
 * Antigravityの会話をローカルのモデルで動かすときの、会話ごとの推論先の決定（Issue #2671）。
 * 会話の履歴は隔離HOMEの中にあるので、推論先と一緒にHOMEのディレクトリ名を記録する。
 */

/** 会話を開く前に決める、推論先と隔離HOME。`undefined`はクラウドの会話。 */
export interface AntigravityLocalPlan {
  launch: LocalLaunch;
  /** 再開・分岐で使う隔離HOME。新しい会話では`undefined`（起動時に作る）。 */
  homeDir?: string;
}

export type PreparedAntigravityConversation =
  { ok: true; local?: AntigravityLocalPlan } | { ok: false; message: string };

const UNREADABLE =
  'ローカル推論の会話の記録を読めず、この会話がローカルだったかを確認できないため、開きません';

/**
 * agyの会話に要る文脈の上限（トークン）。agy 1.6.1の最初の要求は、指示と道具の説明だけで
 * 約11,000トークンあった。4,096では最初の要求から断られた（Issue #2671の実機の確認）。
 */
export const MIN_AGY_CONTEXT_TOKENS = 16_384;

/**
 * 変換が送る`truncate: false`・`shift: false`をOllamaが受け付ける最初の版（`api.ChatRequest`に
 * 入ったのがv0.12.6）。古い版は知らない項目を無視し、文脈の上限を超えた入力を黙って切り詰める。
 */
export const MIN_OLLAMA_VERSION: readonly [number, number, number] = [0, 12, 6];

/** 版が`min`より前なら`true`。`x.y.z`と読めない版は、古いかもしれないので`undefined`を返す。 */
function isOlderThan(version: string, min: readonly [number, number, number]): boolean | undefined {
  const parts = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version.trim());
  if (parts === null) return undefined;
  const [major, minor, patch] = [Number(parts[1]), Number(parts[2]), Number(parts[3])];
  for (const [index, value] of [major, minor, patch].entries()) {
    if (value !== min[index]) return value < (min[index] ?? 0);
  }
  return false;
}

function contextProblem(launch: LocalLaunch): string | undefined {
  // 版が無い・読めないときは、古いかもしれないので始めない
  const isOld = isOlderThan(launch.serverVersion ?? '', MIN_OLLAMA_VERSION);
  if (isOld === undefined) {
    return `Ollamaの版（${launch.serverVersion ?? ''}）を読めないため、Antigravityのローカルの会話を始めません。${MIN_OLLAMA_VERSION.join('.')}より前の版は文脈の上限を超えた入力を黙って切り詰めるので、版を確かめられない推論先は使いません`;
  }
  if (isOld) {
    return `Ollamaの版が古いため、Antigravityのローカルの会話を始められません（今は${launch.serverVersion}、${MIN_OLLAMA_VERSION.join('.')}以上が要ります）。古い版は文脈の上限を超えた入力を黙って切り詰めます。Ollamaを更新してください`;
  }
  if (launch.contextTokens >= MIN_AGY_CONTEXT_TOKENS) return undefined;
  return `Antigravityは最初の要求だけで約11,000トークンを使うため、文脈の上限が${MIN_AGY_CONTEXT_TOKENS.toLocaleString('en-US')}トークン以上の推論先が要ります（今は${launch.contextTokens.toLocaleString('en-US')}）。設定agent.localInference.contextLengthか環境変数OLLAMA_CONTEXT_LENGTHで上げ、推論サーバーを起動し直してください`;
}

/** 作業フォルダーにあると、ローカルの会話でもagyが読む設定。 */
const WORKSPACE_SETTINGS = ['.agents', '.gemini', '.mcp.json', 'hooks.json'] as const;

export interface AntigravityLocalSessionsDeps extends LocalSessionsDeps {
  /** 拡張機能の保存領域（`globalStorageUri`）。 */
  storageDir: string;
}

export class AntigravityLocalSessions extends LocalSessions {
  readonly paths: AgyLocalPaths;

  constructor(deps: AntigravityLocalSessionsDeps) {
    super('antigravity', deps);
    this.paths = agyLocalPaths(deps.storageDir);
  }

  /** 新しい会話の推論先を照合する。 */
  async prepareNew(
    choice: LocalInferenceChoice,
    signal?: AbortSignal,
  ): Promise<PreparedAntigravityConversation> {
    const result = await this.prepare(choice, undefined, signal);
    if (!result.ok) return result;
    const problem = contextProblem(result.launch);
    return problem === undefined
      ? { ok: true, local: { launch: result.launch } }
      : { ok: false, message: problem };
  }

  /**
   * 既にある会話を開いてよいかを照合する。ローカルの会話なら、同じモデルの中身かを確かめ、
   * 履歴のある隔離HOMEを返す。分岐（`fork`）では、元の履歴を写した別のHOMEを返す。
   */
  async prepareExisting(
    sessionId: string,
    kind: 'load' | 'fork',
    signal?: AbortSignal,
  ): Promise<PreparedAntigravityConversation> {
    const stored = this.store?.get('antigravity', sessionId);
    if (stored === undefined) {
      if (this.store?.isUnreadable() === true) return { ok: false, message: UNREADABLE };
      // このウィンドウで照合した会話は、記録ファイルが途中で消えてもクラウドとして開かない
      return this.mustStayLocal(sessionId)
        ? { ok: false, message: 'ローカルの会話ですが、推論先の記録が見つからないため開きません' }
        : { ok: true };
    }
    if (stored.home === undefined || !isLocalHomeName(stored.home)) {
      return { ok: false, message: 'ローカルの会話の履歴の置き場所が記録に無いため、開けません' };
    }
    const result = await this.prepare(stored, stored.modelDigest, signal);
    if (!result.ok) return result;
    const problem = contextProblem(result.launch);
    if (problem !== undefined) return { ok: false, message: problem };
    const home = join(this.paths.homesDir, stored.home);
    if (!existsSync(home)) {
      return { ok: false, message: 'ローカルの会話の履歴が見つからないため、開けません' };
    }
    if (kind === 'load') {
      this.decisions.set(sessionId, result.launch);
      return { ok: true, local: { launch: result.launch, homeDir: home } };
    }
    try {
      return {
        ok: true,
        local: { launch: result.launch, homeDir: await copyAgyHome(this.paths.homesDir, home) },
      };
    } catch (error) {
      return {
        ok: false,
        message: `分岐先の履歴を用意できません（${error instanceof Error ? error.message : String(error)}）`,
      };
    }
  }

  /**
   * 会話のDBの置き場所（Issue #2721）。ローカルの会話は、会話ごとの隔離HOMEの中にある。
   * 記録ファイルを読めないか、隔離HOMEの名前が欠けていて分からなければ`undefined`。
   * ローカルの会話の記録ごと無くなった会話は見分けられず、クラウドの置き場所を返す。
   */
  conversationsDirOf(sessionId: string): string | undefined {
    if (!this.mustStayLocal(sessionId)) return agyConversationsDir();
    const home = this.store?.get('antigravity', sessionId)?.home;
    return home === undefined ? undefined : agyConversationsDir(join(this.paths.homesDir, home));
  }

  /** 会話IDが決まった後に、推論先と隔離HOMEを記録する。会話の内容を送る前に呼ぶ。 */
  async record(sessionId: string, plan: AntigravityLocalPlan, homeDir: string): Promise<void> {
    const home = basename(homeDir);
    if (!isLocalHomeName(home) || join(this.paths.homesDir, home) !== homeDir) {
      throw new Error('隔離HOMEが拡張機能の保存領域の外を指しています');
    }
    await this.adopt(sessionId, plan.launch, home);
  }

  /** 記録する前に終わった会話（始められなかった新規・分岐）の隔離HOMEを片付ける。 */
  async discardHome(homeDir: string): Promise<void> {
    await removeAgyHome(this.paths.homesDir, homeDir);
  }

  /** ローカルの会話の起動に要るもの（変換・拒否用のプロキシ・隔離HOME・確かめた版の写し）を用意する。 */
  start(
    plan: AntigravityLocalPlan,
    userAgy: string,
    repositories: readonly string[],
    onFailure: (message: string, canResume: boolean) => void,
  ): Promise<AgyLocalRuntime> {
    return startAgyLocalRuntime({
      launch: plan.launch,
      userAgy,
      paths: this.paths,
      repositories,
      ...(plan.homeDir === undefined ? {} : { homeDir: plan.homeDir }),
      onFailure,
    });
  }
}

/**
 * 失敗で止まった会話の画面に出す文。開き直して続けられる失敗には、その手順を足す（Issue #2704）。
 * 会話の「履歴」ボタンはAntigravityのCLIの一覧で、ローカルの会話が出ないので、Mission Controlを指す。
 */
export function describeLocalFailure(message: string, canResume: boolean): string {
  if (!canResume) return message;
  return `${message.replace(/。$/, '')}。推論先を確かめてから、Mission Controlの「履歴」でこの会話を「再開」すると続けられます（このタブからは送れません）`;
}

/**
 * 会話の画面に出す、内容の届く先の説明。Codex・Claudeの説明（`describeLocalLaunch`）と違い、
 * 推論先以外への接続は断って会話を止め、文脈の上限を超えた入力も切り詰めずに断る。
 */
export function describeAntigravityLocal(launch: LocalLaunch, cwd: string): string {
  const { endpoint, modelId, contextTokens } = launch;
  const runsOn =
    endpoint.runsOn === undefined
      ? '推論が動く場所は未登録です'
      : `推論が動く場所（利用者の申告）: ${endpoint.runsOn}`;
  const lines = [
    `ローカルの推論先「${endpoint.label}」（${endpoint.baseUrl}）のモデル ${modelId} で動いています。${runsOn}`,
    `文脈の上限: ${contextTokens.toLocaleString('en-US')}トークン。超えると会話を止めます。推論先以外への接続（Web検索、MCPサーバーなど）も断って会話を止めます`,
  ];
  const found = WORKSPACE_SETTINGS.filter((name) => existsSync(join(cwd, name)));
  if (found.length > 0) {
    lines.push(
      `作業フォルダーの設定（${found.join('、')}）は、ローカルの会話でもAntigravityが読みます`,
    );
  }
  return lines.join('\n');
}
