import { useEffect, useRef, useState } from 'preact/hooks';
import {
  MODE_NAMES,
  STALL_MS,
  type FromNow,
  type NowCard,
  type NowView,
  type ToNow,
} from '../../shared/model';
import { lengthSince, useNow } from '../common/ago';
import { KINDS } from '../common/names';
import { PlanFrame } from '../common/PlanFrame';
import { EMPTY_DRAFT, type AnswerDraft } from '../common/requests';
import { Band, Place } from './Band';
import { Permission } from './Permission';
import { Question } from './Question';
import { ReplySteps } from './ReplySteps';

/** 1件への書きかけ。 */
interface Draft {
  text?: string;
  answer?: AnswerDraft;
}
type Drafts = Record<string, Draft>;
/** 画面が読み直されたとき、同じ1件と書きかけへ戻るために残す。 */
export interface Saved {
  key?: string;
  drafts?: Drafts;
}
export interface AppProps {
  saved: Saved;
  post(message: FromNow): void;
  save(state: Saved): void;
}
/** 残しておく書きかけの数。答えないまま消えた物の分が、増え続けないようにする。 */
const MAX_DRAFTS = 50;

export function App({ saved, post: postToHost, save }: AppProps) {
  const [view, setView] = useState<NowView | undefined>(undefined);
  const [failed, setFailed] = useState<string | undefined>(undefined);
  const [refused, setRefused] = useState<string | undefined>(undefined);
  const [isBusy, setIsBusy] = useState(false);
  const [drafts, setDrafts] = useState<Drafts>(saved.drafts ?? {});
  const key = view?.card?.row.key;

  useEffect(() => {
    const receive = ({ data }: MessageEvent<ToNow>): void => {
      if (data.type === 'failed') setFailed(data.text);
      else if (data.type === 'refused') {
        // 書きかけは、届いたと分かるまで消していない
        setRefused(data.text);
        setIsBusy(false);
      } else {
        const { arrived } = data.view;
        setFailed(undefined);
        setView(data.view);
        setIsBusy(false);
        if (arrived !== undefined) setDrafts((all) => without(all, arrived));
      }
    };
    window.addEventListener('message', receive);
    postToHost({ type: 'ready' });
    return () => window.removeEventListener('message', receive);
  }, []);
  useEffect(() => {
    if (view !== undefined) save({ ...(key === undefined ? {} : { key }), drafts });
  }, [view === undefined, key, drafts]);

  if (failed !== undefined) {
    return (
      <p class="loading refused" role="alert">
        会話の一覧を読めない: {failed}。5秒ごとに読み直す
      </p>
    );
  }
  if (view === undefined) return <p class="loading muted">読み込み中</p>;
  // 断られた理由は、別の1件に替わっても、次に何かを押すまで残す
  const post = (message: FromNow): void => {
    setRefused(undefined);
    postToHost(message);
  };
  if (view.card === undefined) return <Empty view={view} post={post} />;
  const { card } = view;
  const setDraft = (draft: Draft): void => {
    const kept = Object.entries(without(drafts, [card.row.key])).slice(1 - MAX_DRAFTS);
    setDrafts({ ...Object.fromEntries(kept), [card.row.key]: draft });
  };
  const send = (message: FromNow): void => {
    setIsBusy(true);
    post(message);
  };
  return (
    <Card
      key={card.row.key}
      card={card}
      view={view}
      draft={drafts[card.row.key] ?? {}}
      isBusy={isBusy}
      refused={refused}
      setDraft={setDraft}
      post={post}
      send={send}
    />
  );
}

function without(drafts: Drafts, keys: readonly string[]): Drafts {
  return Object.fromEntries(Object.entries(drafts).filter(([key]) => !keys.includes(key)));
}

