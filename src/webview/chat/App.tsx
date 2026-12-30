import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import {
  STATUS_NAMES,
  type CliId,
  type FromChat,
  type Mode,
  type Profile,
  type ToChat,
} from '../../shared/model';
import { ItemView } from './Items';
import type { AnswerDraft } from '../common/requests';
import { Queue, type Editing } from './Queue';
import { reduce, type ChatView } from './state';

export interface Saved {
  conversationId?: string;
  draft?: string;
  cli?: CliId;
  mode?: Mode;
  /** 質問への書きかけの答え。 */
  answers?: Record<string, AnswerDraft>;
  /** 直している途中の、待ち行列の指示。 */
  editing?: Editing;
}
export interface AppProps {
  saved: Saved;
  post(message: FromChat): void;
  save(state: Saved): void;
}

const EDITED_AWAY = '直していた指示は、先に送ったか消している。書いていた文は、下の入力欄に移した';

/** 書いた人の手元へ文を戻す。次の文を書き始めていても、どちらも消さない。 */
const joined = (back: string, now: string): string => (now === '' ? back : `${back}\n${now}`);

/** 下の端からこれより近ければ、新しい内容に合わせて送る。 */
const NEAR_BOTTOM = 80;

export function App({ saved, post, save }: AppProps) {
  const [view, setView] = useState<ChatView | undefined>(undefined);
  const [draft, setDraft] = useState(saved.draft ?? '');
  const [cli, setCli] = useState<CliId | undefined>(saved.cli);
  const [mode, setMode] = useState<Mode>(saved.mode ?? 'default');
  const [answers, setAnswers] = useState(saved.answers ?? {});
  const [editing, setEditing] = useState(saved.editing);
  const isAtBottom = useRef(true);

  useEffect(() => {
    const receive = (event: MessageEvent<ToChat>): void => {
      const message = event.data;
      setView((current) => reduce(current, message));
      // 送れなかった文を、書いた人の手元へ戻す
      if (message.type === 'refused' && message.draft !== undefined) {
        const { draft: back } = message;
        setDraft((now) => joined(back, now));
      }
    };
    const onScroll = (): void => {
      const { scrollHeight, scrollTop, clientHeight } = document.documentElement;
      isAtBottom.current = scrollHeight - scrollTop - clientHeight < NEAR_BOTTOM;
    };
    window.addEventListener('message', receive);
    window.addEventListener('scroll', onScroll);
    post({ type: 'ready' });
    return () => {
      window.removeEventListener('message', receive);
      window.removeEventListener('scroll', onScroll);
    };
  }, []);

  useLayoutEffect(() => {
    if (isAtBottom.current) window.scrollTo(0, document.documentElement.scrollHeight);
  }, [view]);

  const conversationId = view?.meta.conversationId;
  useEffect(() => {
    if (view === undefined) return;
    save({
      draft,
      mode,
      answers,
      ...(conversationId === undefined ? {} : { conversationId }),
      ...(cli === undefined ? {} : { cli }),
      ...(editing === undefined ? {} : { editing }),
    });
  }, [view === undefined, conversationId, draft, cli, mode, answers, editing]);

  // 直している間に、ほかのウィンドウが送ったか消した
  const queued = view?.meta.queue?.entries;
  useEffect(() => {
    if (view === undefined || editing === undefined) return;
    if (queued?.some(({ id }) => id === editing.id) === true) return;
    setEditing(undefined);
    if (editing.text === editing.from) return;
    setDraft((now) => joined(editing.text, now));
    setView({ ...view, refused: EDITED_AWAY });
  }, [queued, editing]);

  // 承認で計画モードが終わるなど、本体の側で変わったモードに合わせる
  const hostMode = conversationId === undefined ? undefined : view?.meta.mode;
  useEffect(() => {
    if (hostMode !== undefined) setMode(hostMode);
  }, [hostMode]);

  if (view === undefined) return <p class="loading muted">読み込み中</p>;
  const { meta, items, clis } = view;
  const usable = clis.find((c) => c.blocked === undefined)?.id;
  const chosen = conversationId === undefined ? (cli ?? usable ?? meta.cli) : meta.cli;
  const option = clis.find((c) => c.id === chosen);
  const waitingPlan = items.some((i) => i.kind === 'plan' && i.state === 'waiting');
  const waitingOther = items.some(
    (i) => (i.kind === 'permission' || i.kind === 'question') && i.state === 'waiting',
  );
  const isRunning = meta.status === 'running';
  const isBusy = isRunning || (waitingOther && !waitingPlan);
  const planBlocked = option?.planBlocked;
  const sendMode: Mode = planBlocked === undefined ? mode : 'default';
  const canSend = draft.trim() !== '' && option?.blocked === undefined;

  const give = (message: FromChat): void => {
    if (!canSend) return;
    isAtBottom.current = true;
    setView({ meta, items, clis });
    setDraft('');
    post(message);
  };
  const send = (): void => give({ type: 'send', text: draft, cli: chosen, mode: sendMode });
  const onKeyDown = (event: KeyboardEvent): void => {
    // 変換の確定に使うEnterでは送らない
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229)
      return;
    event.preventDefault();
    send();
  };

  return (
    <div class="chat">
      {items.length === 0 ? (
        <main class="empty">
          <h1>{meta.title}</h1>
          <p class="muted">頼みたいことを下に書いて送る。</p>
        </main>
      ) : (
        <main>
          <ol class="talk" aria-live="polite">
            {items.map((item) => (
              <ItemView
                key={item.id}
                item={item}
                post={post}
                draft={answers[item.id]}
                onDraft={(id, next) => setAnswers((all) => ({ ...all, [id]: next }))}
              />
            ))}
          </ol>
        </main>
      )}
      <footer class="composer">
        <p class="small status" role="status">
          {STATUS_NAMES[meta.status]}
        </p>
        {meta.isRemote && (
          <p class="row small muted">
            <span>
              別のウィンドウが動かしている。ここから送った物は、認証情報に見える部分を伏せて、そのウィンドウに頼む。
            </span>
            <button onClick={() => post({ type: 'reveal' })}>そのウィンドウを開く</button>
          </p>
        )}
        {view.refused !== undefined && (
          <p class="refused" role="alert">
            {view.refused}
          </p>
        )}
        {meta.queue !== undefined && (
          <Queue queue={meta.queue} canTell={isRunning} {...{ editing, setEditing, post }} />
        )}
        <textarea
          aria-label={waitingPlan ? '計画への指摘' : '頼みたいこと'}
          placeholder={waitingPlan ? '計画の直してほしい所を書く' : '頼みたいことを書く'}
          value={draft}
          onInput={(e) => setDraft(e.currentTarget.value)}
          onKeyDown={onKeyDown}
        />
        <div class="row">
          <select
            aria-label="使うCLI"
            value={chosen}
            disabled={conversationId !== undefined}
            onChange={(e) => setCli(e.currentTarget.value as CliId)}
          >
            {clis.map((c) => (
              <option key={c.id} value={c.id} disabled={c.blocked !== undefined}>
                {c.name}
                {c.blocked === undefined ? '' : `（${c.blocked}）`}
              </option>
            ))}
          </select>
          <button
            aria-pressed={sendMode === 'plan'}
            disabled={planBlocked !== undefined || waitingPlan}
            title="変更の前に計画を出させ、承認してから進める"
            onClick={() => setMode(mode === 'plan' ? 'default' : 'plan')}
          >
            先に計画を出す
          </button>
          <span class="small muted dest">
            送り先: <b>{meta.folder}</b>
            {meta.branch !== undefined && <> › {meta.branch}</>} › {option?.name}
          </span>
          <span class="row push">
            {isBusy && (
              <>
                <button onClick={() => post({ type: 'interrupt' })}>中断する</button>
                <button
                  disabled={!canSend || !isRunning}
                  title={
                    isRunning
                      ? '作業を止めずに、応答の途中へ伝える'
                      : '先に、許可か質問に答えると伝えられる'
                  }
                  onClick={() => give({ type: 'tell', text: draft, mode: sendMode })}
                >
                  今すぐ伝える
                </button>
              </>
            )}
            <button class="primary" disabled={!canSend} onClick={send}>
              {waitingPlan ? '指摘を送る' : isBusy ? '待ち行列に入れる' : '送る'}
            </button>
          </span>
        </div>
        {items.length > 0 && <Confirmed profile={meta.profile} />}
        {planBlocked !== undefined && (
          <p class="small muted">計画モードは使えない: {planBlocked}</p>
        )}
      </footer>
    </div>
  );
}

/** CLIが返した設定。頼んだだけの値は出さない。 */
function Confirmed({ profile }: { profile: Profile | undefined }) {
  const values = [
    profile?.model && `モデル ${profile.model}`,
    profile?.permission && `権限 ${profile.permission}`,
  ].filter(Boolean);
  return (
    <p class="small muted">
      {values.length > 0
        ? `CLIが返した設定: ${values.join(' · ')}`
        : 'モデルと権限は、次に送ったときにCLIへ確かめて出す'}
    </p>
  );
}
