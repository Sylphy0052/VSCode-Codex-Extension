import { RequirementButton, Requirements, type RequirementSource } from './requirements';
import type { JSX } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import type { Bridge } from './bridge';
import { keyLabelFor } from './keys';
import type {
  McIssueListing,
  McProvider,
  McRun,
  McRunOp,
  McRunFailure,
  McRunsSnapshot,
  McRunState,
  McRunTaskOp,
} from './protocol';

/** 表示順。 */
const STATE_ORDER: Array<[McRunState, string]> = [
  ['running', '実行中'],
  ['waiting', '待機'],
  ['suspended', '中断'],
  ['finished', '完了'],
];

/** 一覧の並び（state別にグループ。j / kの移動順と描画順を揃える）。 */
export function orderRuns(runs: readonly McRun[]): McRun[] {
  return STATE_ORDER.flatMap(([state]) => runs.filter((r) => r.state === state));
}

export function RunsPane(props: {
  runs: McRunsSnapshot | undefined;
  selectedRun: string | undefined;
  source?: RequirementSource | undefined;
  onSelect: (runId: string) => void;
  onOp: (op: McRunOp) => void;
  onParallel: (delta: 1 | -1) => void;
  onStart: () => void;
  onIssues: () => void;
  /** Issue・PR/MRとロードマップを見る（ブラウザー版だけ。Issue #2519）。無ければボタンを出さない。 */
  onForge?: (() => void) | undefined;
  /** NoteDockのノートを見る（ブラウザー版だけ。Issue #2519）。無ければボタンを出さない。 */
  onNoteDock?: (() => void) | undefined;
  /** 選んでいるタスク（Issue #2162）。 */
  selectedTask: string | undefined;
  onSelectTask: (taskId: string) => void;
  onTaskOp: (op: McRunTaskOp, taskId: string) => void;
  /**
   * ブラウザー版か（Issue #2518）。新しいrun（設定をVS CodeのQuickPickで選ぶ）と工程の停止
   * （確認がVS Code側に出る）を出さない。
   */
  browser?: boolean | undefined;
  /** 失敗した実行回の会話を開く（Issue #2413）。ブラウザー版では渡さない（Issue #2518）。 */
  onOpenFailure?: ((taskId: string, stage: string, attempt: number) => void) | undefined;
  tabButtons: JSX.Element;
  /** キーボードのフォーカスがこのペインにあるか（Issue #2152の2）。 */
  focused: boolean;
}): JSX.Element {
  const { runs, selectedRun } = props;
  if (runs === undefined) {
    return (
      <div
        class={props.focused ? 'pane runs-pane pane-focused' : 'pane runs-pane'}
        style={{ gridColumn: '2 / 4' }}
        data-pane="list"
        tabIndex={-1}
        aria-label="Runs"
      >
        <p class="empty">オーケストレータモードは使えません。</p>
      </div>
    );
  }
  const run = runs.runs.find((r) => r.runId === selectedRun);
  const halted = run?.halted === true;
  const disabled = run === undefined;
  return (
    <div
      class={props.focused ? 'pane runs-pane pane-focused' : 'pane runs-pane'}
      style={{ gridColumn: '2 / 4' }}
      data-pane="list"
      tabIndex={-1}
      aria-label="Runs"
    >
      <div class="toolbar">
        {props.tabButtons}
        {props.browser === true ? null : (
          <button
            type="button"
            class="btn primary"
            onClick={props.onStart}
            title="新しいrun（n）"
            data-key-label="n"
          >
            ＋ 新しいrun
          </button>
        )}
        <button
          type="button"
          class="btn"
          onClick={props.onIssues}
          title="roadmap・Issueから起動（i）"
          data-key-label="i"
        >
          roadmap / Issueから起動
        </button>
        {props.onForge === undefined ? null : (
          <button type="button" class="btn" onClick={props.onForge}>
            Issue・PR/MR
          </button>
        )}
        {props.onNoteDock === undefined ? null : (
          <button type="button" class="btn" onClick={props.onNoteDock}>
            NoteDock
          </button>
        )}
      </div>
      <section class="section" aria-label="run一覧">
        {runs.runs.length === 0 ? (
          <div class="empty empty-guide">
            <p>runはありません。次のキーで始められます。</p>
            <ul>
              {props.browser === true ? null : (
                <li>
                  <kbd>{keyLabelFor('newSession')}</kbd>新しいrunを始める
                </li>
              )}
              <li>
                <kbd>{keyLabelFor('issues')}</kbd>roadmap・Issueから起動する
              </li>
            </ul>
          </div>
        ) : null}
        {STATE_ORDER.map(([state, label]) => {
          const group = runs.runs.filter((r) => r.state === state);
          if (group.length === 0) {
            return null;
          }
          return (
            <div key={state}>
              <h3 class="group-title">
                {label}
                <span class="count">{String(group.length)}</span>
              </h3>
              {group.map((r) => (
                <div
                  key={r.runId}
                  data-row={`run:${r.runId}`}
                  class={r.runId === selectedRun ? 'row run-row selected' : 'row run-row'}
                  onClick={() => props.onSelect(r.runId)}
                >
                  <span />
                  <span class="row-title">
                    {r.label}
                    <span class="pill" style={{ marginLeft: '6px' }}>
                      {r.status}
                    </span>
                  </span>
                  <span class="row-meta">
                    {r.engine} / 並列{String(r.activeSessions)}/{String(r.maxParallel)} /{' '}
                    {String(r.taskDone)}/{String(r.taskTotal)}
                  </span>
                  <span class="row-sub">
                    {r.repoLabel} · {r.assessment}
                  </span>
                  <RunProgress run={r} />
                </div>
              ))}
            </div>
          );
        })}
      </section>
      <section class="detail" aria-label="runの詳細">
        {run === undefined ? (
          <p class="empty">runを選ぶと詳細が出ます（j / kで移動）。</p>
        ) : (
          <>
            <h2>{run.label}</h2>
            <p class="notice">
              {run.repoLabel} · {run.status} · {run.assessment} · {run.engine} · 並列上限{' '}
              {String(run.maxParallel)}（実行中{String(run.activeSessions)}）· 完了{' '}
              {String(run.taskDone)}/{String(run.taskTotal)}
            </p>
            {/* 表示名の短縮IDと照合できるよう、完全なIDを出す（Issue #2345） */}
            <p class="notice">ID {run.runId}</p>
            <RunProgress run={run} />
            {/* 切替・中断・再開・終了はVS Code側に結果や確認が出るので、ブラウザーでは出さない（Issue #2518） */}
            <div class="actions">
              {props.browser === true ? null : (
                <button
                  type="button"
                  class="btn"
                  disabled={disabled}
                  onClick={() => props.onOp('switch')}
                  title="切替（o / Enter）"
                  data-key-label="o"
                >
                  切替
                </button>
              )}
              <button
                type="button"
                class="btn"
                disabled={disabled}
                onClick={() => props.onOp(halted ? 'unpause' : 'pause')}
                title="一時停止 / 解除（p）"
                data-key-label="p"
              >
                {halted ? '一時停止を解く' : '一時停止'}
              </button>
              {props.browser === true ? null : (
                <button
                  type="button"
                  class="btn"
                  disabled={disabled}
                  onClick={() => props.onOp('suspend')}
                  title="中断（z）"
                  data-key-label="z"
                >
                  中断
                </button>
              )}
              {props.browser === true ? null : (
                <button
                  type="button"
                  class="btn"
                  disabled={disabled}
                  onClick={() => props.onOp('resume')}
                  title="再開（u）"
                  data-key-label="u"
                >
                  再開
                </button>
              )}
              {props.browser === true ? null : (
                <button
                  type="button"
                  class="btn"
                  disabled={disabled}
                  onClick={() => props.onOp('finish')}
                  title="終える（Shift+F）"
                  data-key-label="Shift+F"
                >
                  終える
                </button>
              )}
              <button
                type="button"
                class="btn"
                disabled={disabled || run.maxParallel <= 1}
                onClick={() => props.onParallel(-1)}
                title="並列上限を下げる（-）"
                data-key-label="-"
              >
                並列 −
              </button>
              <button
                type="button"
                class="btn"
                disabled={disabled || run.maxParallel >= runs.maxParallelLimit}
                onClick={() => props.onParallel(1)}
                title="並列上限を上げる（+）"
                data-key-label="+"
              >
                並列 ＋
              </button>
            </div>
            {props.source && (
              <p class="notice">
                移動元&#x3000;{props.source.provider} · {props.source.threadId}
              </p>
            )}
            {run.requirements && (
              <Requirements
                data={run.requirements}
                onTask={run.tasks.length ? props.onSelectTask : undefined}
                compare={{ current: run, runs: runs.runs, onSelect: props.onSelect }}
              />
            )}
            {run.tasks.length ? (
              <h3>タスク（{String(run.tasks.length)}）</h3>
            ) : (
              !run.requirements?.coverage.length && <p class="empty">タスクはありません。</p>
            )}
            {run.tasks.map((t) => (
              <div
                key={t.taskId}
                class={[
                  'run-task',
                  t.done ? 'done' : '',
                  t.taskId === props.selectedTask ? 'selected' : '',
                ]
                  .filter((c) => c !== '')
                  .join(' ')}
                id={'implementation-' + t.taskId}
                tabIndex={-1}
                data-task={t.taskId}
                aria-selected={t.taskId === props.selectedTask}
                onClick={() => props.onSelectTask(t.taskId)}
              >
                <span class="row-title">
                  {t.taskId} {t.title}
                </span>
                <span class="row-meta">
                  <span class="pill">{t.stage}</span>
                  {t.badges.map((b) => (
                    <span key={b} class={t.warn ? 'pill error' : 'pill'}>
                      {b}
                    </span>
                  ))}
                  {t.issueNumber !== undefined ? ` #${String(t.issueNumber)}` : ''}
                  {t.pullRequestNumber !== undefined ? ` PR#${String(t.pullRequestNumber)}` : ''}
                </span>
                {run.requirements && (
                  <span class="run-task-actions">
                    {run.requirements.coverage
                      .filter((row) => row.links.some((l) => l.taskId === t.taskId))
                      .map((row) => (
                        <RequirementButton key={row.requirementId} id={row.requirementId} />
                      ))}
                  </span>
                )}
                {t.taskId === props.selectedTask && (t.canRetry === true || t.canStop === true) ? (
                  <span class="run-task-actions">
                    {t.canRetry === true ? (
                      <button
                        type="button"
                        class="btn"
                        onClick={(e) => {
                          e.stopPropagation();
                          props.onTaskOp('retry', t.taskId);
                        }}
                        title="工程をやり直す（Shift+G）"
                        data-key-label="Shift+G"
                      >
                        やり直す
                      </button>
                    ) : null}
                    {t.canStop === true && props.browser !== true ? (
                      <button
                        type="button"
                        class="btn"
                        onClick={(e) => {
                          e.stopPropagation();
                          props.onTaskOp('stop', t.taskId);
                        }}
                        title="工程を停止する（Shift+Y）"
                        data-key-label="Shift+Y"
                      >
                        停止
                      </button>
                    ) : null}
                  </span>
                ) : null}
                {t.taskId === props.selectedTask && t.failures?.length ? (
                  <FailureList
                    failures={t.failures}
                    onOpen={
                      props.onOpenFailure === undefined
                        ? undefined
                        : (stage, attempt) => props.onOpenFailure?.(t.taskId, stage, attempt)
                    }
                  />
                ) : null}
              </div>
            ))}
          </>
        )}
      </section>
    </div>
  );
}

