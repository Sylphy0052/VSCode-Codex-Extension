/**
 * 利用者の設定を読む。新しい設定を書いていない間は、旧版（2026.*）の設定の値を使う。
 *
 * 旧版の設定は書き換えず、写しもしない。旧版へ戻しても、戻る前の設定のまま動く。
 * 旧版の設定は、この版では登録していないので、VS Codeが範囲を絞らない。作業場所の設定まで読むと、
 * 開いたリポジトリが実行ファイルを指定できてしまうため、利用者の設定に書いた値だけを読む。
 */
import * as vscode from 'vscode';
import type { Choice, CliId } from '../shared/model';

/** 旧版の設定の名前。旧版は、Antigravityの場所もモデルも設定に持たない。 */
const OLD: Partial<Record<CliId, { path: string; model: string; effort: string }>> = {
  claude: { path: 'claude.executablePath', model: 'claude.model', effort: 'claude.effort' },
  codex: { path: 'codex.executablePath', model: 'codex.model', effort: 'codex.reasoningEffort' },
};
const OLD_AUTO_TITLE = 'agent.sessionAutoName.enabled';

const own = (): vscode.WorkspaceConfiguration => vscode.workspace.getConfiguration('agentSessions');
const oldValue = (name: string): unknown =>
  vscode.workspace.getConfiguration().inspect(name)?.globalValue;
function oldText(name: string | undefined): string | undefined {
  const value = name === undefined ? undefined : oldValue(name);
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

/** CLIの実行ファイルの場所。書いていなければundefined。 */
export function configuredPath(cli: CliId): string | undefined {
  return own().get<string>(`${cli}.path`)?.trim() || oldText(OLD[cli]?.path);
}

/** まだ1度も選んでいないCLIで、初めに選んでおくモデルと深さ。 */
export function firstChoice(cli: CliId): Choice {
  const model = oldText(OLD[cli]?.model);
  const effort = oldText(OLD[cli]?.effort);
  return { ...(model === undefined ? {} : { model }), ...(effort === undefined ? {} : { effort }) };
}

/** 会話の題を、最初の応答の後に短い題へ替えるか。 */
export function isAutoTitleOn(): boolean {
  const set = own().inspect<boolean>('autoTitle');
  const isSet = [set?.workspaceFolderValue, set?.workspaceValue, set?.globalValue].some(
    (value) => value !== undefined,
  );
  return (isSet ? own().get('autoTitle') : oldValue(OLD_AUTO_TITLE)) !== false;
}