function Empty({ view, post }: { view: NowView; post(message: FromNow): void }) {
  const { hasFolder, hasConversations } = view;
  return (
    <main class="empty">
      <h1>返事を待つ物は無い</h1>
      <p class="muted">質問・承認・停止があると、ここに出る。</p>
      {!hasFolder && (
        <button class="primary" onClick={() => post({ type: 'openFolder' })}>
          フォルダーを開く
        </button>
      )}
      {hasFolder && !hasConversations && (
        <button class="primary" onClick={() => post({ type: 'newChat' })}>
          新しい会話を始める
        </button>
      )}
      {hasConversations && (
        <button class="primary" onClick={() => post({ type: 'openTimeline' })}>
          全体を見る
        </button>
      )}
    </main>
  );
}

interface CardProps {
  card: NowCard;
  view: NowView;
  draft: Draft;
  isBusy: boolean;
  refused: string | undefined;
  setDraft(draft: Draft): void;
  post(message: FromNow): void;
  /** 結果が届くまで、返事のボタンを押せなくする。 */
  send(message: FromNow): void;
}

function Card(props: CardProps) {
  const { card, view, isBusy, refused, post } = props;
  const { row, reply, gone, newer } = card;
  const { key } = row;
  const isOpen = reply === undefined && gone === undefined;
  const now = useNow();
  const heading = useRef<HTMLHeadingElement>(null);
  // 押したボタンが消えても、キーボードと読み上げの位置を失わない
  useEffect(() => {
    if (document.activeElement === document.body) heading.current?.focus();
  }, [isOpen]);
  const isStopped = row.kind === 'stopped' || row.kind === 'stalled';
  return (
    <main class={card.html !== undefined && isOpen ? 'now tall' : 'now'}>
      <header>
        <div class="row">
          <span class={`tag ${isStopped ? 'bad' : ''}`}>
            {KINDS[row.kind]}
            {isOpen && ` · ${lengthSince(row.since, now)}`}
          </span>
          <span class="muted">{row.title}</span>
          <span class="push row">
            {isOpen && (
              <span class="muted small">
                {view.at} / {view.count}件目
              </span>
            )}
            <button onClick={() => post({ type: 'openChat', key })}>会話を開く</button>
            {isOpen && (
              <button
                disabled={isBusy || view.count < 2}
                title={view.count < 2 ? 'ほかに返事を待つ物が無い' : 'この1件を最後へ回す'}
                onClick={() => post({ type: 'later', key })}
              >
                後にする
              </button>
            )}
          </span>
        </div>
        <h1 ref={heading} tabIndex={-1}>
          {titleOf(card)}
        </h1>
        {card.asked !== undefined && <p class="asked">頼んだこと: {card.asked}</p>}
      </header>
      {refused !== undefined && (
        <p class="refused" role="alert">
          {refused}
        </p>
      )}
      {gone !== undefined && (
        <p class="gone" role="alert">
          {gone}
          {newer !== undefined && (
            <button class="primary" onClick={() => post({ type: 'show', key: newer.key })}>
              新しい版を見る
            </button>
          )}
        </p>
      )}
      {reply !== undefined && (
        <ReplySteps
          reply={reply}
          kind={row.kind}
          onRedeliver={(send) => post({ type: 'redeliver', key, send })}
        />
      )}
      {isOpen && <Body {...props} />}
      {!isOpen && <Next view={view} post={post} />}
    </main>
  );
}

function titleOf(card: NowCard): string {
  const { row, item } = card;
  switch (row.kind) {
    case 'permission':
      return `「${row.request ?? ''}${isCut(card) ? '…' : ''}」を許可するか`;
    case 'question':
      return '質問に答える';
    case 'plan':
      return item?.kind === 'plan' ? `計画の第${item.version}版で進めてよいか` : '計画の承認';
    case 'stopped':
      return '作業が止まった。続けるか';
    case 'stalled':
      return `${STALL_MS / 60_000}分以上、何も届いていない`;
  }
}

/** 見出しに出す名前は、途中で切れているか。切れた分は、本文に全部を出す。 */
function isCut({ row, item }: NowCard): boolean {
  return item?.kind === 'permission' && item.title.length > (row.request ?? '').length;
}

