/**
 * シェルの文を、bashの字句の決まりに沿って、前から1字ずつ読む。
 *
 * 括弧や引用符だけを先に数えて範囲を切り出すと、bashとずれた所にコマンドを隠せる。中の文も、同じ読み方で続きを読む。
 * bashの版で読み方が割れる書き方は、どちらとも決めずに「読み方が割れる」と返す。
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

const newStep = (source?: Step, groups: readonly number[] = []): Step => ({
  ...{ words: [], inputs: [], reads: [], writes: [], inner: [], groups },
  ...(source === undefined ? {} : { source }),
});

/** 語を区切る字。ほかの空白（改行しない空白や復帰）は、bashでは語の一部になる。 */
const BREAK = /[ \t\n;|&()<>]/;
/** 人には空白か、何も無いように見えるが、bashは区切りとみなさない字。 */
const ODD = /[^\S \t\n]|(?![\t\n])\p{Cc}/u;
/** 中の文を読み進める深さの上限。 */
const MAX_LEVEL = 24;
/** 読み直しも含めて読む字の数の上限。文の長さの倍数で決める。 */
const MAX_TAKEN = { least: 100_000, times: 30 };
/** この後ろに、コマンドが続く語。 */
const LEADING = /^(?:if|then|elif|else|while|until|do|time|!|\{)$/;
/** 1語の中で、配列の添字とみなして調べる数。 */
const MAX_SUBSCRIPTS = 20;

/** 行の終わりに続く`\`の数。 */
function countTail(line: string): number {
  let count = 0;
  while (line.charAt(line.length - 1 - count) === '\\') count += 1;
  return count;
}

const ESCAPES: Record<string, string> = {
  ...{ a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v' },
};
/** `$'\x67it'`の中身。 */
const unescaped = (text: string): string => {
  const plain = text.replace(
    /\\(?:x([0-9a-f]{1,2})|u([0-9a-f]{1,4})|U([0-9a-f]{1,8})|([0-7]{1,3})|([\s\S]))/gi,
    (all, hex?: string, short?: string, long?: string, octal?: string, char = '') => {
      const code = octal === undefined ? (hex ?? short ?? long) : undefined;
      if (octal !== undefined) return String.fromCharCode(parseInt(octal, 8) & 0xff);
      if (code === undefined) return ESCAPES[char] ?? (/["'\\?]/.test(char) ? char : all);
      const point = parseInt(code, 16);
      return point > 0x10ffff ? all : String.fromCodePoint(point);
    },
  );
  // 番号が0の字から後ろは、bashが捨てる
  return plain.split('\0')[0] ?? '';
};

interface Start {
  at?: number;
  /** `(`の次から読み、対になる`)`で終わるか。 */
  isInside?: boolean;
  level?: number;
  /** 残りの、読んでよい字の数。中を読む物と共に使う。 */
  budget?: { left: number };
}

export class Reader {
  readonly steps: Step[] = [];
  /** 引用符か括弧が閉じていないなど、分け方を決められない。 */
  isBroken = false;
  /** bashの版か設定で、読み方が割れる書き方がある。 */
  isOdd = false;
  private at: number;
  private readonly isInside: boolean;
  private level: number;
  private readonly budget: { left: number };
  private isDone = false;
  private step = newStep();
  private groups: readonly number[] = [];
  private count = 0;
  private word: Word | undefined;
  /** 次の語を、向け替え先として受け取る所。 */
  private into: Word[] | undefined;
  /** 二重引用符の中を読んでいるか。 */
  private isInDouble = false;
  /** `[[ … =~`の後ろの、括弧と`|`が記号にならない語を読んでいるか。 */
  private isMatching = false;
  private hasCase = false;
  /** `( … )`のすぐ後ろか。 */
  private isAfterGroup = false;
  /** 次の改行の後に本文が始まる、`<<EOF`。 */
  private heredocs: { step: Step; mark: string; isQuoted: boolean; isTabbed: boolean }[] = [];

  constructor(
    private readonly text: string,
    { at = 0, isInside = false, level = 0, budget }: Start = {},
  ) {
    const { least, times } = MAX_TAKEN;
    this.budget = budget ?? { left: least + times * text.length };
    this.at = at;
    this.isInside = isInside;
    this.level = level;
  }

  read(): this {
    if (this.level > MAX_LEVEL) this.isBroken = true;
    while (this.isGoing() && !this.isDone) this.next();
    this.endStep(false);
    if (this.heredocs.length > 0 || (this.isInside && !this.isDone)) this.isBroken = true;
    return this;
  }

  private isGoing(): boolean {
    return this.at < this.text.length && !this.isBroken;
  }

  /** 中の文を読む物。 */
  private inside(text: string, more: Pick<Start, 'at' | 'isInside'> = {}): Reader {
    return new Reader(text, { ...more, level: this.level + 1, budget: this.budget });
  }

  /** 語に分けない文の中の、置換だけを読む。引用符の無い`<<EOF`の本文など。 */
  private literal(): this {
    this.isInDouble = true;
    if (this.level > MAX_LEVEL) this.isBroken = true;
    while (this.isGoing()) this.nextInDouble(this.take());
    return this;
  }

  private take(): string {
    this.at += 1;
    this.budget.left -= 1;
    if (this.budget.left < 0) this.isBroken = true;
    return this.text.charAt(this.at - 1);
  }

  /** 別に読んだ物の、先に動くコマンドを引き取る。 */
  private adopt(inner: readonly Step[], { isBroken, isOdd }: Reader, step = this.step): void {
    step.inner.push(...inner);
    this.isBroken ||= isBroken;
    this.isOdd ||= isOdd;
  }

  /** 今の位置から始まる物だけを照らす。残りを切り出すと、長い文で時間がかかる。 */
  private match(pattern: RegExp): string | undefined {
    const here = new RegExp(pattern.source, 'y');
    here.lastIndex = this.at;
    return here.exec(this.text)?.[0];
  }

  private add(text: string, how: { isOpen?: boolean; isGuarded?: boolean } = {}): void {
    const { isOpen = false, isGuarded = !isOpen } = how;
    const before = this.word ?? { text: '', isOpen: false, isGuarded: true };
    this.word = {
      ...before,
      text: before.text + text,
      isOpen: before.isOpen || isOpen,
      isGuarded: before.isGuarded && isGuarded,
    };
  }
  /** 変数か置換を足す。 */
  private addOpen(text: string, isGuarded = false): void {
    this.add(text, { isOpen: true, isGuarded });
    if (!this.isInDouble && this.word !== undefined) this.word = { ...this.word, isLoose: true };
  }

  /** 中を読み進めてから、`from`からを書いてあるまま、決まらない部分として足す。 */
  private addRaw(from: number, read: () => void): void {
    const { word, isInDouble } = this;
    this.level += 1;
    if (this.level > MAX_LEVEL) this.isBroken = true;
    else read();
    this.level -= 1;
    this.word = word;
    this.isInDouble = isInDouble;
    const raw = this.text.slice(from, this.at);
    this.addOpen(raw, /^\$\{\w+:?\?/.test(raw));
  }

  private endWord(): void {
    const { word } = this;
    if (word === undefined) return;
    this.readSubscripts(word.text);
    (this.into ?? this.step.words).push(word);
    this.into = undefined;
    this.word = undefined;
    if (this.isMatching && /[(|)][$`]/.test(word.text)) this.doubt('$');
    this.isMatching = word.text === '=~' && this.isTesting();
  }

  /**
   * 前は、名前の決まらないコマンドと読んで聞いていた形。読めるようになったが、聞くのをやめるかは別に決める。
   * 囲いの中で聞かないのも、前と同じ。
   */
  private doubt(text: string): void {
    const word = { text, isOpen: true, isGuarded: false };
    this.step.inner.push({ ...newStep(), words: [word] });
  }

  private isTesting(): boolean {
    return this.step.words.some(({ text }) => text === '[[');
  }

  /** 引用符の中でも、配列の添字に書いた置換は、後で計算や`test -v`に渡ると動く。 */
  private readSubscripts(text: string): void {
    if (!/\w\[/.test(text) || !/\$\(|`/.test(text)) return;
    const found = [...text.matchAll(/\w\[/g)];
    if (found.length > MAX_SUBSCRIPTS) this.isOdd = true;
    for (const { index } of found.slice(0, MAX_SUBSCRIPTS)) {
      const inside = this.inside(text, { at: index + 2 }).literal();
      const { inner } = inside.step;
      // 置換が1つも読めない物は、bashも動かさない
      if (!inside.isBroken || inner.length > 0) this.adopt(inner, inside);
    }
  }

  private endStep(isPiped: boolean): void {
    this.endWord();
    const { step } = this;
    this.hasCase ||= step.words.find(({ text }) => !LEADING.test(text))?.text === 'case';
    const isEmpty = step.words.length + step.reads.length + step.writes.length === 0;
    const isKept = !isEmpty || step.inner.length > 0;
    if (isKept) this.steps.push(step);
    // 前にコマンドの無い`|`は、bashでは誤りになる。どこかで読み方がずれている
    if (!isKept && isPiped && !this.isAfterGroup) this.isOdd = true;
    this.isAfterGroup = false;
    // `&&`や`|`の後ろで改行しても、つながりは続く
    this.step = newStep(isPiped ? step : isKept ? undefined : step.source, this.groups);
    if (!isKept && step.joint !== undefined) this.step.joint = step.joint;
  }

  private join(how: 'and' | 'or'): void {
    this.at += 1;
    this.endStep(false);
    this.step.joint = how;
  }

  private next(): void {
    const char = this.take();
    const after = this.text.charAt(this.at);
    if (char === '\\') this.escaped();
    else if (char === "'") this.quoted();
    else if (char === '"') this.doubleQuoted();
    else if (char === '$') this.dollar();
    else if (char === '`') this.backtick();
    else if (char === '\n') {
      this.endStep(false);
      this.takeHeredocs();
    } else if (char === ' ' || char === '\t') this.endWord();
    else if (char === '#' && this.word === undefined) {
      const end = this.text.indexOf('\n', this.at);
      this.at = end < 0 ? this.text.length : end;
    } else if (this.isMatching && /[(|<>]/.test(char)) this.pattern(char);
    else if (char === '<' || char === '>') this.redirect(char);
    else if (char === '&' && after === '>') {
      this.endWord();
      this.at += this.text.charAt(this.at + 1) === '>' ? 2 : 1;
      this.into = this.step.writes;
    } else if (char === '&' && after === '&') this.join('and');
    else if (char === '|' && after === '|') this.join('or');
    else if (char === '|') {
      if (after === '&') this.at += 1;
      this.endStep(true);
    } else if (char === '(') this.open();
    else if (char === ')') this.close();
    else if (char === ';' || char === '&') this.endStep(false);
    else this.plain(char);
  }

  private plain(char: string): void {
    if (ODD.test(char)) this.isOdd = true;
    this.add(char, /[*?[{~]/.test(char) ? { isOpen: char !== '~', isGuarded: true } : {});
    if (char === '{' && this.word !== undefined) this.word = { ...this.word, isBraced: true };
  }

  /** `\`の次。改行なら、前後の行がつながる。 */
  private escaped(): void {
    const before = this.text.charAt(this.at - 2);
    const char = this.take();
    if (char !== '\n') {
      this.add(char);
      return;
    }
    // `<\`の次の行が`<EOF`なら、つながって1つの記号になる
    const isSplit = /[<>&|(]/.test(before) && /[<>&|(\\]/.test(this.text.charAt(this.at));
    if (before === '$' || isSplit) this.isOdd = true;
  }

  private quoted(): void {
    const end = this.text.indexOf("'", this.at);
    if (end < 0) {
      this.isBroken = true;
      return;
    }
    this.add(this.text.slice(this.at, end));
    this.at = end + 1;
  }

  private doubleQuoted(): void {
    const { isInDouble } = this;
    this.add('');
    this.isInDouble = true;
    while (this.isGoing() && this.text.charAt(this.at) !== '"') this.nextInDouble(this.take());
    if (!this.isGoing()) this.isBroken = true;
    this.at += 1;
    this.isInDouble = isInDouble;
  }

  /** 二重引用符の中の1字。 */
  private nextInDouble(char: string): void {
    const after = this.text.charAt(this.at);
    if (char === '\\' && after !== '' && '"\\$`\n'.includes(after)) {
      if (after === '\n' && this.text.charAt(this.at - 2) === '$') this.isOdd = true;
      if (after !== '\n') this.add(after);
      this.at += 1;
    } else if (char === '$') this.dollar();
    else if (char === '`') this.backtick();
    else this.add(char);
  }

  /** `$`の次から。変数・置換・`$'…'`。 */
  private dollar(): void {
    const from = this.at - 1;
    const char = this.text.charAt(this.at);
    if (char === '(') {
      this.addRaw(from, () => {
        this.at += 1;
        if (this.text.charAt(this.at) !== '(' || !this.arithmetic()) this.nest();
      });
    } else if (char === '{') this.addRaw(from, () => this.parameter());
    else if (char === "'" && !this.isInDouble) this.ansi();
    else if (char === '"' && !this.isInDouble) return;
    else {
      // `$[…]`は、古い書き方の計算。二重引用符の中の`$'`は、シェルによって引用符になる
      if (char === '[' || (char === "'" && this.isUnpaired())) this.isOdd = true;
      const name = this.match(/\w+|[@*#?$!-]/) ?? '';
      if (name === '') this.add('$');
      else this.addOpen(`$${name}`);
      this.at += name.length;
    }
  }

  /** 二重引用符の中の`$'`に、対になる引用符が後ろに無いか。 */
  private isUnpaired(): boolean {
    return this.text.indexOf("'", this.at + 1) < 0;
  }

  private ansi(): void {
    this.at += 1;
    const all = this.match(/(?:[^'\\]|\\[\s\S])*'/);
    if (all === undefined) {
      this.isBroken = true;
      return;
    }
    this.at += all.length;
    this.add(unescaped(all.slice(0, -1)), { isOpen: all.includes('\\') });
  }

  /** `(`の次から、対になる`)`までを、コマンドとして読む。 */
  private nest(): void {
    const inside = this.inside(this.text, { at: this.at, isInside: true }).read();
    this.at = inside.at;
    this.adopt(inside.steps, inside);
  }

  /**
   * 今の`(`から、計算の`((…))`として読む。計算でなければ、動かずにfalseを返す。
   * 計算の中の置換は、先に動くコマンドとして残す。
   */
  private arithmetic(): boolean {
    const from = this.at + 1;
    const trial = this.inside(this.text, { at: from });
    if (!trial.balance() || this.text.charAt(trial.at) !== ')') {
      // `$((a) | b)`のような書き方は、bashの版で読み方が違う
      this.isOdd = true;
      return false;
    }
    this.adopt(trial.step.inner, trial);
    const inside = this.text.slice(from, trial.at - 1);
    this.at = trial.at + 1;
    // 計算に見えない物は、`( (…) )`を詰めて書いたつもりのことがある
    if (/^\s*[a-z][\w-]*\s+\S/.test(inside)) {
      const command = this.inside(inside).read();
      this.adopt(command.steps, command);
    }
    return true;
  }

  /** 対になる`)`の次まで進む。語の区切りもコメントも無い所（計算と、照らす形）を読む。 */
  private balance(isPattern = false): boolean {
    if (this.level > MAX_LEVEL) return false;
    let depth = 1;
    while (this.isGoing()) {
      const char = this.take();
      if (char === '(') depth += 1;
      else if (char === ')') depth -= 1;
      else if (char === '"') this.doubleQuoted();
      else if (char === "'") {
        // 計算の中の一重引用符は、bashの版で読み方が違う
        if (!isPattern) this.isOdd = true;
        this.quoted();
      } else this.nextInDouble(char);
      if (depth === 0) return true;
    }
    return false;
  }

  /** `${`の次から`}`まで。中の`{`は数えない。 */
  private parameter(): void {
    const from = this.at - 1;
    const count = this.step.inner.length;
    this.at += 1;
    // `${ コマンド; }`は、新しいbashでは置換。`@P`は、中身を、置換も含めて読み直す
    if (/[\s|(]/.test(this.text.charAt(this.at))) this.isOdd = true;
    while (this.isGoing() && this.text.charAt(this.at) !== '}') {
      const char = this.take();
      if (char === '"') this.doubleQuoted();
      else if (char === "'") {
        // 二重引用符の中では、引用符になるかどうかが、書き方と版で変わる
        if (this.isInDouble) this.isOdd = true;
        else this.quoted();
      } else if (!this.isInDouble && /[<>]/.test(char) && this.text.charAt(this.at) === '(') {
        this.at += 1;
        this.nest();
      } else if (char === '\\') this.at += 1;
      else {
        if (char === '@' && this.text.startsWith('P}', this.at)) this.isOdd = true;
        this.nextInDouble(char);
      }
    }
    if (!this.isGoing()) this.isBroken = true;
    this.at += 1;
    if (this.step.inner.length > count) this.doubt(this.text.slice(from, this.at));
  }

  private backtick(): void {
    const all = this.match(/(?:[^`\\]|\\[\s\S])*`/);
    if (all === undefined) {
      this.isBroken = true;
      return;
    }
    const marks = this.isInDouble ? /\\([`\\$"])/g : /\\([`\\$])/g;
    const inside = this.inside(all.slice(0, -1).replace(marks, '$1'));
    this.adopt(inside.read().steps, inside);
    this.addOpen(`\`${all}`);
    this.at += all.length;
  }

  private open(): void {
    const { at } = this;
    if (this.word !== undefined && /[@*+?]$/.test(this.word.text)) {
      // zshでは、ファイル名の形の後ろの`(…)`に、動かす文を書ける
      if (!this.isTesting()) this.isOdd = true;
      this.pattern('(');
      return;
    }
    // `!(…)`は、設定しだいで、否定にもファイル名の形にもなる
    if (this.word?.text.endsWith('!') === true) this.isOdd = true;
    if (this.text.charAt(at) === '(') {
      const { isOdd } = this;
      if (this.arithmetic()) {
        this.add(this.text.slice(at - 1, this.at), { isOpen: true });
        return;
      }
      // `((a); b)`は、括弧が2つ重なった物と読む。中の`<<EOF`の本文は、コマンドとして動く版がある
      this.isOdd = isOdd || this.text.includes('<<', at);
    }
    if (this.groups.length > MAX_LEVEL) this.isBroken = true;
    this.count += 1;
    this.groups = [...this.groups, this.count];
    this.endStep(false);
  }

  private close(): void {
    if (this.isInside && this.groups.length === 0) {
      this.endStep(false);
      // `$(case a in a) …`の`)`は、形の終わりかもしれない
      if (this.hasCase) this.isOdd = true;
      this.isDone = true;
      return;
    }
    this.groups = this.groups.slice(0, -1);
    this.endStep(false);
    this.isAfterGroup = true;
  }

  /** 括弧と`|`が記号にならない所の1字。 */
  private pattern(char: string): void {
    const from = this.at - 1;
    if (char === '(') this.addRaw(from, () => void (this.isBroken ||= !this.balance(true)));
    else this.add(char);
    if (char === '<' || char === '>') this.isOdd = true;
  }

  private redirect(char: '<' | '>'): void {
    // `2>`の数字は、コマンドの引数ではない。`'2'>`なら引数
    const digits = /^\d+$/.exec(this.word?.text ?? '')?.[0];
    if (digits !== undefined) {
      const from = this.at - 1 - digits.length;
      const isBare =
        this.text.startsWith(digits, from) && !/[^ \t\n;|&()<>]/.test(this.text.charAt(from - 1));
      if (isBare) this.word = undefined;
    }
    if (this.text.charAt(this.at) === '(') {
      this.at += 1;
      this.nest();
      this.add(char, { isOpen: true, isGuarded: true });
      return;
    }
    this.endWord();
    if (char === '<' && this.text.startsWith('<<', this.at)) {
      this.at += 2;
      this.hereString();
    } else if (char === '<' && this.text.charAt(this.at) === '<') this.heredoc();
    else {
      // `>&2a`は、`2a`というファイルへ書く
      const more = this.match(/&(?:\d+|-)(?=[ \t\n;|&()<>]|$)|[>|&]?/) ?? '';
      this.at += more.length;
      if (!/^&[\d-]/.test(more)) this.into = char === '<' ? this.step.reads : this.step.writes;
    }
  }

  /** `<<<`の後の1語。 */
  private hereString(): void {
    const taken: Word[] = [];
    this.skipBlanks();
    this.into = taken;
    while (this.isGoing() && !BREAK.test(this.text.charAt(this.at))) this.next();
    this.endWord();
    this.into = undefined;
    this.step.inputs.push(...taken.map((word) => word.text));
    if (taken.some((word) => word.isOpen)) this.step.isInputOpen = true;
  }

  private skipBlanks(): void {
    this.at += this.match(/[ \t]*/)?.length ?? 0;
  }

  /** `<<`の後の区切りの語。引用符は、語のどこに付いていても外して比べる。 */
  private heredoc(): void {
    this.at += 1;
    const isTabbed = this.text.charAt(this.at) === '-';
    if (isTabbed) this.at += 1;
    this.skipBlanks();
    const from = this.at;
    let [mark, isQuoted] = ['', false];
    while (this.isGoing() && !BREAK.test(this.text.charAt(this.at))) {
      const part = this.match(/'[^'\n]*'|"[^"\\$`\n]*"|\\[^\n]|[^'"\\$`]/);
      if (part === undefined) {
        this.isBroken = true;
        return;
      }
      if (ODD.test(part)) this.isOdd = true;
      if (/^['"\\]/.test(part)) isQuoted = true;
      mark += part.startsWith('\\') ? part.slice(1) : part.replace(/^(['"])(.*)\1$/, '$2');
      this.at += part.length;
    }
    if (this.at === from || this.text.charAt(from) === '#') this.isBroken = true;
    this.heredocs.push({ step: this.step, mark, isQuoted, isTabbed });
  }

  private takeHeredocs(): void {
    for (const { step, mark, isQuoted, isTabbed } of this.heredocs.splice(0)) {
      const lines: string[] = [];
      let [isClosed, isJoined] = [false, false];
      while (this.at < this.text.length && !isClosed) {
        const end = this.text.indexOf('\n', this.at);
        const line = this.text.slice(this.at, end < 0 ? undefined : end);
        const given = isTabbed ? line.replace(/^\t+/, '') : line;
        this.at = end < 0 ? this.text.length : end + 1;
        isClosed = given === mark && !isJoined;
        if (!isClosed) lines.push(line);
        // `$(cat <<EOF`の中では、`EOF)`でも本文が終わる版がある
        if (!isClosed && this.isInside && given.startsWith(mark) && given.includes(')')) {
          this.isOdd = true;
        }
        // 引用符の無い本文では、`\`で終わる行は次の行とつながり、次の行は区切りにならない
        isJoined = !isQuoted && countTail(line) % 2 === 1;
      }
      const body = lines.join('\n');
      step.inputs.push(body);
      if (!isClosed) this.isBroken = true;
      if (isQuoted || !/[$`\\]/.test(body)) continue;
      step.isInputOpen = true;
      const inside = this.inside(body).literal();
      this.adopt(inside.step.inner, inside, step);
    }
  }
}
