import { useEffect, useState } from 'preact/hooks';
import type { ArtifactList, ArtifactRequest, ArtifactResult } from './artifactProtocol';
import type { Bridge } from './bridge';

const kindLabel = { markdown: 'Markdown', raster: '画像', svg: 'SVG' } as const;

export function ArtifactPanel({
  bridge,
  conversationKey,
  revision,
}: {
  bridge: Bridge;
  conversationKey: string;
  revision: number;
}) {
  const states = bridge.artifactStates;
  const [list, setList] = useState<ArtifactList>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [, tick] = useState(0);
  useEffect(() => states.subscribe(() => tick((n) => n + 1)), [states]);

  const run = (request: ArtifactRequest, done: (result: ArtifactResult) => void) => {
    setMessage('');
    states.notice = '';
    setBusy(true);
    void bridge.artifacts(conversationKey, revision, request).then((reply) => {
      setBusy(false);
      if (!reply.ok || !reply.artifact) {
        setMessage(reply.error ?? '成果物を確認できませんでした。');
        return;
      }
      const { artifact } = reply;
      if (artifact.kind === 'unavailable') setMessage(artifact.reason);
      done(artifact);
    });
  };
  const refresh = () =>
    run({ op: 'list' }, (result) => {
      if (result.kind === 'list') setList(result.list);
    });
  const open = (index: number) => {
    const snapshot = list?.snapshot;
    if (snapshot === undefined) return;
    run({ op: 'open', snapshot, index }, (result) => {
      if (result.kind === 'opened')
        states.opened.add({
          editorRef: result.editorRef,
          conversationKey,
          path: result.path,
          mode: result.mode,
        });
      else if (result.kind === 'unavailable' && result.stale) refresh();
    });
  };
  const reload = (editorRef: string) =>
    run({ op: 'reload', editorRef }, (result) => {
      if (result.kind === 'reloaded') states.clear(editorRef);
      else if (result.kind === 'unavailable' && result.closed === true) {
        states.opened.remove(editorRef);
        states.clear(editorRef);
        tick((n) => n + 1);
      }
    });
  const opened = states.opened.forConversation(conversationKey);

  return (
    <section aria-label="成果物プレビュー">
      <div class="toolbar">
        <button type="button" class="btn" disabled={busy} onClick={refresh}>
          {list ? '成果物の一覧を更新' : '成果物を隣で開く'}
        </button>
        {list && (
          <button type="button" class="btn" disabled={busy} onClick={() => setList(undefined)}>
            閉じる
          </button>
        )}
      </div>
      <div role="status">{busy ? '成果物を確認中…' : message || states.notice}</div>
      {list && (
        <div class="artifact-list">
          {list.notes.map((note) => (
            <div key={note}>{note}</div>
          ))}
          {list.entries.length === 0 && <div>開ける成果物が見つかりません。</div>}
          {list.entries.map((entry, index) => (
            <div key={entry.path} class="toolbar">
              <span>
                {entry.path}（{kindLabel[entry.kind]}）
              </span>
              <button type="button" class="btn" disabled={busy} onClick={() => open(index)}>
                隣で開く
              </button>
            </div>
          ))}
        </div>
      )}
      {opened.map((item) => {
        const state = states.get(item.editorRef);
        return (
          <div key={item.editorRef} class="toolbar">
            <span>
              開いた成果物: {item.path}
              {item.mode === 'sandbox' ? '（外部参照を含むため、安全な表示で開きました）' : ''}
            </span>
            {state && (
              <span role="alert">
                {state.state === 'missing'
                  ? `ファイルが見つかりません（元の場所: ${item.path}）`
                  : state.state === 'unreadable'
                    ? (state.reason ?? `読み取れません（元の場所: ${item.path}）`)
                    : '更新があります'}
              </span>
            )}
            {state?.state !== 'missing' && state && (
              <button
                type="button"
                class="btn"
                disabled={busy}
                onClick={() => reload(item.editorRef)}
              >
                再読込
              </button>
            )}
            <button
              type="button"
              class="btn"
              onClick={() => {
                states.opened.remove(item.editorRef);
                states.clear(item.editorRef);
                tick((n) => n + 1);
              }}
            >
              一覧から外す
            </button>
          </div>
        );
      })}
    </section>
  );
}
