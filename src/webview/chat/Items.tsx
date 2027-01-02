import { useMemo } from 'preact/hooks';
import { htmlPaths } from '../../shared/htmlPaths';
import { numberImages } from '../../shared/images';
import { CLI_NAMES, type AgentStatus, type FromChat, type Item } from '../../shared/model';
import { renderMarkdown } from '../common/markdown';
import { EMPTY_DRAFT, PermissionBody, QuestionBody, type AnswerDraft } from '../common/requests';
import { Images } from './Images';
import { Picture } from './Picture';
import type { ImageState, PictureState } from './state';

type Post = (message: FromChat) => void;
type Of<K extends Item['kind']> = Extract<Item, { kind: K }>;

export interface ItemProps {
  item: Item;
  images: Readonly<Record<string, ImageState>>;
  picture?: PictureState | undefined;
  /** 資料を、利用者の手元のブラウザーで開ける環境か。 */
  canBrowse: boolean;
  /** ブラウザーの起動を待っている資料。 */
  browsing: readonly string[];
  post: Post;
  draft?: AnswerDraft | undefined;
  onDraft(itemId: string, draft: AnswerDraft): void;
}

export function ItemView(props: ItemProps) {
  const { item, images, picture, canBrowse, browsing, post, draft, onDraft } = props;
  switch (item.kind) {
    case 'user':
      // 待ち行列に移した。そちらに出す
      if (item.delivery === 'queued') return null;
      return (
        <li class={item.from === undefined ? 'msg me' : 'msg peer'}>
          {item.from !== undefined && (
            <p class="small muted">
              別の会話「{item.from.title}」（{CLI_NAMES[item.from.cli]}）のAIから届いた文
            </p>
          )}
          {item.isOpening === true ? (
            <details>
              <summary>前の会話から引き継いだ内容</summary>
              <p class="said">{item.text}</p>
            </details>
          ) : (
            <p class="said">{numberImages(item.text)}</p>
          )}
          <Images {...{ text: item.text, images, post }} />
          {item.delivery !== undefined && item.delivery !== 'sent' && (
            <p class="small result" role={item.delivery === 'sending' ? undefined : 'alert'}>
              {SAID[item.delivery]}
              {item.reason !== undefined && `: ${item.reason}`}
            </p>
          )}
          {item.delivery === 'unknown' && <Redeliver itemId={item.id} post={post} />}
        </li>
      );
    case 'letter':
      return (
        <li class="msg peer">
          <p class="small muted">
            別の会話「{item.to.title}」（{CLI_NAMES[item.to.cli]}）へAIが送った文
          </p>
          <p class="said">{item.text}</p>
          <p class="small result" role={item.delivery === 'lost' ? 'alert' : undefined}>
            {LETTER_SAID[item.delivery]}
            {item.reason !== undefined && `: ${item.reason}`}
          </p>
        </li>
      );
    case 'text':
      return <TextItem {...{ item, canBrowse, browsing, post }} />;
    case 'tool':
      return <ToolItem item={item} />;
    case 'image':
      return <Picture item={item} state={picture} post={post} />;
    case 'agent':
      return <AgentItem item={item} />;
    case 'permission':
      return (
        <li class={`msg ask ${item.state}`}>
          <h3>操作の許可: {item.title}</h3>
          <PermissionBody
            item={item}
            onAnswer={(answer) => post({ type: 'answer', itemId: item.id, answer })}
            onDiff={(index) => post({ type: 'openEdit', itemId: item.id, index })}
          />
        </li>
      );
    case 'question':
      return (
        <li class={`msg ask ${item.state}`}>
          <QuestionBody
            item={item}
            draft={draft ?? EMPTY_DRAFT}
            onDraft={(next) => onDraft(item.id, next)}
            onAnswer={(answer) => post({ type: 'answer', itemId: item.id, answer })}
          />
        </li>
      );
    case 'plan':
      return <PlanItem item={item} post={post} />;
    case 'notice':
      return (
        <li class={`msg notice ${item.level}`} role={item.level === 'error' ? 'alert' : undefined}>
          <p>
            {item.level === 'error' && <b>エラー: </b>}
            {item.text}
          </p>
        </li>
      );
  }
}

/** ほかのウィンドウから送った発言の、届き具合。 */
const SAID = {
  sending: '送信中',
  unknown: '届いたか確かめられない',
  lost: '届かなかった',
} as const;

/** 別の会話へ送った文の、届き具合。 */
const LETTER_SAID = {
  accepted: '受け付けた。まだ届いていない',
  sending: '送っている',
  sent: '届いた',
  unknown: '届いたか確かめられない',
  lost: '届かなかった',
} as const;

function Redeliver({ itemId, post }: { itemId: string; post: Post }) {
  return (
    <div class="row">
      <button onClick={() => post({ type: 'redeliver', itemId, send: true })}>
        確かめて送り直す
      </button>
      <button onClick={() => post({ type: 'redeliver', itemId, send: false })}>
        届いたことにする
      </button>
    </div>
  );
}

type Browsing = Pick<ItemProps, 'canBrowse' | 'browsing' | 'post'>;

