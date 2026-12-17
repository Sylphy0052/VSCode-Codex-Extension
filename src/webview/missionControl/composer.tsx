import type { JSX } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import {
  attachmentLimits,
  measureAttachments,
  retryAttachments,
  type PendingSend,
  type RetryItem,
} from '../../provider/attachmentRetry';
import { formatSize } from '../../provider/attachments';
import { AttachmentRetryPanel } from './attachmentRetryPanel';
import type { Bridge } from './bridge';
import {
  applyCompletion,
  completionTokenAt,
  filterCommands,
  mentionOf,
  stepIndex,
  type McCompletionToken,
} from './composerLogic';
import { editTemplate } from '../../provider/promptTemplates';
import type {
  McAttachment,
  McPromptTemplate,
  McQueuedMessage,
  McSession,
  McSlashCommand,
} from './protocol';
import { TemplatesDialog } from './templates';
import { ReferencesDialog } from './references';

/**
 * 指示欄（Composer。Issue #2137の4・#2158）。
 *
 * - 画像は貼り付け（Ctrl+V）とファイル選択で添える。画像以外のファイルは`@パス`として本文へ入れる
 * - `@`でファイル、行頭の`/`でスラッシュコマンドの候補を出し、↑ / ↓・Enter / Tab・Escで選ぶ
 * - 送信キュー（応答中に送って待たせている指示）を開き、↑ / ↓で選んでDeleteで取り消す
 * - 定型文（Issue #2415）を選んで、開いた時点の選択範囲へ挿入する。挿入は1回の編集として
 *   取り消せる（ボタンかCtrl+Z）。挿入だけで送信はしない
 */

/** 全体のキー（`Shift+A`・`Shift+Q`・パレット）から指示欄を動かす口。 */
export interface ComposerKeys {
  attach: () => void;
  toggleQueue: () => void;
  /** 指示欄へ移り、`@`か`/`を入れて候補を出す。 */
  complete: (trigger: '@' | '/') => void;
  /**
   * 引用の下書きを、押した時点の指示欄のカーソル位置へ入れる（Issue #2401）。送信はしない。
   * 別の会話の指示欄なら入れずに理由を返す。
   */
  insertQuote: (sessionKey: string, draft: string) => string | undefined;
}

export interface ComposerKeysRef {
  current: ComposerKeys | null;
}

/** ファイル候補を取り寄せるまで待つ時間。打つたびに取り寄せない。 */
const FILE_QUERY_DEBOUNCE_MS = 150;
/** 送信キューを開いている間に読み直す間隔。 */
const QUEUE_POLL_MS = 2_000;

/** 定型文・参照資料の画面を開いた時点の指示欄。 */
interface TemplateRange {
  /** 開いた画面（定型文か参照資料か。Issue #2416）。 */
  kind: 'template' | 'reference';
  sessionKey: string;
  text: string;
  start: number;
  end: number;
}

/**
 * 送信の失敗。送信前の照合で使えない引用を外したとき（Issue #2416）は、外した下書きも返し、
 * 指示欄をそれに置き換える（送ってはいない）。
 */
export type ComposerSendFailure = string | { error: string; draft: string };

/** 直前の定型文の挿入。挿入後に指示欄を変えていなければ、挿入前へ戻せる（Issue #2415）。 */
interface TemplateInsert {
  before: string;
  after: string;
  start: number;
  end: number;
}

interface Completion {
  token: McCompletionToken;
  items: Array<{ value: string; description: string }>;
  index: number;
}

/** 指示欄の添付。`id`は指示欄の中で変わらず、外す・残すの指定に使う（Issue #2402）。 */
interface ComposerAttachment extends McAttachment {
  id: string;
}

/** 送る形にする。idと元ファイルの控えは画面の中だけで使う。 */
const toSendable = (list: readonly McAttachment[]): McAttachment[] =>
  list.map(({ name, dataUrl }) => ({ name, dataUrl }));

/** 指示欄の版。本文か添付の並びが変われば変わる（送り直しの計画が古くなったかを見る）。 */
const composerRevision = (text: string, list: readonly ComposerAttachment[]): string =>
  `${text}\u0000${list.map((a) => a.id).join(',')}`;

/** Ctrl+Zで定型文を取り消した後、標準の取り消しを入れ直しの対象として待つ時間。 */
const UNDO_RESTORE_MS = 1000;

/** ブラウザ標準の取り消し（Ctrl+Zやメニューの「元に戻す」）による入力か。 */
function isHistoryUndo(e: Event): boolean {
  return e instanceof InputEvent && e.inputType === 'historyUndo';
}

/** 貼り付けられた画像をデータURLにする。 */
function readAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      resolve(typeof reader.result === 'string' ? reader.result : '');
    };
    reader.onerror = () => {
      reject(reader.error ?? new Error('読み込めませんでした'));
    };
    reader.readAsDataURL(file);
  });
}

