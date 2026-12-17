/**
 * 実行結果から選んだエラーの範囲を、原因を尋ねる下書きにする（Issue #2401）。
 *
 * 指示欄へ入れる前のプレビューに使う。CLIへは何も送らない。機密値は既知の形だけ伏せる
 * （`redactCredentials`の説明のとおり完全ではないので、伏せた件数をプレビューに出す）。
 * 画面の選択を出力の文字位置へ直す`selectionRangeIn`だけはDOMに触れる。
 */
import { neutralizeReservedLine } from '../../provider/sharedReferences';
import { REDACTION_MARK, redactCredentials } from '../../secondOpinion/redact';
import type { McTurn } from './protocol';

/** 引用の上限（文字）。超えた分は中ほどを省き、省いた位置と文字数を示す。 */
export const MAX_QUOTE_CHARS = 1_500;
/** 上限を超えたときに頭から残す文字数。残りの枠は末尾に使う（エラーは末尾に出やすい）。 */
const QUOTE_HEAD_CHARS = 600;
/** 選択の始まりを行頭へ戻す上限（文字）。秘密値の前置きの語（`Bearer`など）が入る幅。 */
const MAX_LEAD_CHARS = 200;
/** 語の切れ目に数える字。秘密値（トークンやbase64）に入らない区切りの記号も含める。 */
const WORD_BREAK = /[\s"'`,;(){}[\]<>]/u;
/** 発生場所の見出しの上限（文字）。 */
const MAX_SOURCE_CHARS = 200;

export const DEFAULT_QUOTE_QUESTION = 'このエラーの原因を調べてください。';
export const QUOTE_BEGIN = '--- 引用ここから ---';
export const QUOTE_END = '--- 引用ここまで ---';

/**
 * 引用の境界行に見える行。空白・制御文字・ゼロ幅文字・結合文字を除き、NFKCで直した形に当てる
 * （全角・似た線の字・字間を空けた形も拾うため）。
 */
const QUOTE_BOUNDARY_LIKE = /^[\p{Pd}\u2212ー\u2500-\u257F]{2,}引用ここ/u;
/** 境界に見える行の頭に付ける印。行頭が線でなくなるので、引用の境界と取り違えない。 */
const NEUTRALIZED_PREFIX = '> ';
/** 行の区切りとして扱う文字。`\n`以外で区切られた行も、指示欄では別の行に見える。 */
const LINE_BREAKS = /\r\n?|[\u2028\u2029\u0085\v\f]/gu;
/** PEMの区切りの線。 */
const PEM_DASHES = '-'.repeat(5);
/** 秘密鍵（PGPの`PRIVATE KEY BLOCK`も含む）の始まりと終わりの行。 */
const KEY_BEGIN_SOURCE = `${PEM_DASHES}BEGIN[A-Z ]*PRIVATE KEY(?: BLOCK)?${PEM_DASHES}`;
const KEY_END_SOURCE = `${PEM_DASHES}END[A-Z ]*PRIVATE KEY(?: BLOCK)?${PEM_DASHES}`;

/** 引用を指示欄へ入れる口。入れられなければ理由の文を返す。 */
export type QuoteInserter = (draft: string) => string | undefined;

/** 出力の中の選択範囲（`turn.text`の位置。0始まり、`end`は含まない）。 */
export interface QuoteRange {
  start: number;
  end: number;
}

export interface ErrorQuote {
  /** 伏せ・中略を済ませた引用の本文。 */
  excerpt: string;
  /** 発生場所（ツールの見出し、やり取りの位置、出力の行）。 */
  source: string;
  /** 伏せた件数。 */
  redacted: number;
  /** 中略した文字数。省いていなければ0。 */
  omitted: number;
  /** 行頭・語の切れ目・秘密鍵の区切りまで広げたあとの範囲。 */
  range: QuoteRange;
  /** 選んだ範囲より広げたか。 */
  widened: boolean;
  /** 出力が切り詰められていて、選択がその切れ目まで届いているか。 */
  cutAtEnd: boolean;
}

/**
 * 範囲の始まりを行頭まで、終わりを語の切れ目まで広げる。語の途中で切れた秘密値は形が崩れ、
 * 値だけを選ぶと前置きの語（`Bearer`・`password:`など）が外れて、どちらも伏せられないため。
 */
function snapRange(text: string, range: QuoteRange): QuoteRange {
  const from = range.start;
  let { start, end } = range;
  const isBreak = (c: string | undefined): boolean => c === undefined || WORD_BREAK.test(c);
  // 改行の無い長い行（minify済みのコードなど）では行頭まで戻さない。戻しすぎると中略で
  // 選んだ箇所そのものが落ちるため、手前の上限で止める
  const limit = Math.max(0, from - MAX_LEAD_CHARS);
  while (start > limit && text[start - 1] !== '\n') start -= 1;
  if (start > 0 && text[start - 1] !== '\n') {
    // 上限で止まったら、語の途中から始めないよう次の切れ目の後ろまで進める。
    // 切れ目が無ければ、選択の始まりから前の切れ目まで戻す
    while (start < from && !isBreak(text[start - 1])) start += 1;
    if (start === from) while (start > 0 && !isBreak(text[start - 1])) start -= 1;
  }
  while (end < text.length && !isBreak(text[end])) end += 1;
  return { start, end };
}

/**
 * 範囲が秘密鍵のブロックに掛かっていたら、ブロック全体まで広げる。鍵の途中の行だけでは
 * 始まりと終わりの行が無く、伏せる規則に合わないため。終わりの行が無い（出力が切れた）
 * 鍵は、始まりから出力の終わりまでを範囲に入れる。
 */
function coverKeyBlocks(text: string, range: QuoteRange): QuoteRange {
  let { start, end } = range;
  const keys = findKeyBlocks(text);
  for (const block of keys.closed) {
    if (block.start < end && block.end > start) {
      start = Math.min(start, block.start);
      end = Math.max(end, block.end);
    }
  }
  if (keys.unclosedAt !== undefined && keys.unclosedAt < end) {
    start = Math.min(start, keys.unclosedAt);
    end = text.length;
  }
  return { start, end };
}

/**
 * 秘密鍵のブロックの位置。閉じたブロックと、終わりの行が無い最後の鍵の始まりを返す。
 * 始まりの行ごとに終わりの行を前から一度だけ探すので、閉じない始まりが多数あっても遅くならない。
 */
function findKeyBlocks(text: string): { closed: QuoteRange[]; unclosedAt: number | undefined } {
  const closed: QuoteRange[] = [];
  const begin = new RegExp(KEY_BEGIN_SOURCE, 'gu');
  const finish = new RegExp(KEY_END_SOURCE, 'gu');
  for (;;) {
    const opened = begin.exec(text);
    if (opened === null) return { closed, unclosedAt: undefined };
    finish.lastIndex = opened.index + opened[0].length;
    const closing = finish.exec(text);
    if (closing === null) return { closed, unclosedAt: opened.index };
    closed.push({ start: opened.index, end: closing.index + closing[0].length });
    begin.lastIndex = closing.index + closing[0].length;
  }
}

/** 秘密鍵のブロックを丸ごと伏せる。終わりの行が無い鍵は、始まりから後ろを全部伏せる。 */
function maskKeyBlocks(text: string): { text: string; total: number } {
  const keys = findKeyBlocks(text);
  let out = '';
  let at = 0;
  for (const block of keys.closed) {
    out += `${text.slice(at, block.start)}${REDACTION_MARK}`;
    at = block.end;
  }
  if (keys.unclosedAt !== undefined) {
    return {
      text: `${out}${text.slice(at, keys.unclosedAt)}${REDACTION_MARK}`,
      total: keys.closed.length + 1,
    };
  }
  return { text: `${out}${text.slice(at)}`, total: keys.closed.length };
}

/** 引用・参照資料の境界行に見える行を崩す。出力から引用の終わりを偽装させないため。 */
function neutralizeLine(line: string): string {
  const shape = line.normalize('NFKC').replace(/[\s\p{Cc}\p{Cf}\p{M}]+/gu, '');
  if (QUOTE_BOUNDARY_LIKE.test(shape)) return `${NEUTRALIZED_PREFIX}${line}`;
  return neutralizeReservedLine(line);
}

function oneLine(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ').trim();
}

/** `offset`の文字がある行（1始まり）。 */
function lineOf(text: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset; i += 1) if (text[i] === '\n') line += 1;
  return line;
}