/**
 * 選んだタスクの失敗した実行回（Issue #2413）。工程と何回目かを並べ、その実行回の会話を開く。
 * 会話を開く前に失敗した実行回はボタンを出さず、保存済みの理由だけを示す。
 */
function FailureList(props: {
  failures: readonly McRunFailure[];
  onOpen: ((stage: string, attempt: number) => void) | undefined;
}): JSX.Element {
  return (
    <ul class="run-task-failures" aria-label="失敗した実行回">
      {props.failures.map((f) => (
        <li
          key={`${f.stage}#${String(f.attempt)}`}
          data-failure={`${f.stage}#${String(f.attempt)}`}
        >
          <span class="pill error">
            {f.stageLabel} {String(f.attempt)}回目
          </span>{' '}
          <span class="row-meta">{f.reason}</span>
          {f.callId !== undefined ? <span class="row-meta"> · 呼び出し {f.callId}</span> : null}
          {f.canOpen && props.onOpen !== undefined ? (
            <button
              type="button"
              class="btn"
              onClick={(e) => {
                e.stopPropagation();
                props.onOpen?.(f.stage, f.attempt);
              }}
              title="この実行回の会話を開く（再実行はしない）"
            >
              会話を開く
            </button>
          ) : (
            <span class="row-meta"> · 会話なし</span>
          )}
        </li>
      ))}
    </ul>
  );
}

