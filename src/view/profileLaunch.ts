import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { settingsAuthOverrides } from '../claude/authEnv';
import { profileIdFromTranscriptPath, type LayoutResult } from '../claude/profileLayout';
import type { ClaudeProfileStore } from '../claude/profileStore';
import type { ClaudeProfileLaunch } from '../claude/streamSession';
import { sanitizeInlineText } from '../orchestrator/untrustedText';

/**
 * プロファイルの会話を起動してよいかの判定（Issue #2427）。画面の通知は呼び出し側が出し、
 * ここは判定と準備（設定ディレクトリのレイアウト、auto-memoryの共有）だけを行う。
 */

export interface ProfileLaunchDeps {
  store: Pick<ClaudeProfileStore, 'bindProfile' | 'findDuplicateAccount'> | undefined;
  claudeHome: string;
  ensureLayout(configDir: string, claudeHome: string): Promise<Pick<LayoutResult, 'conflicted'>>;
  shareMemory(configDir: string, claudeHome: string, cwd: string): Promise<unknown>;
  /** 既定の`settings.json`の本文。無ければ`undefined`。読めないときは例外を投げる。 */
  readDefaultSettings(path: string): Promise<string | undefined>;
  /** 起動は続けるが、知らせておく失敗（auto-memoryの共有など）。 */
  warn(message: string): void;
}

export type ProfileLaunchDecision =
  | { kind: 'ok'; launch: ClaudeProfileLaunch }
  | { kind: 'error'; message: string }
  /** 未ログイン。ログインのコマンドを案内する。 */
  | { kind: 'loginRequired'; name: string; configDir: string };

/** 名前やIDの指定から、プロファイルを1つに決める結果。 */
export type ProfileRefResult = { ok: true; id: string } | { ok: false; reason: string };

/**
 * ツールの引数など、名前かIDで渡された指定をプロファイルIDへ解決する（Issue #2427）。
 * ID一致を先に見て、次に名前（完全一致）。名前は一意と限らないので、2件以上なら
 * IDでの指定を求める。見つからなければ登録済みの名前を添えて断る。
 * 名前は外部由来なので、返す文言へ入れる分は呼び出し側で無害化して渡す前提（ここでは1行化のみ）。
 */
export function resolveProfileRef(
  ref: string,
  profiles: readonly { id: string; name: string }[],
): ProfileRefResult {
  const byId = profiles.find((p) => p.id === ref);
  if (byId !== undefined) return { ok: true, id: byId.id };
  const byName = profiles.filter((p) => p.name === ref);
  if (byName.length === 1 && byName[0] !== undefined) return { ok: true, id: byName[0].id };
  if (byName.length > 1) {
    return {
      ok: false,
      reason: `プロファイル名「${sanitizeInlineText(ref, 60)}」が${String(byName.length)}件あります。IDで指定してください`,
    };
  }
  const names = profiles.map((p) => `「${sanitizeInlineText(p.name, 40)}」`).join('');
  return {
    ok: false,
    reason:
      `プロファイル「${sanitizeInlineText(ref, 60)}」は登録されていません。` +
      (names === '' ? '登録済みのプロファイルはありません' : `登録済み: ${names}`),
  };
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function isNotFound(e: unknown): boolean {
  return (e as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
}

/** 既定の`settings.json`の本文。無ければ`undefined`。権限などで読めなければ例外を投げる。 */
export async function readSettingsIfExists(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf8');
  } catch (e) {
    if (isNotFound(e)) return undefined;
    throw e;
  }
}

/** `readSettingsIfExists`の同期版（resumeの解決は同期のため）。 */
export function readSettingsIfExistsSync(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch (e) {
    if (isNotFound(e)) return undefined;
    throw e;
  }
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
    const settingsText = await deps.readDefaultSettings(settingsPath);
    const overrides = settingsAuthOverrides(settingsText ?? '');
    if (overrides.length > 0) {
      return {
        kind: 'error',
        message: `${settingsPath}に資格情報を持ち込みうる設定（${overrides.join('、')}）があるため、プロファイルの会話を分けられません`,
      };
    }
    const { conflicted } = await deps.ensureLayout(profile.configDir, deps.claudeHome);
    if (conflicted.length > 0) {
      // プロファイル側に別の実体があると、その分の hooks・plugins などは既定と共有されない
      deps.warn(
        `プロファイル「${profile.name}」の${conflicted.join('、')}は、設定ディレクトリに別のファイルがあるため既定と共有していません`,
      );
    }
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
    // auto-memoryの共有は無くても会話はできるので、失敗（symlinkの権限が無いなど）では止めない
    try {
      await deps.shareMemory(profile.configDir, deps.claudeHome, cwd);
    } catch (e) {
      deps.warn(`プロファイル「${profile.name}」でauto-memoryを共有できません: ${errorMessage(e)}`);
    }
    const base = { id: profile.id, name: profile.name, configDir: profile.configDir };
    // 既定の`settings.json`が無いときに`--settings`へ渡すと、CLIが起動直後に落ちる（#2610）
    return {
      kind: 'ok',
      launch: settingsText === undefined ? base : { ...base, settingsPath },
    };
  } catch (e) {
    return { kind: 'error', message: `プロファイルの準備に失敗しました: ${errorMessage(e)}` };
  }
}

