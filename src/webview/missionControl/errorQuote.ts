/**
 * 実行結果から選んだエラーの範囲を、原因を尋ねる下書きにする（Issue #2401）。
 *
 * 指示欄へ入れる前のプレビューに使う。CLIへは何も送らない。機密値は既知の形だけ伏せる
 * （`redactCredentials`の説明のとおり完全ではないので、伏せた件数をプレビューに出す）。
 */
import { neutralizeReservedLine } from '../../provider/sharedReferences';
import { PRIVATE_KEY_PATTERN, REDACTION_MARK, redactCredentials } from '../../secondOpinion/redact';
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

/** 引用の境界行に見える行（崩れたもの・全角のものも含む）。 */
const QUOTE_BOUNDARY_LIKE = /^[\s\u3000]*[-‐－―ー─]{2,}[\s\u3000]*引用ここ/u;
/** PEMの区切りの線。 */
const PEM_DASHES = '-'.repeat(5);
/** 秘密鍵の始まりの行。 */
const KEY_BEGIN = new RegExp(`${PEM_DASHES}BEGIN[A-Z ]*PRIVATE KEY${PEM_DASHES}`, 'u');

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
  /** 語の切れ目・秘密鍵の区切りまで広げたあとの範囲。 */
  range: QuoteRange;
  /** 選んだ範囲より広げたか。 */
  widened: boolean;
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

/**
 * 範囲が秘密鍵のブロックに掛かっていたら、ブロック全体まで広げる。鍵の途中の行だけでは
 * 始まりと終わりの行が無く、伏せる規則に合わないため。終わりの行が無い（出力が切れた）
 * 鍵は、始まりから出力の終わりまでを範囲に入れる。
 */
function coverKeyBlocks(text: string, range: QuoteRange): QuoteRange {
  let { start, end } = range;
  const blocks = new RegExp(PRIVATE_KEY_PATTERN.source, 'g');
  for (const m of text.matchAll(blocks)) {
    const blockEnd = m.index + m[0].length;
    if (m.index < end && blockEnd > start) {
      start = Math.min(start, m.index);
      end = Math.max(end, blockEnd);
    }
  }
  // 閉じたブロックを空白で塗り、残った始まりの行（閉じていない鍵）を探す
  const rest = text.replace(blocks, (block) => ' '.repeat(block.length));
  const open = KEY_BEGIN.exec(rest);
  if (open !== null && open.index < end) {
    start = Math.min(start, open.index);
    end = text.length;
  }
  return { start, end };
}

/** 引用・参照資料の境界行に見える行を崩す。出力から引用の終わりを偽装させないため。 */
function neutralizeLine(line: string): string {
  if (QUOTE_BOUNDARY_LIKE.test(line)) return line.replace(/[-‐－―ー─]/u, (c) => `${c} `);
  return neutralizeReservedLine(line);
}

function oneLine(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}]+/gu, ' ').trim();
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
  const snapped = coverKeyBlocks(turn.text, snapToWords(turn.text, { start, end }));
  // 先頭の空行と末尾の空白を落とす。最初の行の字下げ（スタックトレースなど）は残す
  const raw = turn.text
    .slice(snapped.start, snapped.end)
    .replace(/^(?:[ \t]*\r?\n)+/u, '')
    .replace(/\s+$/u, '');
  const masked = redactCredentials(raw);
  let redacted = masked.total;
  let text = masked.text;
  // 終わりの行が無い鍵は伏せる規則に合わず残るので、始まりから後ろを丸ごと伏せる
  const open = KEY_BEGIN.exec(text);
  if (open !== null) {
    text = `${text.slice(0, open.index)}${REDACTION_MARK}`;
    redacted += 1;
  }
  // 出力の行が引用・参照資料の境界に見えると、送信前の照合（Issue #2416）や読み手が
  // 引用の終わりと誤る。外から引用を閉じて指示を足せないよう崩す
  let excerpt = text.split('\n').map(neutralizeLine).join('\n');
  let omitted = 0;
  if (excerpt.length > MAX_QUOTE_CHARS) {
    const tail = MAX_QUOTE_CHARS - QUOTE_HEAD_CHARS;
    omitted = excerpt.length - MAX_QUOTE_CHARS;
    excerpt = `${excerpt.slice(0, QUOTE_HEAD_CHARS)}\n…（中略: ${String(omitted)}文字）…\n${excerpt.slice(-tail)}`;
  }
  const title = neutralizeLine(
    redactCredentials(oneLine(turn.title ?? '')).text.slice(0, MAX_SOURCE_CHARS),
  );
  const first = lineOf(turn.text, snapped.start);
  const last = lineOf(turn.text, Math.max(snapped.start, snapped.end - 1));
  const lines = first === last ? `${String(first)}行目` : `${String(first)}〜${String(last)}行目`;
  const turnLabel = `会話のやり取り${String(position + 1)}件目・表示中の出力の${lines}`;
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
