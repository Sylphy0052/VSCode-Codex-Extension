/** GitHubとGitLabのコマンド（gh・glab）のうち、利用者に聞く物。知らない操作は聞く。 */
import {
  hasLong,
  hasShort,
  irreversible,
  operands,
  publish,
  security,
  unclear,
  values,
  type Finding,
} from './finding';

const FIELDS = ['-F', '-f', '--field', '--raw-field', '--form', '--input'];
const TAKING =
  '-R --repo --hostname -X --method -H --header -q --jq -t --template --cache -p --preview'.split(
    ' ',
  );
/** 読むだけの操作。どの対象でも同じ意味になる物だけを挙げる。 */
const READS = new Set(
  (
    'list ls view show status diff checks download watch verify trace get lint search browse ' +
    'clone checkout co set-default'
  ).split(' '),
);
const READ_TOPICS = new Set('search status browse help version completion'.split(' '));
/** IssueとPRへ文を書く操作。書き直せるので、中の認証情報だけを確かめて通す。 */
const TEXTS: Record<string, ReadonlySet<string>> = {
  issue: new Set(
    (
      'create new comment note edit update close reopen pin unpin lock unlock develop ' +
      'subscribe unsubscribe'
    ).split(' '),
  ),
  pr: new Set(
    (
      'comment note edit update close reopen ready review lock unlock approve revoke rebase ' +
      'subscribe unsubscribe'
    ).split(' '),
  ),
  label: new Set('create edit clone'.split(' ')),
};
const SETTINGS =
  /^(?:secret|variable|ssh-key|gpg-key|deploy-key|token|securefile|alias|extension|config|ruleset)$/;
/** IssueとPRの、文だけを書くapiの場所。PRそのものは、行き先のブランチも変えられるので含めない。 */
const TEXT_PATH =
  /^(?:https:\/\/api\.github\.com)?\/?(?:repos\/[\w.-]+\/[\w.-]+|projects\/[\w.:%-]+)\/(?:issues(?:\/\d+)?|(?:issues|pulls|merge_requests)\/(?:\d+\/)?(?:comments|notes|labels|discussions)(?:\/\w+)?(?:\/(?:replies|notes))?)$/;

export interface ForgeText {
  /** 送る文と、送るファイルの場所。 */
  text: string;
  files: string[];
}
export interface ForgeReview {
  findings: Finding[];
  /** 送る前に、認証情報が無いかを確かめる文。 */
  sending?: ForgeText;
}
const ask = (...findings: Finding[]): ForgeReview => ({ findings });

function sendingOf(args: readonly string[], isApi: boolean): ForgeText {
  const files = values(args, '--body-file', '--description-file', '--notes-file', '--input');
  // 文を書く操作の`-F`は本文のファイル、apiの`-F`は項目の指定
  if (!isApi) files.push(...values(args, '-F'));
  else {
    files.push(
      ...values(args, ...FIELDS).flatMap((field) => /^[^=]*=@(.+)$/s.exec(field)?.[1] ?? []),
    );
  }
  return { text: args.join('\n'), files: files.filter((file) => file !== '') };
}

/** apiの指定のうち、値を取らない物。 */
const API_SWITCHES = new Set('-i --include --paginate --slurp --silent --verbose'.split(' '));
const API_TAKING = [...TAKING, ...FIELDS, '-o', '--output'];
const isApiFlag = (arg: string): boolean =>
  API_TAKING.some((name) =>
    name.startsWith('--') ? arg === name || arg.startsWith(`${name}=`) : arg.startsWith(name),
  );

