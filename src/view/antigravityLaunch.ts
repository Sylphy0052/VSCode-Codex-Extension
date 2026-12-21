import { AGY_MODES, isBrowserAgyMode } from '../antigravity/protocol';
import type { LocalInferenceChoice } from '../localInference/launch';
import type {
  McAntigravityLaunchRequest,
  McAntigravityModel,
} from '../webview/missionControl/protocol';
import { parseLaunchSettings } from './missionControlLaunchOptions';
import type { McLaunchResult } from './missionControlLaunch';
import type { McLaunchPort } from './missionControlView';

/**
 * Mission Controlの起動画面からAntigravityの会話を始める処理（Issue #2653）のうち、vscodeに
 * 依らない部分。CodexとClaudeの起動とは指定できる項目が違うので、別の要求として扱う。
 */

/** Antigravityの起動では指定できない項目。 */
const UNSUPPORTED_LAUNCH_KEYS = ['effort', 'approval', 'preset', 'profile'] as const;

/** モデル・実行モード・ローカルの推論先を確かめる。対象外の項目が付いていれば理由の文を返す。 */
export function parseAntigravitySettings(
  message: Record<string, unknown>,
): Pick<McAntigravityLaunchRequest, 'model' | 'mode' | 'localEndpoint' | 'localModel'> | string {
  const extra = UNSUPPORTED_LAUNCH_KEYS.filter((key) => {
    const value = message[key];
    return value !== undefined && value !== null && value !== '';
  });
  if (extra.length > 0) return `Antigravityの起動では指定できない項目です: ${extra.join('、')}`;
  const settings = parseLaunchSettings({
    model: message.model,
    localEndpoint: message.localEndpoint,
    localModel: message.localModel,
  });
  if (typeof settings === 'string') return settings;
  const mode = message.mode ?? '';
  if (typeof mode !== 'string' || !AGY_MODES.some(([id]) => id === mode))
    return '実行モードの指定が不正です';
  const { model, localEndpoint, localModel } = settings;
  // どれか1つでも欠けたまま進めると、クラウドのモデルで始まってしまう
  if ((localEndpoint === undefined) !== (localModel === undefined))
    return 'ローカルの推論先とモデルを両方選んでください';
  if (localEndpoint !== undefined && model !== undefined)
    return 'ローカルの推論先とモデルは同時に指定できません';
  return {
    ...(model === undefined ? {} : { model }),
    ...(mode === '' ? {} : { mode }),
    ...(localEndpoint === undefined || localModel === undefined
      ? {}
      : { localEndpoint, localModel }),
  };
}

/** ブラウザーから届いた起動の要求が、操作を自動で承認する実行モードを求めていないか。 */
export function isBrowserLaunchAllowed(message: Record<string, unknown>): boolean {
  return message.provider !== 'antigravity' || isBrowserAgyMode(message.mode ?? '');
}

/** 会話を開く側（`AntigravityChats`）。 */
export interface AntigravityLauncher {
  findLaunchProblem(cwd: string): string | undefined;
  launchModels(cwd: string): Promise<{ id: string; name: string; effort: string }[]>;
  recordWorktree(cwd: string): Promise<string>;
  launch(input: {
    cwd: string;
    model: string;
    mode: string;
    prompt: string;
    draft: string;
    canChoose: boolean;
    /** `canChoose`が`false`でも実行モードを絞らない。 */
    allowAnyMode?: boolean;
    /** 見ているタブからフォーカスを奪わずに開く。 */
    background?: boolean;
    /** ローカルのモデルで動かすときの推論先（Issue #2671）。 */
    local?: LocalInferenceChoice;
  }): Promise<string>;
}

export interface AntigravityLaunchDeps {
  antigravity: AntigravityLauncher;
  createWorktree(cwd: string): Promise<{ ok: true; cwd: string } | { ok: false; error: string }>;
  /** 使わなかったworktreeをブランチごと撤去する。残ったものがあれば、その説明を返す。 */
  removeWorktree(cwd: string): Promise<string | undefined>;
  warn(message: string): void;
}

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** モデルの候補。始められないフォルダーやCLIが無いときは`error`、一覧だけ取れないときは`notice`。 */
export async function readAntigravityModels(
  cwd: string,
  { antigravity, warn }: Pick<AntigravityLaunchDeps, 'antigravity' | 'warn'>,
): Promise<{ error: string } | { models: McAntigravityModel[]; notice?: string }> {
  const problem = antigravity.findLaunchProblem(cwd);
  if (problem !== undefined) return { error: problem };
  try {
    const models = await antigravity.launchModels(cwd);
    return {
      models: models.map(({ id, name, effort }) => ({
        id,
        label: effort === '' ? name : `${name}（${effort}）`,
      })),
    };
  } catch (e: unknown) {
    warn(`Mission Control: Antigravityのモデルの一覧を読めませんでした: ${messageOf(e)}`);
    return { models: [], notice: 'モデルの一覧を取得できないため、CLIの既定だけを選べます。' };
  }
}

