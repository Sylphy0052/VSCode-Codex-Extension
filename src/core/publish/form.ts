/**
 * 公開のコマンドの形を読む。
 *
 * 危険かどうかの審査とは別に、知っている形だけを受け取る。読めない所が1つでもあれば、利用者に聞く。
 */
import { realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import type { Deed } from '../review/finding';
import { locate } from '../review/paths';
import { parse, type Step, type Word } from '../review/shell';
import { Unsure } from './desk';
import { isPlain } from './plain';
import { isReading, readsNothing, writesNothing } from './reading';

/** 渡す語。 */
export interface Arg {
  text: string;
  /** textの後ろに、このファイルの中身が続く（`$(cat 場所)`）。 */
  file?: string;
  /** 今のcommitの番号（`$(git rev-parse HEAD)`）。 */
  isHead?: true;
}

/** 1つの公開の操作。 */
export interface Deal {
  deed: Deed;
  tool: 'git' | 'gh' | 'glab';
  /** 操作の名前より後ろの語。 */
  args: Arg[];
  /** 動く場所。 */
  at: string;
  /** 標準入力へ渡す文。分からなければ無い。 */
  input?: string;
}

export interface Form {
  deals: Deal[];
  /** 一緒に動く、読むだけとは言えない物の名前。 */
  others: string[];
  /** 読むだけのgitが一緒に動くか。リポジトリの設定しだいで、別のコマンドが動く。 */
  hasGit: boolean;
}

/** 動く場所。分からなければ、atが無い。 */
interface Spot {
  at?: string;
  groups: readonly number[];
  /** `&&`でつながる間だけ、この場所だと言えるか。 */
  isChained?: boolean;
}

const isFolder = (path: string): boolean => {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
};

/**
 * 場所を表す語。ホームのほかに、決まらない部分があればundefined。
 * `~-`（前にいた場所）、`'$HOME/a'`（その名前のフォルダー）、`\`は、字のとおりに読むとシェルとずれる。
 */
function placeIn(word: Word | undefined, cwd: string): string | undefined {
  if (word === undefined) return undefined;
  const { text, isOpen } = word;
  const home = isOpen ? /^\$(?:HOME|\{HOME\})(?=\/|$)/ : /^~(?=\/|$)/;
  const rest = text.replace(home, '');
  const isFixed = rest === text ? !isOpen && /^[^-~]/.test(text) : true;
  if (!isFixed || /[$`*?[{\\]|^[A-Za-z]:/.test(rest)) return undefined;
  return locate(text, { cwd, home: homedir() });
}
/** ホームに見える`~`が、引用符の中にあって、その名前のフォルダーになりうるか。 */
const isHomeUnsure = (command: string, steps: readonly Step[]): boolean =>
  /['"\\]~/.test(command) &&
  steps.some(
    ({ words: [head, ...rest] }) =>
      /^(?:cd|git)$/.test(head?.text ?? '') && rest.some(({ text }) => text.startsWith('~')),
  );

/** `git -C`の場所。シェルの`cd`と違い、リンクの先へ移ってから`..`をたどる。 */
function placeOfGit(word: Word | undefined, at: string): string | undefined {
  if (word === undefined || placeIn(word, at) === undefined) return undefined;
  const path = word.text.replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/, homedir());
  return realPlace(path.startsWith('/') ? path : `${at}/${path}`);
}
function realPlace(path: string): string | undefined {
  try {
    return realpathSync.native(path);
  } catch {
    return undefined;
  }
}

/** gitの、`-C`で移った後の場所と、操作の名前の位置。 */
function readGitHead(
  words: readonly Word[],
  at: string | undefined,
): { at: string | undefined; from: number } {
  let [here, from] = [at, 1];
  while (words[from]?.text === '-C') {
    here = here === undefined ? undefined : placeOfGit(words[from + 1], here);
    from += 2;
  }
  return { at: here, from };
}

/** `"$(…)"`の中身が読める物なら、その語。シェルが分けうる、引用符の外の置換は読まない。 */
function filled({ text, isLoose }: Word): Arg | undefined {
  const [, before = '', inside] = /^(--[a-z-]+=)?\$\(([\s\S]*)\)$/.exec(text) ?? [];
  if (inside === undefined || isLoose === true) return undefined;
  const { steps, isBroken } = parse(inside);
  const [step, ...more] = steps;
  if (isBroken || step === undefined || more.length > 0) return undefined;
  const { words, inputs, reads, writes, inner, isInputOpen } = step;
  const isFixed = writes.length + inner.length === 0 && ![...words, ...reads].some((w) => w.isOpen);
  if (!isFixed || step.source !== undefined) return undefined;
  const said = words.map((word) => word.text);
  const [path, ...others] = [...words.slice(1), ...reads].map((word) => word.text);
  const isCat = said[0] === 'cat' || (said.length === 0 && reads.length === 1);
  if (said.join(' ') === 'git rev-parse HEAD' && reads.length + inputs.length === 0) {
    return { text: before, isHead: true };
  }
  if (!isCat || others.length > 0) return undefined;
  if (inputs.length === 1 && path === undefined && isInputOpen !== true) {
    return { text: `${before}${inputs[0] ?? ''}` };
  }
  const isFile = inputs.length === 0 && path !== undefined && !/^[-~]/.test(path);
  return isFile ? { text: before, file: path } : undefined;
}

function toArg(word: Word): Arg {
  // `~`は、引用符の中ならそのまま渡り、外ならホームになる。どちらかを言えない
  if (!word.isOpen && !word.text.startsWith('~')) return { text: word.text };
  const arg = word.isOpen ? filled(word) : undefined;
  if (arg === undefined) throw new Unsure('動かすまで決まらない部分がある');
  return arg;
}

const FORGE_DEEDS: Record<string, Deed> = {
  ...{ create: 'create', new: 'create', for: 'create' },
  ...{ merge: 'merge', accept: 'merge' },
};

/** 操作の名前までを読む。公開の操作でなければundefined。 */
function readHead(
  words: readonly Word[],
  at: string | undefined,
): (Omit<Deal, 'args'> & { from: number }) | undefined {
  const [tool, topic, action] = words.map(({ text }) => text);
  if (words.slice(0, 1).some((word) => word.isOpen)) return undefined;
  if (tool === 'git') {
    const { at: here, from } = readGitHead(words, at);
    if (words[from]?.text !== 'push') return undefined;
    return { deed: 'push', tool, at: known(here), from: from + 1 };
  }
  const isForge = (tool === 'gh' && topic === 'pr') || (tool === 'glab' && topic === 'mr');
  const deed = Object.hasOwn(FORGE_DEEDS, action ?? '') ? FORGE_DEEDS[action ?? ''] : undefined;
  return isForge && deed !== undefined ? { deed, tool, at: known(at), from: 3 } : undefined;
}
function known(at: string | undefined): string {
  if (at === undefined) throw new Unsure('動く場所が分からない');
  return at;
}

function readDeal(step: Step, at: string | undefined): Deal | undefined {
  const head = readHead(step.words, at);
  if (head === undefined) return undefined;
  const { from, ...rest } = head;
  if (!readsNothing(step)) throw new Unsure('標準入力へ渡す物が分からない');
  const isInputKnown =
    step.inputs.length === 1 && step.isInputOpen !== true && step.source === undefined;
  return {
    ...rest,
    args: step.words.slice(from).map(toArg),
    ...(isInputKnown && step.reads.length === 0 ? { input: step.inputs[0] ?? '' } : {}),
  };
}

const startsWith = (groups: readonly number[], outer: readonly number[]): boolean =>
  outer.every((id, i) => groups[i] === id);

/** `cd`の後の場所。移ったと言い切れなければ、分からない場所にする。 */
function moved(step: Step, next: Step | undefined, spot: Spot, isSplit: boolean): Spot {
  const { groups, joint, source } = step;
  const isPiped = source !== undefined || next?.source === step;
  const isApart = isPiped || joint === 'or' || isSplit || !startsWith(groups, spot.groups);
  const to =
    isApart || spot.at === undefined || step.words.length !== 2
      ? undefined
      : placeIn(step.words[1], spot.at);
  if (to === undefined || !isFolder(to)) return { groups: [] };
  return { at: to, groups, ...(joint === 'and' ? { isChained: true } : {}) };
}

export function readForm(command: string, cwd: string): Form {
  const { steps, isBroken, isOdd } = parse(command);
  if (isBroken || isOdd) throw new Unsure('コマンドの区切りを読めない');
  if (isHomeUnsure(command, steps)) throw new Unsure('動く場所が分からない');
  // `cd … &`は、別のシェルで移る
  const isSplit = /(?<!&)&(?!&)/.test(command.replace(/>&|&>/g, ''));
  const form: Form = { deals: [], others: [], hasGit: false };
  const looks: { name: string; at: string | undefined }[] = [];
  let spot: Spot = { at: cwd, groups: [] };
  steps.forEach((step, i) => {
    const isStill =
      startsWith(step.groups, spot.groups) &&
      (spot.isChained !== true || step.joint === 'and' || step.source !== undefined);
    if (!isStill) spot = { groups: [] };
    if (step.words[0]?.text === 'cd' && writesNothing(step) && step.inner.length === 0) {
      spot = moved(step, steps[i + 1], spot, isSplit);
      return;
    }
    const deal = readDeal(step, spot.at);
    if (deal !== undefined) {
      form.deals.push(deal);
      if (!writesNothing(step)) form.others.push('ファイルへの書き出し（`>`）');
    } else if (!isReading(step)) form.others.push(nameOf(step));
    else if (/^(?:git|gh)$/.test(step.words[0]?.text ?? '')) {
      const isGit = step.words[0]?.text === 'git';
      const { at } = isGit ? readGitHead(step.words, spot.at) : spot;
      looks.push({ name: nameOf(step), at: at === undefined ? undefined : realPlace(at) });
      form.hasGit ||= isGit;
    }
  });
  // 設定を確かめるのは公開の場所だけなので、ほかの場所のリポジトリは一緒に読ませない
  const places = new Set(form.deals.map(({ at }) => realPlace(at)));
  const strays = looks.filter(({ at }) => at === undefined || !places.has(at));
  form.others.push(...strays.map(({ name }) => `${name}（公開とは別の場所）`));
  return form;
}

/**
 * 公開と、読むだけの操作から出来ていると言い切れるか。利用者が許したときに、囲いの外で動かしてよい。
 * ここではリポジトリの設定を見ないので、読むだけのgitが付く物は含めない。
 */
export function isOnlyPublishing(command: string, cwd: string): boolean {
  if (!isPlain(command)) return false;
  try {
    const { deals, others, hasGit } = readForm(command, cwd);
    return deals.length > 0 && others.length === 0 && !hasGit;
  } catch {
    return false;
  }
}

const nameOf = ({ words }: Step): string => {
  const [head = '', sub = ''] = words.map(({ text }) => text);
  const name = /^(?:git|gh|glab|npm)$/.test(head) ? `${head} ${sub}`.trim() : head;
  return /^[\w ./-]{1,40}$/.test(name) ? `\`${name}\`` : 'ほかのコマンド';
};
