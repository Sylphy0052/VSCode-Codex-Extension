import * as vscode from 'vscode';
import { isSameChatgptAccount } from '../codex/accountStatus';
import type { CodexProfile, CodexProfileStore } from '../codex/profileStore';
import type { CommandResult } from '../process/commandRunner';
import { sanitizeInlineText } from '../orchestrator/untrustedText';
import type { AccountView } from '../provider/account';
import { typeLoginCommand } from './loginTerminal';

/** プロファイル管理コマンドの外部依存（Issue #2427）。Claude側は`claudeProfileCommands.ts`。 */
export interface CodexProfileCommandDeps {
  store: Pick<CodexProfileStore, 'list' | 'add' | 'remove'>;
  defaultHome: string;
  /** 既定の`config.toml`のトップレベルの`cli_auth_credentials_store`。無ければ`undefined`（既定は`file`）。 */
  defaultCredentialsStore(): Promise<string | undefined>;
  /** 共有symlinkと`config.toml`の写しを整える。ログインの前に呼ぶ。 */
  ensureLayout(profileDir: string, defaultHome: string): Promise<unknown>;
  /** そのプロファイルのホームで`codex logout`を実行する。 */
  logout(profile: CodexProfile): Promise<CommandResult>;
  loginCommand(home: string): string;
  /** 全プロファイルのアカウント。未起動のものは一時的なapp-serverで読み、閉じてから返す。 */
  readAllAccounts(): Promise<Array<{ id: string; name: string; account: AccountView | undefined }>>;
  readDefaultAccount(): Promise<AccountView | undefined>;
  /** プロファイルごとに開いている会話の数。 */
  conversationCounts(): ReadonlyMap<string, number>;
  /** そのプロファイルの接続を閉じる。会話か開始途中があれば閉じず理由を返す。 */
  closeConnection(profileId: string): { ok: true } | { ok: false; reason: string };
  /** 「ログインし直した」。接続を起動し直して確かめ、会話を読み込み直す。 */
  relogin(profileId: string): Promise<{ ok: boolean; message: string }>;
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

const ADD_LABEL = '$(add) 新しいプロファイルを追加';

function label(profile: { name: string }): string {
  return sanitizeInlineText(profile.name, 40);
}

function describeAccount(account: AccountView | undefined): string {
  if (account === undefined) return 'ログイン状態を取得できません';
  if (!account.loggedIn) return '要ログイン';
  return account.identity ?? account.method ?? 'ログイン済み';
}

/**
 * そのプロファイルと同じアカウントの名前（既定のアカウントを含む）。未起動のものも含めて比べる。
 * 同じアカウントを複数の保存先へ入れると、片方の再認証でもう片方が巻き込まれうる。
 */
function duplicatesOf(
  target: { id: string; account: AccountView | undefined },
  all: ReadonlyArray<{ id: string; name: string; account: AccountView | undefined }>,
  defaultAccount: AccountView | undefined,
): string[] {
  const account = target.account;
  if (account === undefined) return [];
  const names: string[] = [];
  if (defaultAccount !== undefined && isSameChatgptAccount(account, defaultAccount)) {
    names.push('既定のアカウント');
  }
  for (const other of all) {
    if (
      other.id !== target.id &&
      other.account !== undefined &&
      isSameChatgptAccount(account, other.account)
    ) {
      names.push(`「${label(other)}」`);
    }
  }
  return names;
}

/** 開いている会話があれば、ログアウト・削除を断って理由を出す。 */
function refuseWhileOpen(deps: CodexProfileCommandDeps, profile: CodexProfile): boolean {
  const open = deps.conversationCounts().get(profile.id) ?? 0;
  if (open > 0) {
    void vscode.window.showErrorMessage(
      `プロファイル「${label(profile)}」の会話が${String(open)}件開いています。閉じてから操作してください。`,
    );
    return true;
  }
  return false;
}

/** ログイン用のコマンドをターミナルへ入力する。自動実行はしない。 */
async function startLogin(deps: CodexProfileCommandDeps, profile: CodexProfile): Promise<void> {
  try {
    await deps.ensureLayout(profile.homeDir, deps.defaultHome);
  } catch (e) {
    void vscode.window.showErrorMessage(`プロファイルのホームを整えられません: ${errorMessage(e)}`);
    return;
  }
  typeLoginCommand(deps.loginCommand(profile.homeDir));
  void vscode.window.showInformationMessage(
    `ターミナルにログインのコマンドを入力しました。内容を確かめて Enter で実行し、終わったら「ログインし直した」を選んでください（${label(profile)}）`,
  );
}

async function addProfile(deps: CodexProfileCommandDeps): Promise<void> {
  const name = await vscode.window.showInputBox({
    title: 'プロファイルの名前',
    prompt: '別のCodexアカウントを使う会話に付ける名前（例: 仕事用）',
    validateInput: (value) => (value.trim() === '' ? '名前を入力してください' : undefined),
  });
  if (name === undefined) return;
  // プロファイルの`config.toml`は資格情報の保存先をファイルに固定する。既定がkeyringなどの
  // 利用者には保存先が変わるので、追加の前に確かめる
  const store = await deps.defaultCredentialsStore().catch(() => undefined);
  if (store !== undefined && store !== 'file') {
    const accept = '平文で保存して追加';
    const answer = await vscode.window.showWarningMessage(
      'このプロファイルの資格情報はファイル（auth.json）に平文で保存されます。',
      {
        modal: true,
        detail: `既定の設定では資格情報の保存先が「${sanitizeInlineText(store, 40)}」ですが、プロファイルでは保存先をファイルに固定します。既定の設定は変えません。`,
      },
      accept,
    );
    if (answer !== accept) return;
  }
  const added = await deps.store.add(name.trim());
  if (!added.ok) {
    void vscode.window.showErrorMessage(`プロファイルを追加できません: ${added.reason}`);
    return;
  }
  await startLogin(deps, added.value);
}

async function relogin(deps: CodexProfileCommandDeps, profile: CodexProfile): Promise<void> {
  const result = await deps.relogin(profile.id);
  if (!result.ok) {
    void vscode.window.showWarningMessage(`Codex: ${result.message}`);
    return;
  }
  // 接続が未起動だと再ログインの確認は何も調べないので、全プロファイルとの重複をここで調べる
  const [all, defaultAccount] = await Promise.all([
    deps.readAllAccounts(),
    deps.readDefaultAccount(),
  ]);
  const self = all.find((p) => p.id === profile.id);
  if (self?.account?.loggedIn !== true) {
    void vscode.window.showWarningMessage(
      `Codex: プロファイル「${label(profile)}」のログインを確認できません（${describeAccount(self?.account)}）。「ログイン」からやり直してください。`,
    );
    return;
  }
  const dups = duplicatesOf(self, all, defaultAccount);
  if (dups.length > 0) {
    void vscode.window.showWarningMessage(
      `Codex: プロファイル「${label(profile)}」は${dups.join('・')}と同じアカウントです。別のアカウントでログインし直してください。`,
    );
    return;
  }
  void vscode.window.showInformationMessage(`Codex: ${result.message}`);
}

/**
 * 接続を閉じてよいか確かめて閉じる。開いている会話・開始途中があれば閉じずに理由を出す。
 * 古い資格情報で動く接続を残さないため、ログアウト・削除はこれを通す。
 */
function closeOrRefuse(deps: CodexProfileCommandDeps, profile: CodexProfile): boolean {
  const closed = deps.closeConnection(profile.id);
  if (closed.ok) return true;
  void vscode.window.showErrorMessage(`プロファイル「${label(profile)}」: ${closed.reason}`);
  return false;
}

async function logoutProfile(deps: CodexProfileCommandDeps, profile: CodexProfile): Promise<void> {
  if (refuseWhileOpen(deps, profile)) return;
  const logout = 'ログアウトする';
  const answer = await vscode.window.showWarningMessage(
    `プロファイル「${label(profile)}」からログアウトしますか？`,
    {
      modal: true,
      detail:
        'このプロファイルの資格情報を消します。他のVS Codeウィンドウでこのプロファイルの会話を開いていないか確かめてください。',
    },
    logout,
  );
  if (answer !== logout) return;
  // 確認の間に会話が開かれていれば止める
  if (refuseWhileOpen(deps, profile)) return;
  if (!closeOrRefuse(deps, profile)) return;
  const result = await deps.logout(profile);
  // 起動済みの接続が古い資格情報で動き続けないよう、終わった後にも閉じる
  closeOrRefuse(deps, profile);
  if (result.code === 0) {
    void vscode.window.showInformationMessage(`「${label(profile)}」からログアウトしました`);
  } else {
    void vscode.window.showErrorMessage(
      `ログアウトできませんでした（終了コード ${String(result.code)}）`,
    );
  }
}

async function removeProfile(deps: CodexProfileCommandDeps, profile: CodexProfile): Promise<void> {
  if (refuseWhileOpen(deps, profile)) return;
  const remove = '削除する';
  const answer = await vscode.window.showWarningMessage(
    `プロファイル「${label(profile)}」を削除しますか？`,
    {
      modal: true,
      // 数えられるのはこのウィンドウの会話だけなので、他のウィンドウは利用者に確かめてもらう
      detail:
        'このプロファイルのホーム（資格情報と、このプロファイルの会話の履歴）の内容は元に戻せません。共有しているskillsなどの既定のホーム側は消えません。他のVS Codeウィンドウでこのプロファイルの会話を開いていないか確かめてください。',
    },
    remove,
  );
  if (answer !== remove) return;
  // 確認の間に会話が開かれていれば止める
  if (refuseWhileOpen(deps, profile)) return;
  // 閉じられなければ消さない（動いている接続の足元を消さない）
  if (!closeOrRefuse(deps, profile)) return;
  const removed = await deps.store.remove(profile.id);
  if (!removed.ok) {
    void vscode.window.showErrorMessage(`プロファイルを削除できません: ${removed.reason}`);
  }
}

async function operateProfile(deps: CodexProfileCommandDeps, profile: CodexProfile): Promise<void> {
  const picked = await vscode.window.showQuickPick(
    [
      { label: 'ログイン', action: 'login' as const },
      { label: 'ログインし直した', action: 'relogin' as const },
      { label: 'ログアウト', action: 'logout' as const },
      { label: '削除', action: 'remove' as const },
    ],
    { title: `プロファイル: ${label(profile)}` },
  );
  if (picked === undefined) return;
  if (picked.action === 'login') await startLogin(deps, profile);
  else if (picked.action === 'relogin') await relogin(deps, profile);
  else if (picked.action === 'logout') await logoutProfile(deps, profile);
  else await removeProfile(deps, profile);
}

/** プロファイルの一覧・追加・ログイン・ログアウト・削除（Issue #2427）。 */
export async function manageCodexProfiles(deps: CodexProfileCommandDeps): Promise<void> {
  try {
    await manageProfilesNow(deps);
  } catch (e) {
    void vscode.window.showErrorMessage(`プロファイルを管理できません: ${errorMessage(e)}`);
  }
}

async function manageProfilesNow(deps: CodexProfileCommandDeps): Promise<void> {
  const profiles = await deps.store.list();
  const [accounts, defaultAccount] = await Promise.all([
    deps.readAllAccounts(),
    deps.readDefaultAccount(),
  ]);
  const items: Array<vscode.QuickPickItem & { profile?: CodexProfile }> = [];
  for (const profile of profiles) {
    const read = accounts.find((a) => a.id === profile.id) ?? {
      id: profile.id,
      name: profile.name,
      account: undefined,
    };
    const dups = duplicatesOf(read, accounts, defaultAccount);
    const dupNote = dups.length > 0 ? `（${dups.join('・')}と同じアカウント）` : '';
    items.push({
      label: label(profile),
      description: `${sanitizeInlineText(describeAccount(read.account), 80)}${dupNote}`,
      profile,
    });
  }
  items.push({ label: ADD_LABEL });
  const picked = await vscode.window.showQuickPick(items, {
    title: 'Codex: プロファイルを管理',
    placeHolder: 'プロファイルを選ぶ',
  });
  if (picked === undefined) return;
  if (picked.profile === undefined) {
    await addProfile(deps);
    return;
  }
  await operateProfile(deps, picked.profile);
}
