import { useMemo } from 'preact/hooks';
import { htmlPaths } from '../../shared/htmlPaths';
import type { Answer, FromChat, Item } from '../../shared/model';
import { renderMarkdown } from './markdown';

type Post = (message: FromChat) => void;
type Of<K extends Item['kind']> = Extract<Item, { kind: K }>;

/** 質問への書きかけの答え。タブを隠すと画面ごと消えるので、Appが残す。 */
export interface AnswerDraft {
  picked: Record<string, string[]>;
  written: Record<string, string>;
}
const EMPTY_DRAFT: AnswerDraft = { picked: {}, written: {} };

export interface ItemProps {
  item: Item;
  post: Post;
  draft?: AnswerDraft | undefined;
  onDraft(itemId: string, draft: AnswerDraft): void;
}

export function ItemView({ item, post, draft, onDraft }: ItemProps) {
  switch (item.kind) {
    case 'user':
      return (
        <li class="msg me">
          <p class="said">{item.text}</p>
          {item.delivery !== undefined && item.delivery !== 'sent' && (
            <p class="small result" role={item.delivery === 'sending' ? undefined : 'alert'}>
              {SAID[item.delivery]}
              {item.reason !== undefined && `: ${item.reason}`}
            </p>
          )}
          {item.delivery === 'unknown' && <Redeliver itemId={item.id} post={post} />}
        </li>
      );
    case 'text':
      return <TextItem item={item} post={post} />;
    case 'tool':
      return <ToolItem item={item} />;
    case 'permission':
      return <PermissionItem item={item} post={post} />;
    case 'question':
      return (
        <QuestionItem
          item={item}
          post={post}
          draft={draft ?? EMPTY_DRAFT}
          onDraft={(next) => onDraft(item.id, next)}
        />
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

function TextItem({ item, post }: { item: Of<'text'>; post: Post }) {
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
      {item.done && <HtmlFiles text={item.text} post={post} />}
    </li>
  );
}

/** 応答に出てきたHTMLの資料を開くボタン。 */
function HtmlFiles({ text, post }: { text: string; post: Post }) {
  const paths = useMemo(() => htmlPaths(text), [text]);
  if (paths.length === 0) return null;
  return (
    <p class="row">
      {paths.map((path) => (
        <button key={path} title={path} onClick={() => post({ type: 'openLink', href: path })}>
          資料を開く: {path.split('/').at(-1)}
        </button>
      ))}
    </p>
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

const PERMISSION_RESULT = {
  allowed: '許可した',
  denied: '許可しなかった。この操作は実行していない',
  expired: '返事の前に作業が終わった。この操作は実行していない',
} as const;

/** 理由の種類の言い方。ここに無い種類は、届いた名前のまま出す。 */
const REASON_TYPES = new Map([
  ['safetyCheck', '安全確認'],
  ['workingDir', '作業場所の外'],
  ['rule', '許可のルール'],
  ['hook', 'フック'],
  ['mode', '権限のモード'],
  ['classifier', '自動の判定'],
  ['subcommandResults', '組み合わせたコマンド'],
  ['other', ''],
]);

function Reason({ item }: { item: Of<'permission'> }) {
  const type = item.reasonType ?? '';
  const parts = [REASON_TYPES.get(type) ?? type, item.reason ?? ''].filter((part) => part !== '');
  return parts.length === 0 ? null : <p class="reason">確認の理由: {parts.join('。')}</p>;
}

function PermissionItem({ item, post }: { item: Of<'permission'>; post: Post }) {
  const answer = (allow: boolean): void =>
    post({ type: 'answer', itemId: item.id, answer: { kind: 'permission', allow } });
  return (
    <li class={`msg ask ${item.state}`}>
      <h3>操作の許可: {item.title}</h3>
      <Reason item={item} />
      <pre>{item.detail}</pre>
      {item.state === 'waiting' ? (
        <div class="row">
          <button class="primary" onClick={() => answer(true)}>
            許可する
          </button>
          <button onClick={() => answer(false)}>許可しない</button>
        </div>
      ) : (
        <p class="result">{PERMISSION_RESULT[item.state]}</p>
      )}
    </li>
  );
}

interface QuestionProps {
  item: Of<'question'>;
  post: Post;
  draft: AnswerDraft;
  onDraft(draft: AnswerDraft): void;
}

function QuestionItem({ item, post, draft, onDraft }: QuestionProps) {
  const { picked, written } = draft;
  const isWaiting = item.state === 'waiting';
  const answerTo = (id: string): string[] => {
    const text = written[id]?.trim() ?? '';
    return [...(picked[id] ?? []), ...(text === '' ? [] : [text])];
  };
  const toggle = (id: string, label: string, isMultiple: boolean): void => {
    const now = picked[id] ?? [];
    const next = now.includes(label)
      ? now.filter((l) => l !== label)
      : isMultiple
        ? [...now, label]
        : [label];
    onDraft({
      picked: { ...picked, [id]: next },
      written: isMultiple ? written : { ...written, [id]: '' },
    });
  };
  const write = (id: string, text: string, isMultiple: boolean): void =>
    onDraft({
      // 1つだけ選ぶ質問では、自分で書いた答えと選んだ答えのどちらか1つにする
      picked: isMultiple || text === '' ? picked : { ...picked, [id]: [] },
      written: { ...written, [id]: text },
    });
  const submit = (): void => {
    const answers = Object.fromEntries(item.questions.map((q) => [q.id, answerTo(q.id)]));
    const answer: Answer = { kind: 'question', answers };
    post({ type: 'answer', itemId: item.id, answer });
  };
  return (
    <li class={`msg ask ${item.state}`}>
      {item.questions.map((q) => (
        <fieldset key={q.id} disabled={!isWaiting}>
          <legend>{q.text}</legend>
          {q.options.map((option) => {
            const isOn = (isWaiting ? picked[q.id] : item.answers?.[q.id])?.includes(option.label);
            return (
              <button
                key={option.label}
                class="option"
                aria-pressed={isOn === true}
                onClick={() => toggle(q.id, option.label, q.multiple)}
              >
                <b>{option.label}</b>
                {option.description !== undefined && (
                  <span class="muted">{option.description}</span>
                )}
              </button>
            );
          })}
          {isWaiting && (
            <textarea
              aria-label="ほかの答え"
              placeholder="ほかの答えを書く"
              value={written[q.id] ?? ''}
              onInput={(e) => write(q.id, e.currentTarget.value, q.multiple)}
            />
          )}
        </fieldset>
      ))}
      {isWaiting ? (
        <button
          class="primary"
          disabled={item.questions.some((q) => answerTo(q.id).length === 0)}
          onClick={submit}
        >
          答える
        </button>
      ) : (
        <p class="result">
          {item.state === 'expired'
            ? '返事の前に作業が終わった'
            : `答えた: ${Object.values(item.answers ?? {})
                .flat()
                .join('、')}`}
        </p>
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
