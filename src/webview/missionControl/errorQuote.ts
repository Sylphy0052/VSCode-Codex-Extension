/**
 * 実行結果から選んだエラーの範囲を、原因を尋ねる下書きにする（Issue #2401）。
 *
 * 送信欄へ入れる前のプレビューに使う。CLIへは何も送らない。機密値は既知の形だけ伏せる
 * （`redactCredentials`の説明のとおり完全ではないので、伏せた件数をプレビューに出す）。
 */
import { neutralizeReservedLine } from '../../provider/sharedReferences';
import { redactCredentials } from '../../secondOpinion/redact';
import type { McTurn } from './protocol';

/** 引用の上限（文字）。超えた分は中ほどを省き、省いた位置と文字数を示す。 */
export const MAX_QUOTE_CHARS = 1_500;
/** 上限を超えたときに頭から残す文字数。残りの枠は末尾に使う（エラーは末尾に出やすい）。 */
const QUOTE_HEAD_CHARS = 600;
/** 発生場所の見出しの上限（文字）。 */
const MAX_SOURCE_CHARS = 200;

export const DEFAULT_QUOTE_QUESTION = 'このエラーの原因を調べてください。';
export const QUOTE_BEGIN = '--- 引用ここから ---';
export const QUOTE_END = '--- 引用ここまで ---';

/** 出力の中の選択範囲（`turn.text`の位置。0始まり、`end`は含まない）。 */
export interface QuoteRange {
  start: number;
  end: number;
}

export interface ErrorQuote {
  /** 伏せ・中略を済ませた引用の本文。 */
  excerpt: string;
  /** 発生場所（ツールの見出しとやり取りの位置）。 */
  source: string;
  /** 伏せた件数。 */
  redacted: number;
  /** 中略した文字数。省いていなければ0。 */
  omitted: number;
  /** 選択の端を語の切れ目まで広げたあとの範囲。 */
  range: QuoteRange;
  /** 出力が切り詰められていて、選択がその切れ目まで届いているか。 */
  cutAtEnd: boolean;
}

/** 範囲の端を空白の切れ目まで広げる。語の途中で切れた秘密値は形が崩れて伏せられないため。 */
function snapToWords(text: string, range: QuoteRange): QuoteRange {
  let { start, end } = range;
  while (start > 0 && !/\s/u.test(text[start - 1] ?? ' ')) start -= 1;
  while (end < text.length && !/\s/u.test(text[end] ?? ' ')) end += 1;
  return { start, end };
}

function oneLine(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}]+/gu, ' ').trim();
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
  const start = Math.max(0, Math.min(range.start, range.end));
  const end = Math.min(turn.text.length, Math.max(range.start, range.end));
  if (start >= end || turn.text.slice(start, end).trim() === '') {
    return { error: '引用するエラーの範囲を実行結果から選んでください' };
  }
  const snapped = snapToWords(turn.text, { start, end });
  const raw = turn.text.slice(snapped.start, snapped.end).replace(/^\s*\n|\s+$/gu, '');
  const masked = redactCredentials(raw);
  // 出力に参照資料の境界行に見える行があると、送信前の照合で引用と誤る（Issue #2416）
  let excerpt = masked.text.split('\n').map(neutralizeReservedLine).join('\n');
  let omitted = 0;
  if (excerpt.length > MAX_QUOTE_CHARS) {
    const tail = MAX_QUOTE_CHARS - QUOTE_HEAD_CHARS;
    omitted = excerpt.length - MAX_QUOTE_CHARS;
    excerpt = `${excerpt.slice(0, QUOTE_HEAD_CHARS)}\n…（中略: ${String(omitted)}文字）…\n${excerpt.slice(-tail)}`;
  }
  const title = redactCredentials(oneLine(turn.title ?? '')).text.slice(0, MAX_SOURCE_CHARS);
  const where = `会話のやり取り${String(position + 1)}件目`;
  return {
    excerpt,
    source: title === '' ? where : `${title}（${where}）`,
    redacted: masked.total,
    omitted,
    range: snapped,
    cutAtEnd: turn.truncated && snapped.end >= turn.text.length,
  };
}

/** 送信欄へ入れる下書き。質問文・発生場所・引用の順で、引用は境界行で囲む。 */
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
