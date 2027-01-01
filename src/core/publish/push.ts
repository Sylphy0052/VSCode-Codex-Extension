/**
 * `git push`の行き先と、送る中身を確かめる。
 *
 * コマンドの字からは行き先を決めない。設定しだいで`main`やタグへ届くので、git自身に予行させて聞く。
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { TooBigError } from '../git';
import { SAFE_CONFIG } from '../review/git';
import { repositoryAt, type Facts } from './allowed';
import { whyNotContents, whyNotNames } from './contents';
import { MAX_OUTPUT, refuseMovers, Unsure, type Desk } from './desk';
import type { Arg } from './form';

/** 送り先のリモート。 */
export interface Remote {
  name: string;
  url: string;
  repository: string;
}

/** 予行に渡す指定と、出し方を変えるだけなので渡さない指定。 */
const KEPT = new Set(['-u', '--set-upstream']);
const SHOWING = new Set('-q --quiet -v --verbose --progress --no-progress --porcelain'.split(' '));

/**
 * リポジトリの側の設定のうち、行き先と送る物を、予行で分からない形には変えない物。
 * 危険な名前は版ごとに増えるので、安全な名前だけを挙げる。
 */
const SAFE_HERE = new RegExp(
  `^(?:${[
    'core\\.(?:repositoryformatversion|bare|logallrefupdates|hookspath|bigfilethreshold)',
    'remote\\..+\\.(?:url|pushurl|fetch|push|(?:gh|glab)-resolved[\\w-]*)',
    'url\\..+\\.(?:insteadof|pushinsteadof)',
    'branch\\..+\\.(?:vscode|gh)-merge-base',
    'lfs\\.repositoryformatversion',
    'lfs\\..+\\.access',
    'pack\\.[\\w-]+',
    'extensions\\.(?:worktreeconfig|objectformat)',
  ].join('|')})$`,
  'i',
);

export interface Setting {
  scope: string;
  name: string;
  value: string;
}
export async function settingsOf(desk: Desk): Promise<Setting[]> {
  const tokens = (await desk.git(['config', '--list', '--show-scope', '-z'])).split('\0');
  const settings: Setting[] = [];
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const entry = tokens[i + 1] ?? '';
    const end = entry.indexOf('\n');
    const name = end < 0 ? entry : entry.slice(0, end);
    // 値を書かない設定は、オンと同じ意味になる
    settings.push({ scope: tokens[i] ?? '', name, value: end < 0 ? 'true' : entry.slice(end + 1) });
  }
  return settings;
}

/** こちらの問い合わせと本番の動きをずらすか、別のコマンドを動かす設定が、リポジトリの側にあれば断る。 */
export async function refuseSettings(desk: Desk): Promise<void> {
  const settings = await settingsOf(desk);
  const odd = settings.find(
    ({ scope, name }) =>
      // こちらが渡した`-c`のほかは、利用者の設定とこの計算機の設定を信じる
      (scope === 'local' || scope === 'worktree') &&
      !SAFE_CONFIG.test(name) &&
      !SAFE_HERE.test(name),
  );
  if (odd !== undefined) throw new Unsure(`リポジトリの設定で、送り方が変わりうる（${odd.name}）`);
  // 予行はsubmoduleの分を出さず、本番だけが送る
  const isSpreading = settings.some(
    ({ name, value }) =>
      /^(?:submodule\.recurse|push\.recursesubmodules)$/i.test(name) &&
      !/^(?:false|no|off|0|)$/i.test(value),
  );
  if (isSpreading) throw new Unsure('submoduleも一緒に送る設定になっている');
  await refuseHooks(desk, settings);
}

/** pushと、マージした後の手元の片付け（取り込みと、自動のgcを含む）で動くフック。 */
const HOOKS = (
  'pre-push reference-transaction post-index-change post-checkout post-merge post-rewrite ' +
  'pre-merge-commit pre-rebase pre-auto-gc'
).split(' ');