/**
 * 会話を始める。worktreeを作る前に、始められるフォルダーかとCLIの有無を確かめる。モデルが使えるかは
 * 会話を開くまで分からないので、始められなければ作ったworktreeを撤去する。
 */
export async function launchAntigravitySession(
  request: McAntigravityLaunchRequest,
  canChoose: boolean,
  deps: AntigravityLaunchDeps,
  options: {
    background?: boolean;
    /** VS Codeで選んだ設定のまま始める。選び直しは出さず、実行モードも絞らない。 */
    allowAnyMode?: boolean;
    /** 作成済みのworktreeで始めるので、開く前に記録する（`worktree: false`でも記録が要る）。 */
    recordGivenWorktree?: boolean;
  } = {},
): Promise<McLaunchResult> {
  const { antigravity } = deps;
  // 作成済みのworktreeは記録するまで信頼済みにならないので、ここでは確かめない。記録した後に
  // `launch`が同じ確認をする
  if (options.recordGivenWorktree !== true) {
    const problem = antigravity.findLaunchProblem(request.cwd);
    if (problem !== undefined) return { ok: false, error: problem };
  }
  let cwd = request.cwd;
  let createdWorktree: string | undefined;
  if (request.worktree) {
    const created = await deps.createWorktree(request.cwd);
    if (!created.ok) return created;
    cwd = createdWorktree = created.cwd;
  }
  try {
    if (createdWorktree !== undefined || options.recordGivenWorktree === true) {
      cwd = await antigravity.recordWorktree(cwd);
    }
    const threadId = await antigravity.launch({
      cwd,
      model: request.model ?? '',
      mode: request.mode ?? '',
      prompt: request.prompt,
      draft: request.draft ?? '',
      canChoose,
      ...(request.localEndpoint === undefined || request.localModel === undefined
        ? {}
        : { local: { endpointId: request.localEndpoint, modelId: request.localModel } }),
      ...(options.background === true ? { background: true } : {}),
      ...(options.allowAnyMode === true ? { allowAnyMode: true } : {}),
    });
    return { ok: true, cwd, threadId };
  } catch (e: unknown) {
    const error = messageOf(e);
    deps.warn(`Mission Control: Antigravityの会話を始められませんでした: ${error}`);
    if (createdWorktree === undefined) return { ok: false, error };
    const left = await deps
      .removeWorktree(createdWorktree)
      .catch(() => `作成済みのworktreeは残っています: ${cwd}`);
    return { ok: false, error: left === undefined ? error : `${error}（${left}）` };
  }
}

/**
 * ブラウザー版へ渡す起動の口。選び直しの欄はVS Codeに出てブラウザーからは見えないので、
 * Antigravityの起動では求めない。
 */
export function toBrowserLauncher(launcher: McLaunchPort): McLaunchPort {
  if (launcher.launchAntigravity === undefined) return launcher;
  return {
    ...launcher,
    launchAntigravity: (request) =>
      launcher.launchAntigravity?.(request, { canChoose: false }) ??
      Promise.resolve({ ok: false, error: 'Antigravityは使えません' }),
  };
}

/**
 * 複数案の比較でAntigravityの案を始める（Issue #2439）。worktreeは作成済みなので、開く前に
 * 記録する。記録しないと信頼済みの作業フォルダーにならない。設定は案のダイアログ（VS Code）で
 * 選んだものなので、選び直しは出さないが、実行モードは絞らない。
 */
export async function launchAntigravityCandidate(
  launcher: McLaunchPort,
  request: { cwd: string; prompt: string; model?: string | undefined; mode?: string | undefined },
): Promise<{ ok: true; threadId: string; cwd: string } | { ok: false; error: string }> {
  if (launcher.launchAntigravity === undefined) {
    return { ok: false, error: 'Antigravityは使えません' };
  }
  const { cwd, prompt, model, mode } = request;
  const result = await launcher.launchAntigravity(
    {
      provider: 'antigravity',
      cwd,
      prompt,
      worktree: false,
      ...(model === undefined ? {} : { model }),
      ...(mode === undefined ? {} : { mode }),
    },
    {
      canChoose: false,
      allowAnyMode: true,
      background: true,
      remember: false,
      recordGivenWorktree: true,
    },
  );
  return result.ok ? { ok: true, threadId: result.threadId, cwd: result.cwd } : result;
}
