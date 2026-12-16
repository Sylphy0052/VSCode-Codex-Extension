import { useEffect, useRef, useState } from 'preact/hooks';
import type { JSX } from 'preact';
import { ATTENTION_LABELS, GIT_UNAVAILABLE_REASON, type McHeaderSummary } from './headerSummary';
import { oneLine } from './globalLogic';
import type { McPendingItem, McSession } from './protocol';

/**
 * ヘッダーの要約の区画（Issue #2518）。要対応・実行中のRun・Gitの未commit数を出し、
 * 区画を押すと一覧を開いて、項目から会話・Run・パネルへ移る。VS Code版とブラウザー版で共通。
 */

type Section = 'attention' | 'runs' | 'git';

const MAX_TITLE_CHARS = 60;

export function HeaderSummaryBar(props: {
  summary: McHeaderSummary;
  onPending: (item: McPendingItem) => void;
  onRun: (runId: string) => void;
  onSession: (session: McSession) => void;
}): JSX.Element {
  const [open, setOpen] = useState<Section | undefined>(undefined);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (open === undefined) return undefined;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      setOpen(undefined);
    };
    const onPointer = (event: MouseEvent): void => {
      if (rootRef.current?.contains(event.target as Node) === true) return;
      setOpen(undefined);
    };
    // 一覧の外を押す・Escapeで閉じる。Escapeは画面全体のキー操作より先に受ける
    document.addEventListener('keydown', onKey, true);
    document.addEventListener('mousedown', onPointer);
    return () => {
      document.removeEventListener('keydown', onKey, true);
      document.removeEventListener('mousedown', onPointer);
    };
  }, [open]);

  const toggle = (section: Section): void =>
    setOpen((prev) => (prev === section ? undefined : section));
  const choose = (action: () => void): void => {
    setOpen(undefined);
    action();
  };

  const { attention, attentionTotal, runs, git } = props.summary;
  const runsLabel = runs.unavailable === undefined ? String(runs.active.length) : '取得不可';
  const gitLabel =
    git.groups.length === 0 && git.unavailable === 0
      ? '0'
      : `${String(git.changed)}${git.unavailable > 0 ? '+?' : ''}`;

  return (
    <div class="mc-summary" ref={rootRef} aria-label="全体の要約">
      <SectionButton
        section="attention"
        open={open}
        label="要対応"
        value={String(attentionTotal)}
        alert={attentionTotal > 0}
        onToggle={toggle}
      />
      <SectionButton
        section="runs"
        open={open}
        label="実行中のRun"
        value={runsLabel}
        alert={false}
        onToggle={toggle}
      />
      <SectionButton
        section="git"
        open={open}
        label="未commit"
        value={gitLabel}
        alert={false}
        onToggle={toggle}
      />
      {open === 'attention' ? (
        <div class="mc-summary-pop" role="dialog" aria-label="要対応の一覧">
          {attention.length === 0 ? (
            <p class="notice">要対応の会話はありません</p>
          ) : (
            attention.map((group) => (
              <section key={group.repoKey} data-summary-repo={group.repoKey}>
                <h3>
                  {group.repoLabel}（{String(group.items.length)}）
                </h3>
                <ul>
                  {group.items.map(({ kind, item }) => (
                    <li key={item.id}>
                      <button
                        type="button"
                        class="mc-summary-item"
                        data-summary-kind={kind}
                        onClick={() => choose(() => props.onPending(item))}
                      >
                        <span class="badge">{ATTENTION_LABELS[kind]}</span>{' '}
                        {oneLine(item.title, MAX_TITLE_CHARS)}
                      </button>
                    </li>
                  ))}
                </ul>
              </section>
            ))
          )}
        </div>
      ) : null}
      {open === 'runs' ? (
        <div class="mc-summary-pop" role="dialog" aria-label="実行中のRunの一覧">
          {runs.unavailable !== undefined ? (
            <p class="notice">{runs.unavailable}</p>
          ) : runs.active.length === 0 ? (
            <p class="notice">実行中のRunはありません</p>
          ) : (
            <ul>
              {runs.active.map((run) => (
                <li key={run.runId}>
                  <button
                    type="button"
                    class="mc-summary-item"
                    onClick={() => choose(() => props.onRun(run.runId))}
                  >
                    <span class="badge">{run.status}</span> {oneLine(run.label, MAX_TITLE_CHARS)}
                    <span class="notice">
                      {' '}
                      {run.repoLabel}・{oneLine(run.assessment, MAX_TITLE_CHARS)}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : null}
      {open === 'git' ? (
        <div class="mc-summary-pop" role="dialog" aria-label="未commitの一覧">
          {git.groups.length === 0 ? (
            <p class="notice">会話がありません</p>
          ) : (
            <ul>
              {git.groups.map((group) => (
                <li key={group.repoKey}>
                  {group.first === undefined ? (
                    <span class="mc-summary-item static">
                      {group.repoLabel} {String(group.changed)}件
                    </span>
                  ) : (
                    <button
                      type="button"
                      class="mc-summary-item"
                      onClick={() => {
                        const first = group.first;
                        if (first !== undefined) choose(() => props.onSession(first));
                      }}
                    >
                      {group.repoLabel} {String(group.changed)}件
                    </button>
                  )}
                  {group.unavailable > 0 ? (
                    <span class="notice"> 取得不可{String(group.unavailable)}フォルダー</span>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
          {git.unavailable > 0 ? <p class="notice">{GIT_UNAVAILABLE_REASON}</p> : null}
        </div>
      ) : null}
    </div>
  );
}

function SectionButton(props: {
  section: Section;
  open: Section | undefined;
  label: string;
  value: string;
  alert: boolean;
  onToggle: (section: Section) => void;
}): JSX.Element {
  const expanded = props.open === props.section;
  return (
    <button
      type="button"
      class={props.alert ? 'mc-summary-section alert' : 'mc-summary-section'}
      data-summary={props.section}
      aria-expanded={expanded}
      onClick={() => props.onToggle(props.section)}
    >
      <span class="notice">{props.label}</span> {props.value}
    </button>
  );
}