/** リポジトリの設定で選んだ場所に、一緒に動くフックがあれば断る。作業場所の物なら、AIが書き換えられる。 */
async function refuseHooks(desk: Desk, settings: readonly Setting[]): Promise<void> {
  const folder = settings
    .filter(({ scope, name }) => scope !== 'command' && /^core\.hookspath$/i.test(name))
    .at(-1);
  if (folder === undefined || !/^(?:local|worktree)$/.test(folder.scope)) return;
  // `%(prefix)/…`やリンクの先の`..`は、字のとおりに読むとgitとずれるので、gitに場所を聞く
  const asked = ['rev-parse', '--path-format=absolute', '--git-path', 'hooks'];
  const said = await desk.git(['-c', `core.hooksPath=${folder.value}`, ...asked]);
  const path = said.replace(/\n$/, '');
  const found = HOOKS.find((name) => existsSync(join(path, name)));
  if (found !== undefined) {
    throw new Unsure(`リポジトリの設定で選んだ場所のフックが、一緒に動く（${found}）`);
  }
}

const lines = (text: string): string[] => text.split('\n').filter((line) => line !== '');

/** 今いるブランチ。 */
export async function branchOf(desk: Desk): Promise<string> {
  const name = (await desk.git(['symbolic-ref', '--short', 'HEAD'])).trim();
  if (name === '') throw new Unsure('今いるブランチが分からない');
  return name;
}

async function remoteName(desk: Desk): Promise<string> {
  const ref = `refs/heads/${await branchOf(desk)}`;
  const name = (await desk.git(['for-each-ref', '--format=%(push:remotename)', ref])).trim();
  return name === '' ? 'origin' : name;
}

/** 送り先。手元の設定だけを読み、どこへもつながない。 */
export async function remoteOf(desk: Desk, args: readonly Arg[]): Promise<Remote> {
  const given = args.map(({ text }) => text).find((text) => !text.startsWith('-'));
  const name = given ?? (await remoteName(desk));
  const urls = lines(await desk.git(['remote', 'get-url', '--push', '--all', name]));
  const [url = ''] = urls;
  const from = (await desk.git(['ls-remote', '--get-url', name])).trim();
  const repository = repositoryAt(url);
  if (urls.length !== 1 || url !== from || repository === undefined) {
    throw new Unsure('送り先のリポジトリを決められない');
  }
  return { name, url, repository };
}

/** 渡す指定。知らない指定があれば断る。 */
function toArgs(args: readonly Arg[]): string[] {
  return args.flatMap(({ text, file, isHead }) => {
    if (file !== undefined || isHead === true) throw new Unsure('送る物が、動かすまで決まらない');
    if (!text.startsWith('-') || KEPT.has(text)) return [text];
    if (SHOWING.has(text)) return [];
    throw new Unsure(`確かめ方を知らない指定がある（${text}）`);
  });
}

interface Row {
  /** 送る物の名前。 */
  from: string;
  branch: string;
  /** 相手にもうあるか。 */
  isSame: boolean;
}

function readRows(said: string, { repository }: Remote): Row[] {
  const [to = '', ...rest] = lines(said);
  if (!to.startsWith('To ') || repositoryAt(to.slice(3)) !== repository) {
    throw new Unsure('予行の送り先が、設定と違う');
  }
  const rows = rest.filter((line) => line.includes('\t'));
  if (rows.length === 0) throw new Unsure('送る物が分からない');
  return rows.map((line) => {
    const [flag = '', names = ''] = line.split('\t');
    const at = names.lastIndexOf(':');
    const [from, ref] = [names.slice(0, at), names.slice(at + 1)];
    if (!/^[ *=]$/.test(flag) || from === '') throw new Unsure('消すか、上書きする送り方になる');
    if (!ref.startsWith('refs/heads/')) throw new Unsure(`ブランチではない物を送る（${ref}）`);
    return { from, branch: ref.slice('refs/heads/'.length), isSame: flag === '=' };
  });
}

interface Heads {
  /** 相手の既定のブランチの参照。 */
  main: string;
  /** 相手のブランチの参照と、その先頭。 */
  tips: ReadonlyMap<string, string>;
}
function readHeads(said: string): Heads {
  const pairs = lines(said).map((line) => line.split('\t'));
  const main = pairs.find(([left, name]) => left?.startsWith('ref: ') === true && name === 'HEAD');
  const tips = pairs.flatMap(([id = '', name = '']): [string, string][] =>
    name.startsWith('refs/heads/') && /^[0-9a-f]+$/.test(id) ? [[name, id]] : [],
  );
  return { main: main?.[0]?.slice('ref: '.length) ?? '', tips: new Map(tips) };
}

