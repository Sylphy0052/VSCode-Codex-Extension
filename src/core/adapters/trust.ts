/** 「確認を省く」権限で、CLIごとのアダプターが共通に使う部品。 */
import type { AgentStart } from '../agent';
import type { Action, Verdict } from '../review/review';
import { showInput, type Raw } from './raw';

/** 囲いの中から見せない認証。CLIが既定で隠すのは、sshやクラウドなどの一部のファイルだけ。 */
export const HIDDEN_FILES = (
  '~/.config/gh ~/.config/glab-cli ~/.git-credentials ~/.netrc ~/.npmrc ~/.pypirc ' +
  '~/.docker/config.json ~/.kube ~/.codex/auth.json'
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

/** 1回の呼び出しに含まれる操作を全部審査し、いちばん厳しい答えを返す。審査が無ければ聞く。 */
export function reviewAll(
  { review }: Pick<AgentStart, 'review'>,
  actions: readonly Action[],
  doubt?: string,
): Verdict {
  const verdicts = actions.map(
    (action): Verdict => review?.(action, doubt) ?? { how: 'ask', reason: '' },
  );
  const pick = (test: (verdict: Verdict) => boolean): Verdict | undefined => verdicts.find(test);
  return (
    pick(({ how }) => how === 'deny') ??
    pick(({ how }) => how === 'ask') ??
    pick((verdict) => verdict.how === 'allow' && verdict.waived !== undefined) ??
    // 操作を読み取れなければ、通してよいとは言えない
    (actions.length === 0 ? { how: 'ask', reason: '何をするかを読み取れない' } : { how: 'allow' })
  );
}
