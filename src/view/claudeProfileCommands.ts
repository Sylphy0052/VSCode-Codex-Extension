import * as vscode from 'vscode';
import { profileLoginCommand } from '../claude/authEnv';
import type { ClaudeProfile, ClaudeProfileStore } from '../claude/profileStore';
import { ensureProfileLayout } from '../claude/profileLayout';
import type { AccountSnapshot } from '../provider/account';
import type { CommandResult } from '../process/commandRunner';
import { typeLoginCommand } from './loginTerminal';

/** プロファイル管理コマンドの外部依存（Issue #2427）。 */
export interface ProfileCommandDeps {
  store: ClaudeProfileStore;
  claudeHome: string;
  /** そのプロファイルの設定ディレクトリのログイン状態を読む。 */
  readAccount(profile: { configDir: string }): Promise<AccountSnapshot>;
  logout(profile: { configDir: string }): Promise<CommandResult>;
}

const ADD_LABEL = '$(add) 新しいプロファイルを追加';

function describeAccount(snapshot: AccountSnapshot): string {
  if (!snapshot.ok) return 'ログイン状態を取得できません';
  if (!snapshot.account.loggedIn) return '要ログイン';
  return snapshot.account.identity ?? 'ログイン済み';
}

/** ログイン用のコマンドをターミナルへ入力する。自動実行はしない。 */
async function startLogin(deps: ProfileCommandDeps, profile: ClaudeProfile): Promise<void> {
  await ensureProfileLayout(profile.configDir, deps.claudeHome);
  typeLoginCommand(profileLoginCommand(profile.configDir));
  void vscode.window.showInformationMessage(
    `ターミナルにログインのコマンドを入力しました。内容を確かめて Enter で実行してください（${profile.name}）`,
  );
}

async function addProfile(deps: ProfileCommandDeps): Promise<void> {
  const name = await vscode.window.showInputBox({
    title: 'プロファイルの名前',
    prompt: '別のClaudeアカウントを使う会話に付ける名前（例: 仕事用）',
    validateInput: (value) => (value.trim() === '' ? '名前を入力してください' : undefined),
  });
  if (name === undefined) return;
  const added = await deps.store.add(name.trim());
  if (!added.ok) {
    void vscode.window.showErrorMessage(`プロファイルを追加できません: ${added.reason}`);
    return;
  }
  await startLogin(deps, added.value);
}

async function operateProfile(deps: ProfileCommandDeps, profile: ClaudeProfile): Promise<void> {
  const picked = await vscode.window.showQuickPick(
    [
      { label: 'ログイン', action: 'login' as const },
      { label: 'ログアウト', action: 'logout' as const },
      { label: '削除', action: 'remove' as const },
    ],
    { title: `プロファイル: ${profile.name}` },
  );
  if (picked === undefined) return;
  if (picked.action === 'login') {
    await startLogin(deps, profile);
    return;
  }
  if (picked.action === 'logout') {
    const result = await deps.logout({ configDir: profile.configDir });
    if (result.code === 0) {
      void vscode.window.showInformationMessage(`「${profile.name}」からログアウトしました`);
    } else {
      void vscode.window.showErrorMessage(
        `ログアウトできませんでした（終了コード ${String(result.code)}）`,
      );
    }
    return;
  }
  const remove = '削除する';
  const answer = await vscode.window.showWarningMessage(
    `プロファイル「${profile.name}」を削除しますか？`,
    {
      modal: true,
      detail: 'このプロファイルの設定ディレクトリの内容は元に戻せません。',
    },
    remove,
  );
  if (answer !== remove) return;
  const removed = await deps.store.remove(profile.id);
  if (!removed.ok) {
    void vscode.window.showErrorMessage(`プロファイルを削除できません: ${removed.reason}`);
  }
}

/** プロファイルの一覧・追加・ログイン・ログアウト・削除（Issue #2427）。 */
export async function manageClaudeProfiles(deps: ProfileCommandDeps): Promise<void> {
  const profiles = await deps.store.list();
  const items: Array<vscode.QuickPickItem & { profile?: ClaudeProfile }> = [];
  for (const profile of profiles) {
    const snapshot = await deps
      .readAccount({ configDir: profile.configDir })
      .catch((): AccountSnapshot => ({ ok: false, reason: '取得に失敗しました' }));
    items.push({ label: profile.name, description: describeAccount(snapshot), profile });
  }
  items.push({ label: ADD_LABEL });
  const picked = await vscode.window.showQuickPick(items, {
    title: 'Claude Code: プロファイルを管理',
    placeHolder: 'プロファイルを選ぶ',
  });
  if (picked === undefined) return;
  if (picked.profile === undefined) {
    await addProfile(deps);
    return;
  }
  await operateProfile(deps, picked.profile);
}
