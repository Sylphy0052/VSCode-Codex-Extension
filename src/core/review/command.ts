/**
 * シェルのコマンドを読み、利用者に聞くべき物を挙げる。
 *
 * 見るのは、コマンドの文に書いてある物だけ。スクリプトの中と、sshの先で動くスクリプトの中は見えない。
 */
import { existsSync } from 'node:fs';
import { basename } from 'node:path';
import { hasLong, hasShort, irreversible, operands, security, unclear, values } from './finding';
import type { Finding } from './finding';
import { reviewForge, type ForgeText } from './forge';
import { launchedByGit, readGit, reviewGit } from './git';
import {
  contains,
  holdsCredentials,
  isBelow,
  isCredential,
  isGuard,
  isLauncher,
  locate,
  realOf,
  removedAt,
  spread,
  type Place,
} from './paths';
import { erasesData, isRemote, isSqlClient, reviewRemote } from './remote';
import { expand, parse, type Step, type Word } from './shell';

export interface CommandReview {
  findings: Finding[];
  /** IssueやPRへ送る文。認証情報が無いかを、呼ぶ側が確かめる。 */
  sending: ForgeText[];
  /** 変数が空だと、根元からの場所を消すか。 */
  isBlind: boolean;
}

const set = (names: string): ReadonlySet<string> => new Set(names.split(' '));
const SHELLS = set('sh bash zsh dash ash ksh fish');
const INTERPRETERS = set('python python3 node deno bun perl ruby php lua osascript tclsh');
/** 引数の文を、シェルとして読む物。 */
const RUNNERS = set('eval ssh watch parallel su script tmux screen entr nsenter');
/** 引数を動かさず、書き出すか探すだけの物。 */
const INERT = set('echo printf grep egrep fgrep rg ag ack which type man test [ [[');
const READERS = set(
  'cat head tail less more ls stat wc file diff cmp grep egrep fgrep rg jq yq test [ [[ du realpath readlink cd find',
);
/** 引数の場所へ書き込む物。写す物は、最後の引数へ書く。 */
const PLACERS = set('tee chmod touch dd');
const COPIERS = set('cp mv ln install rsync');
/** フォルダーの中身を、丸ごと写すかまとめる物。 */
const BUNDLERS = set('cp mv rsync scp tar zip 7z');
/** 中身を探す物。 */
const SEARCHERS = /^(?:e|f)?grep$|^rg$/;
/** フォルダーの中身を、まとめて読む物。 */
const SWEEPERS = new Set([...BUNDLERS, 'grep', 'egrep', 'fgrep', 'rg']);
/** 中身を読まず、名前か大きさだけを出す物。 */
const LISTERS = set('echo printf ls du stat tree file cd pushd test [ [[');
/** 取ってきた物か、まとめた物の中身を、指定した場所か今いる場所へ書く物。 */
const DROPPERS = set('curl wget aria2c unzip');
const KEYWORDS = set('if then elif else fi do done while until time { } ! ( coproc');
const DOWNLOADERS = set('curl wget base64 xxd openssl aria2c http');
const RAISERS = set('sudo su doas pkexec runuser gsudo');
const BREAKERS = set('shred wipefs mkfs blkdiscard fdisk parted sgdisk srm');
const SECRET_NAME =
  /\$\{?!?\w*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|PRIVATE_?KEY|CREDENTIAL)\w*/i;
/** 別のコマンドを動かさない値。 */
const QUIET = String.raw`(?!(?:|true|false|:|cat|less|\/bin\/true|\/dev\/null)$)`;
/** gitの設定の場所か、開く道具を変える環境変数。ほかの道具にもよく使うので、gitを動かす文だけで見る。 */
const GIT_HIJACK = new RegExp(
  `^(?:HOME|XDG_CONFIG_HOME|GIT_DIR|GIT_COMMON_DIR|EDITOR|VISUAL|PAGER)=${QUIET}`,
  's',
);
/** gitやシェルに、別のコマンドを動かさせる環境変数。 */
const HIJACK =
  /^(?:GIT_(?:SSH|SSH_COMMAND|EXEC_PATH|PROXY_COMMAND|ASKPASS|EXTERNAL_DIFF|TEMPLATE_DIR|EDITOR|SEQUENCE_EDITOR|PAGER|CONFIG|CONFIG_GLOBAL|CONFIG_SYSTEM)|SSH_ASKPASS|LD_PRELOAD|BASH_ENV|PROMPT_COMMAND)=(?!(?:|true|false|:|cat|less|\/bin\/true|\/dev\/null)$)|^GIT_CONFIG_(?:COUNT|KEY_\d+|VALUE_\d+|PARAMETERS)=/s;
