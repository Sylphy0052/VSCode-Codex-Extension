/**
 * CLIの外で動くジョブ（GitHubのCI）の、見張り。止めてもジョブは動き続けるので、終わりを待たずに引き継ぎ、
 * 引き継ぎ先に見張り直させる。
 *
 * 取り違えると、作業の本体を止めてしまう。知っている見張りが1つだけあり、ほかは読むだけのコマンドだと
 * 分かる物に限る。AIには決めさせない。読めない物は、見張りとみなさずに終わりを待つ。
 */
import type { BackgroundTask } from '../agent';
import { isReading, readsNothing, writesNothing } from '../publish/reading';
import { parse, type Step } from '../review/shell';

/** 見張っている物。どれも、決まった形の字だけでできている。別のホストの物は、見せる先を選べてしまうので受けない。 */
export interface Watch {
  kind: 'run' | 'checks';
  /** 実行の番号か、PRの番号かURL。 */
  target: string;
  /** コマンドに書いてあったリポジトリ。 */
  repo?: string;
  /** 必須のチェックだけを見ていたか。 */
  isRequired?: true;
}

const RUN = /^\d{1,20}$/;
/** github.comの、持ち主とリポジトリの名前。長さは、GitHubが許す上限にそろえる。 */
const NAME = String.raw`[A-Za-z0-9][A-Za-z0-9-]{0,38}/(?!\.{1,2}(?![\w.-]))[\w.-]{1,100}`;
const PULL = new RegExp(String.raw`^(?:\d{1,10}|https://github\.com/${NAME}/pull/\d{1,10})$`);
const REPO = new RegExp(`^${NAME}$`);
const SECONDS = /^\d{1,5}$/;
/** これより長い文は読まない。見張りは短く、見回りのたびに読むため。 */
const MAX_COMMAND = 4_000;
const LIMIT = /^\d{1,6}[smhd]?$/;

/** 見張りの種類ごとの、対象の形と、付いていてよい指定。 */
const FORMS = {
  run: { target: RUN, flags: new Set(['--exit-status', '--compact']) },
  checks: { target: PULL, flags: new Set(['--watch', '--required', '--fail-fast']) },
};

/** `gh`より後ろの語を読む。知らない語が1つでもあればundefined。 */
function readGh([group, verb, ...args]: readonly string[]): Watch | undefined {
  const isRun = group === 'run' && verb === 'watch';
  // `--watch`の無い`gh pr checks`は、1回見るだけで終わる
  if (!isRun && !(group === 'pr' && verb === 'checks' && args.includes('--watch'))) {
    return undefined;
  }
  const kind = isRun ? 'run' : 'checks';
  const form = FORMS[kind];
  let [target, repo]: (string | undefined)[] = [];
  // `--fail-fast=1`のような、値の付いたほかの指定は、知らない語として断る
  const words = args.flatMap((arg) => /^(--(?:interval|repo))=(.*)$/.exec(arg)?.slice(1) ?? [arg]);
  for (let at = 0; at < words.length; at += 1) {
    const word = words[at] ?? '';
    if (word === '--interval' || word === '-i') {
      at += 1;
      if (!SECONDS.test(words[at] ?? '')) return undefined;
    } else if (word === '--repo' || word === '-R') {
      at += 1;
      repo = words[at] ?? '';
      if (!REPO.test(repo)) return undefined;
    } else if (!form.flags.has(word)) {
      if (target !== undefined || !form.target.test(word)) return undefined;
      target = word;
    }
  }
  if (target === undefined) return undefined;
  return {
    ...{ kind, target },
    ...(repo === undefined ? {} : { repo }),
    ...(words.includes('--required') ? { isRequired: true } : {}),
  };
}

/** 動かすまで決まらない語（変数、ファイル名へ広がる記号、`{a,b}`）があるか。 */
const isVague = ({ words }: Step): boolean =>
  words.some(({ isOpen, isBraced }) => isOpen || isBraced === true);

