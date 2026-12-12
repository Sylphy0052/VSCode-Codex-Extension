import { render } from 'preact';
import { useState, useRef, useEffect } from 'preact/hooks';
import type { Choice, Event as ChatEvent, State } from '../../antigravity/protocol';
import type { AttachmentView } from '../../provider/attachments';
import { decideSendKeyAction } from '../../view/sendKey';
import { parseMarkdown, type InlineToken } from '../../view/markdown';

declare function acquireVsCodeApi(): {
  postMessage(m: unknown): void;
  setState(state: unknown): void;
};
const api = acquireVsCodeApi();
function post(type: string, fields: Record<string, unknown> = {}) {
  api.postMessage({ type, ...fields });
}
type Entry = Extract<ChatEvent, { type: 'chunk' | 'image' }>;
function inline(tokens: InlineToken[]) {
  return tokens.map((t) => {
    switch (t.type) {
      case 'bold':
        return <strong>{t.value}</strong>;
      case 'italic':
        return <em>{t.value}</em>;
      case 'code':
        return <code>{t.value}</code>;
      case 'strike':
        return <s>{t.value}</s>;
      case 'link':
        return t.value + ' (' + t.url + ')';
      default:
        return t.value;
    }
  });
}
function Markdown({ text }: { text: string }) {
  return (
    <>
      {parseMarkdown(text).map((b) => {
        switch (b.type) {
          case 'codeblock':
            return (
              <pre>
                <code>{b.code}</code>
              </pre>
            );
          case 'heading':
            return <h3>{inline(b.inline)}</h3>;
          case 'hr':
            return <hr />;
          case 'list':
            return (
              <div>
                {b.items.map((i, n) => (
                  <div style={{ paddingLeft: i.depth * 16 }}>
                    {b.ordered ? n + 1 + '. ' : '• '}
                    {i.checked === undefined ? '' : i.checked ? '☑ ' : '☐ '}
                    {inline(i.inline)}
                  </div>
                ))}
              </div>
            );
          case 'table':
            return (
              <table>
                <thead>
                  <tr>
                    {b.header.map((h) => (
                      <th>{inline(h)}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {b.rows.map((r) => (
                    <tr>
                      {r.map((c) => (
                        <td>{inline(c)}</td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            );
          case 'quote':
            return (
              <blockquote>
                {b.lines.map((l) => (
                  <div>{inline(l)}</div>
                ))}
              </blockquote>
            );
          case 'paragraph':
            return (
              <div>
                {b.lines.map((l) => (
                  <div>{inline(l)}</div>
                ))}
              </div>
            );
        }
      })}
    </>
  );
}
function App() {
  const [state, setState] = useState<State>();
  const [items, setItems] = useState<Entry[]>([]);
  const [draft, setDraft] = useState('');
  const [status, setStatus] = useState('Antigravityに接続しています…');
  const [error, setError] = useState('');
  const [fatal, setFatal] = useState(false);
  const [busy, setBusy] = useState(false);
  const [locked, setLocked] = useState(false);
  const [usage, setUsage] = useState('');
  const [files, setFiles] = useState<AttachmentView[]>([]);
  const [commands, setCommands] = useState<Choice[]>([]);
  const input = useRef<HTMLTextAreaElement>(null);
  const log = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  function insert(text: string) {
    setDraft((old) => old + (old ? '\n' : '') + text);
    input.current?.focus();
  }
  useEffect(() => {
    let split = true;
    const entries: Entry[] = [];
    let frame = 0;
    function receive({ data: m }: MessageEvent<ChatEvent>) {
      switch (m.type) {
        case 'state':
          setState(m.state);
          api.setState({ cwd: m.state.cwd, sessionId: m.state.sessionId });
          setStatus('');
          break;
        case 'insert':
          insert(m.text);
          break;
        case 'commands':
          setCommands(m.items);
          break;
        case 'attachments':
          setFiles(m.items);
          break;
        case 'activity':
          setBusy(m.busy);
          setLocked(m.locked);
          break;
        case 'usage':
          setUsage(m.text);
          break;
        case 'fatal':
          setFatal(true);
          setStatus('');
          setError(m.text);
          break;
        case 'error':
          setError(m.text);
          break;
        case 'status':
          setStatus(m.text);
          break;
        case 'end':
          split = true;
          break;
        case 'sent':
          follow.current = true;
          setStatus('');
          entries.push({ type: 'chunk', role: 'user', text: m.text });
          split = true;
          break;
        case 'image':
          setStatus('');
          follow.current = true;
          entries.push(m);
          split = true;
          break;
        case 'chunk': {
          const last = entries.at(-1);
          if (!split && last?.type === 'chunk' && last.role === m.role)
            entries[entries.length - 1] = { ...last, text: last.text + m.text };
          else entries.push(m);
          split = false;
          break;
        }
      }
      if (!frame)
        frame = requestAnimationFrame(() => {
          frame = 0;
          setItems(entries.slice());
        });
    }
    window.addEventListener('message', receive);
    post('ready');
    return () => {
      window.removeEventListener('message', receive);
      cancelAnimationFrame(frame);
    };
  }, []);
  function followLatest() {
    if (follow.current && log.current) log.current.scrollTop = log.current.scrollHeight;
  }
  useEffect(followLatest, [items]);
  useEffect(() => {
    document.body.classList.toggle('busy', busy);
  }, [busy]);
  const disabled = !state || locked || fatal;
  function send() {
    if (disabled || !draft.trim()) return;
    setError('');
    setDraft('');
    post('send', { text: draft, model: state.model, mode: state.mode });
  }
  function select(type: 'model' | 'mode', choices: Choice[], id: string) {
    return (
      <select
        aria-label={type === 'model' ? 'モデル・思考レベル' : '実行モード'}
        disabled={disabled || busy}
        value={id}
        title={choices.find((c) => c.id === id)?.description}
        onChange={(e) => {
          setLocked(true);
          setError('');
          post(type, { id: e.currentTarget.value });
        }}
      >
        {!choices.some((c) => c.id === id) && (
          <option value={id} disabled>
            選択してください
          </option>
        )}
        {choices.map((c) => (
          <option value={c.id} title={c.description}>
            {c.name || c.id}
          </option>
        ))}
      </select>
    );
  }
  return (
    <>
      <div class="row" style={{ padding: '8px 16px' }}>
        <b>Antigravity</b>
        <button onClick={() => post('new')}>新しい会話</button>
        <button onClick={() => post('history')}>履歴</button>
        {state?.fork && (
          <button disabled={disabled || busy} onClick={() => post('fork')}>
            分岐
          </button>
        )}
        <span class="muted">{usage}</span>
      </div>
      <div
        id="log"
        ref={log}
        onScroll={(e) => {
          const l = e.currentTarget;
          follow.current = l.scrollHeight - l.scrollTop - l.clientHeight < 64;
        }}
      >
        {state && !items.length && (
          <div style={{ maxWidth: '46em', margin: '10vh auto', lineHeight: 1.7 }}>
            <h2>Antigravityで作業を始める</h2>
            <p>
              下の欄でモデルと実行モードを選び、依頼を入力してください。過去の会話は「履歴」から再開できます。
            </p>
            <p class="muted">
              入力内容や添付ファイルは選択したサービスで処理されます。ファイル編集やコマンド実行にはCLIの許可設定が適用されます。
            </p>
          </div>
        )}
        {items.map((m, index) =>
          m.type === 'image' ? (
            <div key={index}>
              <img src={m.url} alt="会話の画像" onLoad={followLatest} />
              <button onClick={() => post('save', { index: m.index })}>画像を保存</button>
            </div>
          ) : (
            <div class={'item ' + m.role} key={index}>
              <div class="muted">
                {{ agent: 'Antigravity', tool: '処理', user: 'あなた' }[m.role]}
              </div>
              <div class="body">
                {state?.markdown && m.role === 'agent' ? <Markdown text={m.text} /> : m.text}
              </div>
            </div>
          ),
        )}
      </div>
      <div id="composer">
        {status && <div role="status">{status}</div>}
        {error && (
          <div class="notice" role="alert">
            {error}
          </div>
        )}
        {state && (
          <div class="row">
            {select('model', state.models, state.model)}
            {state.modes.length > 0 && select('mode', state.modes, state.mode)}
            {state.cliOnly.length > 0 && (
              <select
                aria-label="CLI専用モデル"
                onChange={(e) => {
                  post('cli', { id: e.currentTarget.value });
                  e.currentTarget.selectedIndex = 0;
                }}
              >
                <option disabled selected>
                  ACP非対応・ターミナルで開く
                </option>
                {state.cliOnly.map((c) => (
                  <option value={c.id}>{c.name}</option>
                ))}
              </select>
            )}
          </div>
        )}
        <div class="row">
          <button disabled={disabled} onClick={() => post('attach')}>
            ファイル・画像を添付
          </button>
          <button
            disabled={disabled}
            onClick={() =>
              insert(
                'Antigravity内蔵の画像生成機能（generate_imageまたはimage-generator）で画像を生成してください。他のサービスには転送しないでください。利用できない場合は理由を教えてください。\n',
              )
            }
          >
            画像生成
          </button>
          <button disabled={disabled} onClick={() => post('preview')}>
            生成画像を開く
          </button>
          <button
            disabled={disabled}
            onClick={() =>
              insert('現在の変更をレビューし、不具合と修正案を優先順に示してください。')
            }
          >
            レビュー
          </button>
          {commands.length > 0 && (
            <select
              aria-label="コマンド"
              disabled={disabled}
              onChange={(e) => {
                insert(e.currentTarget.value + ' ');
                e.currentTarget.selectedIndex = 0;
              }}
            >
              <option disabled selected>
                コマンド
              </option>
              {commands.map((c) => (
                <option title={c.description} value={c.name}>
                  {c.name}
                </option>
              ))}
            </select>
          )}
        </div>
        {files.length > 0 && (
          <div class="row">
            {files.map((f) => (
              <button title={f.name + 'を削除'} onClick={() => post('remove', { id: f.id })}>
                <img src={f.dataUrl} alt={f.name} />×
              </button>
            ))}
          </div>
        )}
        <div id="composerInputRow">
          <textarea
            ref={input}
            value={draft}
            aria-label="メッセージ"
            placeholder={
              state?.sendOn === 'enter'
                ? 'Enterで送信、Shift+Enterで改行'
                : 'Ctrl / Cmd + Enterで送信'
            }
            onInput={(e) => setDraft(e.currentTarget.value)}
            onPaste={(e) => {
              const file = e.clipboardData?.files[0];
              if (!disabled && file?.type.startsWith('image/')) {
                e.preventDefault();
                const reader = new FileReader();
                reader.onload = () => post('paste', { name: file.name, url: reader.result });
                reader.onerror = () => setError('画像を読み込めませんでした。');
                reader.readAsDataURL(file);
              }
            }}
            onKeyDown={(e) => {
              if (state && decideSendKeyAction(e, state.sendOn) === 'send') {
                e.preventDefault();
                send();
              }
            }}
          />
          <button id="send" disabled={disabled || !draft.trim()} onClick={send}>
            {busy ? '追加指示' : '送信'}
          </button>
          {busy && (
            <button disabled={disabled} onClick={() => post('stop')}>
              停止
            </button>
          )}
        </div>
      </div>
    </>
  );
}
render(<App />, document.body);