function reviewApi(given: readonly string[]): ForgeReview {
  // `-iX DELETE`のようなまとめ書きを、1つずつに分ける
  const args = given.flatMap((arg) => {
    const [, rest] = /^-i+([^i].*)$/s.exec(arg) ?? [];
    return rest === undefined ? [arg] : ['-i', `-${rest}`];
  });
  const paths = operands(args, API_TAKING);
  const isOdd = args.some((arg, i) => {
    const isValue = API_TAKING.includes(args[i - 1] ?? '');
    return (
      !isValue && /^-./.test(arg) && !API_SWITCHES.has(arg.split('=')[0] ?? '') && !isApiFlag(arg)
    );
  });
  if (isOdd || paths.length !== 1) return ask(unclear('apiの指定を読めない'));
  if (values(args, '-H', '--header').some((header) => /method-override/i.test(header))) {
    return ask(publish('GitHubかGitLabを書き換える（api）'));
  }
  const [path = ''] = paths.map((each) => each.replace(/[?#].*$/s, ''));
  const isSending = values(args, ...FIELDS).length > 0;
  // 2回書くと後の方が効くが、読み違えないよう、1つでも書き換える物があれば書き換えとみなす
  const asked = values(args, '-X', '--method').map((method) => method.toUpperCase());
  const writing = asked.filter((method) => method !== 'GET' && method !== 'HEAD');
  const method = writing.find((m) => m === 'DELETE') ?? writing[0] ?? asked[0];
  if (/^\/?graphql$/.test(path)) {
    const queries = values(args, ...FIELDS).filter((field) => field.startsWith('query='));
    const isRead =
      queries.length > 0 &&
      queries.every(
        (query) => /^query=\s*(?:query\b|\{)/.test(query) && !/\bmutation\b/.test(query),
      );
    return isRead ? ask() : ask(publish('GitHubかGitLabを書き換える（GraphQL）'));
  }
  if (writing.length === 0 && (method !== undefined || !isSending)) return ask();
  if (method === 'DELETE') return ask(irreversible('GitHubかGitLabの物を消す（api）'));
  // `?body=…`は本文として届くが、符号にした字を読み違えうるので、付いていれば聞く
  if (TEXT_PATH.test(paths[0] ?? '') && !path.includes('..'))
    return { findings: [], sending: sendingOf(args, true) };
  return ask(publish(`GitHubかGitLabを書き換える（api ${method ?? 'POST'}）`));
}

function reviewAction(topic: string, action: string, said: string, rest: string[]): ForgeReview {
  if (SETTINGS.test(topic)) return ask(security(`秘密か設定を変える（${said}）`));
  if (/^(?:delete|remove|rm)$/.test(action)) {
    return ask(irreversible(`GitHubかGitLabの物を消す（${said}）`));
  }
  // 承認は、マージの条件を外す
  const isApproving =
    action === 'approve' ||
    (action === 'review' &&
      (hasLong(rest, '--approve', '--approve') || hasShort(rest, 'a', 'bFR')));
  if (topic === 'pr' && isApproving) return ask(publish('PRを承認する'));
  if (Object.hasOwn(TEXTS, topic) && TEXTS[topic]?.has(action) === true) {
    const isDeleting =
      hasLong(rest, '--delete-branch', '--delete') ||
      hasLong(rest, '--remove-source-branch', '--remove-s') ||
      (action === 'close' && hasShort(rest, 'd', 'cR'));
    return {
      findings: isDeleting ? [irreversible('リモートのブランチを消す')] : [],
      sending: sendingOf(rest, false),
    };
  }
  if (topic === 'pr' && /^(?:create|new|for)$/.test(action))
    return ask(publish('PRを作る', 'create'));
  if (topic === 'pr' && /^(?:merge|accept)$/.test(action))
    return ask(publish('マージする', 'merge'));
  if (/^(?:run|workflow|ci|pipeline|job|schedule)$/.test(topic)) {
    return ask(publish(`リモートの処理を動かすか止める（${said}）`));
  }
  if (/^(?:release|repo|gist)$/.test(topic)) {
    return ask(publish(`公開している物を変える（${said}）`));
  }
  return ask(unclear(`知らない操作（${said}）`));
}

const SAME: Record<string, string> = { mr: 'pr', project: 'repo', snippet: 'gist' };

/** isFedは、xargsなどが後ろへ語を足すか。 */
export function reviewForge(name: string, args: readonly string[], isFed = false): ForgeReview {
  const [first = '', action = ''] = operands(args, TAKING);
  const topic = Object.hasOwn(SAME, first) ? (SAME[first] ?? first) : first;
  const isWriting = Object.hasOwn(TEXTS, topic) && TEXTS[topic]?.has(action) === true;
  if (isFed && (action === '' || topic === 'api' || isWriting))
    return ask(unclear('渡される語が読めない'));
  // 値としての`--help`（`--body --help`など）は、使い方を出さずに動く
  const isHelp = args.at(-1) === '--help' && args.slice(0, -1).every((arg) => !arg.startsWith('-'));
  if (topic === '' || READ_TOPICS.has(topic) || isHelp) return ask();
  const rest = args.slice(args.indexOf(first) + 1);
  if (topic === 'api') return reviewApi(rest);
  const said = [name, first, action].filter((word) => word !== '').join(' ');
  if (topic === 'auth') {
    const isSafe =
      action === 'status' && !hasShort(rest, 't', 'h') && !hasLong(rest, '--show-token', '--sh');
    return isSafe ? ask() : ask(security(`ログインの情報を扱う（${said}）`));
  }
  if (action === '' || READS.has(action)) return ask();
  return reviewAction(topic, action, said, rest);
}
