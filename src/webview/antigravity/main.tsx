import { observeChatInputFocus } from '../../view/chatInputFocusScript';
import { PromptForm } from '../missionControl/answerForms';
import { quoteError, selectionRangeIn, type ErrorQuote } from '../missionControl/errorQuote';
import { QuotePreview } from '../missionControl/errorQuoteView';
import { SettingSources } from '../missionControl/settingSources';
import { render } from 'preact';
import { useState, useRef, useEffect } from 'preact/hooks';
import {
  BRANCH_TEXT_LIMIT,
  withImageNote,
  type Choice,
  type Event as ChatEvent,
  type State,
} from '../../antigravity/protocol';
import {
  MAX_ATTACHMENTS,
  MAX_ATTACHMENT_BYTES,
  type AttachmentView,
} from '../../provider/attachments';
import { decideSendKeyAction } from '../../view/sendKey';
import { parseMarkdown, type InlineToken } from '../../view/markdown';

declare function acquireVsCodeApi(): {
  postMessage(m: unknown): void;
  setState(state: unknown): void;
};
const api = acquireVsCodeApi();
observeChatInputFocus(document, window, api);
function post(type: string, fields: Record<string, unknown> = {}) {
  api.postMessage({ type, ...fields });
}
type Entry = Extract<ChatEvent, { type: 'chunk' | 'image' }>;

const isChildEntry = (entry: Entry | undefined): boolean => entry?.isChild === true;

/** 末尾の子の操作を除いた、最後の行の位置。無ければ-1。 */
function lastParentIndex(entries: readonly Entry[]): number {
  let index = entries.length - 1;
  while (isChildEntry(entries[index])) index--;
  return index;
}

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
type LoopState = Extract<ChatEvent, { type: 'loop' }>;
const stopLabels: Record<string, string> = {
  done: '終了条件が成立しました',
  maxReached: '指定回数に達しました',
  manual: '停止しました',
  interrupted: '操作が割り込みました',
  failed: '送信または応答に失敗しました',
  stalled: '同じ応答が続きました',
  timedOut: '時間上限に達しました',
  escalated: '続行には確認が必要です',
  advised: 'Advisorが停止を推奨しました',
  conflicted: '判定とAdvisorの意見が異なります',
};

function LoopControls({ loop, disabled }: { loop: LoopState | undefined; disabled: boolean }) {
  const [open, setOpen] = useState(false);
  const [initialPrompt, setInitial] = useState('');
  const [continuePrompt, setContinue] = useState('');
  const [goal, setGoal] = useState(false);
  const [purpose, setPurpose] = useState('');
  const [criteria, setCriteria] = useState('');
  const [constraints, setConstraints] = useState('');
  const [condition, setCondition] = useState('');
  const [maxIterations, setMax] = useState('3');
  const [duration, setDuration] = useState('');
  const minutes = Number(duration);
  const max = Number(maxIterations);
  const count = loop && loop.iteration + '/' + loop.maxIterations + '回';
  if (loop?.running)
    return (
      <div class="row">
        <span>
          ループ {count}
          {loop.paused ? '（一時停止中）' : ''}
        </span>
        <button onClick={() => post(loop.paused ? 'resumeLoop' : 'pauseLoop')}>
          {loop.paused ? '再開' : '一時停止'}
        </button>
        <button onClick={() => post('stopLoop')}>ループ停止</button>
      </div>
    );
  return (
    <>
      <div class="row">
        <button aria-expanded={open} onClick={() => setOpen(!open)}>
          ループ
        </button>
        {loop?.stopReason && (
          <span class="muted">
            ループ終了（{count}）{stopLabels[loop.stopReason] ?? loop.stopReason}
          </span>
        )}
      </div>
      {open && (
        <div class="loopPlan">
          <div class="row" style={{ gridColumn: '1/-1' }}>
            <label>
              <input
                type="checkbox"
                checked={goal}
                onChange={(e) => setGoal(e.currentTarget.checked)}
              />
              別AIで達成判定（ゴール駆動）
            </label>
            {goal && <span>開始前に判定先を確認します</span>}
          </div>
          <label>
            初回指示
            <textarea
              rows={2}
              value={initialPrompt}
              placeholder={goal ? '空なら目的から開始' : '空なら継続指示から開始'}
              onInput={(e) => setInitial(e.currentTarget.value)}
            />
          </label>
          {goal ? (
            <>
              <label>
                目的
                <textarea value={purpose} onInput={(e) => setPurpose(e.currentTarget.value)} />
              </label>
              <label>
                達成条件
                <textarea value={criteria} onInput={(e) => setCriteria(e.currentTarget.value)} />
              </label>
              <label>
                制約（任意）
                <textarea
                  value={constraints}
                  onInput={(e) => setConstraints(e.currentTarget.value)}
                />
              </label>
            </>
          ) : (
            <>
              <label>
                継続指示
                <textarea
                  rows={2}
                  value={continuePrompt}
                  onInput={(e) => setContinue(e.currentTarget.value)}
                />
              </label>
              <label>
                終了条件
                <input
                  value={condition}
                  placeholder="任意"
                  onInput={(e) => setCondition(e.currentTarget.value)}
                />
              </label>
            </>
          )}
          <div class="row">
            <label>
              最大回数
              <input
                type="number"
                min="1"
                max="200"
                value={maxIterations}
                onInput={(e) => setMax(e.currentTarget.value)}
              />
            </label>
            <label>
              時間上限（分）
              <input
                type="number"
                min="1"
                max="1440"
                value={duration}
                placeholder="任意"
                onInput={(e) => setDuration(e.currentTarget.value)}
              />
            </label>
            <button
              disabled={
                disabled ||
                (!!duration && (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440)) ||
                (goal ? !purpose.trim() || !criteria.trim() : !continuePrompt.trim()) ||
                !Number.isInteger(max) ||
                max < 1 ||
                max > 200
              }
              onClick={() => {
                post('startLoop', {
                  plan: {
                    initialPrompt,
                    ...(goal
                      ? { goal: { purpose, acceptanceCriteria: criteria, constraints } }
                      : { continuePrompt, condition }),
                    maxIterations: max,
                    maxDurationMinutes: minutes,
                  },
                });
                setOpen(false);
              }}
            >
              ループ開始
            </button>
          </div>
        </div>
      )}
    </>
  );
}