/**
 * runの工程バー（Issue #2151の2）。タスクごとに1区切りで、完了・要対応・進行中を色と模様で
 * 分ける（要対応は斜線、完了は塗り、進行中は枠だけ）。終えたrunはタスクの一覧を持たないので、
 * 完了数の割合の帯だけを出す。
 */
export function RunProgress(props: { run: McRun }): JSX.Element | null {
  const { run } = props;
  if (run.taskTotal === 0) {
    return null;
  }
  const label = `タスク ${String(run.taskDone)} / ${String(run.taskTotal)} 完了`;
  if (run.tasks.length === 0) {
    const percent = Math.min(100, Math.round((run.taskDone / run.taskTotal) * 100));
    return (
      <span class="run-progress" role="img" aria-label={label} title={label}>
        <span class="run-seg done" style={{ flex: `0 0 ${String(percent)}%` }} />
      </span>
    );
  }
  return (
    <span class="run-progress" role="img" aria-label={label} title={label}>
      {run.tasks.map((t) => (
        <span
          key={t.taskId}
          class={`run-seg ${t.done ? 'done' : t.warn ? 'warn' : 'active'}`}
          title={`${t.taskId} ${t.stage}`}
        />
      ))}
    </span>
  );
}

const ISSUES_MAX = 20;

