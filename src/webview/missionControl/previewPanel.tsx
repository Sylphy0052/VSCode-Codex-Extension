import { useState } from 'preact/hooks';
import type { Bridge } from './bridge';
import type { PreviewListView, PreviewRequest, PreviewResult } from './previewProtocol';

/**
 * 会話のプレビュー用ポート（Issue #2410）。会話の出力に出た開発サーバーのURLを、実行環境と
 * ポートごとに並べる。確認済みのURLだけに「隣で開く」を付け、未確認のものは理由だけ出す。
 * 一覧を出しても自動では開かない。「プレビューを開く」は、この会話の画面が開いていればそこへ戻り、
 * 無ければ候補が1件のときだけ確認を出して開く（Issue #2431）。
 */
export function PreviewPanel({
  bridge,
  conversationKey,
  revision,
}: {
  bridge: Bridge;
  conversationKey: string;
  revision: number;
}) {
  const [list, setList] = useState<PreviewListView>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');

  const run = (request: PreviewRequest, done: (result: PreviewResult) => void) => {
    setMessage('');
    setBusy(true);
    void bridge.previews(conversationKey, revision, request).then((reply) => {
      setBusy(false);
      if (!reply.ok || !reply.portPreview) {
        setMessage(reply.error ?? 'プレビュー用ポートを確認できませんでした。');
        return;
      }
      const result = reply.portPreview;
      if (result.kind === 'unavailable') setMessage(result.reason);
      done(result);
    });
  };
  const refresh = () =>
    run({ op: 'list' }, (result) => {
      if (result.kind === 'list') setList(result.list);
    });
  const settle = (result: PreviewResult) => {
    if (result.kind === 'list') return;
    if (result.kind === 'choose') {
      setList(result.list);
      setMessage(result.reason);
      return;
    }
    const text =
      result.kind === 'unavailable'
        ? result.reason
        : result.reused
          ? `${result.uri} の画面へ戻りました。`
          : `${result.uri} を開きました。`;
    setMessage(text);
    // 開いた画面や、開けなかった理由（止まった・持ち主が替わった）を、出している一覧にも反映する
    if (list)
      run({ op: 'list' }, (next) => {
        if (next.kind === 'list') setList(next.list);
        setMessage(text);
      });
  };
  const open = (index: number) => {
    const snapshot = list?.snapshot;
    if (snapshot === undefined) return;
    run({ op: 'open', snapshot, index }, settle);
  };
  // 開く操作はVS Codeに確認と画面を出すので、ブラウザーでは一覧だけを出す
  const canOpen = bridge.browser !== true;

  return (
    <section aria-label="プレビュー用ポート">
      <div class="toolbar">
        {canOpen && (
          <button
            type="button"
            class="btn"
            disabled={busy}
            onClick={() => run({ op: 'preview' }, settle)}
          >
            プレビューを開く
          </button>
        )}
        <button type="button" class="btn" disabled={busy} onClick={refresh}>
          {list ? 'ポートの一覧を更新' : 'プレビュー用ポートを確認'}
        </button>
        {list && (
          <button type="button" class="btn" disabled={busy} onClick={() => setList(undefined)}>
            閉じる
          </button>
        )}
      </div>
      <div role="status">{busy ? 'ポートを確認中…' : message}</div>
      {list && (
        <div class="artifact-list">
          {list.notes.map((note) => (
            <div key={note}>{note}</div>
          ))}
          {list.entries.length === 0 && (
            <div>この会話の出力に、開けるローカルのURLが見つかりません。</div>
          )}
          {list.entries.map((entry, index) => (
            <div key={entry.uri} class="toolbar">
              <span>
                {list.environmentId} · ポート{entry.port} · {entry.uri}
                {entry.reason ? `（${entry.reason}）` : ''}
              </span>
              {canOpen && entry.verified && (
                <button type="button" class="btn" disabled={busy} onClick={() => open(index)}>
                  {entry.opened ? '開いている画面へ戻る' : '隣で開く'}
                </button>
              )}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
