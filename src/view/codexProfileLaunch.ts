import { isSameChatgptAccount } from '../codex/accountStatus';
import type { CodexLayoutResult } from '../codex/profileLayout';
import type { CodexProfile, CodexProfileStore } from '../codex/profileStore';
import { sanitizeInlineText } from '../orchestrator/untrustedText';
import type { AccountView } from '../provider/account';

/**
 * Codexのプロファイルの会話を起動してよいかの判定（Issue #2427）。画面の通知は呼び出し側が出し、
 * ここは判定と準備（ホームのレイアウト）だけを行う。vscodeには依存しない。
 *
 * ログイン判定は`auth.json`を読まず、プロファイルの接続の`account/read`で行う（資格情報を
 * こちらで読まない方針。keyring保存でも動く）。解決できないときに既定のアカウントへは切り替えない。
 */

export interface CodexProfileLaunchDeps {
  store: Pick<CodexProfileStore, 'get'> | undefined;
  defaultHome: string;
  ensureLayout(
    profileDir: string,
    defaultHome: string,
  ): Promise<Pick<CodexLayoutResult, 'conflicted'>>;
  /** プロファイルの接続で`account/read`を読む。接続はここで（まだ無ければ）作られる。 */
  readAccount(profile: CodexProfile): Promise<AccountView>;
  /** 既定のアカウント。読めなければ`undefined`（重複の判定だけを諦める）。 */
  readDefaultAccount(): Promise<AccountView | undefined>;
  /**
   * 他のプロファイルのうち、すでに起動している接続で確かめ済みのアカウント。
   * 確認のために新しいapp-serverを起動し続けないため、起動済みの分だけを返す。
   */
  knownOtherAccounts(
    excludeId: string,
  ):
    | Array<{ id: string; name: string; account: AccountView }>
    | Promise<Array<{ id: string; name: string; account: AccountView }>>;
  loginCommand(home: string): string;
  /** 起動は続けるが、知らせておくこと。 */
  warn(message: string): void;
}

export type CodexProfileLaunchDecision =
  | { kind: 'ok'; profile: CodexProfile; account: AccountView }
  | { kind: 'error'; message: string }
  /** 未ログイン。ログインのコマンドを案内する。 */
  | { kind: 'loginRequired'; name: string; homeDir: string; message: string };

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * webviewなどから来たIDは信用せず、保存先に結び付け直してから起動してよいか決める。
 * 解決できなければ既定のアカウントで開かず、理由を返す。
 */
export async function decideCodexProfileLaunch(
  profileId: string,
  deps: CodexProfileLaunchDeps,
): Promise<CodexProfileLaunchDecision> {
  if (deps.store === undefined) {
    return { kind: 'error', message: 'プロファイルを使えません' };
  }
  try {
    const profile = await deps.store.get(profileId);
    if (profile === undefined) {
      return {
        kind: 'error',
        message: 'プロファイルで開けません: 登録されていないプロファイルです',
      };
    }
    const label = sanitizeInlineText(profile.name, 40);
    const { conflicted } = await deps.ensureLayout(profile.homeDir, deps.defaultHome);
    if (conflicted.length > 0) {
      // プロファイル側に別の実体があると、その分のskillsなどは既定と共有されない
      deps.warn(
        `プロファイル「${label}」の${conflicted.join('、')}は、ホームに別のファイルがあるため既定と共有していません`,
      );
    }
    const account = await deps.readAccount(profile);
    if (!account.loggedIn) {
      return {
        kind: 'loginRequired',
        name: profile.name,
        homeDir: profile.homeDir,
        message: `プロファイル「${label}」は未ログインです。端末で次を実行してログインしてください: ${deps.loginCommand(profile.homeDir)}`,
      };
    }
    // 同じアカウントを2つに入れると、片方の再認証でもう片方が巻き込まれうる
    const defaultAccount = await deps.readDefaultAccount();
    if (defaultAccount !== undefined && isSameChatgptAccount(account, defaultAccount)) {
      return {
        kind: 'error',
        message: `プロファイル「${label}」は既定のアカウントと同じアカウントです。別のアカウントでログインし直してください。`,
      };
    }
    for (const other of await deps.knownOtherAccounts(profile.id)) {
      if (isSameChatgptAccount(account, other.account)) {
        return {
          kind: 'error',
          message: `プロファイル「${label}」は「${sanitizeInlineText(other.name, 40)}」と同じアカウントです。別のアカウントでログインし直してください。`,
        };
      }
    }
    return { kind: 'ok', profile, account };
  } catch (e) {
    return { kind: 'error', message: `プロファイルの準備に失敗しました: ${errorMessage(e)}` };
  }
}