type CursorEntry =
  | { kind: 'roadmap'; number: number; title: string; checked?: boolean; head: boolean }
  | { kind: 'issue'; number: number; title: string; roadmap: boolean };

function entriesOf(listing: McIssueListing): CursorEntry[] {
  const out: CursorEntry[] = [];
  for (const r of listing.roadmaps) {
    out.push({ kind: 'roadmap', number: r.number, title: r.title, head: true });
    for (const c of r.children) {
      out.push({
        kind: 'roadmap',
        number: c.number,
        title: c.title,
        checked: c.checked,
        head: false,
      });
    }
  }
  for (const i of listing.issues) {
    out.push({ kind: 'issue', number: i.number, title: i.title, roadmap: i.roadmap });
  }
  return out;
}

export function IssueStartDialog(props: {
  bridge: Bridge;
  folders: McRunsSnapshot['folders'];
  onClose: () => void;
  onDone: (message: string) => void;
}): JSX.Element {
  const { bridge, folders } = props;
  const [folderIndex, setFolderIndex] = useState(0);
  const [engine, setEngine] = useState<McProvider>('codex');
  const [listing, setListing] = useState<McIssueListing | undefined>(undefined);
  const [loadError, setLoadError] = useState<string | undefined>(undefined);
  const [cursor, setCursor] = useState(0);
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | undefined>(undefined);
  const boxRef = useRef<HTMLDivElement | null>(null);
  const folder = folders[folderIndex]?.path;

  useEffect(() => {
    boxRef.current?.focus();
  }, []);
  useEffect(() => {
    if (folder === undefined) {
      return;
    }
    let live = true;
    setListing(undefined);
    setLoadError(undefined);
    setCursor(0);
    setPicked(new Set());
    void bridge.issueList(folder).then((result) => {
      if (!live) {
        return;
      }
      if (result.ok && result.issues !== undefined) {
        setListing(result.issues);
      } else {
        setLoadError(result.error ?? '一覧を取り寄せられませんでした');
      }
    });
    return () => {
      live = false;
    };
  }, [bridge, folder]);

  const entries = listing === undefined ? [] : entriesOf(listing);
  const index = Math.min(cursor, Math.max(entries.length - 1, 0));
  useEffect(() => {
    boxRef.current
      ?.querySelector(`[data-entry="${String(index)}"]`)
      ?.scrollIntoView({ block: 'nearest' });
  }, [index]);

  const keyOf = (e: CursorEntry): string => `${e.kind}:${String(e.number)}`;
  const isRoadmap = (e: CursorEntry): boolean =>
    (e.kind === 'roadmap' && e.head) || (e.kind === 'issue' && e.roadmap);

  const start = (): void => {
    if (busy || folder === undefined) {
      return;
    }
    const chosen = entries.filter((e) => picked.has(keyOf(e)));
    const targets =
      chosen.length > 0 ? chosen : entries[index] === undefined ? [] : [entries[index]];
    if (targets.length === 0) {
      setMessage('Issueを選んでください');
      return;
    }
    // roadmapは1本ずつ起動し、それ以外のIssueはまとめて1本の自由指示のrunへ渡す（拡張ホストが行う）
    const roadmapNumbers = [...new Set(targets.filter(isRoadmap).map((e) => e.number))];
    const issueNumbers = [
      ...new Set(targets.filter((e) => !isRoadmap(e)).map((e) => e.number)),
    ].filter((n) => !roadmapNumbers.includes(n));
    if (roadmapNumbers.length + issueNumbers.length > ISSUES_MAX) {
      setMessage(`選べるのは${String(ISSUES_MAX)}件までです`);
      return;
    }
    setBusy(true);
    setMessage(undefined);
    void bridge
      .issueStart({
        folder,
        engine,
        roadmapIssueNumbers: roadmapNumbers,
        issueNumbers,
      })
      .then((result) => {
        setBusy(false);
        if (!result.ok) {
          setMessage(result.error ?? '起動できませんでした');
          return;
        }
        props.onDone(result.message ?? '起動しました');
      });
  };

  const onKeyDown = (e: KeyboardEvent): void => {
    if (e.isComposing || e.ctrlKey || e.metaKey || e.altKey) {
      return;
    }
    const last = Math.max(entries.length - 1, 0);
    switch (e.key) {
      case 'Escape':
        e.preventDefault();
        e.stopPropagation();
        props.onClose();
        return;
      case 'j':
      case 'ArrowDown':
        e.preventDefault();
        setCursor(Math.min(index + 1, last));
        return;
      case 'k':
      case 'ArrowUp':
        e.preventDefault();
        setCursor(Math.max(index - 1, 0));
        return;
      case 'x':
      case ' ': {
        e.preventDefault();
        const entry = entries[index];
        if (entry === undefined) {
          return;
        }
        const key = keyOf(entry);
        setPicked((prev) => {
          const next = new Set(prev);
          if (next.has(key)) {
            next.delete(key);
          } else {
            next.add(key);
          }
          return next;
        });
        return;
      }
      case 'Enter':
        // ボタンの上のEnterは、そのボタン（閉じるなど）を押す標準の操作に任せる
        if (e.target instanceof HTMLButtonElement) {
          return;
        }
        e.preventDefault();
        start();
        return;
      case 'f':
        e.preventDefault();
        if (folders.length > 1) {
          setFolderIndex((i) => (i + 1) % folders.length);
        }
        return;
      case 'g':
        e.preventDefault();
        setEngine((c) => (c === 'codex' ? 'claude' : 'codex'));
        return;
      default:
    }
  };

  return (
    <div class="help" role="dialog" aria-label="roadmap・Issueから起動">
      <div
        class="help-box history-box issue-box"
        ref={boxRef}
        tabIndex={-1}
        onKeyDown={onKeyDown}
        data-reserved-keys="jkxfg"
      >
        <h2>roadmap・Issueから起動</h2>
        <p class="notice">
          フォルダ: {folders[folderIndex]?.label ?? '（なし）'}（f） / CLI: {engine}（g） / j k 移動
          / x Space 選択 / Enter 起動 / Esc 閉じる
        </p>
        {folder === undefined ? <p class="error">開いているフォルダがありません。</p> : null}
        {listing === undefined && loadError === undefined && folder !== undefined ? (
          <p class="notice">取り寄せ中…</p>
        ) : null}
        {loadError !== undefined ? <p class="error">{loadError}</p> : null}
        {message !== undefined ? <p class="error">{message}</p> : null}
        <div class="history-list" role="listbox" aria-label="roadmapとIssue">
          {entries.map((entry, i) => (
            <div
              key={`${keyOf(entry)}:${String(i)}`}
              data-entry={String(i)}
              class={[
                i === index ? 'row selected' : 'row',
                picked.has(keyOf(entry)) ? 'marked' : '',
                entry.kind === 'roadmap' && entry.checked === true ? 'sent' : '',
              ]
                .filter((c) => c !== '')
                .join(' ')}
              role="option"
              aria-selected={i === index}
              onClick={() => setCursor(i)}
            >
              <span class="mark">{picked.has(keyOf(entry)) ? '✓' : ''}</span>
              <span class="row-title">
                #{String(entry.number)} {entry.title}
              </span>
              <span class="row-meta">
                {entry.kind === 'roadmap'
                  ? entry.head
                    ? 'roadmap'
                    : entry.checked === true
                      ? '済'
                      : '着手順'
                  : entry.roadmap
                    ? 'roadmap'
                    : 'Issue'}
              </span>
            </div>
          ))}
        </div>
        <div class="actions">
          <button type="button" class="btn primary" disabled={busy} onClick={start}>
            起動（Enter）
          </button>
          <button type="button" class="btn" onClick={props.onClose}>
            閉じる（Esc）
          </button>
        </div>
      </div>
    </div>
  );
}
