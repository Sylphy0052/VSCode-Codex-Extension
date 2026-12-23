import type { RefObject } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { editTemplate } from '../../provider/promptTemplates';
import type { McPromptTemplate } from './protocol';

/**
 * 指示欄への定型文の挿入と取り消し（Issue #2415）。Claude Code・Codexの指示欄と、
 * Antigravityの指示欄（Issue #2715）で使う。文字を入れるだけで、CLIへは何も送らない。
 */

/** 指示欄の中の選択範囲。 */
interface TextRange {
  start: number;
  end: number;
}

/** 開いた画面（定型文か参照資料か。Issue #2416）。 */
export type InsertDialogKind = 'template' | 'reference';

/** 定型文・参照資料の画面を開いた時点の指示欄。 */
interface OpenedRange extends TextRange {
  kind: InsertDialogKind;
  sessionKey: string;
  text: string;
}

/** 直前の挿入。挿入後に指示欄を変えていなければ、挿入前へ戻せる。 */
interface LastInsert extends TextRange {
  before: string;
  after: string;
}

/** Ctrl+Zで挿入を取り消した後、標準の取り消しを入れ直しの対象として待つ時間。 */
const UNDO_RESTORE_MS = 1000;

/** ブラウザ標準の取り消し（Ctrl+Zやメニューの「元に戻す」）による入力か。 */
function isHistoryUndo(e: Event): boolean {
  return e instanceof InputEvent && e.inputType === 'historyUndo';
}

export interface TemplateInsertion {
  /** 開いている画面の種類。閉じていれば`undefined`。 */
  openKind: InsertDialogKind | undefined;
  canUndo: boolean;
  open: (kind: InsertDialogKind) => void;
  /** 挿入せずに画面を閉じ、開いた時点の選択範囲へ戻す。 */
  close: () => void;
  /** 開いた時点の選択範囲を本文で置き換える。入れなかったら理由を返す。 */
  insert: (
    template: Pick<McPromptTemplate, 'body' | 'revision'>,
    expectedRevision: number,
    kind?: InsertDialogKind,
  ) => string | undefined;
  /** 参照資料の引用を、行頭から始まるように入れる（Issue #2416）。 */
  insertCitation: (citation: string) => string | undefined;
  /** 選択範囲を置き換えずに、カーソル位置へ下書きを足す（Issue #2401）。 */
  insertAtCaret: (draft: string) => void;
  /** 指示欄を丸ごと置き換える。取り消しの対象にしない。 */
  replaceAll: (text: string) => void;
  undo: () => void;
  /** 指示欄のkeydownで最初に呼ぶ（IMEの変換中を除く）。取り消しとして扱ったら真。 */
  handleUndoKey: (e: KeyboardEvent) => boolean;
  /** 指示欄のinputで最初に呼ぶ。標準の取り消しを打ち消したら真。 */
  handleHistoryUndo: (e: InputEvent & { currentTarget: HTMLTextAreaElement }) => boolean;
  /** 指示欄のblur・pointerdownで呼ぶ。 */
  forgetUndoKey: () => void;
}

