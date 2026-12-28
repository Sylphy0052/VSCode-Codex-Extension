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
  const focusNext = useRef<'result' | 'open' | undefined>(undefined);

  useLayoutEffect(
    () => bridge.onRestoreFailed(session, (text) => setOutcome({ text, failed: true })),
    [bridge, session.provider, session.threadId],
  );

  // 押したボタンが描き直しで消えると現在位置を失うので、結果か開くボタンへ移す（Issue #2338）
  useLayoutEffect(() => {
    const next = focusNext.current;
    if (!next) return;
    focusNext.current = undefined;
    const active = document.activeElement;
    // 待つ間に他の場所へ移っていれば、奪わない
    if (active && active !== document.body && !section.current?.contains(active)) return;
    (next === 'result' ? resultArea : openButton).current?.focus();
  });

  const send = async (request: RestoreRequest) => {
    setBusy(true);
    setOutcome({ text: '', failed: false });
    // 戻した後や失敗した後は、確かめた内容が古くなる
    setPreview(undefined);
    const reply = await bridge.restore(session, request);
    setBusy(false);
    if (request.op === 'apply') focusNext.current = 'result';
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
          onClick={() => void send({ op: 'list' })}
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
                  onClick={() => void send({ op: 'preview', messageId: point.messageId })}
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
                  onClick={() => void send({ op: 'apply', previewId: preview.previewId })}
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
