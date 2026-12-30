import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import {
  STATUS_NAMES,
  type Choice,
  type CliId,
  type FromChat,
  type Mode,
  type ToChat,
} from '../../shared/model';
import { ItemView } from './Items';
import type { AnswerDraft } from '../common/requests';
import { Queue, type Editing } from './Queue';
import { Confirmed, Settings } from './Settings';
import { reduce, type ChatView } from './state';

export interface Saved {
  conversationId?: string;
  draft?: string;
  cli?: CliId;
  mode?: Mode;
  /** 会話を始める前に選んだモデルと深さ。始めた後は、会話の記録にある。 */
  choice?: Choice;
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
  const [mode, setMode] = useState(saved.mode);
  const [choice, setChoice] = useState(saved.choice);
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
      answers,
      ...(mode === undefined ? {} : { mode }),
      ...(choice === undefined ? {} : { choice }),
      ...(conversationId === undefined ? {} : { conversationId }),
      ...(cli === undefined ? {} : { cli }),
      ...(editing === undefined ? {} : { editing }),
    });
  }, [view === undefined, conversationId, draft, cli, mode, choice, answers, editing]);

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

  const usable = view?.clis.find((c) => c.blocked === undefined)?.id;
  const chosen = conversationId === undefined ? (cli ?? usable ?? view?.meta.cli) : view?.meta.cli;
  const option = view?.clis.find((c) => c.id === chosen);
  const canList = option !== undefined && option.blocked === undefined;
  useEffect(() => {
    if (canList && chosen !== undefined) post({ type: 'catalog', cli: chosen });
  }, [canList, chosen]);

  if (view === undefined || chosen === undefined) return <p class="loading muted">読み込み中</p>;
  const { meta, items, clis } = view;
  const waitingPlan = items.some((i) => i.kind === 'plan' && i.state === 'waiting');
  const waitingOther = items.some(
    (i) => (i.kind === 'permission' || i.kind === 'question') && i.state === 'waiting',
  );
  const isRunning = meta.status === 'running';
  const isBusy = isRunning || (waitingOther && !waitingPlan);
  const planBlocked = option?.planBlocked;
  const first = conversationId === undefined ? option?.start : meta;
  const wanted = mode ?? first?.mode ?? 'default';
  const sendMode: Mode = wanted === 'plan' && planBlocked !== undefined ? 'default' : wanted;
  /** 前の会話の続きなど、1度も選んでいなければundefined。CLIが使っている物のままにする。 */
  const picked = (conversationId === undefined ? choice : undefined) ?? first?.choice;
  const sendChoice = picked ?? {};
  const canSend = draft.trim() !== '' && option?.blocked === undefined;

  const give = (message: FromChat): void => {
    if (!canSend) return;
    isAtBottom.current = true;
    setView({ meta, items, clis, catalogs: view.catalogs });
    setDraft('');
    post(message);
  };
  const send = (): void =>
    give({ type: 'send', text: draft, cli: chosen, mode: sendMode, choice: sendChoice });
  const choose = (nextMode: Mode, nextChoice = picked): void => {
    const chosenNow = nextChoice === undefined ? {} : { choice: nextChoice };
    setMode(nextMode);
    if (conversationId === undefined) setChoice(nextChoice);
    setView({
      ...view,
      // 別のウィンドウへ頼むと、届くまで間がある。続けて選んだときに、先に選んだ物を消さない
      meta: { ...meta, ...chosenNow },
      // CLIを替えて戻ったときも、今選んだ物から始める
      clis: clis.map((c) =>
        c.id === chosen ? { ...c, start: { ...c.start, mode: nextMode, ...chosenNow } } : c,
      ),
    });
    post({ type: 'choose', cli: chosen, mode: nextMode, ...chosenNow });
  };
  const changeCli = (next: CliId): void => {
    setCli(next);
    // 権限とモデルは、CLIごとに前に選んだ物にする
    setMode(undefined);
    setChoice(undefined);
  };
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
            onChange={(e) => changeCli(e.currentTarget.value as CliId)}
          >
            {clis.map((c) => (
              <option key={c.id} value={c.id} disabled={c.blocked !== undefined}>
                {c.name}
                {c.blocked === undefined ? '' : `（${c.blocked}）`}
              </option>
            ))}
          </select>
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
        <Settings
          {...{ cli: chosen, mode: sendMode, choice: sendChoice, planBlocked }}
          catalog={view.catalogs[chosen]}
          isPlanWaiting={waitingPlan}
          isRunning={isRunning}
          onChoose={choose}
          onReload={() => post({ type: 'catalog', cli: chosen })}
        />
        {items.length > 0 && <Confirmed profile={meta.profile} />}
      </footer>
    </div>
  );
}
