/** 「確認を省く」権限で、CLIごとのアダプターが共通に使う部品。 */
import type { AgentStart } from '../agent';
import type { Action, Verdict } from '../review/review';
import { showInput, type Raw } from './raw';

/** 囲いの中から見せない認証。CLIが既定で隠すのは、sshやクラウドなどの一部のファイルだけ。 */
export const HIDDEN_FILES = (
  '~/.config/gh ~/.config/glab-cli ~/.git-credentials ~/.netrc ~/.npmrc ~/.pypirc ' +
  '~/.docker/config.json ~/.kube ~/.codex/auth.json ~/.cargo/credentials ' +
  '~/.cargo/credentials.toml ~/.gem/credentials ~/.terraform.d/credentials.tfrc.json ~/.vault-token'
).split(' ');
export const HIDDEN_NAMES = (
  'GH_TOKEN GITHUB_TOKEN GITLAB_TOKEN GLAB_TOKEN NPM_TOKEN NODE_AUTH_TOKEN ANTHROPIC_API_KEY ' +
  'OPENAI_API_KEY GEMINI_API_KEY AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN'
).split(' ');

/** 会話に残す、操作の見せ方。 */
export interface Shown {
  title: string;
  detail?: string;
}

/** 聞かずに通した操作を、後から見返せるように残す。 */
export function noteWaived(
  start: AgentStart,
  { title, detail }: Shown,
  input: Raw,
  reason: string,
  agent?: string,
): void {
  const by = agent === undefined ? {} : { agent };
  start.emit({ type: 'waived', title, detail: detail ?? showInput(input), reason, ...by });
}

/** 1回の呼び出しを読み替えた物。doubtは、審査では分からない、聞く理由。 */
export interface Asked {
  actions: Action[];
  doubt?: string;
}

/** 害の無いと分かっている操作。 */
const harmless = (name: string): Action => ({ kind: 'tool', name, isReading: true });

/** 別の場所で動かすコマンドを、そこへ移ってから動かす文にする。 */
export const inPlace = (command: string, place: string, cwd = ''): string =>
  place === '' || place === cwd ? command : `cd ${quote(place)} && ${command}`;

/** シェルの1語にする。 */
export const quote = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`;

/** 問いへの決まった返事と、止める合図（Ctrl+CとCtrl+D）。これより長い文は、命令として読まれることがある。 */
const isPlainReply = (input: string): boolean =>
  ['\u0003', '\u0004'].includes(input) || /^(?:y|n|yes|no|q|\d+)?\s*$/i.test(input);

/** 動いているコマンドへ、後から渡す文字。受け取る側がシェルとは限らないので、決まった返事のほかは聞く。 */
export const toTyping = (input: string): Asked =>
  isPlainReply(input)
    ? { actions: [harmless('input')] }
    : {
        actions: [{ kind: 'command', command: input, isContained: false }],
        doubt: '動いているコマンドへ、後から命令を渡す',
      };

/** 1回の呼び出しに含まれる操作を全部審査し、答えを1つにまとめる。審査が無ければ聞く。 */
export function reviewAll(
  { review }: Pick<AgentStart, 'review'>,
  { actions, doubt }: Asked,
): Verdict {
  // 操作を読み取れなければ、通してよいとは言えない
  const why = doubt ?? (actions.length === 0 ? '何をするかを読み取れない' : undefined);
  const ask = (action: Action, reason?: string): Verdict =>
    review?.(action, reason) ?? { how: 'ask', reason: reason ?? '' };
  const verdicts = [
    ...actions.map((action) => ask(action)),
    ...(why === undefined ? [] : [ask(harmless(''), why)]),
  ];
  const denied = verdicts.find(({ how }) => how === 'deny');
  if (denied !== undefined) return denied;
  const reasons = verdicts.flatMap((v) => (v.how === 'allow' ? v.waived : v.reason) ?? []);
  const reason = [...new Set(reasons)].filter(Boolean).join('、');
  if (verdicts.some(({ how }) => how === 'ask')) return { how: 'ask', reason };
  return reason === '' ? { how: 'allow' } : { how: 'allow', waived: reason };
}
