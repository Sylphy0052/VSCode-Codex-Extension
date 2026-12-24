import type { JSX } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import {
  AttachmentDraftView,
  toSendable,
  useAttachmentDraft,
  type AttachmentDraftOptions,
  withAttachmentIds,
} from './attachmentDraft';
import type { Bridge } from './bridge';
import { endSending, useComposerDraft, type ComposerDrafts } from './composerDrafts';
import {
  applyCompletion,
  completionTokenAt,
  filterCommands,
  mentionOf,
  stepIndex,
  type McCompletionToken,
} from './composerLogic';
import type { McAttachment, McQueuedMessage, McSession, McSlashCommand } from './protocol';
import { useTemplateInsertion } from './templateInsert';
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

/**
 * 送信の失敗。送信前の照合で使えない引用を外したとき（Issue #2416）は、外した下書きも返し、
 * 指示欄をそれに置き換える（送ってはいない）。
 */
export type ComposerSendFailure = string | { error: string; draft: string };

interface Completion {
  token: McCompletionToken;
  items: Array<{ value: string; description: string }>;
  index: number;
}

export function Composer(props: {
  session: McSession;
  bridge: Bridge;
  keysRef: ComposerKeysRef;
  /** 会話ごとの下書き（Issue #2799）。会話を移っても消えないよう、画面側が持つ。 */
  drafts: ComposerDrafts;
  onSend: (
    text: string,
    attachments: readonly McAttachment[],
    mode: 'wait' | 'interrupt',
  ) => Promise<ComposerSendFailure | undefined>;
  onToast: (message: string) => void;
}): JSX.Element {
  const { session, bridge } = props;
  const composerDraft = useComposerDraft(props.drafts, session.key);
  const { text, attachments, isSending, error } = composerDraft;
  const setText = (next: string): void => composerDraft.update(() => ({ text: next }));
  const setAttachments: AttachmentDraftOptions['setAttachments'] = (change) =>
    composerDraft.update((current) => ({ attachments: change(current.attachments) }));
  const setIsSending = (next: boolean): void =>
    composerDraft.update((current) => (next ? { isSending: true } : endSending(current)));
  /** 会話を移って、この指示欄が消えていないか。 */
  const isMounted = useRef(true);
  useEffect(
    () => () => {
      isMounted.current = false;
    },
    [],
  );
  const setError = (reason: string | undefined): void =>
    composerDraft.update(() => ({ error: reason }));
  /** 候補の取り寄せの失敗やスラッシュコマンドの注意。会話を移ったら要らないので、下書きには残さない。 */
  const [hint, setHint] = useState<string | undefined>(undefined);
  /** 失敗の理由を指示欄へ出す。会話を移った後なら、どの会話の失敗かが分かる通知も出す。 */
  const report = (reason: string): void => {
    setHint(undefined);
    setError(reason);
    if (!isMounted.current) props.onToast(`「${session.title}」への指示: ${reason}`);
  };
  /** 次の1件だけの送り方（Issue #2400）。送信に成功したら待機へ戻す。 */
  const [nextMode, setNextMode] = useState<'wait' | 'interrupt'>('wait');
  const [completion, setCompletion] = useState<Completion | undefined>(undefined);
  const [queue, setQueue] = useState<McQueuedMessage[] | undefined>(undefined);
  const [queueError, setQueueError] = useState<string | undefined>(undefined);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const queueRef = useRef<HTMLUListElement>(null);
  const pendingCaret = useRef<number | undefined>(undefined);
  // 移る前に選んだファイルのパスが末尾へ足されても、書いている位置を動かさない
  const shown = inputRef.current;
  if (
    shown !== null &&
    pendingCaret.current === undefined &&
    shown.value !== text &&
    shown.selectionStart < shown.value.length &&
    text.startsWith(shown.value)
  ) {
    pendingCaret.current = shown.selectionStart;
  }
  /** スラッシュコマンドの一覧。会話ごとに1回だけ取り寄せる。 */
  const commands = useRef<McSlashCommand[] | undefined>(undefined);
  /** 古い候補の応答で新しい候補を上書きしないための番号。 */
  const querySeq = useRef(0);
  const templates = useTemplateInsertion({
    sessionKey: session.key,
    text,
    // 会話を移った後に届いた挿入で、戻ってから書き足した分を上書きしない
    setText: (next) => {
      if (isMounted.current) setText(next);
    },
    inputRef,
    onEdit: () => {
      querySeq.current += 1;
      setCompletion(undefined);
    },
  });
  /** 使えない引用を外した下書きに置き換える（ほかの本文と添付は残す。Issue #2416）。 */
  const replaceDraft = (next: string): void => {
    if (isMounted.current) {
      templates.replaceAll(next);
    } else {
      setText(next);
    }
  };
  const draft = useAttachmentDraft({
    provider: session.provider,
    bridge,
    text,
    attachments,
    setAttachments,
    isBusy: isSending,
    onError: report,
    onRetrying: setIsSending,
    onRetryFailed: (reason) => {
      // 指示欄があれば、理由は送り直しの欄に出ている
      if (!isMounted.current) report(reason);
    },
    resend: async (held, keep) => {
      const failure = await props.onSend(held, toSendable(keep), 'wait');
      if (typeof failure === 'string') {
        return failure;
      }
      if (failure !== undefined) {
        replaceDraft(failure.draft);
        return failure.error;
      }
      // 本文は送っている間に書き足されていたら、書き足した分を消さないよう残す
      // （送った本文のままのときだけ空にする）
      composerDraft.update((current) => (current.text === held ? { text: '' } : {}));
      if (queue !== undefined) {
        loadQueue();
      }
      return undefined;
    },
  });
  const sending = draft.isBusy;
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
  });

  const showCommands = (token: McCompletionToken, seq: number): void => {
    const list = commands.current;
    if (list === undefined) {
      void bridge.request(session, { action: 'commandCandidates' }).then((result) => {
        if (!result.ok) {
          setHint(result.error ?? 'スラッシュコマンドの候補を取り寄せられませんでした');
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
            setHint(result.error ?? 'ファイルの候補を取り寄せられませんでした');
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

  const insertAtCaret = (insert: string, openCompletion: boolean): void => {
    const input = inputRef.current;
    // ファイル選択の応答は、会話を移った後にも届く。古い本文で書き戻さないよう今の本文へ入れる
    const current = composerDraft.latest().text;
    const caret = input?.selectionStart ?? current.length;
    const before = current.slice(0, caret);
    // `@`は前に空白が要る（語の途中の`@`では候補を出さない）
    const lead = insert.startsWith('@') && before !== '' && !/\s$/u.test(before) ? ' ' : '';
    const next = `${before}${lead}${insert}${current.slice(caret)}`;
    const nextCaret = caret + lead.length + insert.length;
    setText(next);
    pendingCaret.current = nextCaret;
    input?.focus();
    if (openCompletion) {
      updateCompletion(next, nextCaret);
    }
  };

  const attach = (): void => {
    // 前の理由は選び始めるときに消す。選び終えてから消すと、その間に届いた送信の失敗まで消える
    setHint(undefined);
    setError(undefined);
    void bridge.pickAttachments(session.cwdFull).then((result) => {
      if (!result.ok) {
        report(result.error ?? '添付を選べませんでした');
        return;
      }
      const images = withAttachmentIds(result.attachments ?? []);
      if (images.length > 0) {
        setAttachments((list) => [...list, ...images]);
      }
      const paths = result.paths ?? [];
      if (paths.length > 0) {
        const mentions = `${paths.map(mentionOf).join(' ')} `;
        if (composerDraft.latest().isSending) {
          composerDraft.update((current) => ({ lateInsert: current.lateInsert + mentions }));
        } else {
          insertAtCaret(mentions, false);
        }
      }
      if (result.message !== undefined) {
        report(result.message);
      }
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
      // 送信が済むと指示欄を空にするので、その間に入れた文字は消える
      if (sending) {
        setHint('送信中です。送信が終わってから入れてください');
        return;
      }
      if (trigger === '/' && text !== '') {
        // スラッシュコマンドは行頭でしか効かない。書きかけの本文の前へ足さない
        inputRef.current?.focus();
        setHint('スラッシュコマンドは指示欄が空のときだけ使えます');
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
      templates.insertAtCaret(draft);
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

  /** 下書きを送る。結果は、会話を移っていても送った会話の下書きへ反映する。 */
  const send = async (): Promise<void> => {
    let failure: ComposerSendFailure | undefined;
    try {
      failure = await props.onSend(text, toSendable(attachments), nextMode);
    } catch (e: unknown) {
      failure = `指示を送れませんでした: ${String(e)}`;
    }
    if (failure === undefined) {
      const sentIds = new Set(attachments.map((a) => a.id));
      composerDraft.update((current) => ({
        ...endSending({ ...current, text: '' }),
        // 送っている間に遅れて届いた添付は、送っていないので残す
        attachments: current.attachments.filter((a) => !sentIds.has(a.id)),
      }));
      setNextMode('wait');
      if (queue !== undefined) {
        loadQueue();
      }
      return;
    }
    if (typeof failure !== 'string') {
      replaceDraft(failure.draft);
    }
    setIsSending(false);
    report(typeof failure === 'string' ? failure : failure.error);
  };

  const submit = (): void => {
    if (sending || (text.trim() === '' && attachments.length === 0)) {
      return;
    }
    setCompletion(undefined);
    // 上限を超えていたら送らない（未受理が確定するので、送り直しても二重に届かない。Issue #2402）
    if (draft.isOverLimit) {
      draft.hold();
      setHint(undefined);
      setError(undefined);
      return;
    }
    draft.closeRetry();
    setIsSending(true);
    setHint(undefined);
    setError(undefined);
    // 送った下書きへの候補の取り寄せが保留なら止める（送信後の空の指示欄に古い候補を出さない）
    querySeq.current += 1;
    if (debounce.current !== undefined) {
      clearTimeout(debounce.current);
      debounce.current = undefined;
    }
    void send();
  };

  const onKeyDown = (e: KeyboardEvent): void => {
    if (e.isComposing) {
      return;
    }
    if (templates.handleUndoKey(e)) return;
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
  const shownError = hint ?? error;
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
              if (templates.handleHistoryUndo(e)) return;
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
            onPaste={draft.onPaste}
            onPointerDown={templates.forgetUndoKey}
            onBlur={() => {
              templates.forgetUndoKey();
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
        <AttachmentDraftView draft={draft} />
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
            onClick={() => templates.open('template')}
          >
            定型文…
          </button>
          <button
            type="button"
            class="btn"
            disabled={sending}
            title="この会話に共有された参照資料を、入力欄の選択範囲へ引用として挿入する（送信はしない）"
            onClick={() => templates.open('reference')}
          >
            参照資料…
          </button>
          {templates.canUndo ? (
            <button
              type="button"
              class="btn"
              title="直前の定型文の挿入を取り消す（Ctrl+Z）"
              onClick={templates.undo}
            >
              挿入を取り消す
            </button>
          ) : null}
        </div>
        {shownError === undefined ? null : (
          <p class="error" role="alert">
            {shownError}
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
      {templates.openKind === 'reference' ? (
        <ReferencesDialog
          bridge={bridge}
          session={session}
          onClose={templates.close}
          onInsert={templates.insertCitation}
        />
      ) : null}
      {templates.openKind !== 'template' ? null : (
        <TemplatesDialog
          bridge={bridge}
          repoKey={session.repoKey}
          onClose={templates.close}
          onInsert={templates.insert}
        />
      )}
    </>
  );
}