export type TranscriptProfile =
  /** `notice`は、起動は続けるが会話に残しておくこと（`--settings`を渡さなかった理由）。 */
  | { kind: 'profile'; launch: ClaudeProfileLaunch; notice?: string }
  /** 履歴はプロファイルのものだが、設定ディレクトリが消えている（プロファイルの削除後）。 */
  | { kind: 'deleted'; id: string };

/**
 * 履歴が`<claudeHome>/profiles/<id>/projects/`にある会話の、プロファイル。プロファイルの履歴で
 * なければ`undefined`。resumeの解決は同期なので、既定の`settings.json`も同期で読む。
 * 設定ディレクトリが消えていれば`deleted`を返し、CLIに空のディレクトリを作らせない。
 * 既定の`settings.json`に資格情報の設定があるか読めないときは、新規の起動と違って止められないため、
 * `--settings`を渡さずに開く（別アカウントの資格情報を持ち込まない側に倒す）。
 */
export function profileLaunchFromTranscript(
  claudeHome: string,
  transcriptPath: string | undefined,
  names: ReadonlyMap<string, string>,
  dirExists: (path: string) => boolean,
  readSettings: (path: string) => string | undefined,
): TranscriptProfile | undefined {
  const id =
    transcriptPath === undefined
      ? undefined
      : profileIdFromTranscriptPath(claudeHome, transcriptPath);
  if (id === undefined) return undefined;
  const configDir = join(claudeHome, 'profiles', id);
  if (!dirExists(configDir)) return { kind: 'deleted', id };
  const base = { id, name: names.get(id), configDir };
  const settingsPath = join(claudeHome, 'settings.json');
  let settingsText: string | undefined;
  try {
    settingsText = readSettings(settingsPath);
  } catch (e) {
    return {
      kind: 'profile',
      launch: base,
      // 例外の本文は長くなりうるので、エラーコードがあればそれだけを出す
      notice: `${settingsPath}を読めないため、hooks・pluginsの設定を渡さずに開きました（${(e as NodeJS.ErrnoException).code ?? errorMessage(e)}）`,
    };
  }
  // 無いファイルを`--settings`へ渡すとCLIが起動直後に落ちる。共有する設定が無いだけなので案内はしない（#2610）
  if (settingsText === undefined) {
    return { kind: 'profile', launch: base };
  }
  const overrides = settingsAuthOverrides(settingsText);
  if (overrides.length > 0) {
    return {
      kind: 'profile',
      launch: base,
      notice: `${settingsPath}に資格情報を持ち込みうる設定（${overrides.join('、')}）があるため、hooks・pluginsの設定を渡さずに開きました`,
    };
  }
  return { kind: 'profile', launch: { ...base, settingsPath } };
}

/**
 * resumeの解決結果から、起動に使うプロファイルと会話に残す文を決める（Issue #2427）。
 * 削除済みのプロファイルは起動に使わず、開けない理由だけを残す。
 */
export function resumeProfileOutcome(owner: TranscriptProfile): {
  launch: ClaudeProfileLaunch | undefined;
  notes: string[];
} {
  if (owner.kind === 'deleted') {
    return {
      launch: undefined,
      notes: [`この会話のプロファイル（${owner.id}）は削除されているため、履歴から開けません`],
    };
  }
  const { launch, notice } = owner;
  const notes = [`プロファイル「${launch.name ?? launch.id}」の履歴から開きました`];
  if (notice !== undefined) notes.push(notice);
  return { launch, notes };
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
