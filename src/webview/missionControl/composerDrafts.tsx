import { useLayoutEffect, useReducer } from 'preact/hooks';
import type { DraftAttachment } from './attachmentDraft';

/**
 * 会話ごとの指示欄の下書き（Issue #2799）。指示欄は会話を移るたびに作り直されるので、
 * Mission Controlを開いている間は画面側で持ち、元の会話へ戻ったときに指示欄へ戻す。
 */

interface ComposerDraft {
  text: string;
  /** 中身を変えるときは配列ごと置き換える。 */
  attachments: readonly DraftAttachment[];
  /** 送信の結果を待っているか。待つ間に会話を移って戻っても、同じ下書きを2回送らせない。 */
  isSending: boolean;
  /** 送信中に届いたファイルのパス。送った文と混ざらないよう分けて持ち、送信が終わったら本文へ足す。 */
  lateInsert: string;
  /** 指示欄に出す失敗の理由。移った後に届いた失敗も、戻ったときに読めるようにする。 */
  error: string | undefined;
}

export interface ComposerDrafts {
  byKey: Map<string, ComposerDraft>;
  /** 下書きが変わったときに知らせる先。送信の結果は、送った指示欄が消えた後にも届く。 */
  listeners: Set<(key: string) => void>;
}

export function newComposerDrafts(): ComposerDrafts {
  return { byKey: new Map(), listeners: new Set() };
}

const EMPTY_DRAFT: ComposerDraft = {
  text: '',
  attachments: [],
  isSending: false,
  lateInsert: '',
  error: undefined,
};

const isEmpty = (draft: ComposerDraft): boolean =>
  draft.text === '' &&
  draft.attachments.length === 0 &&
  !draft.isSending &&
  draft.lateInsert === '' &&
  draft.error === undefined;

/** 送信を終える。送信中に届いたパスを本文の後ろへ足す。 */
export function endSending(current: ComposerDraft): Partial<ComposerDraft> {
  const { text, lateInsert } = current;
  const gap = lateInsert !== '' && text !== '' && !/\s$/u.test(text) ? ' ' : '';
  return { isSending: false, lateInsert: '', text: `${text}${gap}${lateInsert}` };
}

export interface ComposerDraftHandle extends ComposerDraft {
  /** 描画を待たずに、今の下書きを読む。 */
  latest: () => ComposerDraft;
  update: (change: (current: ComposerDraft) => Partial<ComposerDraft>) => void;
}

/** 会話の下書きを読み書きする。書いた先は、部品が消えた後も渡した会話のまま変わらない。 */
export function useComposerDraft(drafts: ComposerDrafts, key: string): ComposerDraftHandle {
  const [, redraw] = useReducer((count: number) => count + 1, 0);
  useLayoutEffect(() => {
    const onChange = (changed: string): void => {
      if (changed === key) redraw(undefined);
    };
    drafts.listeners.add(onChange);
    return () => {
      drafts.listeners.delete(onChange);
    };
  }, [drafts, key]);

  const latest = (): ComposerDraft => drafts.byKey.get(key) ?? EMPTY_DRAFT;
  return {
    ...latest(),
    latest,
    update: (change) => {
      const current = latest();
      const next = { ...current, ...change(current) };
      // 入れ直して、最後に書いた順に並べる（pruneAbsentDraftsが古い順に捨てる）
      drafts.byKey.delete(key);
      if (!isEmpty(next)) drafts.byKey.set(key, next);
      for (const listener of drafts.listeners) listener(key);
    },
  };
}