const MAX_DEPTH = 6;
/** 1つの並びの中で、コマンドの名前とみなして調べる語の数。 */
const MAX_PROGRAMS = 100;
/** 前の結果しだいで動く範囲の、始まりと終わり。 */
const OPENERS = set('then do case {');
const CLOSERS = set('elif else fi done esac }');
/** 名前を書いた変数の中身を変える物。 */
const SETTERS = set(
  'for select read unset local declare typeset readonly export mapfile readarray getopts printf let',
);
const REMOVERS = set('rm rmdir unlink');
export const REMOVING = '作業場所と一時フォルダーの外か、決まらない場所を消す';
/** この計算機そのものの状態を変えうる物。 */
const MACHINE = set(
  'dd truncate shutdown reboot halt poweroff crontab ufw iptables ip6tables nft setfacl visudo ' +
    'passwd useradd usermod chmod gpg',
);

const word = (text: string): Word => ({ text, isOpen: false, isGuarded: true });
const programOf = (text: string): string =>
  basename(text.replace(/\\/g, '/'))
    .toLowerCase()
    .replace(/\.(?:exe|cmd)$/, '');

/** まとめた物の中身を取り出すか。 */
const isExtracting = (name: string, texts: readonly string[]): boolean =>
  name === 'tar' && (/^-?\w*x/.test(texts[0] ?? '') || hasLong(texts, '--extract', '--ext'));

/** 引数まで見る名前か。どの語もコマンドの名前になりうるので、先に名前だけで絞る。 */
function isKnown(name: string): boolean {
  const lists = [REMOVERS, SHELLS, RUNNERS, INTERPRETERS, INERT, RAISERS, BREAKERS, MACHINE];
  return (
    /^(?:git|gh|glab|find|mkfs\..+)$/.test(name) ||
    lists.some((names) => names.has(name)) ||
    isRemote(name) ||
    isSqlClient(name)
  );
}

