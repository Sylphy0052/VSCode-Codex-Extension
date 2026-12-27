import { useEffect, useRef, useState } from 'preact/hooks';
import type { Bridge } from './bridge';
import type { DevServerItem, DevServerRequest, DevServerView } from './devServerProtocol';
import { visibleTimeout } from './visibility';

const POLL_MS = 2000;
const DEFAULT_PORT = '3000';

const STATE_LABELS: Record<DevServerItem['state'], string> = {
  starting: '準備中',
  running: '稼働中',
  stopping: '停止中',
  ended: '終了',
};

/**
 * 会話の作業フォルダーの開発サーバー（Issue #2430）。`package.json`のスクリプトを選んで起動し、
 * 状態とログを見て止める。終わっていないサーバーがある間だけ、状態を取り直す。
 */
export function DevServerPanel({
  bridge,
  conversationKey,
}: {
  bridge: Bridge;
  conversationKey: string;
}) {
  const [view, setView] = useState<DevServerView>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  /** 自動の取り直しに失敗した理由。次に取り直せたら消す。 */
  const [stale, setStale] = useState('');
  const [script, setScript] = useState('');
  const [port, setPort] = useState(DEFAULT_PORT);
  const [polled, setPolled] = useState(0);
  /** 最後に送った要求。取り直しの遅れた応答で、新しい結果を上書きしない。 */
  const latest = useRef(0);

  const send = async (request: DevServerRequest, quiet = false) => {
    latest.current += 1;
    const turn = latest.current;
    if (!quiet) {
      setBusy(true);
      setMessage('');
    }
    const reply = await bridge.devServers(conversationKey, request);
    if (turn !== latest.current) return;
    if (quiet) setPolled((n) => n + 1);
    else setBusy(false);
    const result = reply.ok ? reply.devServers : undefined;
    if (result?.kind !== 'view') {
      const reason = result?.reason ?? reply.error ?? '開発サーバーを確認できませんでした。';
      if (quiet) setStale(`状態を更新できません: ${reason}`);
      else setMessage(reason);
      return;
    }
    setView(result.view);
    setStale('');
    if (result.message !== undefined) setMessage(result.message);
    if (result.suggestedPort !== undefined) setPort(String(result.suggestedPort));
  };
  const close = () => {
    latest.current += 1;
    setView(undefined);
    setMessage('');
    setStale('');
  };

  const active = view?.servers.some((s) => s.state !== 'ended') === true;
  useEffect(() => {
    if (!active || busy) return;
    return visibleTimeout(() => void send({ op: 'list' }, true), POLL_MS);
  }, [active, busy, polled]);

  const chosen = view?.scripts.find((s) => s.name === script) ?? view?.scripts[0];
  return (
    <section aria-label="開発サーバー">
      <div class="toolbar">
        <button type="button" class="btn" disabled={busy} onClick={() => void send({ op: 'list' })}>
          {view ? '開発サーバーを更新' : '開発サーバーを確認'}
        </button>
        {view && (
          <button type="button" class="btn" disabled={busy} onClick={close}>
            閉じる
          </button>
        )}
      </div>
      <div role="status">
        {busy ? '処理中…（確認が出ていれば答えてください）' : stale || message}
      </div>
      {view && (
        <div class="artifact-list">
          <div>作業場所: {view.place}</div>
          {view.notice && <div>{view.notice}</div>}
          {chosen && (
            <div class="toolbar">
              <label>
                スクリプト{' '}
                <select
                  value={chosen.name}
                  disabled={busy}
                  onChange={(e) => setScript(e.currentTarget.value)}
                >
                  {view.scripts.map((s) => (
                    <option key={s.name} value={s.name}>
                      {s.name}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                ポート{' '}
                <input
                  type="number"
                  min={1024}
                  max={65535}
                  value={port}
                  disabled={busy}
                  onInput={(e) => setPort(e.currentTarget.value)}
                />
              </label>
              <button
                type="button"
                class="btn"
                disabled={busy || port === ''}
                onClick={() => void send({ op: 'start', script: chosen.name, port: Number(port) })}
              >
                起動
              </button>
              <code>{chosen.command}</code>
            </div>
          )}
          {view.servers.map((server) => (
            <div key={server.id}>
              <div class="toolbar">
                <span>
                  {STATE_LABELS[server.state]} · {server.script} ·{' '}
                  {server.url ?? `ポート${String(server.port)}`} · {server.owner}
                  {server.note ? `（${server.note}）` : ''}
                </span>
                {server.canStop && (
                  <button
                    type="button"
                    class="btn"
                    disabled={busy}
                    onClick={() => void send({ op: 'stop', id: server.id })}
                  >
                    停止
                  </button>
                )}
              </div>
              <details>
                <summary>ログ（{server.command}）</summary>
                <pre>{server.log || '出力はまだありません。'}</pre>
              </details>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