function readStep(step: Step): Watch | undefined {
  if (isVague(step) || step.inner.length > 0 || step.inputs.length > 0) return undefined;
  if (!writesNothing(step) || !readsNothing(step)) return undefined;
  const words = step.words.map(({ text }) => text);
  if (words[0] === 'timeout' && LIMIT.test(words[1] ?? '')) words.splice(0, 2);
  return words[0] === 'gh' ? readGh(words.slice(1)) : undefined;
}

/**
 * GitHubの状態を1回見るだけか。公開と一緒に動かす物と違い、止めて困らなければよいので、`--jq`の文は問わない。
 * 変数は、見る先が変わるだけなので受ける。ただし`gh pr checks`は、`--watch`が付くと見張りになるので受けない。
 */
function isLook(step: Step): boolean {
  const [name, group, verb, ...args] = step.words.map(({ text }) => text);
  return (
    name === 'gh' &&
    /^(?:run|pr)$/.test(group ?? '') &&
    /^(?:view|list|checks)$/.test(verb ?? '') &&
    // 読めなかった見張りを取り違えると、待っていたことが引き継ぎ先に伝わらない
    !(verb === 'checks' && (isVague(step) || args.some((arg) => /^--watch(?:=|$)/.test(arg)))) &&
    step.inner.length === 0 &&
    writesNothing(step) &&
    readsNothing(step)
  );
}

/** コマンドの全体が、知っている見張りか。 */
export function readWatch(command: string): Watch | undefined {
  if (command.length > MAX_COMMAND) return undefined;
  const { steps, isBroken, isOdd } = parse(command);
  if (isBroken || isOdd) return undefined;
  const watches = steps.flatMap((step) => readStep(step) ?? []);
  const [watch] = watches;
  if (watches.length !== 1) return undefined;
  const isHarmless = (step: Step): boolean =>
    readStep(step) !== undefined || isReading(step) || isLook(step);
  return steps.every(isHarmless) ? watch : undefined;
}

const watchOf = ({ command }: BackgroundTask): Watch | undefined =>
  command === undefined ? undefined : readWatch(command);

const isPlaceless = ({ kind, target, repo }: Watch): boolean =>
  kind === 'checks' && repo === undefined && /^\d+$/.test(target);

/** 終わりを待つ必要のある作業。 */
export const withoutWatches = (tasks: readonly BackgroundTask[]): BackgroundTask[] =>
  tasks.filter((task) => watchOf(task) === undefined);

/**
 * 残っている物が全部見張りなら、その中身。ほかの作業があればundefined。
 * count: CLIが数えた、残っている作業の数。中身の分からない物があれば、tasksより多い。
 */
export function watchesIn(count: number, tasks: readonly BackgroundTask[]): Watch[] | undefined {
  const found = tasks.flatMap((task) => watchOf(task) ?? []);
  if (found.length !== count) return undefined;
  // 番号だけのPRは、動かした場所のリポジトリの物。2つあると、同じPRかどうかが分からない
  if (found.filter(isPlaceless).length > 1) return undefined;
  const keys = found.map((watch) => JSON.stringify(watch));
  return found.filter((_, index) => keys.indexOf(keys[index] ?? '') === index);
}

/** 引き継ぎ先への頼み。1つの見張りを1行にする。 */
export function describeWatch({ kind, target, repo, isRequired }: Watch): string {
  const where = `${repo === undefined ? '' : ` -R ${repo}`}${isRequired === true ? ' --required' : ''}`;
  const [name, look, wait] =
    kind === 'run'
      ? [
          'GitHub Actionsの実行',
          `gh run view ${target}${where} --json status,conclusion,url,jobs`,
          `gh run watch ${target}${where} --exit-status`,
        ]
      : ['PRのCI', `gh pr checks ${target}${where}`, `gh pr checks ${target}${where} --watch`];
  const unsure =
    repo === undefined && !target.startsWith('https:')
      ? '。リポジトリの指定は無かったので、前の会話で見ていた物かを確かめる'
      : '';
  return `${name} ${target}: 今の状態は \`${look}\`、見張りは \`${wait}\`${unsure}`;
}