export function useTemplateInsertion(options: {
  sessionKey: string;
  text: string;
  setText: (text: string) => void;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  /** この部品が指示欄を書き換えたとき。候補の一覧を閉じるのに使う。 */
  onEdit?: () => void;
}): TemplateInsertion {
  const { sessionKey, text, inputRef } = options;
  /**
   * 画面を開いた時点の会話・指示欄の文字・選択範囲。閉じるまで持つ。
   * 挿入は画面の応答を待った後に呼ばれるので、最新の値をrefでも持つ。
   */
  const [range, setRange] = useState<OpenedRange | undefined>(undefined);
  const rangeRef = useRef(range);
  rangeRef.current = range;
  const textRef = useRef(text);
  textRef.current = text;
  const [lastInsert, setLastInsert] = useState<LastInsert | undefined>(undefined);
  /** 次に当てる選択範囲。描画の後で入力欄へ当てる。 */
  const pendingRange = useRef<TextRange | undefined>(undefined);
  /**
   * Ctrl+Zで挿入を取り消したときに戻した文と選択範囲。VS Codeのwebviewは、Ctrl+Zのkeydownを
   * 止めても後から標準の取り消し（`historyUndo`の入力）を走らせ、選択範囲を崩すので、それが
   * 届いたら入れ直す。次の入力・keydown（IMEの変換中を除く）・blur・クリック・1秒の経過で捨てる。
   */
  const pendingUndoRestore = useRef<(TextRange & { text: string }) | undefined>(undefined);

  useEffect(() => {
    if (pendingRange.current === undefined || inputRef.current === null) return;
    inputRef.current.focus();
    inputRef.current.setSelectionRange(pendingRange.current.start, pendingRange.current.end);
    pendingRange.current = undefined;
  });

  // 画面を開いたまま別の会話を選んだら閉じる（前の会話のリポジトリへ保存・挿入しない）
  useEffect(() => {
    setRange((opened) =>
      opened === undefined || opened.sessionKey === sessionKey ? opened : undefined,
    );
  }, [sessionKey]);

  const edit = (next: string, selection: TextRange): void => {
    options.onEdit?.();
    options.setText(next);
    pendingRange.current = selection;
  };

  const canUndo = lastInsert !== undefined && lastInsert.after === text;
  /** 直前の挿入を取り消す。挿入後に指示欄を変えていたら何もしない。 */
  const undo = (): LastInsert | undefined => {
    if (lastInsert === undefined || !canUndo) return undefined;
    edit(lastInsert.before, { start: lastInsert.start, end: lastInsert.end });
    setLastInsert(undefined);
    return lastInsert;
  };

  const insert: TemplateInsertion['insert'] = (template, expectedRevision, kind = 'template') => {
    const opened = rangeRef.current;
    const current = textRef.current;
    if (opened === undefined || opened.kind !== kind) return '定型文の画面は閉じられています';
    if (opened.text !== current) {
      return '定型文の画面を開いた後に指示欄が変わったため、挿入しませんでした';
    }
    const { start, end } = opened;
    const result = editTemplate(template, expectedRevision, { text: current, start, end });
    if (!result.ok) {
      return 'この定型文は別の画面で保存し直されました。内容を確かめてから挿入してください';
    }
    setRange(undefined);
    edit(result.text, { start: result.cursor, end: result.cursor });
    setLastInsert({ before: current, after: result.text, start, end });
    return undefined;
  };

  return {
    openKind: range?.kind,
    canUndo,
    open: (kind) => {
      const input = inputRef.current;
      const start = input?.selectionStart ?? text.length;
      setRange({ kind, sessionKey, text, start, end: input?.selectionEnd ?? start });
    },
    close: () => {
      if (range !== undefined) pendingRange.current = { start: range.start, end: range.end };
      setRange(undefined);
    },
    insert,
    insertCitation: (citation) => {
      const opened = rangeRef.current;
      const current = textRef.current;
      if (opened === undefined || opened.kind !== 'reference') {
        return '参照資料の画面は閉じられています';
      }
      if (opened.text !== current) {
        return '参照資料の画面を開いた後に指示欄が変わったため、挿入しませんでした';
      }
      // 境界行は行頭に置く必要があるので、行の途中なら改行を前に足す
      const start = Math.min(opened.start, opened.end);
      const atLineStart = start === 0 || current[start - 1] === '\n';
      const body = atLineStart ? citation : `\n${citation}`;
      return insert({ body, revision: 1 }, 1, 'reference');
    },
    insertAtCaret: (draft) => {
      // 指示欄で範囲を選んでいても置き換えず、その後ろへ足す（入力済みの文章を消さない）。
      // 前の挿入がまだ描画されていなければ、DOMのカーソルは古いので、予約済みの位置を使う
      const current = textRef.current;
      const input = inputRef.current;
      const caretBefore = pendingRange.current?.end ?? input?.selectionEnd ?? current.length;
      const start = Math.min(caretBefore, current.length);
      const lead = start === 0 || current[start - 1] === '\n' ? '' : '\n';
      const next = `${current.slice(0, start)}${lead}${draft}${current.slice(start)}`;
      const caret = start + lead.length + draft.length;
      // 次の描画より前にもう一度入れても、1回目を落とさない
      textRef.current = next;
      edit(next, { start: caret, end: caret });
      setLastInsert({ before: current, after: next, start, end: start });
      input?.focus();
    },
    replaceAll: (next) => {
      setLastInsert(undefined);
      edit(next, { start: next.length, end: next.length });
    },
    undo: () => {
      undo();
    },
    handleUndoKey: (e) => {
      // 次のキー操作が来たら、取り消しの後始末は済んだものとする
      pendingUndoRestore.current = undefined;
      // 挿入は状態経由で入るので、ブラウザの取り消し履歴に載らない。Ctrl+Zで1回の
      // 編集として戻す（挿入後に変えていれば標準の取り消しに任せる）
      if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.key.toLowerCase() !== 'z') return false;
      const undone = undo();
      if (undone === undefined) return false;
      e.preventDefault();
      const restore = { text: undone.before, start: undone.start, end: undone.end };
      pendingUndoRestore.current = restore;
      // Web版のように標準の取り消しが来ない環境でも、印を残し続けない
      window.setTimeout(() => {
        if (pendingUndoRestore.current === restore) pendingUndoRestore.current = undefined;
      }, UNDO_RESTORE_MS);
      return true;
    },
    handleHistoryUndo: (e) => {
      const undone = pendingUndoRestore.current;
      pendingUndoRestore.current = undefined;
      if (undone === undefined || !isHistoryUndo(e)) return false;
      e.currentTarget.value = undone.text;
      e.currentTarget.setSelectionRange(undone.start, undone.end);
      options.setText(undone.text);
      return true;
    },
    forgetUndoKey: () => {
      pendingUndoRestore.current = undefined;
    },
  };
}