function Next({ view, post }: { view: NowView; post(message: FromNow): void }) {
  const { next } = view;
  if (next === undefined) return <p class="muted">ほかに返事を待つ物は無い</p>;
  return (
    <button class="primary next" onClick={() => post({ type: 'show', key: next.key })}>
      次の1件へ: {next.title}
    </button>
  );
}

function Body({ card, draft, isBusy, setDraft, post, send }: CardProps) {
  const { row, item, html, problem } = card;
  const { key } = row;
  if (problem !== undefined) {
    return (
      <p class="refused" role="alert">
        答える材料を読めない: {problem}。会話を開いて確かめる
      </p>
    );
  }
  if (item?.kind === 'permission' || item?.kind === 'question') {
    const onAnswer = (answer: Extract<FromNow, { type: 'answer' }>['answer']): void =>
      send({ type: 'answer', key, itemId: item.id, answer });
    return item.kind === 'permission' ? (
      <Permission
        {...{ card, item, isBusy, onAnswer }}
        title={isCut(card) ? item.title : undefined}
        onDiff={(index) => post({ type: 'openEdit', key, itemId: item.id, index })}
      />
    ) : (
      <Question
        {...{ card, item, isBusy, onAnswer }}
        draft={draft.answer ?? EMPTY_DRAFT}
        onDraft={(answer) => setDraft({ ...draft, answer })}
      />
    );
  }
  const text = draft.text ?? '';
  const write = (event: { currentTarget: HTMLTextAreaElement }): void =>
    setDraft({ ...draft, text: event.currentTarget.value });
  if (item?.kind === 'plan') {
    const answer = (approve: boolean): void =>
      send({
        ...{ type: 'answer', key, itemId: item.id },
        answer: { kind: 'plan', approve, comment: text.trim() },
      });
    return (
      <>
        <PlanFrame html={html ?? ''} />
        <footer>
          <textarea
            aria-label="指摘"
            placeholder="直してほしい所。承認に添える言葉にも使える"
            value={text}
            onInput={write}
          />
          <div class="row">
            <button class="primary" disabled={isBusy} onClick={() => answer(true)}>
              承認して進める
            </button>
            <button disabled={isBusy || text.trim() === ''} onClick={() => answer(false)}>
              差し戻す
            </button>
          </div>
          <Place card={card} />
          {card.nextMode !== undefined && (
            <p class="small muted">承認の後の権限: {MODE_NAMES[card.nextMode]}</p>
          )}
        </footer>
      </>
    );
  }
  return <Stop {...{ card, text, write, isBusy, post, send }} />;
}

interface StopProps extends Pick<CardProps, 'card' | 'isBusy' | 'post' | 'send'> {
  text: string;
  write(event: { currentTarget: HTMLTextAreaElement }): void;
}

/** 止まったか、応答の無い会話。 */
function Stop({ card, text, write, isBusy, post, send }: StopProps) {
  const { row } = card;
  const { key } = row;
  return (
    <>
      <section class="material">
        {card.error !== undefined && <pre class="refused">{card.error}</pre>}
        {card.lastText !== undefined && (
          <>
            <p class="small muted">最後の応答</p>
            <pre>{card.lastText}</pre>
          </>
        )}
        {row.kind === 'stopped' && (
          <textarea
            aria-label="続けるときに伝えること"
            aria-describedby="resume-hint"
            placeholder="続けるときに伝えること"
            value={text}
            onInput={write}
          />
        )}
      </section>
      <Band card={card}>
        {row.kind === 'stopped' ? (
          <>
            <button
              class="primary"
              disabled={isBusy}
              onClick={() => send({ type: 'resume', key, text })}
            >
              続ける
            </button>
            {row.canClose && (
              <button disabled={isBusy} onClick={() => post({ type: 'close', key })}>
                会話を閉じる
              </button>
            )}
            <span id="resume-hint" class="small muted">
              空のままなら「続けて」と送る
            </span>
          </>
        ) : (
          <>
            <button onClick={() => post({ type: 'interrupt', key })}>中断する</button>
            <span class="small muted">待つときは「後にする」を押す</span>
          </>
        )}
      </Band>
    </>
  );
}
