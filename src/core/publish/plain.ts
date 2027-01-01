/**
 * 聞かずに通してよい、決めた書き方かを見る。
 *
 * 審査（review/reader.ts）は、どんな文も読もうとするので、シェルとのずれが残りうる。ここは反対に、
 * どのシェルでも読み方が1つに決まる書き方だけを挙げ、コマンド全体がそれに収まらなければ、利用者に聞く。
 */

/** 語の途中で、そのままの字として使ってよい物。`(`・`{`・`*`・`!`などは、場所や設定で意味が変わる。 */
const BARE = String.raw`[\w./:@%+,^~-]|(?<=[^\s;|&])=|[^\p{ASCII}\p{C}\p{Z}]`;
/** 改行とタブのほかの制御の字を除く。画面に出ない字で、中身を隠せる。 */
const SEEN = String.raw`(?![^\P{Cc}\n\t])`;
/** 中身が、前のコマンドの結果の番号か、ホームの場所に決まる変数。zshは、続く`[`と`:`で中身を変える。 */
const VARIABLE = String.raw`\$(?:\?|\{PIPESTATUS\[\d\]\}|HOME(?!\w)|\{HOME\})(?![[:])`;
const SINGLE = String.raw`'(?:${SEEN}[^'])*'`;
const PLAIN_PATH = String.raw`(?:(?!-)(?:${BARE})+|${SINGLE})`;
/** `"$(…)"`に書いてよい物。続く`)`まで。 */
const INSIDE = String.raw`\$\((?:cat +${PLAIN_PATH}|git +rev-parse +HEAD)\)`;
const DOUBLE_PART = String.raw`${SEEN}[^"$\x60\\]|\\${SEEN}[^\n]|\$(?=[" ])|${VARIABLE}|${INSIDE}`;
const END = String.raw`(?=[ \t\n;|&]|$)`;

const sticky = (source: string): RegExp => new RegExp(source, 'uy');
/** 語の中の、引用符の外の部分。 */
const PART = sticky(
  String.raw`(?:@\{[\w-]+\}|${BARE}|(?<=[^\s;|&])#|\\[!-/:-@[-\x60{-~]|${VARIABLE})+|${SINGLE}`,
);
const DOUBLE = sticky(String.raw`(?:${DOUBLE_PART})+`);
const BLANK = sticky(String.raw`[ \t]+(?:\\\n[ \t]*)*|^\\\n`);
/** コメントを読まない設定のシェルでも、別のコマンドが始まらない物だけ。 */
const COMMENT = sticky(String.raw`#(?:${SEEN}[^\n;&|<>()$\x60])*(?=\n|$)`);
const JOINT = sticky(String.raw`&&|\|\|?(?!&)|;(?!;)`);
/** 向け替えは、語と離れているときだけ。`'7'>a`と`7>a`の`7`が引数かは、シェルで違う。 */
const APART = String.raw`(?<![^\s;|&])`;
const COPY = sticky(String.raw`${APART}[12]?>&[12]${END}`);
/** 向け替え。後ろに、向け先の語が続く。 */
const TOWARD = sticky(String.raw`${APART}(?:[12&]?>>?|<)(?![<>&|(])[ \t]*(?=[^\s;|&<>#])`);
const HEREDOC = sticky(String.raw`<<(?:(['"])(\w+)\1|\\(\w+)|(\w+))${END}`);
const NESTED_HEREDOC = sticky(String.raw`\$\(cat <<(?:(['"])(\w+)\1|\\(\w+))\n`);
const CLOSING = sticky(String.raw`[ \t\n]*\)`);
const SEEN_LINE = new RegExp(String.raw`^(?:${SEEN}[^\n])*$`, 'u');

interface Body {
  mark: string;
  /** 本文の中の変数と置換が、そのままの字になるか。 */
  isQuoted: boolean;
}

class Scanner {
  private at = 0;
  private readonly bodies: Body[] = [];

  constructor(private readonly text: string) {}

  /** 終わりまで、決めた書き方だけで出来ているか。 */
  isPlain(): boolean {
    while (this.at < this.text.length) if (!this.next()) return false;
    return this.bodies.length === 0;
  }

  private take(pattern: RegExp): RegExpExecArray | undefined {
    pattern.lastIndex = this.at;
    const found = pattern.exec(this.text) ?? undefined;
    if (found !== undefined) this.at += found[0].length;
    return found;
  }

  private next(): boolean {
    if (this.text.charAt(this.at) === '\n') {
      this.at += 1;
      return this.bodies.splice(0).every((body) => this.body(body));
    }
    const found =
      this.take(BLANK) ??
      this.take(COMMENT) ??
      this.take(JOINT) ??
      this.take(COPY) ??
      this.take(TOWARD);
    return found !== undefined || this.heredoc() || this.word();
  }

  private heredoc(): boolean {
    const found = this.take(HEREDOC);
    if (found === undefined) return false;
    const [, , quoted, escaped, bare] = found;
    this.bodies.push({
      ...{ mark: quoted ?? escaped ?? bare ?? '', isQuoted: bare === undefined },
    });
    return true;
  }

  /** 本文を、区切りの行まで読む。 */
  private body({ mark, isQuoted }: Body): boolean {
    while (this.at < this.text.length) {
      const end = this.text.indexOf('\n', this.at);
      const line = this.text.slice(this.at, end < 0 ? undefined : end);
      this.at = end < 0 ? this.text.length : end + 1;
      if (line === mark) return true;
      // `EOF)`のように、区切りに見える行は、シェルの版で読み方が違う
      if (line.trim().startsWith(mark) || !SEEN_LINE.test(line)) return false;
      if (!isQuoted && /[$`\\]/.test(line)) return false;
    }
    return false;
  }

  private word(): boolean {
    const from = this.at;
    while (this.at < this.text.length) {
      if (this.take(PART) !== undefined) continue;
      if (this.text.charAt(this.at) !== '"') break;
      this.at += 1;
      if (!this.double()) return false;
    }
    return this.at > from;
  }

  /** 二重引用符の中を、閉じる所まで読む。 */
  private double(): boolean {
    while (this.at < this.text.length) {
      if (this.take(DOUBLE) !== undefined) continue;
      // 外側の本文がまだなら、どちらの本文が先かがシェルで違いうる
      const found = this.bodies.length > 0 ? undefined : this.take(NESTED_HEREDOC);
      if (found === undefined) break;
      const mark = found[2] ?? found[3] ?? '';
      if (!this.body({ mark, isQuoted: true }) || this.take(CLOSING) === undefined) return false;
    }
    this.at += 1;
    return this.text.charAt(this.at - 1) === '"';
  }
}

export const isPlain = (command: string): boolean => new Scanner(command).isPlain();
