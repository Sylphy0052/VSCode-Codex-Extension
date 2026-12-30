import type { ComponentChildren } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import {
  CLI_NAMES,
  type AttentionRow,
  type Board,
  type FolderRow,
  type FromSidebar,
  type ToSidebar,
  type WorkRow,
  type WorkState,
} from '../../shared/model';
import { lengthSince, useNow } from '../common/ago';
import { KINDS } from '../common/names';
import { Thread } from './Thread';

export interface Saved {
  /** 返事待ちだけを出すか。 */
  onlyWaiting?: boolean;
}
export interface AppProps {
  saved: Saved;
  post(message: FromSidebar): void;
  save(state: Saved): void;
}

const STATES: Record<WorkState, string> = {
  idle: '終わった',
  running: '作業中',
  long: '長い処理',
  waiting: '返事待ち',
  failed: '止まった',
  stalled: '応答なし',
};

export function App({ saved, post, save }: AppProps) {
  const [state, setState] = useState<ToSidebar | undefined>(undefined);
  const [onlyWaiting, setOnlyWaiting] = useState(saved.onlyWaiting === true);
  const now = useNow();
  useEffect(() => {
    const receive = (event: MessageEvent<ToSidebar>): void => setState(event.data);
    window.addEventListener('message', receive);
    post({ type: 'ready' });
    return () => window.removeEventListener('message', receive);
  }, []);

  if (state === undefined) return <p class="note muted">読み込み中</p>;
  if (state.type === 'failed') {
    return (
      <p class="note refused" role="alert">
        会話の一覧を読めない: {state.text}。5秒ごとに読み直す
      </p>
    );
  }
  const { board } = state;
  const toggle = (): void => {
    setOnlyWaiting(!onlyWaiting);
    save({ onlyWaiting: !onlyWaiting });
  };
  return (
    <>
      <Section title="要対応" count={board.attention.length}>
        <button class="toggle" type="button" aria-pressed={onlyWaiting} onClick={toggle}>
          要対応だけ
        </button>
        {board.attention.length === 0 && <p class="note muted">返事を待つ物は無い</p>}
        <ul>
          {board.attention.map((row) => (
            <Attention key={row.key} row={row} now={now} post={post} />
          ))}
        </ul>
      </Section>
      {!onlyWaiting && <Rest board={board} now={now} post={post} />}
      {board.unreadable > 0 && (
        <p class="note refused">
          記録が壊れていて読めない会話が{board.unreadable}件ある。ほかの会話は使える
        </p>
      )}
      <Clis board={board} post={post} />
    </>
  );
}

interface PartProps {
  now: number;
  post(message: FromSidebar): void;
}

function Rest({ board, now, post }: PartProps & { board: Board }) {
  const { here, work, older, others } = board;
  return (
    <>
      <Section title="このウィンドウ" detail={here.join('、')}>
        {work.length === 0 && older === 0 && <Empty hasFolder={here.length > 0} post={post} />}
        <ul>
          {work.map((row) => (
            <Work key={row.conversationId} row={row} now={now} post={post} />
          ))}
        </ul>
        {here.length > 0 && (
          <button class="item plain" type="button" onClick={() => post({ type: 'pick' })}>
            {older > 0 ? `前の会話 ${older}件とCLIの履歴` : 'CLIの履歴から開く'}
          </button>
        )}
      </Section>
      {others.length > 0 && (
        <Section title="ほかのリポジトリ">
          <ul>
            {others.map((row) => (
              <Folder key={row.path} row={row} post={post} />
            ))}
          </ul>
        </Section>
      )}
    </>
  );
}

function Empty({ hasFolder, post }: { hasFolder: boolean; post(message: FromSidebar): void }) {
  return (
    <div class="note">
      <p>{hasFolder ? '会話はまだ無い' : 'フォルダーを開くと、会話を始められる'}</p>
      <button
        class="primary"
        type="button"
        onClick={() => post({ type: hasFolder ? 'newChat' : 'openFolder' })}
      >
        {hasFolder ? '新しい会話を始める' : 'フォルダーを開く'}
      </button>
    </div>
  );
}

