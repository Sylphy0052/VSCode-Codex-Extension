import { join } from 'node:path';
import { settingsAuthOverrides } from '../claude/authEnv';
import { profileIdFromTranscriptPath } from '../claude/profileLayout';
import type { ClaudeProfileStore } from '../claude/profileStore';
import type { ClaudeProfileLaunch } from '../claude/streamSession';

/**
 * プロファイルの会話を起動してよいかの判定（Issue #2427）。画面の通知は呼び出し側が出し、
 * ここは判定と準備（設定ディレクトリのレイアウト、auto-memoryの共有）だけを行う。
 */

export interface ProfileLaunchDeps {
  store: Pick<ClaudeProfileStore, 'bindProfile' | 'findDuplicateAccount'> | undefined;
  claudeHome: string;
  ensureLayout(configDir: string, claudeHome: string): Promise<unknown>;
  shareMemory(configDir: string, claudeHome: string, cwd: string): Promise<unknown>;
  /** 既定の`settings.json`の本文。無ければ`undefined`。 */
  readDefaultSettings(path: string): Promise<string | undefined>;
}

export type ProfileLaunchDecision =
  | { kind: 'ok'; launch: ClaudeProfileLaunch }
  | { kind: 'error'; message: string }
  /** 未ログイン。ログインのコマンドを案内する。 */
  | { kind: 'loginRequired'; name: string; configDir: string };

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * webviewから来たIDは信用せず、保存先に結び付け直してから起動情報を決める。
 * 解決できなければ既定のアカウントで開かず、理由を返す。
 */
export async function decideProfileLaunch(
  profileId: string,
  cwd: string,
  deps: ProfileLaunchDeps,
): Promise<ProfileLaunchDecision> {
  if (deps.store === undefined) {
    return { kind: 'error', message: 'プロファイルを使えません' };
  }
  try {
    const bound = await deps.store.bindProfile(profileId);
    if (!bound.ok) {
      return { kind: 'error', message: `プロファイルで開けません: ${bound.reason}` };
    }
    const { profile, reauthRequired } = bound.value;
    const settingsPath = join(deps.claudeHome, 'settings.json');
    // `--settings`で渡す既定の設定に資格情報があると、別アカウントの会話へ持ち込まれうる
    const overrides = settingsAuthOverrides((await deps.readDefaultSettings(settingsPath)) ?? '');
    if (overrides.length > 0) {
      return {
        kind: 'error',
        message: `${settingsPath}に資格情報の設定（${overrides.join('、')}）があるため、プロファイルの会話を分けられません`,
      };
    }
    await deps.ensureLayout(profile.configDir, deps.claudeHome);
    // 未ログインのまま起動するとCLIが最初の送信で落ちるだけなので、先にログインを案内する
    if (reauthRequired) {
      return { kind: 'loginRequired', name: profile.name, configDir: profile.configDir };
    }
    // 同じアカウントを2つに入れると、片方の再認証でもう片方が巻き込まれうる（項目8）
    const duplicate = await deps.store.findDuplicateAccount(profile.id);
    if (duplicate !== undefined) {
      return {
        kind: 'error',
        message: `プロファイル「${profile.name}」は「${duplicate}」と同じアカウントです。別のアカウントでログインし直してください。`,
      };
    }
    await deps.shareMemory(profile.configDir, deps.claudeHome, cwd);
    return {
      kind: 'ok',
      launch: { id: profile.id, name: profile.name, configDir: profile.configDir, settingsPath },
    };
  } catch (e) {
    return { kind: 'error', message: `プロファイルの準備に失敗しました: ${errorMessage(e)}` };
  }
}

/**
 * 履歴が`<claudeHome>/profiles/<id>/projects/`にある会話の、プロファイル。
 * 設定ディレクトリが消えていれば（プロファイルの削除後）`undefined`を返し、CLIに空の
 * ディレクトリを作らせない。
 */
export function profileLaunchFromTranscript(
  claudeHome: string,
  transcriptPath: string | undefined,
  names: ReadonlyMap<string, string>,
  dirExists: (path: string) => boolean,
): ClaudeProfileLaunch | undefined {
  const id =
    transcriptPath === undefined
      ? undefined
      : profileIdFromTranscriptPath(claudeHome, transcriptPath);
  if (id === undefined) return undefined;
  const configDir = join(claudeHome, 'profiles', id);
  if (!dirExists(configDir)) return undefined;
  return {
    id,
    name: names.get(id),
    configDir,
    settingsPath: join(claudeHome, 'settings.json'),
  };
}

export interface AuthNoticeInput {
  turnFinished: boolean;
  disposed: boolean;
  hasProfile: boolean;
  turnFailed: boolean;
  turnAuthFailed: boolean | undefined;
  turnCompletionSeq: number;
  /** 前に案内したターンの`turnCompletionSeq`。 */
  lastNoticeSeq: number | undefined;
}

/** プロファイルの会話が認証切れで落ちたターンか（同じターンには1回だけ案内する）。 */
export function shouldNoteProfileAuthExpired(input: AuthNoticeInput): boolean {
  return (
    input.turnFinished &&
    !input.disposed &&
    input.hasProfile &&
    input.turnFailed &&
    input.turnAuthFailed === true &&
    input.lastNoticeSeq !== input.turnCompletionSeq
  );
}
