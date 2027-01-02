/**
 * 利用者の設定を読む。新しい設定を書いていない間は、旧版（2026.*）の設定の値を使う。
 *
 * 旧版の設定は書き換えず、写しもしない。旧版へ戻しても、戻る前の設定のまま動く。
 * 開いたリポジトリが実行ファイルを指定できないよう、利用者の設定に書いた値だけを読む。旧版の設定も、
 * 旧版と同じ範囲で package.json に載せる。載せないと、VS Codeは範囲を絞らず、WSLなどへつないだときに
 * 手元の側のパスまで届く。
 */
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import * as vscode from 'vscode';
import { readServers, type OnDemandServer } from '../core/onDemand/servers';
import { readAllowed, type Allowed } from '../core/publish/allowed';
import { DEFAULT_ENDPOINT } from '../core/webgpt/request';
import type { WorkLogPlace } from '../core/workLog';
import type { Choice, CliId } from '../shared/model';

/** 旧版の設定の名前。旧版は、Antigravityの場所もモデルも設定に持たない。 */
const OLD: Partial<Record<CliId, { path: string; model: string; effort: string }>> = {
  claude: { path: 'claude.executablePath', model: 'claude.model', effort: 'claude.effort' },
  codex: { path: 'codex.executablePath', model: 'codex.model', effort: 'codex.reasoningEffort' },
};
const OLD_AUTO_TITLE = 'agent.sessionAutoName.enabled';
const OLD_LOG = { isOn: 'agent.activityLog.enabled', folder: 'agent.activityLog.dir' };
/** 旧版が、場所を何も決めていないときに書いていた所。日報を作る側が、ここを読む。 */
const OLD_LOG_FOLDER = '~/workspace/dairy/.buffer';

const own = (): vscode.WorkspaceConfiguration => vscode.workspace.getConfiguration('agentSessions');
const oldValue = (name: string): unknown =>
  vscode.workspace.getConfiguration().inspect(name)?.globalValue;
function oldText(name: string | undefined): string | undefined {
  const value = name === undefined ? undefined : oldValue(name);
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

/** 旧版の実行ファイルの場所。相対の場所は、作業場所の中のファイルを指しうるので使わない。 */
function oldPath(cli: CliId): string | undefined {
  const path = oldText(OLD[cli]?.path);
  return path === undefined || isAbsolute(path) || !/[\\/]/.test(path) ? path : undefined;
}

/** CLIの実行ファイルの場所。書いていなければundefined。 */
export function configuredPath(cli: CliId): string | undefined {
  return own().get<string>(`${cli}.path`)?.trim() || oldPath(cli);
}

/** まだ1度も選んでいないCLIで、初めに選んでおくモデルと深さ。 */
export function firstChoice(cli: CliId): Choice {
  const model = oldText(OLD[cli]?.model);
  const effort = oldText(OLD[cli]?.effort);
  return { ...(model === undefined ? {} : { model }), ...(effort === undefined ? {} : { effort }) };
}

/** Autoモードの設定がオンか。開いたリポジトリがオンにできないよう、利用者の設定に書いた値だけを読む。 */
export const isAutoSet = (): boolean => own().inspect<boolean>('autoMode')?.globalValue === true;
export const turnAutoOff = async (): Promise<void> =>
  own().update('autoMode', undefined, vscode.ConfigurationTarget.Global);

/** 長くなった会話を、自動で引き継ぐか。初めからオンで、利用者の設定に書いた値だけで切る。旧版の設定は見ない。 */
export const isAutoHandoffOn = (): boolean =>
  own().inspect<boolean>('autoHandoff')?.globalValue !== false;

/** 事前に許した公開の範囲と、読めない項目。Autoモードと同じく、利用者の設定に書いた値だけを読む。 */
export const publishingSetting = (): { allowed: Allowed[]; problems: string[] } =>
  readAllowed(own().inspect('allowedPublishing')?.globalValue);

/** 都度起動のMCPサーバーと、読めない項目。開いたリポジトリがコマンドを起動できないよう、利用者の設定に書いた値だけを読む。 */
export const onDemandSetting = (): { servers: OnDemandServer[]; problems: string[] } =>
  readServers(own().inspect('onDemandMcp')?.globalValue);

/** WebGPTとの議論を始める前に、毎回、確認の画面で聞くか。利用者の設定に書いた値だけを読む。 */
export const isWebGptConfirmOn = (): boolean =>
  own().inspect<boolean>('webGptConfirm')?.globalValue === true;

/** WebGPTとの議論で使う、起動中のChromeの接続先。形は、始めるときに確かめる。 */
export const webGptEndpoint = (): string =>
  String(own().inspect('webGptEndpoint')?.globalValue ?? DEFAULT_ENDPOINT);

/** 会話の題を、最初の応答の後に短い題へ替えるか。 */
export function isAutoTitleOn(): boolean {
  const set = own().inspect<boolean>('autoTitle');
  const isSet = [set?.workspaceFolderValue, set?.workspaceValue, set?.globalValue].some(
    (value) => value !== undefined,
  );
  return (isSet ? own().get('autoTitle') : oldValue(OLD_AUTO_TITLE)) !== false;
}

/**
 * 日報の記録を書く場所。利用者の設定に書いた値だけを読む。空と書いてあれば、旧版でオンにしていても書かない。
 * 相対の場所は、どこを指すかがウィンドウで変わるので使わない。
 */
export function workLogPlace(): WorkLogPlace {
  const set = own().inspect('workLogFolder')?.globalValue;
  if (set !== undefined) {
    if (typeof set !== 'string') return { problem: `${LOG_NAME}が文字列ではない` };
    return set.trim() === '' ? {} : placeOf(set.trim(), LOG_NAME);
  }
  if (oldValue(OLD_LOG.isOn) !== true) return {};
  const old = oldText(OLD_LOG.folder);
  if (old !== undefined) return placeOf(old, `旧版の設定 ${OLD_LOG.folder}`);
  const shared = process.env['DAILY_BUFFER_DIR']?.trim();
  return placeOf(shared || OLD_LOG_FOLDER, '環境変数 DAILY_BUFFER_DIR');
}
const LOG_NAME = '設定 agentSessions.workLogFolder';

/** name: 場所を決めた物の名前。使えないときに知らせる。 */
function placeOf(path: string, name: string): WorkLogPlace {
  const folder = /^~(?:[\\/]|$)/.test(path) ? join(homedir(), path.slice(1)) : path;
  return isAbsolute(folder)
    ? { folder }
    : { problem: `${name}が相対の場所になっている（${path}）。「/」か「~/」で始まる場所を書く` };
}
