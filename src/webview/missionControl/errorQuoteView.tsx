/**
 * 実行結果のエラーを選んで原因を尋ねる操作の画面（Issue #2401）。
 *
 * 「原因を質問」で選択範囲から引用を作ってプレビューを出し、「送信欄に入れる」を押したときだけ
 * 指示欄へ入れる。送信は指示欄の通常の操作に任せる。
 */
import type { JSX } from 'preact';
import { useState } from 'preact/hooks';
import {
  DEFAULT_QUOTE_QUESTION,
  quoteDraft,
  quoteError,
  type ErrorQuote,
  type QuoteRange,
} from './errorQuote';
import type { McTurn } from './protocol';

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
  const before = document.createRange();
  before.selectNodeContents(pre);
  before.setEnd(range.startContainer, range.startOffset);
  const start = before.toString().length;
  return { start, end: start + range.toString().length };
}

/** 開いたツール出力の下に出す「原因を質問」。選択が無ければ理由を出す。 */
export function QuoteErrorButton(props: {
  turn: McTurn;
  position: number;
  onQuote: (quote: ErrorQuote) => void;
  onError: (message: string) => void;
}): JSX.Element {
  const pick = (button: HTMLElement): void => {
    const pre = button.closest('.turn')?.querySelector('pre.turn-output');
    const range = pre ? selectionRangeIn(pre, window.getSelection()) : undefined;
    if (range === undefined) {
      props.onError('この実行結果の中で、引用するエラーの範囲を選んでから押してください');
      return;
    }
    const quote = quoteError(props.turn, props.position, range);
    if ('error' in quote) props.onError(quote.error);
    else props.onQuote(quote);
  };
  return (
    <button
      type="button"
      class="btn turn-quote"
      title="選んだ範囲を引用して、原因を尋ねる下書きを作る（送信はしない）"
      // 押したときに出力の選択が外れないようにする
      onMouseDown={(e) => e.preventDefault()}
      onClick={(e) => pick(e.currentTarget)}
    >
      原因を質問
    </button>
  );
}

/** 引用のプレビュー。発生場所と引用を見せ、質問文だけ直せる。 */
export function QuotePreview(props: {
  quote: ErrorQuote;
  /** 下書きを指示欄へ入れる。入れられなければ理由の文。 */
  onInsert: (draft: string) => string | undefined;
  onClose: () => void;
}): JSX.Element {
  const { quote } = props;
  const [question, setQuestion] = useState(DEFAULT_QUOTE_QUESTION);
  const [error, setError] = useState<string | undefined>(undefined);
  const insert = (): void => {
    const refused = props.onInsert(quoteDraft(quote, question));
    if (refused === undefined) props.onClose();
    else setError(refused);
  };
  return (
    <div class="quote-preview" role="dialog" aria-label="原因を質問する下書き">
      <p class="quote-source">
        発生場所: <span>{quote.source}</span>
      </p>
      <label class="quote-question">
        質問文
        <input type="text" value={question} onInput={(e) => setQuestion(e.currentTarget.value)} />
      </label>
      <pre class="quote-excerpt">{quote.excerpt}</pre>
      <p class="notice">
        {quote.redacted > 0
          ? `機密値らしい値を${String(quote.redacted)}件伏せました。`
          : '既知の形の機密値は見つかりませんでした。'}
        {quote.omitted > 0 ? ` 長いため中ほどの${String(quote.omitted)}文字を省きました。` : ''}
        {quote.cutAtEnd ? ' 出力は途中で切り詰められています。' : ''}
        送信欄のカーソル位置へ入れます。送信はしません。
      </p>
      {error === undefined ? null : <p class="error">{error}</p>}
      <div class="quote-actions">
        <button type="button" class="btn primary" onClick={insert}>
          送信欄に入れる
        </button>
        <button type="button" class="btn" onClick={props.onClose}>
          取消
        </button>
      </div>
    </div>
  );
}
