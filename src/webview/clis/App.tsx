import { useEffect, useRef, useState } from 'preact/hooks';
import {
  CLI_NAMES,
  type AffectedChat,
  type CliId,
  type CliInfo,
  type CliView,
  type FromClis,
  type LoginState,
  type ToClis,
} from '../../shared/model';
import type { Period, UsageView } from '../../shared/spent';
import { Periods, Usage } from './Usage';

type Confirm = Extract<ToClis, { type: 'confirm' }>;
type Post = (message: FromClis) => void;

const LOGINS: Record<LoginState, string> = {
  in: 'ログイン済み',
  out: 'ログインしていない',
  unknown: 'ログインを確かめられない',
};
const STATES: Record<AffectedChat['state'], string> = {
  running: '作業中',
  waiting: '返事待ち',
  background: '裏の作業中',
  unsure: '裏の作業が残っているかを確かめられない',
};

export function App({ post }: { post: Post }) {
  const [clis, setClis] = useState<CliView[] | undefined>(undefined);
  const [usage, setUsage] = useState<UsageView | undefined>(undefined);
  const [period, setPeriod] = useState<Period>('week');
  const [confirm, setConfirm] = useState<Confirm | undefined>(undefined);
  /** 会話を止めて、ログアウトのコマンドが終わるのを待っているCLI。 */
  const [leaving, setLeaving] = useState<CliId | undefined>(undefined);
  const [failure, setFailure] = useState<string | undefined>(undefined);
  useEffect(() => {
    const receive = ({ data }: MessageEvent<ToClis>): void => {
      if (data.type === 'usage') {
        // ログアウトの途中の表示には関わらない
        setUsage(data.usage);
        return;
      }
      if (data.type === 'clis') setClis(data.clis);
      setConfirm((now) =>
        data.type === 'clis' ? now : data.type === 'confirm' ? data : undefined,
      );
      setLeaving(undefined);
      setFailure(data.type === 'failed' ? data.text : undefined);
    };
    window.addEventListener('message', receive);
    post({ type: 'ready' });
    return () => window.removeEventListener('message', receive);
  }, []);
  if (clis === undefined) return <p class="loading muted">読み込み中</p>;
  const isReading = clis.some((each) => each.isReading);
  return (
    <main class="clis">
      <header>
        <h1>CLIの管理</h1>
        <button disabled={isReading} onClick={() => post({ type: 'refresh' })}>
          {isReading ? '確かめている' : '確かめ直す'}
        </button>
      </header>
      {failure !== undefined && (
        <p class="refused" role="alert">
          ログアウトしていない。{failure}
        </p>
      )}
      <Periods usage={usage} period={period} onChange={setPeriod} />
      {clis.map((view) => (
        <Cli
          key={view.cli}
          view={view}
          post={post}
          usage={
            usage !== undefined &&
            'tables' in usage && <Usage table={usage.tables[period][view.cli]} />
          }
        >
          {leaving === view.cli && <p role="status">会話を止めている。止まったらログアウトする</p>}
          {confirm?.cli === view.cli && (
            <Logout
              key={confirm.chats.map(({ id }) => id).join()}
              confirm={confirm}
              onCancel={() => setConfirm(undefined)}
              onLogout={(seen) => {
                setConfirm(undefined);
                if (seen.length > 0) setLeaving(view.cli);
                post({ type: 'logout', cli: view.cli, seen, unreadable: confirm.unreadable });
              }}
            />
          )}
        </Cli>
      ))}
    </main>
  );
}

interface CliProps {
  view: CliView;
  post: Post;
  /** 使った量の表。まだ読んでいないか、読めなければ無い。 */
  usage: preact.ComponentChildren;
  children: preact.ComponentChildren;
}
function Cli({ view: { cli, info, isReading }, post, usage, children }: CliProps) {
  const name = CLI_NAMES[cli];
  return (
    <section class="cli" aria-label={name} aria-busy={isReading}>
      <h2>{name}</h2>
      {info === undefined ? (
        <p class="muted">確かめている</p>
      ) : (
        <Info info={info} isReading={isReading} post={post} />
      )}
      {children}
      {usage}
      {info !== undefined && <Limits info={info} />}
    </section>
  );
}

