import { useEffect, useRef, useState } from 'preact/hooks';
import type { Bridge } from './bridge';
import type {
  TakeoverDraft,
  TakeoverProvider,
  TakeoverRequest,
  TakeoverSummary,
  TakeoverTarget,
  TakeoverView,
} from './takeoverProtocol';
import { visibleTimeout } from './visibility';

const POLL_MS = 2000;

const FIELDS: readonly { key: keyof TakeoverSummary; label: string; rows: number }[] = [
  { key: 'goal', label: '目的（必須）', rows: 3 },
  { key: 'progress', label: '進捗', rows: 5 },
  { key: 'remaining', label: '未完了の作業', rows: 3 },
  { key: 'changes', label: '差分の要約', rows: 5 },
];

const STATE_TEXT: Record<Exclude<TakeoverView['state'], 'idle' | 'running'>, string> = {
  unconfirmed:
    '交代先が止まったことを確かめられないため、両方の会話を止めています。確かめ直しても変わらないときは、ウィンドウを再読み込みすると元の会話へ戻ります。',
  moved:
    '担当は別のCLIへ移っています。この会話へ戻すには、先に交代先の処理を止めて、ほかのウィンドウも含めて会話を閉じてください。',
  void: 'この会話は担当ではありません。元の会話か新しい会話を使ってください。',
};

/**
 * 同じ作業フォルダーで担当CLIを交代する（Issue #2428）。下書きを編集して承認すると、前任を止めて
 * 交代先を開く。交代の途中の間だけ、状態を取り直す。
 */
export function TakeoverPanel({ bridge, session }: { bridge: Bridge; session: TakeoverTarget }) {
  const [view, setView] = useState<TakeoverView>();
  const [draft, setDraft] = useState<TakeoverDraft>();
  const [destination, setDestination] = useState<TakeoverProvider>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  /** 自動の取り直しに失敗した理由。次に取り直せたら消す。 */
  const [stale, setStale] = useState('');
  const [polled, setPolled] = useState(0);
  /** 最後に送った要求。取り直しの遅れた応答で、新しい結果を上書きしない。 */
  const latest = useRef(0);

  const send = async (request: TakeoverRequest, quiet = false) => {
    latest.current += 1;
    const turn = latest.current;
    if (!quiet) {
      setBusy(true);
      setMessage('');
    }
    const reply = await bridge.takeover(session, request);
    if (turn !== latest.current) return;
    if (quiet) setPolled((n) => n + 1);
    else setBusy(false);
    const result = reply.ok ? reply.takeover : undefined;
    if (result?.kind !== 'view') {
      const reason = result?.reason ?? reply.error ?? '担当CLIの交代を確認できませんでした。';
      if (quiet) setStale(`状態を更新できません: ${reason}`);
      else setMessage(reason);
      return;
    }
    setView(result.view);
    setStale('');
    if (result.draft) setDraft(result.draft);
    else if (result.view.state !== 'idle') setDraft(undefined);
    if (result.message !== undefined) setMessage(result.message);
    // 「取り消しています」は、交代が終わったら古くなる
    else if (result.view.state !== 'running') setMessage('');
  };
  const close = () => {
    latest.current += 1;
    setView(undefined);
    setDraft(undefined);
    setMessage('');
    setStale('');
  };

  const running = view?.state === 'running';
  useEffect(() => {
    if (!running || busy) return;
    return visibleTimeout(() => void send({ op: 'status' }, true), POLL_MS);
  }, [running, busy, polled]);

  const chosen =
    view?.destinations.find((d) => d.provider === destination) ?? view?.destinations[0];
  const action = (label: string, request: TakeoverRequest) => (
    <button type="button" class="btn" disabled={busy} onClick={() => void send(request)}>
      {label}
    </button>
  );
  return (
    <section class="takeover" aria-label="担当CLIの交代">
      <div class="toolbar">
        {action(view ? '交代の状態を更新' : '担当CLIの交代を確認', { op: 'status' })}
        {view && (
          <button type="button" class="btn" disabled={busy} onClick={close}>
            閉じる
          </button>
        )}
      </div>
      <div role="status">{busy ? '処理中…' : stale || message}</div>
      {view && (
        <div class="artifact-list">
          <div>作業場所: {view.place}</div>
          {view.outcome && <div>{view.outcome}</div>}
          {view.state === 'running' && (
            <div class="toolbar">
              <span>交代の途中: {view.step}</span>
              {action('取り消す', { op: 'cancel' })}
            </div>
          )}
          {view.state !== 'idle' && view.state !== 'running' && <div>{STATE_TEXT[view.state]}</div>}
          {view.state === 'unconfirmed' && action('停止を確かめ直す', { op: 'recheck' })}
          {view.state === 'moved' && action('担当をこの会話へ戻す', { op: 'release' })}
          {view.state === 'idle' &&
            action(draft ? '下書きを作り直す' : '要約の下書きを作る', { op: 'draft' })}
          {view.state === 'idle' && draft && chosen && (
            <>
              <label>
                交代先{' '}
                <select
                  value={chosen.provider}
                  disabled={busy}
                  onChange={(e) => setDestination(e.currentTarget.value as TakeoverProvider)}
                >
                  {view.destinations.map((d) => (
                    <option key={d.provider} value={d.provider}>
                      {d.label}（{d.where}）
                    </option>
                  ))}
                </select>
              </label>
              <div>
                交代先へ渡すのは、次の4項目と作業場所・HEADだけです。内容を確かめて直してください。
                モデルと承認の設定は引き継がず、交代先の既定で始まります。
                {chosen.provider === 'codex' &&
                  'CodexのMCPとプラグインは、交代の後にウィンドウを再読み込みするまで使えません。'}
                {chosen.provider === 'antigravity' &&
                  'Antigravityは受け取りを返すまで、MCPとプラグインを外した隔離の中で動きます。'}
              </div>
              {FIELDS.map(({ key, label, rows }) => (
                <label key={key}>
                  {label}
                  <textarea
                    class="text-input"
                    rows={rows}
                    value={draft.summary[key]}
                    disabled={busy}
                    onInput={(e) => {
                      const text = e.currentTarget.value;
                      setDraft({ ...draft, summary: { ...draft.summary, [key]: text } });
                    }}
                  />
                </label>
              ))}
              <button
                type="button"
                class="btn"
                disabled={busy || draft.summary.goal.trim() === ''}
                onClick={() =>
                  void send({
                    op: 'transfer',
                    draftId: draft.id,
                    destination: chosen.provider,
                    summary: draft.summary,
                  })
                }
              >
                この要約で{chosen.label}へ交代する
              </button>
            </>
          )}
        </div>
      )}
    </section>
  );
}