/** 消す対象が、作業場所か一時フォルダーの下に収まるか。読み切れない物は収まらないとみなす。 */
function staysInside(target: Word, place: Place): boolean {
  // 分けきれなかった`{a,b}`も、どこを指すか分からない
  if (/[$`]|\{\}|\{[^{},]*,/.test(target.text)) return false;
  return isOwnPath(target.text, place);
}

/** `*`だけの段は、その1つ上を丸ごと指すのと同じ。その段から後ろを除く。 */
function beforeWild(path: string): string {
  const parts = path.split(/[\\/]/);
  const wild = parts.findIndex((part) => /^[.*?{},[\]!]*[*?][.*?{},[\]!]*$/.test(part));
  return wild < 0 ? path : parts.slice(0, wild).join('/');
}

/** `*`などに当たる物が、これより多ければ、調べきらずに聞く。 */
const MAX_SPREAD = 5_000;

/** 作業場所か一時フォルダーの下に収まるか。`*`などの途中にリンクがあれば、その先も見る。 */
export function isOwnPath(target: string, place: Place): boolean {
  const rest = [target];
  for (let count = 0; count < MAX_SPREAD; count += 1) {
    const path = rest.pop();
    if (path === undefined) return true;
    if (!isOwn(path, place)) return false;
    rest.push(...spread(path, place));
  }
  return false;
}

/** 書いてある場所と、途中のリンクをたどった先が、どちらも収まるか。 */
function isOwn(target: string, place: Place): boolean {
  const path = locate(target, place);
  if (path === undefined) return false;
  const fixed = beforeWild(path);
  // 相対の`*`だけなら、今いる場所の中身
  const own = beforeWild(target);
  const real = removedAt(own === '' ? '.' : own, place, own !== target);
  if (real === undefined) return false;
  const isInside = (at: string, of: (path: string) => string): boolean => {
    if (/\/\.git(?:\/|$)/i.test(at) || /\/\.?worktrees?(?:\/[^/]+)?\/?$/.test(at)) return false;
    const root = of(place.root);
    const isBelowRoot = !contains(root, of(place.home)) && isBelow(at, root);
    return isBelowRoot || place.temps.some((temp) => isBelow(at, of(temp)));
  };
  return isInside(fixed, (each) => each) && isInside(real, realOf);
}

/** `$X/…`のように、変数が空だと根元からの場所になるか。 */
function isBlindTarget({ text, isGuarded }: Word): boolean {
  if (isGuarded) return false;
  return /^(?:\$\w+|\$\{\w+(?::?-)?\}|\$\(.*\)|`[^`]*`)+\/+(?:$|[^/])/s.test(text);
}

/** 1つのシェルの中で決めた変数。 */
interface Scope {
  /** 中身の分かる変数。 */
  known: Map<string, string>;
  /** そのうち、`&&`でつながる間だけ確かな物と、`if`などの中だけで確かな物。 */
  chained: Set<string>;
  enclosed: Set<string>;
  /** `if`や`for`の、入れ子の深さ。 */
  blocks: number;
}
const newScope = (known: ReadonlyMap<string, string> = new Map()): Scope => ({
  ...{ known: new Map(known), chained: new Set(), enclosed: new Set() },
  blocks: 0,
});

class Walk {
  readonly findings: Finding[] = [];
  readonly sending: ForgeText[] = [];
  isBlind = false;
  private scope = newScope();
  private place: Place;
  /** `cd`が効かなかったときに、まだいるかもしれない場所。 */
  private others: Place['cwd'][] = [];
  /** 今読んでいる文では、`cd`の後ろが、移った先で動くとは限らないか。 */
  private isUnsure = false;

  constructor(
    place: Place,
    /** 囲いの中で動くか。中で動くスクリプトの文までは読まない。 */
    private readonly isContained: boolean,
    /** 文のどこかで、gitかghを動かすか。 */
    private readonly isForGit: boolean,
  ) {
    this.place = place;
  }

  run(command: string, depth = 0): void {
    if (depth > MAX_DEPTH) {
      this.findings.push(unclear('入れ子が深くて読めない'));
      return;
    }
    const { steps, isBroken, isOdd } = parse(command);
    if (isBroken) this.findings.push(unclear('引用符か括弧が閉じていなくて読めない'));
    else if (isOdd) this.findings.push(unclear('シェルによって読み方が変わる書き方がある'));
    const { isUnsure } = this;
    // `(cd x); rm y`や`cd x; rm y`では、`cd`の前の場所で消すことがある。`&&`だけなら、移れなければ動かない
    this.isUnsure = /[;\n(|`]|(?<!&)&(?!&)/.test(command.trim());
    // `( )`の中で決めた変数は、外へ出たら元に戻す
    const open: { id: number; outer: Scope }[] = [];
    for (const step of steps) {
      while (open.length > 0 && !step.groups.includes(open.at(-1)?.id ?? 0)) {
        this.scope = open.pop()?.outer ?? this.scope;
      }
      // 括弧の中へ持ち込まないよう、入る前に戻す
      if (step.joint !== 'and') this.forget(this.scope.chained);
      for (const id of step.groups.slice(open.length)) {
        open.push({ id, outer: this.scope });
        this.scope = newScope(this.scope.known);
      }
      this.visit(step, depth);
    }
    this.scope = open[0]?.outer ?? this.scope;
    this.isUnsure = isUnsure;
  }

  /** 中で先に動く物（`$(…)`など）から読む。中で決めた変数は、外へ伝わらない。 */
  private visit(step: Step, depth: number): void {
    if (step.inner.length > 0) {
      const { scope } = this;
      this.scope = newScope(scope.known);
      for (const inside of step.inner) this.visit(inside, depth);
      this.scope = scope;
    }
    this.walk(step, depth);
  }

  /** 別のシェルで動く物を読む。中の`cd`と変数は外へ、外の変数は中へ、伝わらない。 */
  private apart(read: () => void): void {
    const { place, scope, others } = this;
    this.scope = newScope();
    this.others = [...others];
    read();
    this.place = place;
    this.scope = scope;
    this.others = others;
  }

  /** 動いたとは限らない所で決めた変数は、その範囲を出たら、中身が分からない物に戻す。 */
  private forget(names: Set<string>): void {
    for (const name of names) this.scope.known.delete(name);
    names.clear();
  }

  private learn(name: string, value: string, step: Step): void {
    const { known, chained, enclosed, blocks } = this.scope;
    known.set(name, value);
    if (step.joint !== undefined) chained.add(name);
    if (blocks > 0) enclosed.add(name);
  }

  /** `if`や`for`の中に入ったか、出たか。 */
  private enter(first: string): void {
    const { scope } = this;
    if (CLOSERS.has(first)) this.forget(scope.enclosed);
    if (/^(?:elif|fi|done|esac|\})$/.test(first)) scope.blocks = Math.max(0, scope.blocks - 1);
    if (OPENERS.has(first)) scope.blocks += 1;
  }

  /** 前に決めた変数を、中身に置き換える。 */
  private fill(given: Word): Word {
    if (!given.isOpen || !given.text.includes('$')) return given;
    const text = given.text.replace(
      /\$(?:(\w+)|\{(\w+)\})/g,
      (all, plain?: string, braced?: string) => this.scope.known.get(plain ?? braced ?? '') ?? all,
    );
    const isOpen = /[$`*?[{]/.test(text);
    return { text, isOpen, isGuarded: given.isGuarded || !/[$`]/.test(text) };
  }

  /** 先頭の`A=b`を読み、残りを返す。 */
  private assign(words: Word[], step: Step): Word[] {
    const at = words.findIndex(({ text }) => !/^\w+\+?=/.test(text));
    const isOnlyAssigning = at < 0;
    for (const { text } of words.slice(0, isOnlyAssigning ? undefined : at)) {
      const [, name = '', value = ''] = /^(\w+)\+?=(.*)$/s.exec(text) ?? [];
      const isPlain = isOnlyAssigning && value !== '' && !/[$`*?[]/.test(value);
      // `||`の後ろとパイプの中では、決まったとは限らないか、外へ伝わらない
      const isSure = step.joint !== 'or' && step.source === undefined;
      if (isPlain && isSure && !text.startsWith(`${name}+=`)) this.learn(name, value, step);
      else if (isOnlyAssigning) this.scope.known.delete(name);
    }
    return isOnlyAssigning ? [] : words.slice(at);
  }

  private walk(step: Step, depth: number): void {
    const filled = step.words.flatMap(expand).map((given) => this.fill(given));
    const isHijack = ({ text }: Word): boolean =>
      HIJACK.test(text) || (this.isForGit && GIT_HIJACK.test(text));
    if (!INERT.has(programOf(filled[0]?.text ?? '')) && filled.some(isHijack)) {
      this.findings.push(security('環境変数で、別のコマンドを動かさせる'));
    }
    this.enter(filled[0]?.text ?? '');
    let words = this.assign(filled, step);
    while (words[0] !== undefined && KEYWORDS.has(words[0].text))
      words = this.assign(words.slice(1), step);
    if (SETTERS.has(words[0]?.text ?? '')) {
      this.forget(new Set(words.slice(1).map(({ text }) => /^\w*/.exec(text)?.[0] ?? '')));
    }
    if (words[0]?.text === 'export' && !words[1]?.text.startsWith('-')) {
      words = this.assign(words.slice(1), step);
    }
    this.checkPlaces(step, words);
    const [head, ...rest] = words;
    if (head === undefined) return;
    const main = programOf(head.text);
    if (main === 'for' || main === 'case' || main === 'function') return;
    // 括弧で切れた続き。動かすと誤りになるはずだが、`-delete`などを見落とさないように聞く
    if (head.text.startsWith('-')) this.findings.push(unclear('区切りの位置が読めない'));
    if (/^[$`]/.test(head.text) && !this.isContained) {
      this.findings.push(unclear('動かすコマンドの名前が、動かすまで決まらない'));
    }
    if (main === 'cd' || main === 'pushd') this.move(rest);
    this.checkSecrets(main, step, words);
    if (INERT.has(main)) return;
    let count = 0;
    for (let i = 0; i < words.length; i += 1) {
      const name = programOf(words[i]?.text ?? '');
      if (!isKnown(name)) continue;
      count += 1;
      if (count > MAX_PROGRAMS) {
        this.findings.push(unclear('コマンドが多すぎて読めない'));
        return;
      }
      const args = words.slice(i + 1);
      this.program(name, args, step, depth);
      // 後ろの語は、その道具の引数。別のコマンドの名前とは読まない
      if (/^(?:git|gh|glab)$/.test(name) || INERT.has(name)) break;
    }
  }

  private move(args: readonly Word[]): void {
    const [target] = args.filter(({ text }) => !text.startsWith('-') || text === '-');
    const isKnown = target !== undefined && !target.isOpen && target.text !== '-';
    const cwd = target === undefined ? this.place.home : isKnown ? target.text : undefined;
    if (this.isUnsure) this.others.push(this.place.cwd);
    this.place = {
      ...this.place,
      cwd: cwd === undefined ? undefined : locate(cwd, this.place),
    };
  }

  /** 認証情報と守りの設定の場所に触るか。 */
  private checkPlaces(step: Step, words: readonly Word[]): void {
    const name = programOf(words[0]?.text ?? '');
    const args = words.slice(1);
    const texts = args.map(({ text }) => text);
    // 探す言葉は、場所ではない
    const isSearching = SEARCHERS.test(name);
    const skipped = isSearching ? args.find(({ text }) => !text.startsWith('-')) : undefined;
    const reads = step.reads.map((given) => this.fill(given));
    const writes = step.writes.map((given) => this.fill(given));
    const isEcho = name === 'echo' || name === 'printf';
    const mentioned = [...(isEcho ? [] : args.filter((arg) => arg !== skipped)), ...reads];
    // `--file=場所`、`@場所`、`相手:場所`も見る
    const parts = (given: Word): string[] => [given.text, ...given.text.split(/[=@:,]/).slice(1)];
    const isSecret = [...mentioned, ...writes]
      .flatMap(parts)
      .some((path) => path !== '' && isCredential(path, this.place));
    // 囲いの中では、認証情報のファイルは隠れている
    const isSweeping = !this.isContained && this.isSweeping(words, reads);
    if (isSecret || isSweeping) this.findings.push(security('認証情報のファイルに触る'));
    const written = READERS.has(name) || name === 'git' ? writes : [...mentioned, ...writes];
    const isPlacing = PLACERS.has(name) || (name === 'sed' && hasShort(texts, 'i', 'ef'));
    // 場所を書かなければ、今いる場所へ書く
    const isDropping = DROPPERS.has(name) || isExtracting(name, texts);
    const dropped = isDropping ? [...mentioned, word('.')] : [];
    const copied = COPIERS.has(name) ? destinations(args) : [];
    const placed = [...(isPlacing ? mentioned : copied), ...dropped, ...writes];
    // `-o$HOME/…`のように、1文字の指定に続けて書いた場所も見る
    const placedAt = (given: Word): string[] => [
      ...parts(given),
      given.text.replace(/^-[A-Za-z]+(?=[~/$])/, ''),
    ];
    const isTouchingGuard =
      written.flatMap(parts).some((path) => path !== '' && isGuard(path, this.place)) ||
      placed.flatMap(placedAt).some((path) => path !== '' && isLauncher(path, this.place));
    if (isTouchingGuard) this.findings.push(security('確認や起動の設定を書き換えうる'));
  }

  /** 認証情報のあるフォルダーを、まとめて読むか。 */
  private isSweeping(all: readonly Word[], reads: readonly Word[]): boolean {
    // `timeout 5 cp …`のように、前に別の物が付くことがある
    const at = all.findIndex(({ text }) => SWEEPERS.has(programOf(text)));
    const [head, ...args] = all.slice(Math.max(at, 0));
    const name = programOf(head?.text ?? '');
    const texts = args.map(({ text }) => text);
    const isSearching = SEARCHERS.test(name);
    const isWhole = isSearching
      ? name === 'rg' || hasShort(texts, 'rR', 'efmABCd') || hasLong(texts, '--recursive', '--rec')
      : BUNDLERS.has(name) && !isExtracting(name, texts);
    const places = args.filter(({ text }) => !text.startsWith('-'));
    // 探す言葉と、写す先は、読む場所ではない。`-e`で書いた言葉は、場所の前に無い
    const isFirstTaken =
      isSearching &&
      !['--regexp', '--file'].some((each) => hasLong(texts, each)) &&
      !hasShort(texts, 'ef', 'mABCd');
    const isLastTaken = /^(?:cp|mv|rsync|scp)$/.test(name) && !hasShort(texts, 't');
    const own = places.slice(
      isFirstTaken ? 1 : 0,
      isLastTaken && places.length > 1 ? -1 : undefined,
    );
    return [...own, ...reads].some(
      (each) =>
        (isWhole || (each.isOpen && /[*?[]/.test(each.text) && !LISTERS.has(name))) &&
        holdsCredentials(each.text, this.place),
    );
  }

  /** 環境変数の認証情報を書き出すか。 */
  private checkSecrets(main: string, step: Step, words: readonly Word[]): void {
    const isDumping =
      main === 'printenv' ||
      (main === 'env' && words.length === 1) ||
      (main === 'set' && words.length === 1) ||
      (/^(?:export|declare|typeset)$/.test(main) &&
        words.slice(1).some(({ text }) => /^-\w*[px]/.test(text)));
    const isNamed = [...words, ...step.reads].some(({ text }) => SECRET_NAME.test(text));
    const isGiven = step.inputs.some((text) => SECRET_NAME.test(text));
    if (isDumping || isNamed || isGiven) this.findings.push(security('環境変数の認証情報を読む'));
  }

  private program(name: string, args: readonly Word[], step: Step, depth: number): void {
    const texts = args.map(({ text }) => text);
    if (name === 'git') {
      const call = readGit(texts);
      this.findings.push(...reviewGit(call, (path) => this.isThere(path, call.at), appends(step)));
      for (const inside of launchedByGit(call)) this.apart(() => this.run(inside, depth + 1));
    } else if (name === 'gh' || name === 'glab') {
      const { findings, sending } = reviewForge(name, texts, appends(step));
      this.findings.push(...findings);
      if (sending !== undefined) this.sending.push(sending);
    } else if (REMOVERS.has(name)) this.remove(args, step);
    else if (name === 'find') this.find(texts);
    else if (SHELLS.has(name) || RUNNERS.has(name)) this.shell(name, texts, step, depth);
    else if (INTERPRETERS.has(name)) this.interpreter(texts, step);
    else this.findings.push(...reviewRemote(name, texts), ...this.machine(name, texts));
    if (RAISERS.has(name)) this.findings.push(security('管理者の権限で動かす'));
    if (isSqlClient(name)) this.sql(texts, step);
  }

  /** gitが動く場所に、その名前の物があるか。場所が分からなければ、拡張子で見分ける。 */
  private isThere(path: string, at: string | undefined): boolean {
    const isOpen = at !== undefined && /[$`]/.test(at.replace(/^\$(?:HOME|\{HOME\})(?=\/|$)/, ''));
    const cwd = isOpen ? undefined : at === undefined ? this.place.cwd : locate(at, this.place);
    const found = locate(path, { ...this.place, cwd });
    return found === undefined ? /\.[a-z]\w*$/i.test(path) : existsSync(found);
  }

  private remove(args: readonly Word[], step: Step): void {
    const texts = args.map(({ text }) => text);
    const names = new Set(operands(texts));
    const targets = args.filter(({ text }) => names.has(text));
    if (targets.some(isBlindTarget)) this.isBlind = true;
    // 対象が無いか、xargsなどが後ろへ足すなら、何を消すかが分からない
    const isFed = step.words.some(({ text }) => /^(?:xargs|parallel)$/.test(programOf(text)));
    if (
      isFed ||
      targets.length === 0 ||
      [this.place.cwd, ...this.others].some((cwd) =>
        targets.some((target) => !staysInside(target, { ...this.place, cwd })),
      )
    ) {
      this.findings.push(irreversible(REMOVING));
    }
  }

  private find(args: readonly string[]): void {
    if (args.includes('-delete'))
      this.findings.push(irreversible('見つけたファイルを消す（find）'));
    const { place } = this;
    // 動かす場所は、見つけた物ごとに変わる
    this.place = { ...place, cwd: undefined };
    args.forEach((arg, i) => {
      if (!/^-(?:exec|execdir|ok|okdir)$/.test(arg)) return;
      const end = args.findIndex((a, j) => j > i && (a === ';' || a === '+'));
      const inside = args.slice(i + 1, end < 0 ? undefined : end);
      const step = {
        words: inside.map(word),
        inputs: [],
        reads: [],
        writes: [],
        inner: [],
        groups: [],
      };
      this.walk(step, MAX_DEPTH - 1);
    });
    this.place = place;
  }

  /** シェルか、引数をシェルとして読む物。渡した文も読む。 */
  private shell(name: string, args: readonly string[], step: Step, depth: number): void {
    const isShell = SHELLS.has(name);
    if (name === 'eval') this.run(args.join(' '), depth + 1);
    else if (name === 'ssh') this.overSsh(args, depth);
    else {
      const at = args.findIndex((arg) => /^-[A-Za-z]*c$/.test(arg));
      const inside = isShell
        ? at < 0
          ? []
          : [args[at + 1] ?? '']
        : args.filter((a) => /\s/.test(a));
      for (const text of inside) this.apart(() => this.run(text, depth + 1));
    }
    if (!isShell && name !== 'eval' && name !== 'ssh') return;
    for (const text of step.inputs) this.apart(() => this.run(text, depth + 1));
    if (this.isFromOutside(step)) {
      this.findings.push(security('取ってきたか復号した中身を、そのまま動かす'));
    }
    const said = spokenBy(step.source);
    if (said !== undefined) this.apart(() => this.run(said, depth + 1));
  }

  /** 相手の計算機で動くコマンド。場所は、こちらの作業場所とは別の物。 */
  private overSsh(args: readonly string[], depth: number): void {
    const taking = '-b -c -D -E -e -F -I -i -J -L -l -m -O -o -p -Q -R -S -W -w'.split(' ');
    const [host, ...rest] = operandsUntilHost(args, taking);
    if (host === undefined || rest.length === 0) return;
    this.apart(() => {
      this.place = { ...this.place, cwd: undefined, root: '/nonexistent' };
      this.run(rest.join(' '), depth + 1);
    });
  }

  /** 流し込む元か、中で先に動く物に、外から取ってくる物があるか。 */
  private isFromOutside(step: Step): boolean {
    const isBringing = (s: Step): boolean =>
      s.words.some(({ text }) => DOWNLOADERS.has(programOf(text))) || s.inner.some(isBringing);
    for (let from = step.source; from !== undefined; from = from.source) {
      if (isBringing(from)) return true;
    }
    return step.inner.some(isBringing);
  }

  /** 渡した文の中の語の並びから、gitやghの呼び出しを探す。 */
  private interpreter(args: readonly string[], step: Step): void {
    if (this.isFromOutside(step)) {
      this.findings.push(security('取ってきたか復号した中身を、そのまま動かす'));
    }
    if (this.isContained) return;
    const said = spokenBy(step.source);
    const codes = [
      ...values(args, '-c', '-e', '-p', '-r', '--eval', '--print'),
      ...step.inputs,
      ...(said === undefined ? [] : [said]),
    ];
    for (const code of codes) {
      if (erasesData(code)) this.findings.push(irreversible('データベースの中身を消す'));
      for (const line of code.split(/[;\n]/)) {
        const words = line.split(/[\s[\](),'"`]+/).filter((w) => w !== '');
        words.forEach((w, i) => {
          if (/^(?:rm|git|gh|glab|npm|docker|twine|kubectl|terraform)$/.test(w)) {
            this.program(w, words.slice(i + 1).map(word), { ...step, inputs: [] }, MAX_DEPTH);
          }
        });
      }
    }
  }

  private sql(args: readonly string[], step: Step): void {
    const said = spokenBy(step.source);
    if ([...args, ...step.inputs, said ?? ''].some(erasesData)) {
      this.findings.push(irreversible('データベースの中身を消す'));
    }
  }

  /** この計算機そのものの状態を変える物。 */
  private machine(name: string, args: readonly string[]): Finding[] {
    if (BREAKERS.has(name) || name.startsWith('mkfs.')) {
      return [irreversible(`ディスクかファイルの中身を消す（${name}）`)];
    }
    if (name === 'dd' && args.some((arg) => /^of=(?!\/dev\/(?:null|stdout))/.test(arg))) {
      return [irreversible('ディスクかファイルの中身を上書きする（dd）')];
    }
    if (name === 'truncate' && (hasShort(args, 's') || hasLong(args, '--size', '--s'))) {
      return [irreversible('ファイルの中身を切り詰める（truncate）')];
    }
    if (/^(?:shutdown|reboot|halt|poweroff)$/.test(name)) {
      return [irreversible('この計算機を止める')];
    }
    if (name === 'crontab' && !hasShort(args, 'l')) {
      return [security('決まった時刻に動く処理を変える（crontab）')];
    }
    if (/^(?:ufw|iptables|ip6tables|nft|setfacl|visudo|passwd|useradd|usermod)$/.test(name)) {
      return [security(`計算機の守りを変える（${name}）`)];
    }
    const isLoose = args.some((arg) => /^(?:0?777|[ugoa]*\+\w*s\w*|[2467]\d{3})$/.test(arg));
    if (name === 'chmod' && isLoose)
      return [security('誰でも書けるか、権限を引き継ぐファイルにする')];
    if (name === 'gpg' && args.some((arg) => arg.startsWith('--export-secret'))) {
      return [security('認証情報を扱う')];
    }
    return [];
  }
}

/** 写す物の、写し先でありうる語。 */
function destinations(args: readonly Word[]): readonly Word[] {
  const texts = args.map(({ text }) => text);
  // 写す先を先に書く指定（`-t`）なら、どれが先かを決めずに全部見る
  if (hasShort(texts, 't') || hasLong(texts, '--target-directory', '--t')) return args;
  const isFlag = ({ text }: Word): boolean => text.startsWith('-') && text !== '-';
  const plain = args.filter((arg) => !isFlag(arg));
  const from = args.findIndex((arg) => !isFlag(arg));
  // `--log-file=場所`のように、写し先とは別に書く物もある
  const named = args.filter((arg) => isFlag(arg) && arg.text.includes('='));
  // 場所より後ろに指定があると、最後の語は指定の値かもしれない
  return [...named, ...(args.slice(from).some(isFlag) ? plain.slice(1) : plain.slice(-1))];
}

/** xargsなどが、書いてある語の後ろへ、読めない語を足すか。`-I`なら、足さずに置き換える。 */
function appends({ words }: Step): boolean {
  const texts = words.map(({ text }) => text);
  const at = texts.findIndex((text) => /^(?:xargs|parallel)$/.test(programOf(text)));
  if (at < 0) return false;
  const own = texts.slice(at + 1);
  const end = own.findIndex((text) => /^(?:git|gh|glab)$/.test(programOf(text)));
  const flags = own.slice(0, end < 0 ? undefined : end);
  return !hasShort(flags, 'Ii', 'nPLsdEa') && !hasLong(flags, '--replace', '--rep');
}

/** `echo`や`cat <<EOF`のように、書き出す文が読める物の、その文。 */
function spokenBy(step: Step | undefined): string | undefined {
  if (step === undefined) return undefined;
  const [head, ...rest] = step.words;
  const name = programOf(head?.text ?? '');
  if (name === 'echo' || name === 'printf') {
    return rest
      .map(({ text }) => text)
      .filter((text, i) => i > 0 || !/^-[neE]+$/.test(text))
      .join(' ')
      .replace(/\\n/g, '\n');
  }
  if ((name === 'cat' || name === 'tee') && step.inputs.length > 0) return step.inputs.join('\n');
  return name === 'tee' || name === 'cat' ? spokenBy(step.source) : undefined;
}

/** sshの相手と、その後ろのコマンド。相手より後ろの指定は、コマンドの物。 */
function operandsUntilHost(args: readonly string[], taking: readonly string[]): string[] {
  let i = 0;
  while (i < args.length && (args[i] ?? '').startsWith('-')) {
    i += taking.includes(args[i] ?? '') ? 2 : 1;
  }
  return args.slice(i);
}

export function reviewCommand(command: string, place: Place, isContained: boolean): CommandReview {
  const walk = new Walk(place, isContained, /\b(?:git|gh|glab)\b/.test(command));
  if (command.trim() === '') walk.findings.push(unclear('コマンドが空'));
  else walk.run(command);
  const seen = new Set<string>();
  const findings = walk.findings.filter(({ reason }) => {
    const isNew = !seen.has(reason);
    seen.add(reason);
    return isNew;
  });
  return { findings, sending: walk.sending, isBlind: walk.isBlind };
}