/** 手元にあるcommit。 */
async function present(desk: Desk, ids: readonly string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  const said = await desk.git(['cat-file', '--batch-check'], `${ids.join('\n')}\n`);
  return lines(said).flatMap((line) => /^([0-9a-f]+) commit \d+$/.exec(line)?.[1] ?? []);
}

/**
 * 相手の先頭のうち、手元にある物。既定のブランチと送り先のブランチの先頭が無ければ、中身だけを取る。
 * 取らないと、相手の`main`が進んだだけで、全部の履歴を「これから送る物」と数える。
 */
async function knownTips(
  desk: Desk,
  { name }: Remote,
  { main, tips }: Heads,
  rows: readonly Row[],
): Promise<string[]> {
  const ids = [...new Set(tips.values())];
  const here = await present(desk, ids);
  const wanted = [main, ...rows.map(({ branch }) => `refs/heads/${branch}`)];
  const missing = [...new Set(wanted)].filter((ref) => {
    const id = tips.get(ref);
    return id !== undefined && !here.includes(id);
  });
  if (missing.length === 0) return here;
  const isShallow = (await desk.git(['rev-parse', '--is-shallow-repository'])).trim() !== 'false';
  if (isShallow) return here;
  const quiet =
    '--quiet --refmap= --no-tags --no-write-fetch-head --no-auto-maintenance --no-recurse-submodules';
  // ブランチも参照も動かさない。送り先の字を渡すと、`insteadOf`がもう1度効いて、別の相手になりうる
  await desk.git(['fetch', ...quiet.split(' '), name, ...missing]);
  return present(desk, ids);
}

/** これから送るcommitの中身に、聞く理由があれば断る。 */
async function refuseContents(desk: Desk, tips: readonly string[], known: readonly string[]) {
  const range = [...tips, ...known.map((id) => `^${id}`)].join('\n') + '\n';
  const utf8 = ['-c', 'i18n.logOutputEncoding=UTF-8'];
  const format = '--format=%an%n%ae%n%cn%n%ce%n%B';
  const [ids, messages] = await Promise.all([
    desk.git(['rev-list', '--stdin'], range),
    desk.git([...utf8, 'rev-list', '--stdin', '--no-commit-header', format], range),
  ]);
  if (ids === '') return;
  const tree = [...utf8, 'diff-tree', '--stdin', '-r', '--root', '--no-renames', '--no-commit-id'];
  const plain = '-p --cc -U0 --no-ext-diff --no-textconv --submodule=short --no-color'.split(' ');
  const [raw, patch] = await Promise.all([
    desk.git([...tree, '-c', '--raw', '-z'], ids),
    desk.git([...tree, ...plain], ids),
  ]);
  const why = whyNotNames(raw) ?? whyNotContents(patch, messages);
  if (why !== undefined) throw new Unsure(why);
}

/** 行き先のブランチを返す。中身に聞く理由があれば断る。 */
export async function inspectPush(
  desk: Desk,
  given: readonly Arg[],
  remote: Remote,
): Promise<{ facts: Facts; isSame: boolean }> {
  refuseMovers('git');
  const args = toArgs(given);
  const [said, listed] = await Promise.all([
    desk.git(['push', '--dry-run', '--porcelain', '--no-verify', ...args]),
    desk.git(['ls-remote', '--symref', remote.name, 'HEAD', 'refs/heads/*']),
  ]);
  const rows = readRows(said, remote);
  const isSame = rows.every((row) => row.isSame);
  const branches = [...new Set(rows.map(({ branch }) => branch))];
  const facts: Facts = { deed: 'push', repository: remote.repository, branches };
  if (isSame) return { facts, isSame };
  const names = rows.filter((row) => !row.isSame).map(({ from }) => `${from}^{commit}`);
  const tips = lines(await desk.git(['rev-parse', ...names]));
  if (tips.length !== names.length) throw new Unsure('送るcommitが分からない');
  const known = await knownTips(desk, remote, readHeads(listed), rows);
  await refuseContents(desk, tips, known).catch((error: unknown) => {
    const size = `${MAX_OUTPUT / 1024 / 1024}MB`;
    throw error instanceof TooBigError
      ? new Unsure(`送る中身が${size}を超え、確かめきれない`)
      : error;
  });
  return { facts, isSame };
}
