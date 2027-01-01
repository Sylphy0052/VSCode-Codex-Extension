/** 公開の操作の前後に付けてよい、読むだけのコマンド。ほかの物が付くと、確かめた後に送る中身が変わりうる。 */
import { operands } from '../review/finding';
import { readGit } from '../review/git';
import type { Step } from '../review/shell';

const set = (names: string): ReadonlySet<string> => new Set(names.split(' '));
const PLAIN = set(
  'cat head tail ls stat wc diff cmp grep egrep fgrep jq test [ echo printf true sleep pwd cut tr',
);
const GIT = set(
  'status log diff show rev-parse ls-remote rev-list for-each-ref merge-base ls-files cat-file describe',
);
const FORGE_TOPICS = set('pr mr issue run');
const FORGE_READS = set('list view checks status diff');
/** `sed`の文のうち、書き出しもほかのコマンドも動かさない形。 */
const SED =
  /^(?:[\d,$]*[pdq]|s([/|#,])(?:(?!\1)[^\\;\n]|\\.)*\1(?:(?!\1)[^\\;\n]|\\.)*\1[gpI\d]*)$/;

const isQuietSed = (args: readonly string[]): boolean => {
  const flags = args.filter((arg) => arg.startsWith('-'));
  const [script = ''] = operands(args);
  return flags.every((flag) => /^-[nEr]+$/.test(flag)) && SED.test(script);
};

function isQuiet(name: string, args: readonly string[]): boolean {
  switch (name) {
    case 'git': {
      const call = readGit(args);
      const isWriting = call.args.some((arg) => /^--(?:ou|ext-d)/.test(arg));
      return GIT.has(call.sub) && call.config.length === 0 && !isWriting;
    }
    case 'gh':
    case 'glab':
      return FORGE_TOPICS.has(args[0] ?? '') && FORGE_READS.has(args[1] ?? '');
    case 'rg':
      return !args.some((arg) => /^--(?:pre|hostname-bin)/.test(arg));
    case 'sort':
      return !args.some((arg) => /^-\w*o|^--(?:o|co)/.test(arg));
    case 'uniq':
      return operands(args).length === 0;
    case 'sed':
      return isQuietSed(args);
    default:
      return PLAIN.has(name);
  }
}

export const writesNothing = ({ writes }: Step): boolean =>
  writes.every(({ text }) => text === '/dev/null');

export function isReading(step: Step): boolean {
  const [head, ...rest] = step.words;
  if (head === undefined || head.isOpen || !writesNothing(step)) return false;
  return (
    isQuiet(
      head.text,
      rest.map(({ text }) => text),
    ) && step.inner.every(isReading)
  );
}
