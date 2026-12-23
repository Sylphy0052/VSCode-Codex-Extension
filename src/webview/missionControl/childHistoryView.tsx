import type { JSX } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type {
  ChildHistoryMessage,
  ChildHistoryResult,
  ChildHistoryRole,
} from '../../provider/childHistoryTypes';
import { trapTab } from './accessKeys';
import {
  applyChildHistoryReply,
  describeCoverage,
  EMPTY_CHILD_HISTORY,
  type ChildHistoryLoadMode,
  type ChildHistoryReply,
  type ChildHistoryState,
} from './childHistoryLogic';

/** 子の全文を1ページ読む口。`cursor`を省くと末尾から読む。 */
export type ReadChildHistory = (page: {
  childId: string;
  cursor?: string | undefined;
  limit: number;
}) => Promise<{
  ok: boolean;
  error?: string | undefined;
  childHistory?: ChildHistoryResult | undefined;
}>;

/** 1回に読むページの件数。拡張ホストの上限（50件）に合わせる。 */
const PAGE_SIZE = 50;

const ROLE_LABELS: Readonly<Record<ChildHistoryRole, string>> = {
  user: '子への依頼',
  agent: '子の発言',
  tool: 'ツール',
  diff: '差分',
};

function toReply(result: Awaited<ReturnType<ReadChildHistory>>): ChildHistoryReply {
  if (!result.ok) {
    return { ok: false, code: 'error', reason: result.error ?? '子の全文を読み取れませんでした' };
  }
  return result.childHistory ?? { ok: false, code: 'error', reason: '応答の形式が不正です' };
}

function MessageRow(props: {
  message: ChildHistoryMessage;
  reportedLabel: string | undefined;
}): JSX.Element {
  const { message, reportedLabel } = props;
  // 親へ届いたかを示す言い方のときは、親が送った依頼には付けない
  const hasOrigin = reportedLabel === undefined || message.role !== 'user';
  return (
    <li class={`turn ${message.role}`} data-child-message={message.id}>
      <p class="turn-meta">
        <span class="turn-role">{ROLE_LABELS[message.role]}</span>{' '}
        {hasOrigin ? (
          <span class="child-history-origin">
            {message.inParent ? (reportedLabel ?? '親にも表示') : '子の記録だけ'}
          </span>
        ) : null}
        {message.truncated ? (
          <span class="child-history-truncated">（長いため途中で切り詰めています）</span>
        ) : null}
      </p>
      {message.title === undefined || message.title === '' ? null : (
        <p class="turn-title">{message.title}</p>
      )}
      <pre class="turn-text">{message.text}</pre>
    </li>
  );
}

/**
 * 選んだ子の会話の全文を、会話画面に重ねて読み取り専用で出すダイアログ（Issue #2438）。
 *
 * 親の会話のDOMは消さずに重ねるので、閉じると元の位置に戻る。入力欄は置かない。
 * 末尾のページから読み、「古い発言を読む」で前のページを足す。会話や子が切り替わった後に
 * 届いた古い応答は捨てる。
 */
