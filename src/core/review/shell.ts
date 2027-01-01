/**
 * シェルのコマンドを、動く1つずつの単語の並びに分ける。
 * 見落とすと聞かずに動くので、読めない書き方は「読めない」と返し、呼ぶ側が利用者に聞く。
 */
import { Reader, type Step, type Word } from './reader';

export type { Step, Word } from './reader';

export interface Parsed {
  steps: Step[];
  /** 引用符か括弧が閉じていないなど、分け方を決められない。 */
  isBroken: boolean;
  /** bashの版か設定で、読み方が割れる書き方がある。 */
  isOdd: boolean;
}

export function parse(command: string): Parsed {
  const { steps, isBroken, isOdd } = new Reader(command).read();
  return { steps, isBroken, isOdd };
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