function Attention({ row, now, post }: PartProps & { row: AttentionRow }) {
  const { key, conversationId, kind, title, request, canClose } = row;
  const waited = lengthSince(row.since, now);
  const isStopped = kind === 'stopped' || kind === 'stalled';
  return (
    <li class={canClose ? 'closable' : undefined}>
      <button
        class="item"
        type="button"
        title={[title, request].filter(Boolean).join('\n')}
        onClick={() => post({ type: 'answer', key })}
      >
        <Thread state={kind} />
        <b>{title}</b>
        <small class="time">{waited}</small>
        <small class="sub">
          <span class={isStopped ? 'bad' : 'wait'}>{KINDS[kind]}</span>
          {request !== undefined && <span class="request">: {request}</span>}
        </small>
        <small class="sub">
          {row.folder} · {CLI_NAMES[row.cli]}
        </small>
      </button>
      {canClose && (
        <button
          class="close"
          type="button"
          title="会話を閉じて、要対応から外す"
          aria-label={`「${title}」を閉じて、要対応から外す`}
          onClick={() => post({ type: 'close', conversationId })}
        >
          閉じる
        </button>
      )}
    </li>
  );
}

function Work({ row, now, post }: PartProps & { row: WorkRow }) {
  const { conversationId, title, state, tool, queued } = row;
  const isMoving = state === 'running' || state === 'long';
  return (
    <li>
      <button
        class="item"
        type="button"
        title={[title, tool].filter(Boolean).join('\n')}
        onClick={() => post({ type: 'open', conversationId })}
      >
        <Thread state={state} />
        <b>{title}</b>
        <small class="time">{isMoving ? '' : lengthSince(row.lastActiveAt, now)}</small>
        <small class="sub">
          {STATES[state]} · {CLI_NAMES[row.cli]}
          {queued !== undefined && ` · 待ち行列 ${queued}件`}
          {tool !== undefined && ` · ${tool}`}
        </small>
      </button>
    </li>
  );
}

function Folder({ row, post }: { row: FolderRow; post(message: FromSidebar): void }) {
  const { path, name, waiting, stopped, running } = row;
  const counts = [
    { text: `返事待ち ${waiting}`, count: waiting, tone: 'wait' },
    { text: `止まった ${stopped}`, count: stopped, tone: 'bad' },
    { text: `作業中 ${running}`, count: running, tone: '' },
  ].filter(({ count }) => count > 0);
  return (
    <li>
      <button
        class="item plain"
        type="button"
        title={`${path}\n押すと、そのウィンドウを前に出す`}
        onClick={() => post({ type: 'focusFolder', path })}
      >
        <b>{name}</b>
        <small class="counts">
          {counts.length === 0 && '動いている会話は無い'}
          {counts.map(({ text, tone }) => (
            <span key={text} class={tone}>
              {text}
            </span>
          ))}
        </small>
      </button>
    </li>
  );
}

function Clis({ board: { blocked }, post }: { board: Board; post(message: FromSidebar): void }) {
  return (
    <Section title="CLI">
      {blocked.length === 0 && <p class="note muted">3つとも見つかっている</p>}
      {blocked.map(({ name, reason }) => (
        <p key={name} class="note">
          <b class="bad">{name}を使えない</b>
          <br />
          <small>{reason}</small>
        </p>
      ))}
      <button onClick={() => post({ type: 'openClis' })}>CLIの管理</button>
    </Section>
  );
}

interface SectionProps {
  title: string;
  count?: number;
  detail?: string;
  children: ComponentChildren;
}
function Section({ title, count, detail, children }: SectionProps) {
  return (
    <section aria-label={title}>
      <h2>
        {title}
        {count !== undefined && <span class="count">{count}</span>}
        {detail !== undefined && <span class="muted detail">{detail}</span>}
      </h2>
      {children}
    </section>
  );
}
