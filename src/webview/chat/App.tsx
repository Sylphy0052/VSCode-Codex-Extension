import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import {
  STATUS_NAMES,
  type Choice,
  type CliId,
  type FromChat,
  type Mode,
  type ToChat,
} from '../../shared/model';
import { insertAt } from '../../shared/typing';
import { Changes } from './Changes';
import { Compose } from './Compose';
import { Handoff } from './Handoff';
import { ItemView } from './Items';
import type { AnswerDraft } from '../common/requests';
import { Queue, type Editing } from './Queue';
import { ContextMeter, UsageMeter } from './Meters';
import { Confirmed, Settings } from './Settings';
import { reduce, type ChangesState, type ChatView } from './state';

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
  /** 全変更を出しているか。差分のタブから戻ると画面が作り直されるので、残す。 */
  isShowingChanges?: boolean;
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
  /** 読んでいる途中の、貼り付けた画像の数。読み終わる前に送ると、画像が次の発言に付く。 */
  const [reading, setReading] = useState(0);
  /** 全変更を出しているか。beforeは、最後に頼んだ時に出ていた物。 */
  const [showing, setShowing] = useState<{ before: ChangesState | undefined } | undefined>(
    saved.isShowingChanges === true ? { before: undefined } : undefined,
  );
  const isAtBottom = useRef(true);
  const box = useRef<HTMLTextAreaElement>(null);
  const nextCaret = useRef<number | undefined>(undefined);

  useEffect(() => {
    const receive = (event: MessageEvent<ToChat>): void => {
      const message = event.data;
      setView((current) => reduce(current, message));
      if (message.type === 'insert') {
        if (message.isPasted === true) setReading((count) => Math.max(0, count - 1));
        const { text } = message;
        if (text === undefined) return;
        const { selectionStart: from, selectionEnd: to } = box.current ?? {};
        setDraft((now) => {
          const next = insertAt(now, from ?? now.length, to ?? now.length, text);
          nextCaret.current = next.caret;
          return next.text;
        });
        box.current?.focus();
      }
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
    // 画像は、中身が届いた後に高さが決まる
    const onLoad = (): void => {
      if (isAtBottom.current) window.scrollTo(0, document.documentElement.scrollHeight);
    };
    document.addEventListener('load', onLoad, true);
    window.addEventListener('message', receive);
    window.addEventListener('scroll', onScroll);
    post({ type: 'ready' });
    if (saved.isShowingChanges === true) post({ type: 'changes' });
    return () => {
      document.removeEventListener('load', onLoad, true);
      window.removeEventListener('message', receive);
      window.removeEventListener('scroll', onScroll);
    };
  }, []);

  useLayoutEffect(() => {
    if (isAtBottom.current) window.scrollTo(0, document.documentElement.scrollHeight);
  }, [view]);

  const conversationId = view?.meta.conversationId;
  const isShowingChanges = showing !== undefined;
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
      ...(isShowingChanges ? { isShowingChanges } : {}),
    });
  }, [
    view === undefined,
    ...[conversationId, draft, cli, mode, choice, answers, editing, isShowingChanges],
  ]);

  // 自動の引き継ぎが、書いている途中のタブを替えないように知らせる
  const isDrafting = draft.trim() !== '';
  useEffect(() => post({ type: 'drafting', isDrafting }), [isDrafting]);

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

  const readChanges = (): void => {
    setShowing({ before: view?.changes });
    post({ type: 'changes' });
  };

  // 開いたときと、作業が終わるたびに読む。少し前に読んだ物があれば、本体がそれを返す
  const isWorking = view?.meta.status === 'running';
  useEffect(() => {
    if (canList && chosen !== undefined && !isWorking) post({ type: 'usage', cli: chosen });
  }, [canList, chosen, isWorking]);

  if (view === undefined || chosen === undefined) return <p class="loading muted">読み込み中</p>;
  const { meta, items, clis } = view;
  const waitingPlan = items.some((i) => i.kind === 'plan' && i.state === 'waiting');
  const waitingOther = items.some(
    (i) => (i.kind === 'permission' || i.kind === 'question') && i.state === 'waiting',
  );
  const isRunning = meta.status === 'running';
  const isBusy = isRunning || (waitingOther && !waitingPlan);
  const planBlocked = option?.planBlocked;
  const trustBlocked = option?.trustBlocked;
  const first = conversationId === undefined ? option?.start : meta;
  const wanted = mode ?? first?.mode ?? 'default';
  const isBlocked =
    (wanted === 'plan' && planBlocked !== undefined) ||
    (wanted === 'trust' && trustBlocked !== undefined);
  const sendMode: Mode = isBlocked ? 'default' : wanted;
  /** 前の会話の続きなど、1度も選んでいなければundefined。CLIが使っている物のままにする。 */
  const picked = (conversationId === undefined ? choice : undefined) ?? first?.choice;
  const sendChoice = picked ?? {};
  const canSend = draft.trim() !== '' && option?.blocked === undefined && reading === 0;

  const give = (message: FromChat): void => {
    if (!canSend) return;
    isAtBottom.current = true;
    setView({ ...view, refused: undefined });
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
                images={view.images}
                picture={view.pictures[item.id]}
                canBrowse={view.canBrowse}
                browsing={view.browsing}
                post={post}
                draft={answers[item.id]}
                onDraft={(id, next) => setAnswers((all) => ({ ...all, [id]: next }))}
              />
            ))}
          </ol>
        </main>
      )}
      {showing !== undefined && (
        <Changes
          state={view.changes}
          isReading={view.changes === showing.before}
          post={post}
          onRead={readChanges}
          onClose={() => setShowing(undefined)}
        />
      )}
      <footer class="composer">
        <p class="small status" role="status">
          {STATUS_NAMES[meta.status]}
        </p>
        <Handoff {...{ meta, post }} />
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
        <Compose
          {...{ box, nextCaret, draft, post }}
          isComment={waitingPlan}
          catalog={view.catalogs[chosen]}
          files={view.files}
          images={view.images}
          onDraft={setDraft}
          onSend={send}
          onReading={() => setReading((count) => count + 1)}
          onUnread={(problem) => {
            setReading((count) => Math.max(0, count - 1));
            setView((now) => (now === undefined ? now : { ...now, refused: problem }));
          }}
          onProblem={(refused) => setView({ ...view, refused })}
        />
        {reading > 0 && (
          <p class="small muted" role="status">
            画像を読み込み中
          </p>
        )}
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
          <button
            title="画像は中身を、ほかのファイルは場所を付ける"
            onClick={() => post({ type: 'pickFiles' })}
          >
            ファイルを付ける
          </button>
          {items.length > 0 && showing === undefined && (
            <button onClick={readChanges}>会話の全変更を見る</button>
          )}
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
          {...{ cli: chosen, mode: sendMode, choice: sendChoice, planBlocked, trustBlocked }}
          isAuto={option?.isAuto === true}
          catalog={view.catalogs[chosen]}
          isPlanWaiting={waitingPlan}
          isRunning={isRunning}
          onChoose={choose}
          onReload={() => post({ type: 'catalog', cli: chosen })}
        />
        {items.length > 0 && <Confirmed profile={meta.profile} />}
        {items.length > 0 && <ContextMeter context={meta.context} />}
        {canList && (
          <UsageMeter
            state={view.usages[chosen]}
            onReload={() => post({ type: 'usage', cli: chosen, isForced: true })}
          />
        )}
      </footer>
    </div>
  );
}