/**
 * 画面の選択を、出力の`pre`の中の文字位置へ直す。選択が無い・`pre`の外へはみ出しているときは
 * `undefined`。`pre`の中身は`turn.text`をそのまま並べたもの（検索の強調は`mark`で包むだけ）。
 */
export function selectionRangeIn(
  pre: Element,
  selection: Selection | null,
): QuoteRange | undefined {
  if (selection === null || selection.rangeCount === 0 || selection.isCollapsed) return undefined;
  const range = selection.getRangeAt(0);
  if (!pre.contains(range.startContainer) || !pre.contains(range.endContainer)) return undefined;
  const before = pre.ownerDocument.createRange();
  before.selectNodeContents(pre);
  before.setEnd(range.startContainer, range.startOffset);
  const start = before.toString().length;
  return { start, end: start + range.toString().length };
}

/**
 * やり取りの1件（ツールの出力）と選択範囲から引用を作る。`position`は会話の先頭からの位置
 * （0始まり）。範囲が出力の外・空・空白だけのときは理由の文を返す。
 */
export function quoteError(
  turn: Pick<McTurn, 'role' | 'text' | 'title' | 'truncated'>,
  position: number,
  range: QuoteRange,
): ErrorQuote | { error: string } {
  if (turn.role !== 'tool') {
    return { error: 'ツールの実行結果から選んでください' };
  }
  if (!Number.isFinite(range.start) || !Number.isFinite(range.end)) {
    return { error: '引用するエラーの範囲を実行結果から選んでください' };
  }
  const start = Math.max(0, Math.trunc(Math.min(range.start, range.end)));
  const end = Math.min(turn.text.length, Math.trunc(Math.max(range.start, range.end)));
  if (start >= end || turn.text.slice(start, end).trim() === '') {
    return { error: '引用するエラーの範囲を実行結果から選んでください' };
  }
  const snapped = coverKeyBlocks(turn.text, snapRange(turn.text, { start, end }));
  // 先頭の空行と末尾の空白を落とす。最初の行の字下げ（スタックトレースなど）は残す
  const raw = turn.text
    .slice(snapped.start, snapped.end)
    .replace(/^(?:[ \t]*\r?\n)+/u, '')
    .replace(/\s+$/u, '')
    .replace(LINE_BREAKS, '\n');
  // 鍵は先に丸ごと伏せる。`redactCredentials`はPGPの鍵を扱わず、終わりの行が無い鍵も残すため
  const keys = maskKeyBlocks(raw);
  const masked = redactCredentials(keys.text);
  const redacted = keys.total + masked.total;
  let text = masked.text;
  let omitted = 0;
  if (text.length > MAX_QUOTE_CHARS) {
    const tail = MAX_QUOTE_CHARS - QUOTE_HEAD_CHARS;
    omitted = text.length - MAX_QUOTE_CHARS;
    text = `${text.slice(0, QUOTE_HEAD_CHARS)}\n…（中略: ${String(omitted)}文字）…\n${text.slice(-tail)}`;
  }
  // 出力の行が引用・参照資料の境界に見えると、送信前の照合（Issue #2416）や読み手が
  // 引用の終わりと誤る。外から引用を閉じて指示を足せないよう崩す。中略の切り口で
  // 新しく行頭に来た行も崩すため、中略の後に行う
  const excerpt = text.split('\n').map(neutralizeLine).join('\n');
  const title = neutralizeLine(
    redactCredentials(oneLine(turn.title ?? '')).text.slice(0, MAX_SOURCE_CHARS),
  );
  const first = lineOf(turn.text, snapped.start);
  const last = lineOf(turn.text, Math.max(snapped.start, snapped.end - 1));
  const lineSpan =
    first === last ? `${String(first)}行目` : `${String(first)}〜${String(last)}行目`;
  const turnLabel = `会話のやり取り${String(position + 1)}件目・表示中の出力の${lineSpan}`;
  return {
    excerpt,
    source: title === '' ? turnLabel : `${title}（${turnLabel}）`,
    redacted,
    omitted,
    range: snapped,
    widened: snapped.start < start || snapped.end > end,
    cutAtEnd: turn.truncated && snapped.end >= turn.text.length,
  };
}

/** 指示欄へ入れる下書き。質問文・発生場所・引用の順で、引用は境界行で囲む。 */
export function quoteDraft(quote: ErrorQuote, question: string): string {
  const lines = [
    question.trim() === '' ? DEFAULT_QUOTE_QUESTION : question.trim(),
    `発生場所: ${quote.source}`,
    QUOTE_BEGIN,
    quote.excerpt,
  ];
  if (quote.cutAtEnd) lines.push('…（出力はここで切り詰められています）');
  lines.push(QUOTE_END);
  return `${lines.join('\n')}\n`;
}