export function ChildHistoryDialog(props: {
  read: ReadChildHistory;
  childId: string;
  /** 親に届いた発言の印。省くと「親にも表示」。 */
  reportedLabel?: string | undefined;
  onClose: () => void;
}): JSX.Element {
  const { read, childId } = props;
  const [state, setState] = useState<ChildHistoryState>(EMPTY_CHILD_HISTORY);
  const [loading, setLoading] = useState<ChildHistoryLoadMode | undefined>('latest');
  const boxRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLUListElement | null>(null);
  // 応答を使ってよいのは、最後に出した要求だけ（閉じた後・読み直した後の古い応答は捨てる）
  const generation = useRef(0);
  const stateRef = useRef(state);
  stateRef.current = state;
  // 古い発言を足す前の高さ。足した後にスクロール位置が飛ばないよう差分を戻す
  const heightBefore = useRef<number | undefined>(undefined);
  const lastMode = useRef<ChildHistoryLoadMode>('latest');
  // 末尾のページを置き換えたら、いちばん新しい発言が見える位置へ送る
  const toEnd = useRef(false);
  const opener = useRef<Element | null>(document.activeElement);

  const load = (mode: ChildHistoryLoadMode): void => {
    const cursor = mode === 'older' ? stateRef.current.nextCursor : undefined;
    if (mode === 'older' && cursor === undefined) {
      return;
    }
    generation.current += 1;
    const mine = generation.current;
    lastMode.current = mode;
    toEnd.current = mode === 'latest';
    // 前の「古い発言を読む」が失敗していると高さが残るので、毎回入れ直す
    heightBefore.current = mode === 'older' ? listRef.current?.scrollHeight : undefined;
    setLoading(mode);
    void read({ childId, ...(cursor === undefined ? {} : { cursor }), limit: PAGE_SIZE })
      .catch((e: unknown) => ({ ok: false, error: e instanceof Error ? e.message : String(e) }))
      .then((result) => {
        if (generation.current !== mine) {
          return;
        }
        setState((current) => applyChildHistoryReply(current, mode, toReply(result)));
        setLoading(undefined);
      });
  };

  useEffect(() => {
    boxRef.current?.focus();
    load('latest');
    const returnTo = opener.current;
    return () => {
      generation.current += 1;
      // 会話が消えて自動で閉じたときに、エディタなど別の場所の入力を奪わない
      if (returnTo instanceof HTMLElement && document.hasFocus()) {
        returnTo.focus();
      }
    };
    // 開いたときに1回だけ末尾のページを読む（対象が変わるときは呼び出し側がkeyで作り直す）
  }, []);

  useLayoutEffect(() => {
    const list = listRef.current;
    if (list === null) {
      return;
    }
    if (heightBefore.current !== undefined) {
      list.scrollTop += list.scrollHeight - heightBefore.current;
      heightBefore.current = undefined;
    } else if (toEnd.current) {
      list.scrollTop = list.scrollHeight;
      toEnd.current = false;
    }
  }, [state.messages]);

  // 押したボタンが消えるとフォーカスが外れ、Escもキー操作も届かなくなるので枠へ戻す。
  // エディタなど別の場所で入力している間は奪わず、この画面へ戻ってきたときに直す
  const restoreFocus = (): void => {
    if (document.hasFocus() && document.activeElement === document.body) {
      boxRef.current?.focus();
    }
  };
  useLayoutEffect(restoreFocus);
  useEffect(() => {
    window.addEventListener('focus', restoreFocus);
    return () => window.removeEventListener('focus', restoreFocus);
  }, []);

  // 読み込み中も`disabled`にせず、押しても動かさない（`disabled`はフォーカスを外す）
  const loadOnClick = (mode: ChildHistoryLoadMode): void => {
    if (loading === undefined) {
      load(mode);
    }
  };

  const onKeyDown = (e: KeyboardEvent): void => {
    // 背後の画面のキー（一覧の操作・英字のアクセスキー）へ届けない。Tabの循環もここで行う
    e.stopPropagation();
    if (e.isComposing) {
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      props.onClose();
    } else if (e.key === 'Tab' && boxRef.current !== null && trapTab(boxRef.current, e.shiftKey)) {
      e.preventDefault();
    }
  };

  const { coverage, notice } = state;
  return (
    <div class="help" role="dialog" aria-label="子の全文" onKeyDown={onKeyDown}>
      <div class="help-box child-history-box" tabIndex={-1} ref={boxRef}>
        <h2>子の全文（読み取り専用）</h2>
        {coverage === undefined ? null : (
          <p class="notice child-history-coverage">
            {describeCoverage(coverage)}
            {coverage.omittedReasoning > 0
              ? `。推論${String(coverage.omittedReasoning)}件は除いています`
              : ''}
          </p>
        )}
        {coverage?.requestMissing === true ? (
          <p class="notice">このCLIの記録からは、子への依頼文を取得できませんでした。</p>
        ) : null}
        {coverage?.originIncomplete === true ? (
          <p class="notice">
            親に届いた連絡の一部を読めないため、「子の記録だけ」の発言にも、親に届いたものがありえます。
          </p>
        ) : null}
        {notice === undefined ? null : (
          <p class="error" role="alert">
            {notice.reason}
            {notice.code === 'failed' ? (
              <button type="button" class="btn" onClick={() => loadOnClick(lastMode.current)}>
                再試行
              </button>
            ) : null}
          </p>
        )}
        {loading === 'latest' && state.messages.length === 0 ? (
          <p class="notice">読み込み中…</p>
        ) : null}
        {state.messages.length === 0 ? null : (
          <>
            {state.nextCursor === undefined ? (
              <p class="notice turn-older">記録の先頭</p>
            ) : (
              <p class="notice turn-older">
                <button
                  type="button"
                  class="btn"
                  aria-disabled={loading !== undefined}
                  onClick={() => loadOnClick('older')}
                >
                  {loading === 'older' ? '読み込み中…' : '古い発言を読む'}
                </button>
              </p>
            )}
            {/* スクロールできる一覧はTabで止まる。Tabの循環から漏れないよう、明示して対象に入れる */}
            <ul class="turn-log child-history-list" ref={listRef} tabIndex={0} data-no-akey>
              {state.messages.map((message) => (
                <MessageRow
                  key={message.id}
                  message={message}
                  reportedLabel={props.reportedLabel}
                />
              ))}
            </ul>
          </>
        )}
        <div class="actions">
          <button
            type="button"
            class="btn"
            aria-disabled={loading !== undefined}
            onClick={() => loadOnClick('latest')}
          >
            最新を読み直す
          </button>
          <button type="button" class="btn" onClick={props.onClose}>
            閉じる（Esc）
          </button>
        </div>
      </div>
    </div>
  );
}