function branchDraft(items: Entry[], index: number) {
  const transcript = items
    .slice(0, index + 1)
    .flatMap((m) =>
      m.type === 'chunk' && m.role !== 'tool'
        ? [(m.role === 'user' ? '利用者' : 'Antigravity') + '\n' + m.text]
        : [],
    )
    .join('\n\n');
  const excerpt =
    transcript.length > BRANCH_TEXT_LIMIT
      ? '（前半を省略）\n' + transcript.slice(-BRANCH_TEXT_LIMIT)
      : transcript;
  return (
    '以下は選んだ発言までの会話の記録です。添付とツール出力は含みません。\n\n' +
    excerpt +
    '\n\nここからの依頼\n'
  );
}

function App() {
  const [state, setState] = useState<State>();
  const [items, setItems] = useState<Entry[]>([]);
  const [draft, setDraft] = useState('');
  const [status, setStatus] = useState('Antigravityに接続しています…');
  const [error, setError] = useState('');
  const [storage, setStorage] = useState('');
  const [questions, setQuestions] = useState<Extract<ChatEvent, { type: 'question' }>['detail'][]>(
    [],
  );
  const [fatal, setFatal] = useState(false);
  const [loop, setLoop] = useState<LoopState>();
  const [busy, setBusy] = useState(false);
  const [locked, setLocked] = useState(false);
  const [usage, setUsage] = useState('');
  const [files, setFiles] = useState<AttachmentView[]>([]);
  const [queue, setQueue] = useState<Extract<ChatEvent, { type: 'queue' }>['items']>([]);
  const [commands, setCommands] = useState<Choice[]>([]);
  const [quote, setQuote] = useState<ErrorQuote>();
  const input = useRef<HTMLTextAreaElement>(null);
  const log = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  /** 処理の出力で選んだ範囲から、原因を尋ねる引用を作ってプレビューを開く（Issue #2401）。 */
  function pickQuote(button: HTMLElement, entry: Entry, index: number) {
    const body = button.closest('.item')?.querySelector('.body');
    const range = body ? selectionRangeIn(body, window.getSelection()) : undefined;
    if (entry.type !== 'chunk' || range === undefined) {
      // 選択が無いときも、ほかの行や入力欄へはみ出したときもここへ来る
      setError('この処理の出力の中だけで、引用するエラーの範囲を選んでから押してください。');
      return;
    }
    // 処理の出力は拡張側で切り詰めずに全文を送る（`toolText`）ので、切れ目の注意は要らない
    const next = quoteError(
      { role: entry.role, text: entry.text, title: entry.title, truncated: false },
      index,
      range,
    );
    if ('error' in next) {
      setError(next.error);
      return;
    }
    setError('');
    setQuote(next);
  }
  /**
   * 引用の下書きを入力欄のカーソル位置へ入れる。入力済みの文章は消さず、送信もしない。
   * 戻り値は`QuotePreview`の`onInsert`（`QuoteInserter`）の形に合わせたもので、入れられない
   * 理由の文を返す欄。このタブの入力欄は送信で空にするまで常に入れられるので、常に`undefined`。
   */
  function insertQuote(text: string): string | undefined {
    const el = input.current;
    const caretBefore = el?.selectionEnd;
    let caret: number | undefined;
    // 入力の直後でまだ描画されていない本文にも足すよう、前の更新を受けてから組み立てる。
    // 更新関数は遅くとも次の描画の前に呼ばれ、`requestAnimationFrame`はその後に動くので、
    // `caret`はそこで決まっている（決まっていなければカーソルを動かさない）
    setDraft((current) => {
      const start = Math.min(caretBefore ?? current.length, current.length);
      const lead = start === 0 || current[start - 1] === '\n' ? '' : '\n';
      caret = start + lead.length + text.length;
      return current.slice(0, start) + lead + text + current.slice(start);
    });
    requestAnimationFrame(() => {
      el?.focus();
      if (caret !== undefined) el?.setSelectionRange(caret, caret);
    });
    return undefined;
  }
  function pasteImage(file: File) {
    if (file.size > MAX_ATTACHMENT_BYTES) {
      setError('画像は1枚5MB以下にしてください。');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => post('paste', { name: file.name, url: reader.result });
    reader.onerror = () => setError('画像を読み込めませんでした。');
    reader.readAsDataURL(file);
  }
  function insert(text: string) {
    setDraft((old) => old + (old ? '\n' : '') + text);
    input.current?.focus();
  }
  useEffect(() => {
    let split = true;
    const entries: Entry[] = [];
    const ends = new Map<string, number>();
    let frame = 0;
    /** ウィンドウを読み直したときに、タブを復元するための値。 */
    let saved: Record<string, unknown> = {};
    function receive({ data: m }: MessageEvent<ChatEvent>) {
      switch (m.type) {
        case 'state':
          setState(m.state);
          saved = {
            cwd: m.state.cwd,
            sessionId: m.state.sessionId,
            autoHandoff: m.state.autoHandoff,
            autoApprove: m.state.autoApprove,
            branchedFrom: m.state.branchedFrom,
          };
          api.setState(saved);
          setStatus('');
          break;
        case 'forkNoted':
          saved = { ...saved, branchedFrom: undefined };
          api.setState(saved);
          break;
        case 'insert':
          insert(m.text);
          break;
        case 'queue':
          setQueue(m.items);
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
        case 'loop':
          setLoop(m);
          break;
        case 'usage':
          setUsage(m.text);
          break;
        case 'question':
          setQuestions((old) => [...old, m.detail]);
          break;
        case 'questionClosed':
          setQuestions((old) => old.filter((q) => q.requestId !== m.id));
          break;
        case 'fatal':
          setQuestions([]);
          setQuote(undefined);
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
        case 'storage':
          setStorage(m.text);
          break;
        case 'showUnread': {
          const index = ends.get(m.row.id);
          if (index !== undefined)
            requestAnimationFrame(() => {
              const row = log.current?.children[index];
              if (!row || document.hidden || !row.getClientRects().length) return;
              follow.current = false;
              row.scrollIntoView({ block: 'center' });
              post('unreadShown', { requestId: m.requestId });
            });
          return;
        }
        case 'end': {
          const last = entries.at(-1);
          if (m.operationId && last && (last.type === 'image' || last.role !== 'user')) {
            const index = lastParentIndex(entries);
            const parent = entries[index];
            const hasReply = parent && (parent.type === 'image' || parent.role !== 'user');
            // 返答の途中に届いた子の操作でなく、返答の行を示す
            ends.set(m.operationId, hasReply ? index : entries.length - 1);
          }
          split = true;
          break;
        }
        case 'sent':
          follow.current = true;
          setStatus('');
          entries.push({ type: 'chunk', role: 'user', text: withImageNote(m.text, m.images) });
          split = true;
          break;
        case 'image':
          setStatus('');
          follow.current = true;
          entries.push(m);
          if (!m.isChild) split = true;
          break;
        case 'chunk': {
          if (m.isChild) {
            entries.push(m);
            break;
          }
          // 間に入った子の操作を飛ばして、途中の発言につなぐ
          const index = lastParentIndex(entries);
          const last = entries[index];
          // 見出しの違う処理（ツールの出力と思考など）はつながない。引用の発生場所がずれるため
          if (!split && last?.type === 'chunk' && last.role === m.role && last.title === m.title)
            entries[index] = { ...last, text: last.text + m.text };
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
  function send(type: 'send' | 'queue' = 'send') {
    if (disabled || !draft.trim()) return;
    setError('');
    setDraft('');
    post(type, { text: draft, model: state.model, mode: state.mode });
  }
  const idle = !disabled && !busy && !loop?.running;
  const hasConversation = items.some((entry) => entry.type === 'chunk' && entry.role === 'user');
  function select(type: 'model' | 'mode', choices: Choice[], id: string) {
    return (
      <select
        aria-label={type === 'model' ? 'モデル・思考レベル' : '実行モード'}
        disabled={disabled || busy || loop?.running}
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
        <button onClick={() => post('account')}>アカウント</button>
        {state?.fork && (
          <button disabled={disabled || busy || loop?.running} onClick={() => post('fork')}>
            分岐
          </button>
        )}
        <button
          disabled={!idle || !hasConversation}
          onClick={() => post('handoff')}
          title="送信内容を確認し、同じモデルとモードの新しい会話に引き継ぎます"
        >
          引き継ぎ
        </button>
        <button
          disabled={!idle || !hasConversation}
          onClick={() => post('recap')}
          title="この会話の短い要約を依頼します"
        >
          1行要約
        </button>
        {commands.some((c) => c.name === '/compact') && (
          <button
            disabled={!idle || !hasConversation || !!draft || !!files.length}
            onClick={() => insert('/compact')}
            title="入力欄に/compactを挿入します。送信すると圧縮を依頼します"
          >
            圧縮
          </button>
        )}
        <button disabled={disabled} onClick={() => post('personal')}>
          個人規約・Skill
        </button>
        <button disabled={disabled} onClick={() => post('options')}>
          その他の操作
        </button>
        {state?.messaging && <span>会話間連携オン</span>}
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
                {m.role !== 'tool' && (
                  <button
                    title="ここまでの本文を新しいタブの下書きにコピーします"
                    disabled={disabled || busy || loop?.running}
                    onClick={() => post('branch', { text: branchDraft(items, index) })}
                  >
                    ここから分岐
                  </button>
                )}
                {m.role === 'tool' && (
                  <button
                    class="quote-error"
                    title="選んだ範囲を引用して、原因を尋ねる下書きを作る（送信はしない）"
                    // 押したときに出力の選択が外れないようにする
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={(e) => pickQuote(e.currentTarget, m, index)}
                  >
                    原因を質問
                  </button>
                )}
                {m.edits?.map((edit) => (
                  <button
                    disabled={disabled || busy || loop?.running}
                    onClick={() => post('restore', { index: edit.index })}
                  >
                    変更を戻す（{edit.path}）
                  </button>
                ))}
              </div>
              <div class="body">
                {state?.markdown && m.role === 'agent' ? <Markdown text={m.text} /> : m.text}
              </div>
            </div>
          ),
        )}
      </div>
      <div id="composer">
        {questions.map((question) => (
          <PromptForm
            key={question.requestId}
            approval={question}
            submit={async (action) => {
              if (action.action !== 'answerPrompt') return '質問への回答を選んでください。';
              post('answer', { id: question.requestId, submission: action.submission });
              return undefined;
            }}
          />
        ))}
        {quote && (
          <QuotePreview
            key={quote.source + ':' + quote.range.start + '-' + quote.range.end}
            quote={quote}
            onInsert={insertQuote}
            onClose={() => setQuote(undefined)}
          />
        )}
        {status && <div role="status">{status}</div>}
        {state?.local && <div class="muted body">{state.local}</div>}
        {(state?.prosCons || state?.turnSummary) && (
          <div class="muted">
            通常の送信に追加{'\u3000'}
            {[state.prosCons && 'メリデメ説明', state.turnSummary && 'ターン要約']
              .filter(Boolean)
              .join('・')}
          </div>
        )}
        {storage && (
          <div class="notice" role="alert">
            {storage}
          </div>
        )}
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
        {state?.origins && (
          <div class="setting-origins">
            {(['model', 'mode'] as const)
              .filter((key) => key === 'model' || state.modes.length > 0)
              .map((key) => {
                const sources = state.origins?.[key] ?? [];
                const name = key === 'model' ? 'モデル' : '実行モード';
                const winner = sources.find((source) => source.state === 'winner');
                return (
                  <div class="muted" key={key}>
                    {name}の採用元: {winner?.label ?? '未確認'}
                    <SettingSources
                      sources={sources}
                      name={`${name}の採用経路（新しい順）`}
                      shadowedLabel="上書き済み"
                    />
                  </div>
                );
              })}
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
            onClick={() => post('review')}
            title="対象を選んでレビューの依頼文を挿入します"
          >
            レビュー
          </button>
          <button
            disabled={disabled}
            onClick={() => post('skill')}
            title="同梱・追加したSkillの本文を確認して送信します"
          >
            Skill
          </button>
          {commands.length > 0 && (
            <select
              aria-label="コマンド"
              disabled={disabled}
              onChange={(e) => {
                const command = e.currentTarget.value;
                setDraft((old) => command + ' ' + old);
                input.current?.focus();
                e.currentTarget.selectedIndex = 0;
              }}
            >
              <option disabled selected>
                CLIのコマンド・Skill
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
        {state && (
          <div class="row" key="automation">
            <label title="残量が少ないときや引き継ぎ文を受け取ったとき、同じモデルとモードの新しい会話へ送ります">
              <input
                type="checkbox"
                disabled={disabled}
                checked={state.autoHandoff}
                onChange={(e) => post('autoHandoff', { enabled: e.currentTarget.checked })}
              />
              自動引き継ぎ
            </label>
            {state.autoHandoff && (
              <label title="引き継ぎ先への送信だけが対象です。ツールの操作許可は変わりません。">
                <input
                  type="checkbox"
                  disabled={disabled}
                  checked={state.autoApprove}
                  onChange={(e) => post('autoApprove', { enabled: e.currentTarget.checked })}
                />
                引き継ぎを自動承認
              </label>
            )}
            <LoopControls loop={loop} disabled={disabled || busy || files.length > 0} />
          </div>
        )}
        {queue.length > 0 && (
          <div key="queue" class="queued-list">
            {queue.map((item) => (
              <div class="row" key={item.id}>
                <span title={item.text}>
                  待機中{'\u3000'}
                  {item.text}
                </span>
                <button onClick={() => post('unqueue', { index: item.id })}>取り消して編集</button>
              </div>
            ))}
          </div>
        )}
        <div id="composerInputRow" key="composerInputRow">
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
            onDragOver={(e) => {
              if (e.dataTransfer?.types.includes('Files')) e.preventDefault();
            }}
            onDrop={(e) => {
              if (!e.dataTransfer?.files.length) return;
              e.preventDefault();
              if (disabled) return;
              if (e.dataTransfer.files.length + files.length > MAX_ATTACHMENTS) {
                setError('画像は一度に' + MAX_ATTACHMENTS + '枚までです。');
                return;
              }
              for (const file of Array.from(e.dataTransfer.files)) {
                if (file.type.startsWith('image/')) pasteImage(file);
                else setError('画像以外は「ファイル・画像を添付」で選んでください。');
              }
            }}
            onPaste={(e) => {
              const file = e.clipboardData?.files[0];
              if (!disabled && file?.type.startsWith('image/')) {
                e.preventDefault();
                pasteImage(file);
              }
            }}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && !e.isComposing && !draft && queue.length) {
                e.preventDefault();
                post('unqueue', { index: queue[queue.length - 1]!.id });
                return;
              }
              if (state && decideSendKeyAction(e, state.sendOn) === 'send') {
                e.preventDefault();
                send();
              }
            }}
          />
          {busy && !loop?.running && (
            <button
              disabled={disabled || !draft.trim() || files.length > 0}
              onClick={() => send('queue')}
              title="応答の完了後に送信します。添付には対応していません"
            >
              待機
            </button>
          )}
          <button id="send" disabled={disabled || !draft.trim()} onClick={() => send()}>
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
