/** 利用者が事前に許した公開の範囲。設定の読み取りと、範囲に入るかの判定。 */
import { DEEDS, type Deed } from '../review/finding';

/** 設定の1件。リポジトリの名前は、そろえた形（`host/持ち主/名前`）で持つ。 */
export interface Allowed {
  repository: string;
  allow: readonly Deed[];
  /** マージ先にしてよいブランチ。PRを作るときの、マージ先にも使う。 */
  mergeInto: readonly string[];
  /** 作業ブランチのほかに、直に送ってよいブランチ。 */
  pushTo: readonly string[];
}

/** 確かめて分かった、公開の行き先。 */
export interface Facts {
  deed: Deed;
  repository: string;
  /** 送る先か、マージ先のブランチ。 */
  branches: readonly string[];
}

const WORK_BRANCH =
  /^(?:(?:feature|feat|fix|docs|chore|research|test|spike|refactor|ci|perf)\/|worktree-)./;
export const isWorkBranch = (name: string): boolean => WORK_BRANCH.test(name);

const NAME = /^(?!\.{1,2}$)[\w.-]+$/;
const DEFAULT_PORTS: Record<string, string> = { https: '443', ssh: '22' };

function tidy(host: string, path: string): string | undefined {
  const parts = path
    .replace(/^\/+|\/+$/g, '')
    .replace(/\.git$/i, '')
    .split('/');
  const isPlain = /^[\w.-]+(?::\d+)?$/.test(host) && parts.every((part) => NAME.test(part));
  return isPlain && parts.length >= 2 ? [host, ...parts].join('/').toLowerCase() : undefined;
}

/**
 * gitの送り先を、`host/持ち主/名前`にそろえる。`https://`・`ssh://`・`git@host:`を受ける。
 * ほかの形は、どこへ届くかを言えないのでundefined。`host/持ち主/名前`は、gitには手元の場所になる。
 */
export function repositoryAt(url: string): string | undefined {
  // 利用者の名前に`#`や`?`があると、gitはその前までをホストと読む。`%`は、sshでは戻してからホストを切り出す
  const [, scheme, host, port, path] =
    /^(https|ssh):\/\/(?:[\w.~+-]+(?::[\w.~+-]*)?@)?([\w.-]+)(?::(\d+))?\/(\S+)$/i.exec(url) ?? [];
  if (scheme !== undefined && host !== undefined && path !== undefined) {
    const isUsual = port === undefined || port === DEFAULT_PORTS[scheme.toLowerCase()];
    return tidy(isUsual ? host : `${host}:${port}`, path);
  }
  // gitは、予行の結果では利用者の名前を省く。`host:番号/…`は、番号がポートかを言えない
  const [, near, far] = /^(?:[\w.-]+@)?([\w.-]+):(?!\/|\d+\/)(\S+)$/.exec(url) ?? [];
  return near === undefined || far === undefined ? undefined : tidy(near, far);
}

/** 人が書いたリポジトリの名前を、`host/持ち主/名前`にそろえる。gitの送り先の形も受ける。 */
export function repositoryOf(given: string): string | undefined {
  const at = repositoryAt(given);
  if (at !== undefined) return at;
  const [, first, rest] = /^([\w-]+(?:\.[\w-]+)+(?::\d+)?)\/(\S+)$/.exec(given) ?? [];
  return first === undefined || rest === undefined ? undefined : tidy(first, rest);
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
/** 文字の並び。違う物が混じっていればundefined。 */
function words(value: unknown): string[] | undefined {
  if (value === undefined) return [];
  const isPlain = (each: unknown): each is string =>
    typeof each === 'string' && /^[^\s*?[\]]+$/.test(each);
  return Array.isArray(value) && value.every(isPlain) ? value : undefined;
}

const KEYS = new Set(['repository', 'allow', 'mergeInto', 'pushTo']);

function readOne(value: unknown): Allowed | string {
  if (!isRecord(value)) return '項目の形が違う';
  const odd = Object.keys(value).find((key) => !KEYS.has(key));
  if (odd !== undefined) return `知らない名前がある（${odd}）`;
  const { repository: given } = value;
  const repository = typeof given === 'string' ? repositoryOf(given) : undefined;
  if (repository === undefined) return '`repository`を「host/持ち主/名前」の形で書く';
  const [allow, mergeInto, pushTo] = [
    words(value['allow']),
    words(value['mergeInto']),
    words(value['pushTo']),
  ];
  const deeds = DEEDS.filter((deed) => allow?.includes(deed));
  if (allow === undefined || deeds.length === 0 || deeds.length !== new Set(allow).size) {
    return '`allow`に、push・create・mergeのどれかを書く';
  }
  if (mergeInto === undefined || pushTo === undefined) {
    return '`mergeInto`と`pushTo`には、ブランチの名前をそのまま並べる';
  }
  if (mergeInto.length === 0 && (deeds.includes('create') || deeds.includes('merge'))) {
    return 'createかmergeを許すには、`mergeInto`にマージ先のブランチを書く';
  }
  return { repository, allow: deeds, mergeInto, pushTo };
}

/** 設定を読む。読めない項目は、問題として返し、その項目では何も許さない。 */
export function readAllowed(value: unknown): { allowed: Allowed[]; problems: string[] } {
  if (value === undefined || value === null) return { allowed: [], problems: [] };
  if (!Array.isArray(value)) return { allowed: [], problems: ['項目を並べた形（[ ]）で書く'] };
  const read = value.map(readOne);
  return {
    allowed: read.filter((each) => typeof each !== 'string'),
    problems: read.flatMap((each, i) =>
      typeof each === 'string' ? [`${i + 1}番目の項目: ${each}`] : [],
    ),
  };
}

/** その操作を許した中から、書いてある名前に合うリポジトリを探す。hostを省いた名前は、持ち主から後ろを比べる。 */
export function findAllowed(
  allowed: readonly Allowed[],
  deed: Deed,
  given: string,
): string | undefined {
  const full = repositoryOf(given);
  const tail = `/${given.toLowerCase()}`;
  const mine = allowed.filter(({ allow }) => allow.includes(deed));
  return mine.find(({ repository }) =>
    full === undefined ? repository.slice(repository.indexOf('/')) === tail : repository === full,
  )?.repository;
}

/** 行き先が、許した範囲に入らない理由。 */
export function whyNotAllowed(
  allowed: readonly Allowed[],
  { deed, repository, branches }: Facts,
): string | undefined {
  const mine = allowed.filter(
    (each) => each.repository === repository && each.allow.includes(deed),
  );
  if (mine.length === 0) {
    return deed === 'push'
      ? `${repository}への\`push\`は許していない（送り元を書かずにPRを作ると、今いるブランチも送りうる）`
      : `${repository}への、この操作は許していない`;
  }
  const isIn = (branch: string): boolean =>
    deed === 'push'
      ? isWorkBranch(branch) || mine.some(({ pushTo }) => pushTo.includes(branch))
      : mine.some(({ mergeInto }) => mergeInto.includes(branch));
  const outside = branches.find((branch) => !isIn(branch));
  return outside === undefined ? undefined : `許した行き先ではない（${outside}）`;
}
