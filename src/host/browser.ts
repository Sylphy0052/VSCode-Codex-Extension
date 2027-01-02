/** HTMLの資料を普段のブラウザーで開く。場所をクリップボードへ写す。 */
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { env as hostEnv } from 'node:process';
import { promisify } from 'node:util';
import { env, Uri } from 'vscode';
import { findCommand } from '../core/adapters/command';
import { findForBrowser, findToCopy } from '../core/viewer/browse';
import { isWsl } from './place';

const run = promisify(execFile);
const LAUNCH_MS = 10_000;
const CONVERT_MS = 3_000;
const URL_NAME = 'AGENT_SESSIONS_HTML_URL';
/** 下の文が、既定のブラウザーを見つけられないときに返す番号。 */
const NO_BROWSER = 3;
const SYSTEM_SHELL = 'System32/WindowsPowerShell/v1.0/powershell.exe';

/**
 * 既定のブラウザーを、Windowsの関連付けから調べて起動する。`file:`をそのまま開くと、HTMLに結び付けたエディターが
 * 開くことがある。URLはコマンドの文に入れず、環境変数から読む。
 */
const SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$userChoice = 'HKCU:\Software\Microsoft\Windows\Shell\Associations\UrlAssociations\https\UserChoice'
$progId = (Get-ItemProperty -LiteralPath $userChoice -ErrorAction SilentlyContinue).ProgId
if (!$progId) { $progId = 'https' }
$commandKey = 'Registry::HKEY_CLASSES_ROOT\' + $progId + '\shell\open\command'
$key = Get-Item -LiteralPath $commandKey -ErrorAction SilentlyContinue
if (!$key) { exit ${NO_BROWSER} }
$command = $key.GetValue('')
if ($command -notmatch '^\s*(?:"(?<exe>[^"\r\n]+\.exe)"|(?<exe>[^"\r\n]+?\.exe))(?=\s|$)') { exit ${NO_BROWSER} }
$browser = $Matches['exe']
if ($browser -match '^[^\\/:]+\.exe$') {
  $appPath = ':\Software\Microsoft\Windows\CurrentVersion\App Paths\' + $browser
  $entry = Get-Item -LiteralPath ('HKCU' + $appPath), ('HKLM' + $appPath) -ErrorAction SilentlyContinue |
    Select-Object -First 1
  if ($entry) { $browser = ([string]$entry.GetValue('')).Trim('"') }
}
if ($browser -notmatch '^(?:[a-z]:[\\/]|\\\\[^\\]+\\[^\\]+\\).+\.exe$') { exit ${NO_BROWSER} }
Start-Process -FilePath $browser -ArgumentList ('"' + $env:${URL_NAME} + '"')
`.trim();

/** 利用者の手元のブラウザーを起動できる環境か。SSHやコンテナーの中からは、手元のファイルにならない。 */
export function canBrowse(): boolean {
  return env.remoteName === undefined || env.remoteName === 'wsl';
}

const INSTEAD = '「パスをコピー」で写した場所をブラウザーに貼る';
const UNSURE = `ブラウザーの起動を確かめられなかった。開かなければ、${INSTEAD}`;

/** 応答に書いてある資料を、ブラウザーで開く。開けなければ、その理由を返す。 */
export async function browse(
  written: string,
  cwd: string | undefined,
  waitMs = LAUNCH_MS,
): Promise<string | undefined> {
  if (!canBrowse()) return 'この環境からは、手元のブラウザーを起動できない';
  const found = findForBrowser(written, { cwd, isWsl: isWsl() });
  if ('refusal' in found) return found.refusal;
  const { path } = found;
  try {
    if (isWsl()) return await launch(fileUrl(await toWindows(path, '-m')), waitMs);
    if (process.platform === 'win32')
      return await launch(fileUrl(path.replaceAll('\\', '/')), waitMs);
    const isOpened = await within(waitMs, env.openExternal(Uri.file(path)));
    if (isOpened === undefined) return UNSURE;
    return isOpened ? undefined : `ブラウザーを起動できなかった。${INSTEAD}`;
  } catch (error) {
    return `ブラウザーを起動できなかった: ${reasonOf(error)}。${INSTEAD}`;
  }
}

/** 資料の場所をクリップボードへ写す。できなければ、その理由を返す。 */
export async function copyPlace(
  written: string,
  cwd: string | undefined,
): Promise<string | undefined> {
  const found = findToCopy(written, { cwd, isWsl: isWsl() });
  if ('refusal' in found) return found.refusal;
  const { path, isLocal } = found;
  try {
    // 貼る先は、Windowsのブラウザーやエクスプローラー
    await env.clipboard.writeText(isLocal && isWsl() ? await toWindows(path, '-w') : path);
    return undefined;
  } catch (error) {
    return `パスをコピーできなかった: ${reasonOf(error)}`;
  }
}

/** -m: `C:/a`の形。-w: `C:\a`の形。 */
async function toWindows(path: string, form: '-m' | '-w'): Promise<string> {
  try {
    const { stdout } = await run('wslpath', [form, path], { timeout: CONVERT_MS });
    return stdout.replace(/\r?\n$/, '');
  } catch (error) {
    throw new Error('場所をWindowsの書き方に直せなかった', { cause: error });
  }
}

/** 時間までに終わらなければundefined。頼んだ事は止めない。 */
async function within<T>(ms: number, asked: Thenable<T>): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<undefined>((done) => (timer = setTimeout(() => done(undefined), ms)));
  try {
    return await Promise.race([asked, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** `C:/a b.html` か `//機械名/共有/a.html` を、`file:`のURLにする。 */
function fileUrl(path: string): string {
  const isShare = path.startsWith('//');
  const [first = '', ...rest] = (isShare ? path.slice(2) : path).split('/');
  return `file://${isShare ? '' : '/'}${[first, ...rest.map(encodeURIComponent)].join('/')}`;
}

function powershell(): string {
  if (!isWsl()) return join(hostEnv['SystemRoot'] ?? 'C:\\Windows', SYSTEM_SHELL);
  return findCommand('powershell.exe') ?? `/mnt/c/Windows/${SYSTEM_SHELL}`;
}

async function launch(url: string, waitMs: number): Promise<string | undefined> {
  const names = [hostEnv['WSLENV'], `${URL_NAME}/w`].filter((each) => (each ?? '') !== '');
  const vars = { ...hostEnv, [URL_NAME]: url, ...(isWsl() ? { WSLENV: names.join(':') } : {}) };
  try {
    await run(powershell(), ['-NoProfile', '-NonInteractive', '-Command', SCRIPT], {
      env: vars,
      timeout: waitMs,
      windowsHide: true,
    });
    return undefined;
  } catch (error) {
    // 止めた後に、ブラウザーが開くこともある
    if ((error as { killed?: boolean }).killed === true) return UNSURE;
    throw error;
  }
}

/** 出力には、動かした文が丸ごと入る。画面には、短い理由だけを出す。 */
function reasonOf(error: unknown): string {
  const { code } = error as { code?: unknown };
  if (code === NO_BROWSER) return '既定のブラウザーが見つからない';
  if (code === 'ENOENT') return 'PowerShellが見つからない';
  if (typeof code === 'number') return `PowerShellが失敗した（番号${code}）`;
  return error instanceof Error ? error.message : String(error);
}
