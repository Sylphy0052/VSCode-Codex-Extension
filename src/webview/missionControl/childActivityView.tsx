import type { JSX } from 'preact';
import { useCallback, useMemo, useState } from 'preact/hooks';
import { childActivity, listChildren, type ChildSource, type ChildStatus } from './childActivity';
import { ChildHistoryDialog, type ReadChildHistory } from './childHistoryView';
import type { Bridge } from './bridge';
import type { McTarget, McTurn } from './protocol';

const STATUS_LABELS: Readonly<Record<ChildStatus, string>> = {
  running: '進行中',
  completed: '完了',
  stopped: '停止',
  unknown: '不明',
};

const PROVIDER_LABELS: Readonly<Record<string, string>> = {
  claude: 'Claude Code',
  codex: 'Codex',
  antigravity: 'Antigravity',
};

/** CLIから届かず、一覧にも履歴にも出せない操作の説明（Issue #2713）。 */
const PROVIDER_NOTES: Readonly<Record<string, string>> = {
  antigravity:
    'ファイルの読み取りなど承認の要らない操作と、会話を開き直す前の子の操作は、Antigravityから届かないため未取得です。',
};

/** 子の発言が親に届いたかの表示。親の画面に出るとは限らないCLIだけ、言い方を変える（Issue #2714）。 */
const REPORTED_LABELS: Readonly<Record<string, string>> = { antigravity: '親に届いた発言' };

const NO_NAME_LABEL = '（名前なし）';

/** 会話詳細に出す「子の作業」一覧と、選んだ子の活動履歴（Issue #2424） */
export function ChildActivitySummary(props: {
  provider: string;
  conversationKey: string;
  turns: readonly McTurn[];
  start: number | undefined;
  onJump: (index: number) => void;
  /** 子の全文を読み取り専用で開く口（Issue #2438）。渡さなければ「全文を開く」を出さない。 */
  bridge?: Bridge | undefined;
  target?: McTarget | undefined;
  /** 子の全文を`bridge`と`target`以外の経路で読む口（Issue #2714）。 */
  readChild?: ReadChildHistory | undefined;
}): JSX.Element | null {
  const { bridge, target, readChild } = props;
  const readByTarget = useCallback<ReadChildHistory>(
    (page) =>
      bridge === undefined || target === undefined
        ? Promise.resolve({ ok: false })
        : bridge.request(target, { action: 'childHistory', ...page }),
    [bridge, target],
  );
  const read =
    readChild ?? (bridge === undefined || target === undefined ? undefined : readByTarget);
  const [selected, setSelected] = useState<string | undefined>(undefined);
  const [historyFor, setHistoryFor] = useState<string | undefined>(undefined);
  const sources = useMemo<ChildSource[]>(
    () => [
      {
        provider: props.provider,
        key: props.conversationKey,
        turns: props.turns,
        start: props.start,
      },
    ],
    [props.provider, props.conversationKey, props.turns, props.start],
  );
  const children = useMemo(() => listChildren(sources), [sources]);
  if (children.length === 0) {
    return null;
  }
  const chosen = children.find((c) => c.ref.id === selected);
  const activity = chosen === undefined ? undefined : childActivity(sources, chosen.ref);
  const providerLabel = PROVIDER_LABELS[props.provider] ?? props.provider;
  const providerNote = PROVIDER_NOTES[props.provider];
  return (
    <div class="child-activity" data-no-akey>
      <p class="notice child-activity-title">子の作業（{children.length}件）</p>
      {providerNote === undefined ? null : <p class="notice">{providerNote}</p>}
      <table class="child-activity-list">
        <thead>
          <tr>
            <th>状態</th>
            <th>最新の操作</th>
            <th>CLI</th>
            <th>子ID</th>
          </tr>
        </thead>
        <tbody>
          {children.map((child) => (
            <tr key={child.ref.id} class={child.ref.id === selected ? 'selected' : undefined}>
              <td>
                {STATUS_LABELS[child.status]}
                {child.missing ? '（未取得あり）' : ''}
              </td>
              <td>
                <button
                  type="button"
                  class="child-activity-open"
                  onClick={() => setSelected(child.ref.id === selected ? undefined : child.ref.id)}
                >
                  {child.latest === '' ? NO_NAME_LABEL : child.latest}
                </button>
              </td>
              <td>{providerLabel}</td>
              <td class="child-activity-id">{child.ref.id}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {activity === undefined ? null : (
        <div class="child-activity-detail">
          {activity.missing ? (
            <p class="notice">
              古いやり取りを読み込んでいないため、この子の履歴は一部が未取得です。
            </p>
          ) : null}
          {activity.sourceTurn === undefined ? null : (
            <button
              type="button"
              class="child-activity-jump"
              onClick={() => props.onJump(activity.sourceTurn ?? 0)}
            >
              親の発言へ戻る
            </button>
          )}
          {read === undefined || chosen === undefined ? null : (
            <button
              type="button"
              class="btn child-history-open"
              onClick={() => setHistoryFor(chosen.ref.id)}
            >
              全文を開く
            </button>
          )}
          <ol class="child-activity-events">
            {activity.events.map((event) => (
              <li key={event.eventId}>
                <button
                  type="button"
                  class="child-activity-jump"
                  onClick={() => props.onJump(event.index)}
                >
                  {event.title === '' ? NO_NAME_LABEL : event.title}
                </button>
              </li>
            ))}
          </ol>
        </div>
      )}
      {historyFor === undefined || read === undefined ? null : (
        <ChildHistoryDialog
          key={`${target?.windowId ?? ''}:${target?.threadId ?? props.conversationKey}:${historyFor}`}
          read={read}
          reportedLabel={REPORTED_LABELS[props.provider]}
          childId={historyFor}
          onClose={() => setHistoryFor(undefined)}
        />
      )}
    </div>
  );
}
