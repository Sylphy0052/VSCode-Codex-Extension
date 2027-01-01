/** PR・MRの作成とマージの、行き先と送る文を確かめる。 */
import { existsSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { record, text, type Raw } from '../adapters/raw';
import { isCredential } from '../review/paths';
import { placeOf, whyNotSend } from '../review/review';
import { isWorkBranch, repositoryAt, type Facts } from './allowed';
import { refuseMovers, Unsure, type Desk } from './desk';
import { isOn, one, readFlags, type Flags } from './flags';
import type { Arg, Deal } from './form';
import { branchOf, inspectPush, remoteOf, settingsOf } from './push';

export type ForgeDeal = Deal & { tool: 'gh' | 'glab'; deed: 'create' | 'merge' };
export const isForgeDeal = (deal: Deal): deal is ForgeDeal => deal.tool !== 'git';

export const flagsOf = ({ tool, deed, args }: ForgeDeal): Flags =>
  readFlags(`${tool} ${deed}`, args);

const hostOf = (repository: string): string => repository.slice(0, repository.indexOf('/'));

/** 手元のリモートが全部同じリポジトリなら、その名前。違う物があると、どれが使われるかを言えない。 */
async function ownRepository(desk: Desk): Promise<string> {
  const urls = (await desk.git(['remote', '-v']))
    .split('\n')
    .flatMap((line) => /^[^\t]+\t(.+) \((?:fetch|push)\)$/.exec(line)?.[1] ?? []);
  const [first, ...more] = new Set(urls.map(repositoryAt));
  if (first === undefined || more.length > 0) {
    throw new Unsure('手元のリモートから、リポジトリを1つに決められない');
  }
  // `gh repo set-default`などで、別のリポジトリを選んであることがある
  const isMoved = (await settingsOf(desk)).some(
    ({ name, value }) =>
      /\.(?:gh|glab)-resolved[\w-]*$/i.test(name) &&
      !/^(?:base|head)$/.test(value) &&
      !first.endsWith(`/${value.toLowerCase()}`),
  );
  if (isMoved) throw new Unsure('ghかglabに、別のリポジトリを選んである');
  return first;
}

/** マージする物が、番号でもブランチの名前でもなく、URLで書いてあるときのリポジトリ。 */
function inUrl(operand: string | undefined): string | undefined {
  if (operand === undefined || !/^\w+:\/\//.test(operand)) return undefined;
  const [, at = ''] = /^(.+?)(?:\/-)?\/(?:pull|merge_requests)\/\d+\/?$/.exec(operand) ?? [];
  const found = repositoryAt(at);
  if (found === undefined) throw new Unsure('マージする物のリポジトリが分からない');
  return found;
}

/** 書いてあるか、手元から決まるリポジトリの名前。どこへもつながない。 */
export async function namedRepository(desk: Desk, deal: ForgeDeal, flags: Flags): Promise<string> {
  const given = one(flags, 'repo');
  const inside = inUrl(flags.operands[0]?.text);
  if (given !== undefined && inside !== undefined) throw new Unsure('リポジトリが2つ書いてある');
  return given ?? inside ?? (await ownRepository(desk));
}

const TEXTS = ['title', 'body', 'description', 'subject', 'message'];
const FILES = ['body-file', 'description-file'];

/** 送る文とファイルに、認証情報か、書くだけでマージなどが起きる命令があれば断る。 */
function refuseTexts({ tool, at, input }: Deal, { given }: Flags): void {
  const valuesOf = (names: readonly string[]): Arg[] => names.flatMap((n) => given.get(n) ?? []);
  const named = valuesOf(FILES);
  if (named.some(({ file, isHead }) => file !== undefined || isHead === true)) {
    throw new Unsure('送るファイルの場所が決まらない');
  }
  const isPiped = named.some(({ text: path }) => path === '-');
  if (isPiped && input === undefined) throw new Unsure('送る文を読めない');
  const all = [...given.values()].flat();
  // `glab mr create -d -`は、エディタを開く
  const isEdited = tool === 'glab' && valuesOf(['description']).some((arg) => arg.text === '-');
  if (isEdited || valuesOf(TEXTS).some(({ isHead }) => isHead === true)) {
    throw new Unsure('送る文を読めない');
  }
  const files = [
    ...named.flatMap(({ text: path }) => (path === '-' ? [] : [path])),
    ...all.flatMap(({ file }) => file ?? []),
  ];
  const said = [...all.map((arg) => arg.text), ...(isPiped ? [input ?? ''] : [])];
  const why = whyNotSend({ text: said.join('\n'), files }, placeOf(at));
  if (why !== undefined) throw new Unsure(why);
  // 名前だけでは、リンクの先の認証情報に気づかない
  if (files.some((path) => isCredential(realpathSync(resolve(at, path)), placeOf(at)))) {
    throw new Unsure('認証情報のファイルを送る');
  }
}

/** 画面の場所から、そのリポジトリを読む。 */
const repositoryIn = (url: unknown): string | undefined =>
  repositoryAt(text(url).replace(/(?:\/-)?\/(?:pull|merge_requests)\/\d+$/, ''));

interface Project {
  isFork: boolean;
  main: string;
}
/** 作る先が、思っているリポジトリかを、本人に聞いて確かめる。 */
async function projectOf(
  desk: Desk,
  { tool }: ForgeDeal,
  given: string | undefined,
  repository: string,
): Promise<Project> {
  const isGitHub = tool === 'gh';
  const name = given ?? (isGitHub ? repository : `https://${repository}`);
  const fields = isGitHub ? ['--json', 'url,isFork,defaultBranchRef'] : ['-F', 'json'];
  const said = await desk.json(tool, ['repo', 'view', name, ...fields]);
  if (repositoryAt(text(isGitHub ? said['url'] : said['web_url'])) !== repository) {
    throw new Unsure('PRを作る先が、許したリポジトリと違う');
  }
  return isGitHub
    ? {
        isFork: said['isFork'] !== false,
        main: text(record(said['defaultBranchRef'])['name']),
      }
    : {
        isFork: Object.keys(record(said['forked_from_project'])).length > 0,
        main: text(said['default_branch']),
      };
}

/** 送り元を書いていないとき、今いるブランチの中身も確かめる。まだ送っていない物を、送ることがある。 */
async function currentBranch(desk: Desk, repository: string): Promise<Facts[]> {
  if ((await ownRepository(desk)) !== repository) {
    throw new Unsure('送り元のリポジトリが、作る先と違う');
  }
  const branch = await branchOf(desk);
  const kept = (await settingsOf(desk)).find(({ name }) => name === `branch.${branch}.merge`);
  if (kept !== undefined && kept.value !== `refs/heads/${branch}`) {
    throw new Unsure('送り元のブランチの名前が、手元と相手で違う');
  }
  const [name = ''] = (await desk.git(['remote'])).split('\n');
  const ref = `refs/heads/${branch}`;
  const args = [{ text: name }, { text: `${ref}:${ref}` }];
  const { facts, isSame } = await inspectPush(desk, args, await remoteOf(desk, args));
  return isSame ? [] : [facts];
}

async function inspectCreate(
  desk: Desk,
  deal: ForgeDeal,
  flags: Flags,
  repository: string,
): Promise<Facts[]> {
  const isGitHub = deal.tool === 'gh';
  if (flags.operands.length > 0) throw new Unsure('余分な語がある');
  const given = one(flags, isGitHub ? 'base' : 'target-branch');
  if (!isGitHub && given === undefined) throw new Unsure('マージ先のブランチを書いていない');
  const head = one(flags, isGitHub ? 'head' : 'source-branch');
  if (head?.includes(':') === true) throw new Unsure('別の持ち主のブランチから作る');
  const isChosen = (await settingsOf(desk)).some(({ name }) => /\.gh-merge-base$/i.test(name));
  if (given === undefined && isChosen) throw new Unsure('マージ先が、手元の設定で決まる');
  const [{ isFork, main }, pushed] = await Promise.all([
    projectOf(desk, deal, one(flags, 'repo'), repository),
    head === undefined ? currentBranch(desk, repository) : [],
  ]);
  const base = given ?? main;
  if (isFork || base === '') throw new Unsure('forkか、マージ先の分からないリポジトリに作る');
  return [{ deed: 'create', repository, branches: [base] }, ...pushed];
}

interface Request {
  repository: string | undefined;
  isOpen: boolean;
  isFromFork: boolean;
  base: string;
  head: string;
  author: string;
  /** マージすると、送り元のブランチを消す設定になっているか。 */
  isRemoving: boolean;
}

const fromGitHub = (said: Raw): Request => ({
  repository: repositoryIn(said['url']),
  isOpen: said['state'] === 'OPEN',
  isFromFork: said['isCrossRepository'] !== false,
  base: text(said['baseRefName']),
  head: text(said['headRefName']),
  author: text(record(said['author'])['login']),
  isRemoving: false,
});
const fromGitLab = (said: Raw): Request => ({
  repository: repositoryIn(said['web_url']),
  isOpen: said['state'] === 'opened',
  isFromFork:
    typeof said['source_project_id'] !== 'number' ||
    said['source_project_id'] !== said['target_project_id'],
  base: text(said['target_branch']),
  head: text(said['source_branch']),
  author: text(record(said['author'])['username']),
  isRemoving:
    said['force_remove_source_branch'] === true || said['should_remove_source_branch'] === true,
});

async function inspectMerge(
  desk: Desk,
  { tool }: ForgeDeal,
  flags: Flags,
  repository: string,
): Promise<Facts[]> {
  const isGitHub = tool === 'gh';
  const { operands } = flags;
  if (operands.length > 1 || operands.some((arg) => arg.file !== undefined || arg.isHead)) {
    throw new Unsure('マージする物を1つに決められない');
  }
  const given = one(flags, 'repo');
  const name = [...operands.map((arg) => arg.text), ...(given === undefined ? [] : ['-R', given])];
  const fields = isGitHub
    ? ['--json', 'url,state,isCrossRepository,baseRefName,headRefName,author']
    : ['-F', 'json'];
  const [said, me] = await Promise.all([
    desk.json(tool, [isGitHub ? 'pr' : 'mr', 'view', ...name, ...fields]),
    desk.json(tool, ['api', 'user', '--hostname', hostOf(repository)]),
  ]);
  const request = isGitHub ? fromGitHub(said) : fromGitLab(said);
  const mine = text(me[isGitHub ? 'login' : 'username']);
  if (request.repository !== repository) throw new Unsure('マージする先が、許したリポジトリと違う');
  if (!request.isOpen) throw new Unsure('開いているPRではない');
  if (request.isFromFork) throw new Unsure('別のリポジトリから来たPRをマージする');
  if (mine === '' || request.author.toLowerCase() !== mine.toLowerCase()) {
    throw new Unsure('ほかの人が作ったPRをマージする');
  }
  // 消すかどうかの項目が無い答えは、「消さない」とは読まない
  if (!isGitHub && typeof said['force_remove_source_branch'] !== 'boolean') {
    throw new Unsure('マージした後に、送り元のブランチを消すかが分からない');
  }
  const isRemoving =
    request.isRemoving || isOn(flags, 'delete-branch') || isOn(flags, 'remove-source-branch');
  if (isRemoving && !isWorkBranch(request.head)) {
    throw new Unsure(`作業ブランチではないブランチを消す（${request.head}）`);
  }
  return [{ deed: 'merge', repository, branches: [request.base] }];
}

/** submoduleがあれば断る。ghとglabは中で`git status`を動かし、submoduleの側の設定まで使う。 */
async function refuseNested(desk: Desk): Promise<void> {
  // `:/`が無いと、動く場所より上にあるsubmoduleが出ない
  if (/^160000 /m.test(await desk.git(['ls-files', '--stage', '--', ':/']))) {
    throw new Unsure('submoduleの設定で、別のコマンドが動きうる');
  }
}

/** リポジトリの側にglabの設定があれば断る。版によっては、つなぐ相手を変えられる。 */
async function refuseLocalGlab(desk: Desk): Promise<void> {
  const said = await desk.git(['rev-parse', '--git-dir', '--git-common-dir']);
  // 動く場所の下の`.git`を、そのまま読む版もある
  const folders = ['.git', ...said.split('\n').filter((line) => line !== '')];
  if (folders.some((each) => existsSync(resolve(desk.at, each, 'glab-cli')))) {
    throw new Unsure('リポジトリの側に、glabの設定がある');
  }
}

/** ghかglabと一緒に、リポジトリの側で決めた別のコマンドが動きうるなら断る。 */
export async function refuseAround(desk: Desk, tool: ForgeDeal['tool']): Promise<void> {
  await refuseNested(desk);
  if (tool === 'glab') await refuseLocalGlab(desk);
}

/** 行き先を返す。聞く理由があれば断る。 */
export async function inspectForge(
  desk: Desk,
  deal: ForgeDeal,
  flags: Flags,
  repository: string,
): Promise<Facts[]> {
  refuseMovers(deal.tool, hostOf(repository));
  refuseTexts(deal, flags);
  const inspect = deal.deed === 'create' ? inspectCreate : inspectMerge;
  return inspect(desk, deal, flags, repository);
}
