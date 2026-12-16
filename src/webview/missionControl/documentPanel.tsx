import { useState } from 'preact/hooks';
import type { Bridge } from './bridge';
import type { DocumentRequest, DocumentScreen } from './documentProtocol';

export function DocumentPanel({
  bridge,
  conversationKey,
  revision,
}: {
  bridge: Bridge;
  conversationKey: string;
  revision: number;
}) {
  const [screen, setScreen] = useState<DocumentScreen>();
  const [graph, setGraph] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const run = (request: DocumentRequest) => {
    setMessage('');
    setBusy(true);
    void bridge.documentLinks(conversationKey, revision, request).then((reply) => {
      setBusy(false);
      if (!reply.ok) setMessage(reply.error ?? '文書を選び直してください。');
      if (reply.documents) {
        setScreen(reply.documents);
        if (request.op === 'pick') setGraph(false);
      }
    });
  };
  const neighbors = new Map<string, { incoming: number[]; outgoing: number[] }>();
  if (graph && screen) {
    for (const name of screen.nodes) neighbors.set(name, { incoming: [], outgoing: [] });
    screen.edges.forEach((edge, i) => {
      if (edge.from === screen.current) neighbors.get(edge.to)?.outgoing.push(i);
      if (edge.to === screen.current) neighbors.get(edge.from)?.incoming.push(i);
    });
  }
  return (
    <section aria-label="文書プレビュー">
      <div class="toolbar">
        <button type="button" class="btn" disabled={busy} onClick={() => run({ op: 'pick' })}>
          {screen ? '文書を選ぶ' : '開いているMarkdownをプレビュー'}
        </button>
        {screen && (
          <>
            <button type="button" class="btn" disabled={busy} onClick={() => setGraph(!graph)}>
              {graph ? '本文を表示' : 'リンク図を表示'}
            </button>
            <button
              type="button"
              class="btn"
              disabled={busy}
              onClick={() => run({ op: 'refresh', snapshot: screen.snapshot })}
            >
              更新
            </button>
            <button type="button" class="btn" disabled={busy} onClick={() => setScreen(undefined)}>
              閉じる
            </button>
          </>
        )}
      </div>
      <div role="status">{busy ? '文書を確認中…' : message}</div>
      {screen && (
        <div class="document-preview" key={screen.snapshot}>
          <strong>{screen.current}</strong>
          {!graph ? (
            <pre>{screen.text}</pre>
          ) : (
            <>
              <div class="document-map">
                {Array.from(neighbors, ([name, { incoming, outgoing }]) => {
                  if (!incoming.length && !outgoing.length) return null;
                  const jump = (edge: number, side: 'from' | 'to') =>
                    run({ op: 'open', snapshot: screen.snapshot, edge, side });
                  return (
                    <div key={name} class="document-node">
                      <span aria-hidden="true">
                        {name === screen.current
                          ? '↻'
                          : incoming.length && outgoing.length
                            ? '↔'
                            : incoming.length
                              ? '←'
                              : '→'}
                      </span>
                      <div>
                        <strong>{name === screen.current ? 'この文書内' : name}</strong>
                        <div class="toolbar">
                          {outgoing.map((edge) => {
                            const e = screen.edges[edge]!;
                            return (
                              <button
                                type="button"
                                class="btn"
                                disabled={busy}
                                onClick={() => jump(edge, 'to')}
                              >
                                参照先 {e.heading && '#' + e.heading} {e.targetLine + 1}行目
                              </button>
                            );
                          })}
                          {incoming.map((edge) => (
                            <button
                              type="button"
                              class="btn"
                              disabled={busy}
                              onClick={() => jump(edge, 'from')}
                            >
                              参照元 {screen.edges[edge]!.sourceLine + 1}行目
                            </button>
                          ))}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
              {!screen.edges.length && <p>移動できるリンクはありません。</p>}
              {!!screen.broken.length && (
                <>
                  <strong>参照切れ</strong>
                  <ul>
                    {screen.broken.map((item) => (
                      <li>
                        {item.sourceLine + 1}行目&#x3000;{item.destination}（
                        {item.reason === 'file' ? '文書' : '見出し'}なし）
                      </li>
                    ))}
                  </ul>
                </>
              )}
              {screen.incomplete && (
                <p>シンボリックリンクやサイズ上限、読み取りエラーで除外した項目があります。</p>
              )}
            </>
          )}
        </div>
      )}
    </section>
  );
}
