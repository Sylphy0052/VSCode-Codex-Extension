/**
 * Claude Codeの「確認を省く」権限。コマンドを囲い（CLIのsandbox）の中で動かし、外で動かす物だけを審査する。
 *
 * 囲いは、会話の途中でも設定で入れ外しできる（2.1.358で確かめた）。囲いの外のコマンドは、`permissions.ask`の
 * `Bash`で必ずこちらへ聞かせる。利用者の設定で許してあっても聞いてくる。
 */
import { accessSync, constants } from 'node:fs';
import { delimiter, join } from 'node:path';
import type { Action } from '../review/review';
import { isHarmless, isWriter, type Input } from './claudeTools';
import { record, text, type Raw } from './raw';
import { isReadTool } from './readOnly';

/** 囲いの外で動かし、必ず聞かせるコマンド。 */
const OUTSIDE = ['git push *', 'git fetch *', 'git pull *', 'gh *', 'glab *'];
/** 囲いの中から届く相手。依存の取得だけに絞る。 */
const REACHABLE = [
  'registry.npmjs.org',
  'registry.yarnpkg.com',
  'pypi.org',
  'files.pythonhosted.org',
];
const UNREACHABLE = ['github.com', '*.github.com', 'gitlab.com', '*.gitlab.com'];

/** 囲いの中から見せない認証。CLIが既定で隠すのは、sshやクラウドなどの一部のファイルだけ。 */
const HIDDEN_FILES = (
  '~/.config/gh ~/.config/glab-cli ~/.git-credentials ~/.netrc ~/.npmrc ~/.pypirc ' +
  '~/.docker/config.json ~/.kube ~/.codex/auth.json'
).split(' ');
const HIDDEN_NAMES = (
  'GH_TOKEN GITHUB_TOKEN GITLAB_TOKEN GLAB_TOKEN NPM_TOKEN NODE_AUTH_TOKEN ANTHROPIC_API_KEY ' +
  'OPENAI_API_KEY GEMINI_API_KEY AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN'
).split(' ');

export const TRUST_ON: Raw = {
  permissions: { ask: ['Bash'] },
  sandbox: {
    enabled: true,
    // 囲いを作れないときに、囲い無しで動かさない
    failIfUnavailable: true,
    autoAllowBashIfSandboxed: true,
    excludedCommands: OUTSIDE,
    credentials: {
      files: HIDDEN_FILES.map((path) => ({ path, mode: 'deny' })),
      envVars: HIDDEN_NAMES.map((name) => ({ name, mode: 'deny' })),
    },
    network: {
      strictAllowlist: true,
      allowedDomains: REACHABLE,
      deniedDomains: UNREACHABLE,
    },
  },
};
export const TRUST_OFF: Raw = { permissions: null, sandbox: null };

const hasCommand = (name: string): boolean =>
  (process.env['PATH'] ?? '').split(delimiter).some((folder) => {
    try {
      accessSync(join(folder, name), constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });

/** この計算機で囲いを使えない理由。 */
export function whyNoBox(
  platform: string = process.platform,
  has: (name: string) => boolean = hasCommand,
): string | undefined {
  if (platform === 'win32') return 'Windowsでは、コマンドを囲いの中で動かせない（WSLなら使える）';
  if (platform !== 'linux') return undefined;
  const missing = ['bwrap', 'socat'].filter((name) => !has(name));
  return missing.length === 0 ? undefined : `囲いに要る${missing.join('と')}が入っていない`;
}

/** 効いている設定を見て、確認を省けない理由。囲いが効いたと確かめるまで、審査では通さない。 */
export function whyNotTrust(effective: Raw): string | undefined {
  const sandbox = record(effective['sandbox']);
  const ask = record(effective['permissions'])['ask'];
  if (sandbox['enabled'] !== true || sandbox['failIfUnavailable'] !== true) {
    return '囲いを入れられなかった';
  }
  if (!Array.isArray(ask) || !ask.includes('Bash')) return '囲いの外のコマンドを聞かせられなかった';
  if (Object.hasOwn(record(effective['hooks']), 'PermissionRequest')) {
    return '設定に、許可を代わりに答えるフック（PermissionRequest）がある。審査より先に許すことがある';
  }
  return undefined;
}

/** 道具の呼び出しを、審査に掛ける操作に読み替える。 */
export function toAction(name: string, input: Input, isBoxed: boolean): Action {
  const command = input['command'];
  if ((name === 'Bash' || name === 'Monitor') && typeof command === 'string') {
    const isContained = isBoxed && input['dangerouslyDisableSandbox'] !== true;
    return { kind: 'command', command, isContained };
  }
  const path = text(input['file_path'] ?? input['notebook_path'] ?? input['path']);
  if (isWriter(name)) return { kind: 'file', path, isWriting: true };
  if (path !== '' && /^(?:Read|Grep|Glob|LS|NotebookRead)$/.test(name)) {
    return { kind: 'file', path, isWriting: false };
  }
  const [, server = '', ...tool] = name.startsWith('mcp__') ? name.split('__') : [];
  const isReading = isHarmless(name) || (server !== '' && isReadTool(server, tool.join('__')));
  return { kind: 'tool', name, isReading };
}