function TextItem({ item, ...browsing }: { item: Of<'text'> } & Browsing) {
  const { post } = browsing;
  // リンクは画面の中で移動させず、拡張機能の本体に開かせる。
  // VS Codeの画面の側もリンクのクリックを拾って開くので、そこまで伝えない
  const onClick = (event: MouseEvent): void => {
    const link = (event.target as Element).closest('a');
    if (link === null) return;
    event.preventDefault();
    event.stopPropagation();
    post({ type: 'openLink', href: link.getAttribute('href') ?? '' });
  };
  return (
    <li class={item.done ? 'msg' : 'msg live'}>
      <div
        class="markdown"
        onClick={onClick}
        dangerouslySetInnerHTML={{ __html: renderMarkdown(item.text) }}
      />
      {item.done && <HtmlFiles text={item.text} {...browsing} />}
    </li>
  );
}

/** 応答に出てきたHTMLの資料。どこの物かを見てから開けるよう、場所は省かずに出す。 */
function HtmlFiles({ text, canBrowse, browsing, post }: { text: string } & Browsing) {
  const paths = useMemo(() => htmlPaths(text), [text]);
  if (paths.length === 0) return null;
  return (
    <ul class="documents">
      {paths.map((path) => {
        const name = path.split(/[\\/]/).at(-1);
        return (
          <li key={path}>
            <p class="small place">{path}</p>
            <p class="row">
              <button
                aria-label={`資料を開く: ${name}`}
                onClick={() => post({ type: 'openLink', href: path })}
              >
                資料を開く
              </button>
              {canBrowse && (
                <button
                  aria-label={`ブラウザーで開く: ${name}`}
                  title="普段のブラウザーで開く。資料のスクリプトと通信が動く"
                  disabled={browsing.includes(path)}
                  onClick={() => post({ type: 'browse', href: path })}
                >
                  ブラウザーで開く
                </button>
              )}
              <button
                aria-label={`パスをコピー: ${name}`}
                onClick={() => post({ type: 'copyPlace', href: path })}
              >
                パスをコピー
              </button>
            </p>
          </li>
        );
      })}
    </ul>
  );
}

const TOOL_STATUS = { running: '実行中', done: '完了', failed: '失敗' } as const;

function ToolItem({ item }: { item: Of<'tool'> }) {
  const hasBody = item.detail !== undefined || item.output !== undefined;
  const head = (
    <>
      <span class={`dot ${item.status}`} aria-hidden="true" />
      <span class="mono tool-title">{item.title}</span>
      <span class={`small ${item.status === 'failed' ? 'refused' : 'muted'}`}>
        {TOOL_STATUS[item.status]}
      </span>
    </>
  );
  return (
    <li class={item.status === 'running' ? 'msg tool live' : 'msg tool'}>
      {hasBody ? (
        <details>
          <summary>{head}</summary>
          {item.detail !== undefined && <pre>{item.detail}</pre>}
          {item.output !== undefined && <pre class="muted">{item.output}</pre>}
        </details>
      ) : (
        <p class="tool-line">{head}</p>
      )}
    </li>
  );
}

const PLAN_RESULT = {
  approved: '承認した',
  revised: '差し戻した。この版は実行していない',
  superseded: '新しい版が届いた。この版は実行していない',
} as const;
const DELIVERY = {
  none: '',
  sending: '（送信中）',
  sent: '（送信済み）',
  unknown: '（届いたか確かめられない）',
} as const;

const AGENT_STATUS: Record<AgentStatus, string> = {
  running: '作業中',
  done: '終わった',
  failed: '失敗',
  stopped: '止めた',
  unknown: '不明（始めた後の様子を、CLIが知らせない）',
};
/** 道具の印と同じ形にする。 */
const AGENT_DOT: Record<AgentStatus, string> = {
  running: 'running',
  done: 'done',
  failed: 'failed',
  stopped: 'open',
  unknown: 'open',
};

function AgentItem({ item }: { item: Of<'agent'> }) {
  const { name, status, task, result } = item;
  const head = (
    <>
      <span class={`dot ${AGENT_DOT[status]}`} aria-hidden="true" />
      <span class="tool-title">下位のエージェント: {name}</span>
      <span class={`small ${status === 'failed' ? 'refused' : 'muted'}`}>
        {AGENT_STATUS[status]}
      </span>
    </>
  );
  return (
    <li class={status === 'running' ? 'msg tool live' : 'msg tool'}>
      {task === undefined && result === undefined ? (
        <p class="tool-line">{head}</p>
      ) : (
        <details>
          <summary>{head}</summary>
          {task !== undefined && <pre>{task}</pre>}
          {result !== undefined && <pre class="muted">{result}</pre>}
        </details>
      )}
    </li>
  );
}

function PlanItem({ item, post }: { item: Of<'plan'>; post: Post }) {
  return (
    <li class={`msg ask plan ${item.state}`}>
      <h3>
        計画 第{item.version}版: {item.title}
      </h3>
      <p>{item.summary}</p>
      {item.changed > 0 && <p class="small muted">前の版から変わった所: {item.changed}件</p>}
      <div class="row">
        <button
          class={item.state === 'waiting' ? 'primary' : ''}
          onClick={() => post({ type: 'openPlan', version: item.version })}
        >
          計画を開く
        </button>
        {item.state === 'waiting' && (
          <span class="small muted">
            承認は計画の画面で行う。直してほしい所は、下の欄に書いて送る
          </span>
        )}
      </div>
      {item.state !== 'waiting' && (
        <p class="result">
          {PLAN_RESULT[item.state]}
          {DELIVERY[item.delivery]}
        </p>
      )}
      {item.comment !== undefined && <p class="said">{item.comment}</p>}
      {item.delivery === 'unknown' && <Redeliver itemId={item.id} post={post} />}
    </li>
  );
}
