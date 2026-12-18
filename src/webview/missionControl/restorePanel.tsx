import { useRef, useState } from 'preact/hooks';
import type { Bridge } from './bridge';
import type { McTarget } from './protocol';
import type {
  RestoreFileAction,
  RestorePoint,
  RestorePreview,
  RestoreRequest,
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
export function RestorePanel({ bridge, session }: { bridge: Bridge; session: McTarget }) {
  const [points, setPoints] = useState<RestorePoint[]>();
  const [preview, setPreview] = useState<RestorePreview>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  /** 最後に送った要求。閉じた後に届いた応答で、画面を開き直さない。 */
  const latest = useRef(0);

  const send = async (request: RestoreRequest) => {
    latest.current += 1;
    const turn = latest.current;
    setBusy(true);
    setMessage('');
    // 戻した後や失敗した後は、確かめた内容が古くなる
    setPreview(undefined);
    const reply = await bridge.restore(session, request);
    if (turn !== latest.current) return;
    setBusy(false);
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
        setMessage(result.message);
        return;
      default:
        setMessage(result?.reason ?? reply.error ?? '復元の結果を確認できませんでした。');
    }
  };
  const close = () => {
    latest.current += 1;
    setPoints(undefined);
    setPreview(undefined);
    setMessage('');
  };

  return (
    <section class="restore" aria-label="会話とファイルの復元">
      <div class="toolbar">
        <button type="button" class="btn" disabled={busy} onClick={() => void send({ op: 'list' })}>
          {points ? '発言の一覧を更新' : '会話とファイルを戻す'}
        </button>
        {points && (
          <button type="button" class="btn" disabled={busy} onClick={close}>
            閉じる
          </button>
        )}
      </div>
      <div role="status">{busy ? '処理中…' : message}</div>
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
