/**
 * シェルのコマンドを、動く1つずつの単語の並びに分ける。
 * 見落とすと聞かずに動くので、読めない書き方は「読めない」と返し、呼ぶ側が利用者に聞く。
 */

export interface Word {
  /** 引用符を外した文。変数や置換は、書いてあるまま残す。 */
  text: string;
  /** 動かすまで中身が決まらない部分がある（変数、コマンドの置換、ファイル名へ広がる記号）。 */
  isOpen: boolean;
  /** 変数が空なら止まる書き方（`${X:?}`）だけで出来ているか。 */
  isGuarded: boolean;
  /** 引用符の外に`{`があるか。 */
  isBraced?: boolean;
  /** 引用符の外に変数か置換があるか。シェルが、空白で何語にも分けることがある。 */
  isLoose?: boolean;
}

export interface Step {
  words: Word[];
  /** 前のコマンドの出力を受ける。 */
  source?: Step;
  /** 前のコマンドの結果しだいで動く（`&&`と`||`の後ろ）。 */
  joint?: 'and' | 'or';
  /** 何番目の`( )`の中か。外側から並べる。中で決めた変数は、外へ伝わらない。 */
  groups: readonly number[];
  /** 標準入力へ直に渡す文（`<<EOF`と`<<<`）。 */
  inputs: string[];
  /** その文に、動かすまで中身が決まらない部分があるか。 */
  isInputOpen?: boolean;
  /** 読む側と書く側の、向け替え先。 */
  reads: Word[];
  writes: Word[];
  /** この中で先に動くコマンド（`$(…)`、`` `…` ``、`<(…)`）。 */
  inner: Step[];
}

export interface Parsed {
  steps: Step[];
  /** 引用符か括弧が閉じていないなど、分け方を決められない。 */
  isBroken: boolean;
}

const newStep = (source?: Step, groups: readonly number[] = []): Step => ({
  ...{ words: [], inputs: [], reads: [], writes: [], inner: [], groups },
  ...(source === undefined ? {} : { source }),
});