export function Composer(props: {
  session: McSession;
  bridge: Bridge;
  keysRef: ComposerKeysRef;
  onSend: (
    text: string,
    attachments: readonly McAttachment[],
    mode: 'wait' | 'interrupt',
  ) => Promise<ComposerSendFailure | undefined>;
  onToast: (message: string) => void;
}): JSX.Element {
  const { session, bridge } = props;
  const [text, setText] = useState('');
  const [attachments, setAttachments] = useState<ComposerAttachment[]>([]);
  const nextAttachmentId = useRef(1);
  /** 容量超過で送らなかった指示（Issue #2402）。送り直すか、やめるまで持つ。 */
  const [pendingSend, setPendingSend] = useState<PendingSend | undefined>(undefined);
  const [keepIds, setKeepIds] = useState<ReadonlySet<string>>(new Set());
  const [needsReselect, setNeedsReselect] = useState<ReadonlySet<string>>(new Set());
  const [retryError, setRetryError] = useState<string | undefined>(undefined);
  const sendSeq = useRef(0);
  /** 次の1件だけの送り方（Issue #2400）。送信に成功したら待機へ戻す。 */
  const [nextMode, setNextMode] = useState<'wait' | 'interrupt'>('wait');
  /** 送り直しの最中か。`sending`の再描画を待たずに二重押下を止める（Issue #2402）。 */
  const retrying = useRef(false);
  const limits = attachmentLimits(session.provider);
  const revision = composerRevision(text, attachments);
  /** 待ちの後で、その間に指示欄が変わったかを見るための最新の版。 */
  const revisionRef = useRef(revision);
  revisionRef.current = revision;
  const measured = measureAttachments(attachments, limits);
  const overIds = new Set(measured.sizes.filter((size) => size.overLimit).map((size) => size.id));
  const withIds = (list: readonly McAttachment[]): ComposerAttachment[] =>
    list.map((a) => {
      const id = `att-${String(nextAttachmentId.current)}`;
      nextAttachmentId.current += 1;
      return { ...a, id };
    });
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const [completion, setCompletion] = useState<Completion | undefined>(undefined);
  const [queue, setQueue] = useState<McQueuedMessage[] | undefined>(undefined);
  const [queueError, setQueueError] = useState<string | undefined>(undefined);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const queueRef = useRef<HTMLUListElement>(null);
  const pendingCaret = useRef<number | undefined>(undefined);
  /**
   * 定型文の画面を開いた時点の会話・指示欄の文字・選択範囲。閉じるまで持つ（Issue #2415）。
   * 挿入は画面の応答を待った後に呼ばれるので、最新の値をrefでも持つ。
   */
  const [templateRange, setTemplateRange] = useState<TemplateRange | undefined>(undefined);
  const templateRangeRef = useRef(templateRange);
  templateRangeRef.current = templateRange;
  const textRef = useRef(text);
  textRef.current = text;
  const [lastInsert, setLastInsert] = useState<TemplateInsert | undefined>(undefined);
  /** 取り消しで戻す選択範囲。描画の後で入力欄へ当てる。 */
  const pendingRange = useRef<{ start: number; end: number } | undefined>(undefined);
  /**
   * Ctrl+Zで定型文を取り消したときに戻した文と選択範囲。VS Codeのwebviewは、Ctrl+Zのkeydownを
   * 止めても後から標準の取り消し（`historyUndo`の入力）を走らせ、選択範囲を崩すので、それが
   * 届いたら入れ直す。次の入力・keydown（IMEの変換中を除く）・blur・クリック・1秒の経過で捨てる。
   */
  const pendingUndoRestore = useRef<{ text: string; start: number; end: number } | undefined>(
    undefined,
  );
  /** スラッシュコマンドの一覧。会話ごとに1回だけ取り寄せる。 */
  const commands = useRef<McSlashCommand[] | undefined>(undefined);
  /** 古い候補の応答で新しい候補を上書きしないための番号。 */
  const querySeq = useRef(0);
  const debounce = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  /** Escで閉じた語。同じ語の中で打ち続ける間は出し直さない。 */
  const dismissed = useRef<number | undefined>(undefined);

  useEffect(
    () => () => {
      if (debounce.current !== undefined) {
        clearTimeout(debounce.current);
      }
    },
    [],
  );

  useEffect(() => {
    if (pendingCaret.current !== undefined && inputRef.current !== null) {
      inputRef.current.setSelectionRange(pendingCaret.current, pendingCaret.current);
      pendingCaret.current = undefined;
    }
    if (pendingRange.current !== undefined && inputRef.current !== null) {
      inputRef.current.focus();
      inputRef.current.setSelectionRange(pendingRange.current.start, pendingRange.current.end);
      pendingRange.current = undefined;
    }
  });

  const showCommands = (token: McCompletionToken, seq: number): void => {
    const list = commands.current;
    if (list === undefined) {
      void bridge.request(session, { action: 'commandCandidates' }).then((result) => {
        if (!result.ok) {
          setError(result.error ?? 'スラッシュコマンドの候補を取り寄せられませんでした');
          return;
        }
        commands.current = result.commands ?? [];
        if (seq === querySeq.current) {
          showCommands(token, seq);
        }
      });
      return;
    }
    const items = filterCommands(list, token.query).map((c) => ({
      value: c.name,
      description: [c.argumentHint, c.description].filter((v) => v !== '').join(' '),
    }));
    setCompletion(items.length === 0 ? undefined : { token, items, index: 0 });
  };

  const showFiles = (token: McCompletionToken, seq: number): void => {
    if (debounce.current !== undefined) {
      clearTimeout(debounce.current);
    }
    debounce.current = setTimeout(() => {
      void bridge
        .request(session, { action: 'fileCandidates', query: token.query })
        .then((result) => {
          if (seq !== querySeq.current) {
            return;
          }
          if (!result.ok) {
            setError(result.error ?? 'ファイルの候補を取り寄せられませんでした');
            setCompletion(undefined);
            return;
          }
          const items = (result.files ?? []).map((f) => ({ value: f, description: '' }));
          setCompletion(items.length === 0 ? undefined : { token, items, index: 0 });
        });
    }, FILE_QUERY_DEBOUNCE_MS);
  };

  /** 本文とカーソルの位置から、候補を出すか閉じるかを決める。 */
  const updateCompletion = (value: string, caret: number): void => {
    querySeq.current += 1;
    const seq = querySeq.current;
    const token = completionTokenAt(value, caret);
    if (token === undefined || dismissed.current === token.start) {
      if (token === undefined) {
        dismissed.current = undefined;
      }
      setCompletion(undefined);
      return;
    }
    dismissed.current = undefined;
    if (token.kind === 'command') {
      showCommands(token, seq);
    } else {
      showFiles(token, seq);
    }
  };

  const accept = (current: Completion): void => {
    const item = current.items[current.index];
    if (item === undefined) {
      return;
    }
    const next = applyCompletion(text, current.token, item.value);
    querySeq.current += 1;
    setText(next.text);
    setCompletion(undefined);
    pendingCaret.current = next.caret;
  };

  const openTemplates = (kind: TemplateRange['kind'] = 'template'): void => {
    const input = inputRef.current;
    const start = input?.selectionStart ?? text.length;
    setTemplateRange({
      kind,
      sessionKey: session.key,
      text,
      start,
      end: input?.selectionEnd ?? start,
    });
  };

  // 画面を開いたまま別の会話を選んだら閉じる（前の会話のリポジトリへ保存・挿入しない）
  useEffect(() => {
    setTemplateRange((range) =>
      range === undefined || range.sessionKey === session.key ? range : undefined,
    );
  }, [session.key]);

  /** 開いた時点の選択範囲を定型文の本文で置き換える。CLIへは何も送らない。 */
  const insertTemplate = (
    template: Pick<McPromptTemplate, 'body' | 'revision'>,
    expectedRevision: number,
    kind: TemplateRange['kind'] = 'template',
  ): string | undefined => {
    const range = templateRangeRef.current;
    const current = textRef.current;
    if (range === undefined || range.kind !== kind) {
      return '定型文の画面は閉じられています';
    }
    if (range.text !== current) {
      return '定型文の画面を開いた後に指示欄が変わったため、挿入しませんでした';
    }
    const result = editTemplate(template, expectedRevision, {
      text: current,
      start: range.start,
      end: range.end,
    });
    if (!result.ok) {
      return 'この定型文は別の画面で保存し直されました。内容を確かめてから挿入してください';
    }
    setTemplateRange(undefined);
    querySeq.current += 1;
    setCompletion(undefined);
    setText(result.text);
    setLastInsert({ before: current, after: result.text, start: range.start, end: range.end });
    pendingRange.current = { start: result.cursor, end: result.cursor };
    return undefined;
  };

  /**
   * 参照資料の引用（境界行つき）を、開いた時点の選択範囲へ挿入する（Issue #2416）。
   * 境界行は行頭に置く必要があるので、行の途中なら改行を前に足す。取り消しは定型文と同じ。
   */
  const insertCitation = (citation: string): string | undefined => {
    const range = templateRangeRef.current;
    const current = textRef.current;
    if (range === undefined || range.kind !== 'reference') {
      return '参照資料の画面は閉じられています';
    }
    if (range.text !== current) {
      return '参照資料の画面を開いた後に指示欄が変わったため、挿入しませんでした';
    }
    const start = Math.min(range.start, range.end);
    const atLineStart = start === 0 || current[start - 1] === '\n';
    return insertTemplate(
      { body: atLineStart ? citation : `\n${citation}`, revision: 1 },
      1,
      'reference',
    );
  };

  /** 指示欄を送信前の照合で外した下書きに置き換える（Issue #2416）。カーソルは末尾。 */
  const replaceDraft = (draft: string): void => {
    querySeq.current += 1;
    setCompletion(undefined);
    setLastInsert(undefined);
    setText(draft);
    pendingRange.current = { start: draft.length, end: draft.length };
  };

  /** 直前の定型文の挿入を取り消す。挿入後に指示欄を変えていたら何もしない。 */
  const undoTemplate = (): boolean => {
    if (lastInsert === undefined || lastInsert.after !== text) {
      return false;
    }
    setText(lastInsert.before);
    setLastInsert(undefined);
    pendingRange.current = { start: lastInsert.start, end: lastInsert.end };
    setCompletion(undefined);
    return true;
  };
  const canUndoTemplate = lastInsert !== undefined && lastInsert.after === text;

  const insertAtCaret = (insert: string, openCompletion: boolean): void => {
    const input = inputRef.current;
    const caret = input?.selectionStart ?? text.length;
    const before = text.slice(0, caret);
    // `@`は前に空白が要る（語の途中の`@`では候補を出さない）
    const lead = insert.startsWith('@') && before !== '' && !/\s$/u.test(before) ? ' ' : '';
    const next = `${before}${lead}${insert}${text.slice(caret)}`;
    const nextCaret = caret + lead.length + insert.length;
    setText(next);
    pendingCaret.current = nextCaret;
    input?.focus();
    if (openCompletion) {
      updateCompletion(next, nextCaret);
    }
  };

  const attach = (): void => {
    void bridge.pickAttachments(session.cwdFull).then((result) => {
      if (!result.ok) {
        setError(result.error ?? '添付を選べませんでした');
        return;
      }
      const images = withIds(result.attachments ?? []);
      if (images.length > 0) {
        setAttachments((list) => [...list, ...images]);
      }
      const paths = result.paths ?? [];
      if (paths.length > 0) {
        insertAtCaret(`${paths.map(mentionOf).join(' ')} `, false);
      }
      setError(result.message);
      inputRef.current?.focus();
    });
  };

  const loadQueue = (): void => {
    void bridge.request(session, { action: 'queuedMessages' }).then((result) => {
      if (!result.ok) {
        setQueueError(result.error ?? '送信キューを読めませんでした');
        return;
      }
      setQueueError(undefined);
      // 読み直しで、フォーカス中の項目が送られて消えると、フォーカスがbodyへ落ちてキーが効かなくなる
      const hadFocus = queueRef.current?.contains(document.activeElement) === true;
      setQueue((open) => (open === undefined ? undefined : (result.queued ?? [])));
      if (hadFocus) {
        setTimeout(() => {
          const list = queueRef.current;
          if (list !== null && !list.contains(document.activeElement)) {
            (list.querySelector<HTMLElement>('button') ?? list).focus();
          }
        }, 0);
      }
    });
  };

  const toggleQueue = (): void => {
    if (queue !== undefined) {
      setQueue(undefined);
      return;
    }
    setQueue([]);
    loadQueue();
    // 開いたら一覧へ移る（↑ / ↓・Deleteをすぐ使えるように）
    setTimeout(() => {
      (queueRef.current?.querySelector<HTMLElement>('button') ?? queueRef.current)?.focus();
    }, 0);
  };

  const queueOpen = queue !== undefined;
  useEffect(() => {
    if (!queueOpen) {
      return undefined;
    }
    const timer = setInterval(loadQueue, QUEUE_POLL_MS);
    return () => {
      clearInterval(timer);
    };
  }, [queueOpen]);

  const cancelQueued = (index: number, item: McQueuedMessage): void => {
    void bridge
      .request(session, { action: 'cancelQueued', index, queuedId: item.id })
      .then((result) => {
        props.onToast(
          result.ok ? '送信キューから取り消しました' : (result.error ?? '取り消せませんでした'),
        );
        loadQueue();
      });
  };

  props.keysRef.current = {
    attach,
    toggleQueue,
    complete: (trigger) => {
      if (trigger === '/' && text !== '') {
        // スラッシュコマンドは行頭でしか効かない。書きかけの本文の前へ足さない
        inputRef.current?.focus();
        setError('スラッシュコマンドは指示欄が空のときだけ使えます');
        return;
      }
      insertAtCaret(trigger, true);
    },
    insertQuote: (sessionKey, draft) => {
      if (sessionKey !== session.key) {
        return '別の会話の指示欄には入れられません';
      }
      // 送信が済むと指示欄を空にするので、その間に入れると下書きごと消える
      if (sending) {
        return '送信中です。送信が終わってから入れてください';
      }
      // プレビューを開いた後に打った文章も残すよう、押した時点の本文とカーソル位置へ入れる
      const current = textRef.current;
      const input = inputRef.current;
      // 指示欄で範囲を選んでいても置き換えず、その後ろへ足す（入力済みの文章を消さない）。
      // 前の挿入がまだ描画されていなければ、DOMのカーソルは古いので、予約済みの位置を使う
      const caretBefore = pendingRange.current?.end ?? input?.selectionEnd ?? current.length;
      const start = Math.min(caretBefore, current.length);
      const lead = start === 0 || current[start - 1] === '\n' ? '' : '\n';
      const next = `${current.slice(0, start)}${lead}${draft}${current.slice(start)}`;
      // 次の描画より前にもう一度入れても、1回目を落とさない
      textRef.current = next;
      querySeq.current += 1;
      setCompletion(undefined);
      setText(next);
      setLastInsert({ before: current, after: next, start, end: start });
      const caret = start + lead.length + draft.length;
      pendingRange.current = { start: caret, end: caret };
      input?.focus();
      return undefined;
    },
  };
  const ownKeys = useRef(props.keysRef.current);
  ownKeys.current = props.keysRef.current;
  useEffect(
    () => () => {
      if (props.keysRef.current === ownKeys.current) {
        props.keysRef.current = null;
      }
    },
    [],
  );

  const submit = (): void => {
    if (sending || (text.trim() === '' && attachments.length === 0)) {
      return;
    }
    setCompletion(undefined);
    // 上限を超えていたら送らない（未受理が確定するので、送り直しても二重に届かない。Issue #2402）
    if (measured.reasons.length > 0) {
      sendSeq.current += 1;
      setPendingSend({
        sendId: `send-${String(sendSeq.current)}`,
        text,
        items: attachments.map(({ id, name, dataUrl }) => ({ id, name, dataUrl })),
        revision,
      });
      setKeepIds(new Set(attachments.filter((a) => !overIds.has(a.id)).map((a) => a.id)));
      setNeedsReselect(new Set());
      setRetryError(undefined);
      setError(undefined);
      return;
    }
    closeRetry();
    setSending(true);
    setError(undefined);
    // 送った下書きへの候補の取り寄せが保留なら止める（送信後の空の指示欄に古い候補を出さない）
    querySeq.current += 1;
    if (debounce.current !== undefined) {
      clearTimeout(debounce.current);
      debounce.current = undefined;
    }
    void props.onSend(text, toSendable(attachments), nextMode).then((failure) => {
      setSending(false);
      if (failure === undefined) {
        setNextMode('wait');
        setText('');
        setAttachments([]);
        if (queue !== undefined) {
          loadQueue();
        }
      } else if (typeof failure === 'string') {
        setError(failure);
      } else {
        // 使えない引用を外した下書きに置き換える（ほかの本文と添付は残す。Issue #2416）
        replaceDraft(failure.draft);
        setError(failure.error);
      }
    });
  };

  const closeRetry = (): void => {
    setPendingSend(undefined);
    setKeepIds(new Set());
    setNeedsReselect(new Set());
    setRetryError(undefined);
  };

  /**
   * ファイルから選んだ残す添付の元ファイルを確かめる。送ってよければ`undefined`、だめなら
   * 画面に出す理由を返す（変わったものは`needsReselect`へ印を付ける）。
   */
  const verifyAttachmentFiles = async (
    keep: readonly { id: string }[],
  ): Promise<string | undefined> => {
    const byId = new Map(attachments.map((a) => [a.id, a]));
    const files = keep.flatMap((item) => {
      const file = byId.get(item.id)?.file;
      return file === undefined ? [] : [{ id: item.id, file }];
    });
    if (files.length === 0) {
      return undefined;
    }
    const checked = await bridge.checkAttachmentFiles(files.map((f) => f.file));
    if (!checked.ok) {
      return `${checked.error ?? '添付の元ファイルを確かめられませんでした'}（送っていません）`;
    }
    const changed = new Set(checked.changedFiles ?? []);
    const bad = files.filter((f) => changed.has(f.file.path)).map((f) => f.id);
    if (bad.length === 0) {
      return undefined;
    }
    setNeedsReselect(new Set(bad));
    return '元のファイルが変わった（または確かめられなかった）添付があります。外すか、添付し直してください（送っていません）';
  };

  /**
   * 残す添付を選んだ指示を送り直す（Issue #2402）。元の本文と、残す添付を元の並びのまま送る。
   * ファイルから選んだ画像は、送る直前に元ファイルが変わっていないかを確かめ、変わっていれば
   * 再選択を求めて何も送らない。貼り付けた画像は元ファイルが無いので照合しない。
   */
  const retry = async (): Promise<void> => {
    if (pendingSend === undefined || sending || retrying.current) {
      return;
    }
    const pending = pendingSend;
    const plan = retryAttachments(pending, keepIds, revision, limits);
    if (!plan.accepted) {
      return;
    }
    retrying.current = true;
    setSending(true);
    setRetryError(undefined);
    try {
      await sendRetry(pending, plan.keep);
    } catch (e: unknown) {
      setRetryError(`送り直せませんでした: ${String(e)}`);
    } finally {
      retrying.current = false;
      setSending(false);
    }
  };

  /** 照合・版の確認を通ったときだけ、残す添付と元の本文を送る。 */
  const sendRetry = async (pending: PendingSend, keep: readonly RetryItem[]): Promise<void> => {
    const rejected = await verifyAttachmentFiles(keep);
    if (rejected !== undefined) {
      setRetryError(rejected);
      return;
    }
    // 確かめている間に指示欄が変わっていたら、古い計画では送らない
    if (revisionRef.current !== pending.revision) {
      setRetryError('送り直す前に指示欄が変わりました。もう一度送信してください（送っていません）');
      return;
    }
    const failure = await props.onSend(pending.text, toSendable(keep), 'wait');
    if (typeof failure === 'string') {
      setRetryError(failure);
      return;
    }
    if (failure !== undefined) {
      replaceDraft(failure.draft);
      setRetryError(failure.error);
      return;
    }
    // 受け付けられたら、控えた送信と、外したものを含めた元の添付を指示欄から解放する
    const sentIds = new Set(pending.items.map((item) => item.id));
    setAttachments((list) => list.filter((a) => !sentIds.has(a.id)));
    // 添付は控えた送信の分を外す。本文は送っている間に書き足されていたら、書き足した分を
    // 消さないよう残す（送った本文のままのときだけ空にする）
    setText((current) => (current === pending.text ? '' : current));
    closeRetry();
    if (queue !== undefined) {
      loadQueue();
    }
  };

  const onPaste = (e: ClipboardEvent): void => {
    const items = [...(e.clipboardData?.items ?? [])];
    // 文字も載っている貼り付け（ブラウザからのコピーなど）は文字として通す
    if (items.some((item) => item.kind === 'string' && item.type === 'text/plain')) {
      return;
    }
    const files = items
      .filter((item) => item.kind === 'file' && item.type.startsWith('image/'))
      .map((item) => item.getAsFile())
      .filter((file): file is File => file !== null);
    if (files.length === 0) {
      return;
    }
    e.preventDefault();
    void Promise.all(
      files.map(async (file, i) => ({
        name: file.name !== '' ? file.name : `貼り付け${String(attachments.length + i + 1)}.png`,
        dataUrl: await readAsDataUrl(file),
      })),
    ).then(
      (added) => {
        const images = withIds(added.filter((a) => a.dataUrl.startsWith('data:')));
        setAttachments((list) => [...list, ...images]);
      },
      (err: unknown) => {
        setError(`画像を読み込めませんでした: ${String(err)}`);
      },
    );
  };

  const onKeyDown = (e: KeyboardEvent): void => {
    if (e.isComposing) {
      return;
    }
    // 次のキー操作が来たら、定型文の取り消しの後始末は済んだものとする
    pendingUndoRestore.current = undefined;
    // 定型文の挿入は状態経由で入るので、ブラウザの取り消し履歴に載らない。Ctrl+Zで1回の
    // 編集として戻す（挿入後に変えていれば標準の取り消しに任せる）
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'z' && canUndoTemplate) {
      e.preventDefault();
      const before = lastInsert;
      if (undoTemplate() && before !== undefined) {
        const restore = { text: before.before, start: before.start, end: before.end };
        pendingUndoRestore.current = restore;
        // Web版のように標準の取り消しが来ない環境でも、印を残し続けない
        window.setTimeout(() => {
          if (pendingUndoRestore.current === restore) pendingUndoRestore.current = undefined;
        }, UNDO_RESTORE_MS);
      }
      return;
    }
    if (completion !== undefined) {
      const down = e.key === 'ArrowDown' || (e.ctrlKey && e.key === 'n');
      const up = e.key === 'ArrowUp' || (e.ctrlKey && e.key === 'p');
      if (down || up) {
        e.preventDefault();
        setCompletion({
          ...completion,
          index: stepIndex(completion.index, completion.items.length, down ? 1 : -1),
        });
        return;
      }
      if ((e.key === 'Enter' && !e.ctrlKey && !e.metaKey && !e.shiftKey) || e.key === 'Tab') {
        e.preventDefault();
        accept(completion);
        return;
      }
      if (e.key === 'Escape') {
        // 全体のEsc（入力欄から出る）より先に、候補だけ閉じる
        e.preventDefault();
        dismissed.current = completion.token.start;
        setCompletion(undefined);
        return;
      }
    }
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      submit();
    }
  };

  const onQueueKeyDown = (e: KeyboardEvent): void => {
    if (queue === undefined || queue.length === 0) {
      return;
    }
    const buttons = [...(queueRef.current?.querySelectorAll<HTMLButtonElement>('button') ?? [])];
    const at = buttons.findIndex((b) => b === document.activeElement);
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const down = e.key === 'ArrowDown';
      // 一覧の外（コンテナ）から入るときは、↓で先頭、↑で末尾へ入る
      const next =
        at < 0 ? (down ? 0 : buttons.length - 1) : stepIndex(at, buttons.length, down ? 1 : -1);
      buttons[next]?.focus();
      return;
    }
    if ((e.key === 'Delete' || e.key === 'Backspace') && at >= 0) {
      e.preventDefault();
      const item = queue[at];
      if (item !== undefined) {
        cancelQueued(at, item);
      }
    }
  };

  const listId = `composer-candidates-${session.key}`;
  const active = completion?.items[completion.index];
  return (
    <>
      <form
        class="composer"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <h3>指示を送る</h3>
        <div class="composer-field">
          <textarea
            ref={inputRef}
            class="text-input composer-input"
            rows={3}
            aria-label="会話へ送る指示"
            placeholder="会話へ送る指示（Ctrl+Enterで送信、@でファイル、行頭の/でコマンド、Ctrl+Vで画像）"
            value={text}
            disabled={sending}
            aria-autocomplete="list"
            aria-controls={listId}
            aria-activedescendant={
              completion === undefined ? undefined : `${listId}-${String(completion.index)}`
            }
            onInput={(e) => {
              const undone = pendingUndoRestore.current;
              pendingUndoRestore.current = undefined;
              if (undone !== undefined && isHistoryUndo(e)) {
                e.currentTarget.value = undone.text;
                e.currentTarget.setSelectionRange(undone.start, undone.end);
                setText(undone.text);
                return;
              }
              const value = e.currentTarget.value;
              setText(value);
              updateCompletion(value, e.currentTarget.selectionStart);
            }}
            onKeyDown={onKeyDown}
            onKeyUp={(e) => {
              if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) {
                updateCompletion(e.currentTarget.value, e.currentTarget.selectionStart);
              }
            }}
            onClick={(e) => updateCompletion(e.currentTarget.value, e.currentTarget.selectionStart)}
            onPaste={onPaste}
            onPointerDown={() => {
              pendingUndoRestore.current = undefined;
            }}
            onBlur={() => {
              pendingUndoRestore.current = undefined;
              setCompletion(undefined);
            }}
          />
          {completion === undefined ? null : (
            <ul
              id={listId}
              class="composer-candidates"
              role="listbox"
              aria-label={
                completion.token.kind === 'file' ? 'ファイルの候補' : 'スラッシュコマンドの候補'
              }
            >
              {completion.items.map((item, i) => (
                <li
                  key={item.value}
                  id={`${listId}-${String(i)}`}
                  role="option"
                  aria-selected={item === active}
                  class={item === active ? 'composer-candidate selected' : 'composer-candidate'}
                  // クリックで入力欄のフォーカスを外さない（onBlurで候補が閉じる前に選ぶ）
                  onMouseDown={(e) => {
                    e.preventDefault();
                    accept({ ...completion, index: i });
                  }}
                >
                  <span>
                    {completion.token.kind === 'command' ? '/' : '@'}
                    {item.value}
                  </span>
                  {item.description === '' ? null : <span class="desc">{item.description}</span>}
                </li>
              ))}
            </ul>
          )}
        </div>
        {attachments.length === 0 ? null : (
          <div class="composer-attachments" aria-label="添付する画像">
            {attachments.map((a, i) => {
              const size = measured.sizes[i];
              const over = overIds.has(a.id);
              return (
                <span
                  key={a.id}
                  class={over ? 'composer-attachment over' : 'composer-attachment'}
                  data-attachment={a.id}
                >
                  <img src={a.dataUrl} alt="" />
                  {a.name}
                  {size === undefined ? null : (
                    <span class="muted">
                      {size.estimated ? '約' : ''}
                      {formatSize(size.bytes)}
                    </span>
                  )}
                  {over ? <span class="error">上限超過</span> : null}
                  <button
                    type="button"
                    class="btn"
                    disabled={sending}
                    aria-label={`${a.name}を外す`}
                    onClick={() => setAttachments((list) => list.filter((b) => b.id !== a.id))}
                  >
                    外す
                  </button>
                </span>
              );
            })}
            <span
              class={
                measured.reasons.length > 0
                  ? 'composer-attachment-total error'
                  : 'composer-attachment-total muted'
              }
              data-testid="composer-attachment-total"
            >
              合計 {formatSize(measured.totalBytes)} / {formatSize(limits.totalBytes)}・
              {String(attachments.length)} / {String(limits.count)}枚
            </span>
          </div>
        )}
        {pendingSend === undefined ? null : (
          <AttachmentRetryPanel
            pending={pendingSend}
            plan={retryAttachments(pendingSend, keepIds, revision, limits)}
            keepIds={keepIds}
            needsReselect={needsReselect}
            busy={sending}
            error={retryError}
            onToggle={(id, keep) => {
              setKeepIds((current) => {
                const next = new Set(current);
                if (keep) {
                  next.add(id);
                } else {
                  next.delete(id);
                }
                return next;
              });
            }}
            onRetry={() => {
              void retry();
            }}
            onCancel={closeRetry}
          />
        )}
        <div class="actions">
          <button
            type="submit"
            class="btn primary"
            disabled={sending || (text.trim() === '' && attachments.length === 0)}
          >
            {sending
              ? '送信中…'
              : attachments.length > 0
                ? `送信（画像${String(attachments.length)}枚）`
                : '送信'}
          </button>
          {session.activity === 'running' || nextMode === 'interrupt' ? (
            <button
              type="button"
              class="btn"
              disabled={sending}
              aria-pressed={nextMode === 'interrupt'}
              data-testid="composer-send-mode"
              title="次の1件だけ、現在の応答の完了を待たずに送る。送信後は待機へ戻る"
              onClick={() => setNextMode((mode) => (mode === 'interrupt' ? 'wait' : 'interrupt'))}
            >
              {nextMode === 'interrupt' ? '次の1件: 割り込み' : '次の1件: 待機'}
            </button>
          ) : null}
          <button type="button" class="btn" disabled={sending} onClick={attach}>
            添付…
          </button>
          <button type="button" class="btn" aria-pressed={queueOpen} onClick={toggleQueue}>
            送信キュー
          </button>
          <button
            type="button"
            class="btn"
            disabled={sending}
            title="定型文を選んで、入力欄の選択範囲へ挿入する（送信はしない）"
            onClick={() => openTemplates('template')}
          >
            定型文…
          </button>
          <button
            type="button"
            class="btn"
            disabled={sending}
            title="この会話に共有された参照資料を、入力欄の選択範囲へ引用として挿入する（送信はしない）"
            onClick={() => openTemplates('reference')}
          >
            参照資料…
          </button>
          {canUndoTemplate ? (
            <button
              type="button"
              class="btn"
              title="直前の定型文の挿入を取り消す（Ctrl+Z）"
              onClick={() => {
                undoTemplate();
              }}
            >
              挿入を取り消す
            </button>
          ) : null}
        </div>
        {error === undefined ? null : (
          <p class="error" role="alert">
            {error}
          </p>
        )}
        {queue === undefined ? null : (
          <div>
            <h3>送信キュー</h3>
            {queueError === undefined ? null : (
              <p class="error" role="alert">
                {queueError}
              </p>
            )}
            {queue.length === 0 ? (
              <p class="notice">送信キューは空です（応答中に送った指示がここに並びます）</p>
            ) : null}
            <ul
              ref={queueRef}
              class="composer-queue"
              aria-label="送信キュー（Deleteで取り消す）"
              tabIndex={-1}
              onKeyDown={onQueueKeyDown}
            >
              {queue.map((item, i) => (
                // 位置を含めない（先頭が送られて繰り上がっても同じ項目のDOMを残し、フォーカスを保つ）
                <li key={item.id === '' ? `#${String(i)}` : item.id}>
                  <button
                    type="button"
                    class="choice"
                    title="押すかDeleteで取り消す"
                    onClick={() => cancelQueued(i, item)}
                  >
                    <span>{String(i + 1)}.</span>
                    <span>
                      {item.text}
                      {item.truncated ? '…' : ''}
                      {item.attachments > 0 ? `（画像${String(item.attachments)}枚）` : ''}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}
      </form>
      {templateRange?.kind === 'reference' ? (
        <ReferencesDialog
          bridge={bridge}
          session={session}
          onClose={() => {
            setTemplateRange(undefined);
            pendingRange.current = { start: templateRange.start, end: templateRange.end };
          }}
          onInsert={insertCitation}
        />
      ) : null}
      {templateRange?.kind !== 'template' ? null : (
        <TemplatesDialog
          bridge={bridge}
          repoKey={session.repoKey}
          onClose={() => {
            setTemplateRange(undefined);
            pendingRange.current = { start: templateRange.start, end: templateRange.end };
          }}
          onInsert={insertTemplate}
        />
      )}
    </>
  );
}
