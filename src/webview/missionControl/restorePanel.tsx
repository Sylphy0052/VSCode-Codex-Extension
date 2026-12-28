import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { Bridge } from './bridge';
import type {
  RestoreFileAction,
  RestorePoint,
  RestorePreview,
  RestoreRequest,
  RestoreTarget,
} from './restoreProtocol';

const ACTION_TEXT: Record<RestoreFileAction, string> = {
  write: '書き戻す',
  create: '作り直す',
  delete: '削除する',
  same: '変更なし',
};

/**
 * 会話とファイルを、選んだ発言の直前へまとめて戻す（Issue #2429）。影響を確かめてから戻す。
 */
export function RestorePanel({ bridge, session }: { bridge: Bridge; session: RestoreTarget }) {
  const [points, setPoints] = useState<RestorePoint[]>();
  const [preview, setPreview] = useState<RestorePreview>();
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState({ text: '', failed: false });
  const section = useRef<HTMLElement>(null);
  const openButton = useRef<HTMLButtonElement>(null);
  const resultArea = useRef<HTMLDivElement>(null);
  const focusNext = useRef<HTMLElement | 'result' | 'open' | undefined>(undefined);
  const isMounted = useRef(true);
  useLayoutEffect(
    () => () => {
      isMounted.current = false;
    },
    [],
  );

  useLayoutEffect(
    () => bridge.onRestoreFailed(session, (text) => setOutcome({ text, failed: true })),
    [bridge, session.provider, session.threadId],
  );

  // 押したボタンは待つ間に無効になるか消えて現在位置を失うので、元のボタンか結果へ戻す（Issue #2338）。
  // エディタなど別の場所で入力している間は奪わず、この画面へ戻ってきたときに移す
  const moveFocus = (options?: FocusOptions): void => {
    const next = focusNext.current;
    if (!next || !document.hasFocus()) return;
    focusNext.current = undefined;
    const active = document.activeElement;
    // 待つ間に他の場所へ移っていれば、奪わない
    if (active && active !== document.body && !section.current?.contains(active)) return;
    const target = next === 'open' ? openButton.current : next === 'result' ? null : next;
    (target?.isConnected ? target : resultArea.current)?.focus(options);
  };
  useLayoutEffect(() => moveFocus());
  useLayoutEffect(() => {
    // クリックで戻ったときに押す先がずれないよう、スクロールはさせない
    const onReturn = (): void => moveFocus({ preventScroll: true });
    window.addEventListener('focus', onReturn);
    return () => window.removeEventListener('focus', onReturn);
  }, []);

  const send = async (request: RestoreRequest, pressed: HTMLElement) => {
    setBusy(true);
    setOutcome({ text: '', failed: false });
    // 戻した後や失敗した後は、確かめた内容が古くなる
    setPreview(undefined);
    const reply = await bridge.restore(session, request);
    // 会話を切り替えて欄が無くなっていれば表示できない。表示したと答えず、拡張の通知に任せる
    if (!isMounted.current) return;
    if (request.op === 'apply' && !reply.ok && reply.timedOut !== true)
      bridge.restoreShown(request.previewId);
    setBusy(false);
    focusNext.current = request.op === 'apply' ? 'result' : pressed;
    const result = reply.ok ? reply.restore : undefined;
    switch (result?.kind) {
      case 'list':
        setPoints(result.points);
        return;
      case 'preview':
        setPreview(result.preview);
        return;
      case 'done':
        setPoints(undefined);
        setOutcome({ text: result.message, failed: false });
        return;
      default:
        setOutcome({
          text: result?.reason ?? reply.error ?? '復元の結果を確認できませんでした。',
          failed: true,
        });
    }
  };
  const close = () => {
    setPoints(undefined);
    setPreview(undefined);
    setOutcome({ text: '', failed: false });
    focusNext.current = 'open';
  };

  return (
    <section class="restore" aria-label="会話とファイルの復元" ref={section}>
      <div class="toolbar">
        <button
          ref={openButton}
          type="button"
          class="btn"
          disabled={busy}
          onClick={(event) => void send({ op: 'list' }, event.currentTarget)}
        >
          {points ? '発言の一覧を更新' : '会話とファイルを戻す'}
        </button>
        {points && (
          <button type="button" class="btn" disabled={busy} onClick={close}>
            閉じる
          </button>
        )}
      </div>
      <div ref={resultArea} tabIndex={-1}>
        <div role="status">{busy ? '処理中…' : outcome.failed ? '' : outcome.text}</div>
        <div role="alert">{outcome.failed ? outcome.text : ''}</div>
      </div>
      {points && (
        <div class="artifact-list">
          <div>
            選んだ発言の直前の会話を新しいタブで開き、ファイルも同じ時点へ戻します。元の会話は残ります。
          </div>
          {points.length === 0 && <div>戻す先に選べる発言がありません。</div>}
          <ul class="restore-points">
            {points.map((point) => (
              <li key={point.messageId}>
                <button
                  type="button"
                  class="btn"
                  disabled={busy}
                  aria-pressed={preview?.messageId === point.messageId}
                  onClick={(event) =>
                    void send({ op: 'preview', messageId: point.messageId }, event.currentTarget)
                  }
                >
                  影響を確かめる
                </button>{' '}
                {point.text || '（本文なし）'}（以後のファイル変更 {point.edits}件）
              </li>
            ))}
          </ul>
          {preview && (
            <div class="restore-preview">
              <div>「{preview.text || '（本文なし）'}」の直前へ戻したときの影響</div>
              {preview.files.length === 0 ? (
                <div>戻すファイルはありません。</div>
              ) : (
                <ul>
                  {preview.files.map((file) => (
                    <li key={file.path}>
                      {ACTION_TEXT[file.action]}: {file.path}
                      {file.changedLater &&
                        '（AIの最後の編集の後に変更あり。その変更も失われます）'}
                    </li>
                  ))}
                </ul>
              )}
              {preview.untracked > 0 && (
                <div>
                  コマンドなどの実行が{preview.untracked}
                  件あります。それによるファイルの変更は戻りません。
                </div>
              )}
              {preview.blocked.length > 0 ? (
                <>
                  <div>次の理由で戻せません。</div>
                  <ul>
                    {preview.blocked.map((reason) => (
                      <li key={reason}>{reason}</li>
                    ))}
                  </ul>
                </>
              ) : (
                <button
                  type="button"
                  class="btn"
                  disabled={busy}
                  onClick={(event) =>
                    void send({ op: 'apply', previewId: preview.previewId }, event.currentTarget)
                  }
                >
                  この内容で会話とファイルを戻す
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