/** 開き括弧の次から、対になる閉じ括弧の位置を探す。引用符の中の括弧は数えない。無ければ-1。 */
function closing(text: string, from: number, open: string, close: string): number {
  let depth = 1;
  for (let i = from; i < text.length; i += 1) {
    const char = text.charAt(i);
    if (char === '\\') i += 1;
    else if (char === "'" && open === '(') {
      const end = text.indexOf("'", i + 1);
      if (end < 0) return -1;
      i = end;
    } else if (char === '"' && open === '(') {
      i = endOfDouble(text, i + 1);
      if (i < 0) return -1;
    } else if (char === open) depth += 1;
    else if (char === close) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** 二重引用符の終わり。中の`$(…)`は、別の引用符を持てる。 */
function endOfDouble(text: string, from: number): number {
  for (let i = from; i < text.length; i += 1) {
    const char = text.charAt(i);
    if (char === '\\') i += 1;
    else if (char === '"') return i;
    else if (text.startsWith('$(', i)) {
      i = closing(text, i + 2, '(', ')');
      if (i < 0) return -1;
    }
  }
  return -1;
}

class Reader {
  readonly steps: Step[] = [];
  isBroken = false;
  private at = 0;
  private step = newStep();
  private groups: readonly number[] = [];
  private count = 0;
  private word: Word | undefined;
  /** 次の語を、向け替え先として受け取る所。 */
  private into: Word[] | undefined;
  /** 二重引用符の中を読んでいるか。 */
  private isInDouble = false;
  /** 次の改行の後に本文が始まる、`<<EOF`。 */
  private heredocs: { step: Step; mark: string; isQuoted: boolean; isTabbed: boolean }[] = [];

  constructor(private readonly text: string) {}

  read(): Parsed {
    while (this.at < this.text.length && !this.isBroken) this.next();
    this.endStep(false);
    if (this.heredocs.length > 0) this.isBroken = true;
    return { steps: this.steps, isBroken: this.isBroken };
  }

  /** 今の位置から始まる物だけを照らす。残りを切り出すと、長い文で時間がかかる。 */
  private match(pattern: RegExp, from = this.at): RegExpExecArray | null {
    const here = new RegExp(pattern.source, 'y');
    here.lastIndex = from;
    return here.exec(this.text);
  }

  private add(text: string, how: { isOpen?: boolean; isGuarded?: boolean } = {}): void {
    const { isOpen = false, isGuarded = !isOpen } = how;
    const before = this.word ?? { text: '', isOpen: false, isGuarded: true };
    this.word = {
      text: before.text + text,
      isOpen: before.isOpen || isOpen,
      isGuarded: before.isGuarded && isGuarded,
      ...(before.isBraced === true ? { isBraced: true } : {}),
      ...(before.isLoose === true ? { isLoose: true } : {}),
    };
  }
  /** 変数か置換を足す。 */
  private addOpen(text: string, isGuarded = false): void {
    this.add(text, { isOpen: true, isGuarded });
    if (!this.isInDouble && this.word !== undefined) this.word = { ...this.word, isLoose: true };
  }

  private endWord(): void {
    if (this.word !== undefined) (this.into ?? this.step.words).push(this.word);
    if (this.word !== undefined) this.into = undefined;
    this.word = undefined;
  }

  private endStep(isPiped: boolean): void {
    this.endWord();
    const { step } = this;
    const isEmpty = step.words.length + step.reads.length + step.writes.length === 0;
    const isKept = !isEmpty || step.inner.length > 0;
    if (isKept) this.steps.push(step);
    this.step = newStep(isPiped ? step : undefined, this.groups);
    // `&&`の後ろで改行しても、つながりは続く
    if (!isKept && step.joint !== undefined) this.step.joint = step.joint;
  }

  private group(isOpening: boolean): void {
    this.count += 1;
    this.groups = isOpening ? [...this.groups, this.count] : this.groups.slice(0, -1);
    this.endStep(false);
  }

  private join(how: 'and' | 'or'): void {
    this.at += 1;
    this.endStep(false);
    this.step.joint = how;
  }

  private nested(text: string, target: Step = this.step): void {
    const { steps, isBroken } = parse(text);
    target.inner.push(...steps);
    this.isBroken ||= isBroken;
  }

  private next(): void {
    const { text, at } = this;
    const char = text.charAt(at);
    this.at += 1;
    if (char === '\\') {
      if (text.charAt(at + 1) !== '\n') this.add(text.charAt(at + 1));
      this.at += 1;
    } else if (char === "'") this.quoted(text.indexOf("'", this.at));
    else if (char === '"') this.doubleQuoted();
    else if (char === '$') this.dollar();
    else if (char === '`') this.backtick();
    else if (char === '\n') {
      this.endStep(false);
      this.takeHeredocs();
    } else if (/\s/.test(char)) this.endWord();
    else if (char === '#' && this.word === undefined) {
      const end = text.indexOf('\n', at);
      this.at = end < 0 ? text.length : end;
    } else if (char === '<' || char === '>') this.redirect(char);
    else if (char === '&' && text.charAt(this.at) === '>') {
      this.endWord();
      this.at += text.charAt(this.at + 1) === '>' ? 2 : 1;
      this.into = this.step.writes;
    } else if (char === '&' && text.charAt(this.at) === '&') this.join('and');
    else if (char === '|') {
      if (text.charAt(this.at) === '|') this.join('or');
      else {
        if (text.charAt(this.at) === '&') this.at += 1;
        this.endStep(true);
      }
    } else if (char === '(' || char === ')') this.group(char === '(');
    else if (/[;&]/.test(char)) this.endStep(false);
    else {
      this.add(char, /[*?[{~]/.test(char) ? { isOpen: char !== '~', isGuarded: true } : {});
      if (char === '{' && this.word !== undefined) this.word = { ...this.word, isBraced: true };
    }
  }

  private quoted(end: number): void {
    if (end < 0) {
      this.isBroken = true;
      return;
    }
    this.add(this.text.slice(this.at, end));
    this.at = end + 1;
  }

  private doubleQuoted(): void {
    const end = endOfDouble(this.text, this.at);
    if (end < 0) {
      this.isBroken = true;
      return;
    }
    this.add('');
    this.isInDouble = true;
    while (this.at < end) {
      const char = this.text.charAt(this.at);
      this.at += 1;
      if (char === '\\' && /["\\$`\n]/.test(this.text.charAt(this.at))) {
        if (this.text.charAt(this.at) !== '\n') this.add(this.text.charAt(this.at));
        this.at += 1;
      } else if (char === '$') this.dollar();
      else if (char === '`') this.backtick();
      else this.add(char);
    }
    this.isInDouble = false;
    this.at = end + 1;
  }

  /** `$`の次から。変数・置換・`$'…'`。 */
  private dollar(): void {
    const { text, at } = this;
    if (text.startsWith('((', at)) {
      const end = closing(text, at + 1, '(', ')');
      const inside = text.slice(at + 2, end - 1);
      // 計算ではなく、`$( (…) )`を詰めて書いた物のことがある
      if (end >= 0 && /^\s*[a-z][\w-]*\s+\S/.test(inside)) this.nested(inside);
      this.take(end);
    } else if (text.charAt(at) === '(') {
      const end = closing(text, at + 1, '(', ')');
      if (end >= 0) this.nested(text.slice(at + 1, end));
      this.take(end);
    } else if (text.charAt(at) === '{') {
      const end = closing(text, at + 1, '{', '}');
      const inside = text.slice(at + 1, end);
      if (end >= 0 && /\$\(|`/.test(inside)) this.nested(inside.replace(/^[^$`]*/, ''));
      this.take(end, /^\w+:?\?/.test(inside));
    } else if (text.charAt(at) === "'" && this.word?.isOpen !== true) {
      // `$'\x67it'`のような書き方は、中身を読み取らない
      const end = this.match(/(?:[^'\\]|\\[\s\S])*'/, at + 1);
      if (end === null) this.isBroken = true;
      else {
        this.add(end[0].slice(0, -1), { isOpen: end[0].includes('\\') });
        this.at = at + 1 + end[0].length;
      }
    } else {
      const name = this.match(/\w+|[@*#?$!-]/)?.[0] ?? '';
      if (name === '') this.add('$');
      else this.addOpen(`$${name}`);
      this.at = at + name.length;
    }
  }

  /** `$`の次から`end`までを、中身の決まらない部分として足す。 */
  private take(end: number, isGuarded = false): void {
    if (end < 0) {
      this.isBroken = true;
      return;
    }
    this.addOpen(`$${this.text.slice(this.at, end + 1)}`, isGuarded);
    this.at = end + 1;
  }

  private backtick(): void {
    const end = this.match(/(?:[^`\\]|\\[\s\S])*`/);
    if (end === null) {
      this.isBroken = true;
      return;
    }
    this.nested(end[0].slice(0, -1).replace(/\\([`\\$])/g, '$1'));
    this.addOpen(`\`${end[0]}`);
    this.at += end[0].length;
  }

  private redirect(char: '<' | '>'): void {
    const { text } = this;
    // `2>`の数字は、コマンドの引数ではない
    if (this.word !== undefined && /^\d+$/.test(this.word.text)) this.word = undefined;
    if (text.charAt(this.at) === '(') {
      const end = closing(text, this.at + 1, '(', ')');
      if (end >= 0) this.nested(text.slice(this.at + 1, end));
      this.add(char);
      this.word = this.word && { ...this.word, isOpen: true };
      if (end < 0) this.isBroken = true;
      else this.at = end + 1;
      return;
    }
    this.endWord();
    if (char === '<' && text.startsWith('<<', this.at)) {
      this.at += 2;
      this.into = [];
      this.hereString();
    } else if (char === '<' && text.charAt(this.at) === '<') this.heredoc();
    else {
      const more = this.match(/&(?:\d+|-)|[>|&]?/)?.[0] ?? '';
      this.at += more.length;
      if (!/^&[\d-]/.test(more)) this.into = char === '<' ? this.step.reads : this.step.writes;
    }
  }

  /** `<<<`の後の1語。 */
  private hereString(): void {
    const taken: Word[] = [];
    while (/[ \t]/.test(this.text.charAt(this.at))) this.at += 1;
    this.into = taken;
    while (this.at < this.text.length && !this.isBroken) {
      if (/[\s;|&()<>]/.test(this.text.charAt(this.at))) break;
      this.next();
    }
    this.endWord();
    this.into = undefined;
    this.step.inputs.push(...taken.map((word) => word.text));
    if (taken.some((word) => word.isOpen)) this.step.isInputOpen = true;
  }

  private heredoc(): void {
    const found = this.match(/<(-?)[ \t]*(?:'([^'\n]+)'|"([^"\n]+)"|(\\?[^\s;|&()<>]+))/);
    if (found === null) {
      this.isBroken = true;
      return;
    }
    const [all, tab, single, double, bare = ''] = found;
    this.at += all.length;
    this.heredocs.push({
      step: this.step,
      mark: single ?? double ?? bare.replace(/\\/g, ''),
      isQuoted: single !== undefined || double !== undefined || bare.includes('\\'),
      isTabbed: tab === '-',
    });
  }

  private takeHeredocs(): void {
    for (const { step, mark, isQuoted, isTabbed } of this.heredocs.splice(0)) {
      const lines: string[] = [];
      let isClosed = false;
      while (this.at < this.text.length && !isClosed) {
        const end = this.text.indexOf('\n', this.at);
        const line = this.text.slice(this.at, end < 0 ? undefined : end);
        this.at = end < 0 ? this.text.length : end + 1;
        isClosed = (isTabbed ? line.replace(/^\t+/, '') : line) === mark;
        if (!isClosed) lines.push(line);
      }
      const body = lines.join('\n');
      step.inputs.push(body);
      if (!isClosed) this.isBroken = true;
      if (!isQuoted) this.innerOf(body, step);
      if (!isQuoted && /[$`\\]/.test(body)) step.isInputOpen = true;
    }
  }

  /** 引用符の無い`<<EOF`の本文では、置換が動く。 */
  private innerOf(body: string, step: Step): void {
    for (let i = body.indexOf('$('); i >= 0; i = body.indexOf('$(', i + 2)) {
      const end = closing(body, i + 2, '(', ')');
      if (end >= 0) this.nested(body.slice(i + 2, end), step);
    }
    for (const [, inside = ''] of body.matchAll(/(?<!\\)`([^`]*)`/g)) this.nested(inside, step);
  }
}

export function parse(command: string): Parsed {
  return new Reader(command).read();
}

const LIST = /(?<!\$)\{([^{},]*(?:,[^{},]*)+)\}/;
const MAX_EXPANDED = 64;

/** `a/{b,c}`を、シェルと同じに`a/b`と`a/c`へ分ける。多すぎれば、元の語のまま返す。 */
export function expand(given: Word): Word[] {
  if (given.isBraced !== true) return [given];
  let texts = [given.text];
  while (texts.some((text) => LIST.test(text))) {
    texts = texts.flatMap((text) => {
      const found = LIST.exec(text);
      if (found === null) return [text];
      const [all, inside = ''] = found;
      const [before, after] = [text.slice(0, found.index), text.slice(found.index + all.length)];
      return inside.split(',').map((each) => `${before}${each}${after}`);
    });
    if (texts.length > MAX_EXPANDED) return [given];
  }
  return texts.map((text) => ({ ...given, text }));
}