function Info({ info, isReading, post }: { info: CliInfo; isReading: boolean; post: Post }) {
  const { cli, path, version, login, loginBy, problems } = info;
  return (
    <>
      <p class="states">
        <span class={`tag ${path === undefined ? 'bad' : 'ok'}`}>
          {path === undefined ? '使えない' : '使える'}
        </span>
        {login !== undefined && (
          <span class={`tag ${login === 'in' ? 'ok' : 'warn'}`}>
            {LOGINS[login]}
            {loginBy !== undefined && `（${loginBy}）`}
          </span>
        )}
        {isReading && <span class="muted">確かめ直している</span>}
      </p>
      {problems.map((problem) => (
        <p key={problem} class="refused" role="alert">
          {problem}
        </p>
      ))}
      <dl>
        <dt>版</dt>
        <dd>{version ?? '分からない'}</dd>
        <dt>起動パス</dt>
        <dd>{path === undefined ? '見つからない' : <code>{path}</code>}</dd>
      </dl>
      <div class="actions">
        {path !== undefined && login !== 'in' && (
          <button class="primary" onClick={() => post({ type: 'login', cli })}>
            ログイン
          </button>
        )}
        {path !== undefined && login !== 'out' && (
          <button onClick={() => post({ type: 'askLogout', cli })}>ログアウト</button>
        )}
        <button onClick={() => post({ type: 'openSetting', cli })}>起動パスを変える</button>
      </div>
    </>
  );
}

function Limits({ info: { limits } }: { info: CliInfo }) {
  if (limits.length === 0) {
    return <p class="small muted">この拡張機能で分かっている、できない操作は無い</p>;
  }
  return (
    <details open>
      <summary>できない操作と、代わりの方法（{limits.length}件）</summary>
      <ul>
        {limits.map(({ what, instead }) => (
          <li key={what}>
            {what}
            <span class="small muted">代わりに: {instead}</span>
          </li>
        ))}
      </ul>
    </details>
  );
}

interface LogoutProps {
  confirm: Confirm;
  onCancel(): void;
  onLogout(seen: string[]): void;
}
/** 「やめる」を初めの選択にする。 */
function Logout({ confirm, onCancel, onLogout }: LogoutProps) {
  const { cli, chats, isChanged, unreadable } = confirm;
  const cancel = useRef<HTMLButtonElement>(null);
  useEffect(() => cancel.current?.focus(), []);
  const title = `${CLI_NAMES[cli]}からログアウトする前の確認`;
  return (
    <div
      class="confirm"
      role="alertdialog"
      aria-label={title}
      onKeyDown={(event) => {
        if (event.key === 'Escape') onCancel();
      }}
    >
      {isChanged && <p class="refused">確かめている間に、止まる会話か、読めない会話が増えた</p>}
      {unreadable > 0 && (
        <p class="refused">記録を読めない会話が{unreadable}件ある。止まるかは、確かめられない</p>
      )}
      {chats.length === 0 ? (
        <p>{unreadable > 0 && 'ほかには、'}動いている会話と、返事待ちの会話は無い</p>
      ) : (
        <>
          <p>ログアウトすると、これらは止まります</p>
          <ul>
            {chats.map(({ id, title: chat, folder, state }) => (
              <li key={id}>
                <b>{chat}</b>
                <span class="small muted">
                  {STATES[state]}｜{folder}
                </span>
              </li>
            ))}
          </ul>
        </>
      )}
      <div class="actions">
        <button ref={cancel} onClick={onCancel}>
          やめる
        </button>
        <button class="danger" onClick={() => onLogout(chats.map(({ id }) => id))}>
          ログアウトする
        </button>
      </div>
    </div>
  );
}
