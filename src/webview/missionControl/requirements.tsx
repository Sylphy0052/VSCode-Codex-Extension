import type { JSX } from 'preact';
import { isWithinRoot } from '../../util/paths';
import type {
  McAntigravitySession,
  McRequirement,
  McRequirementCoverage,
  McRun,
  McSession,
} from './protocol';

export type RequirementSource = Pick<
  McSession | McAntigravitySession,
  'provider' | 'key' | 'threadId' | 'windowId'
>;

/** 同じ作業場所のrunだけを案内する。会話を開いたり、ターンを始めたりしない。 */
export function RequirementShortcuts(props: {
  session: McSession | McAntigravitySession;
  runs: readonly McRun[];
  onOpen: (runId: string, source: RequirementSource) => void;
}): JSX.Element | null {
  const { session } = props;
  if (!session.isCurrentWindow) return null;
  const choices = props.runs.filter(
    (run) => run.requirements?.coverage.length && isWithinRoot(session.cwdFull, run.workspaceRoot),
  );
  if (!choices.length) return null;
  return (
    <span class="row-sub actions">
      {choices.map((run) => (
        <button
          type="button"
          class="btn"
          key={run.runId}
          title={run.label + ' · ' + run.startedAt}
          onClick={(event) => {
            event.stopPropagation();
            const { key, provider, threadId, windowId } = session;
            props.onOpen(run.runId, { key, provider, threadId, windowId });
          }}
        >
          要件{choices.length > 1 ? ' · ' + run.label : ''}
        </button>
      ))}
    </span>
  );
}

function jump(id: string): void {
  const target = document.getElementById(id);
  target?.focus({ preventScroll: true });
  target?.scrollIntoView?.({ block: 'nearest' });
}

export function RequirementButton({ id }: { id: string }): JSX.Element {
  return (
    <button
      type="button"
      class="btn"
      onClick={(event) => {
        event.stopPropagation();
        jump('requirement-' + id);
      }}
    >
      {id}
    </button>
  );
}

function Evidence({ row }: { row: McRequirement }): JSX.Element {
  return (
    <>
      {row.links.map((link) =>
        link.records.map((record) => (
          <p key={record.attemptId}>
            {link.taskId} · {record.stage === 'review' ? 'レビュー' : '実装'} · PR #
            {record.pullRequestNumber}
            {' · '}
            <code>{record.changeRef}</code> · 報告時の判定&#x3000;{record.result}
            <br />
            {record.evidence}
            <br />
            <small>実行回 {record.attemptId}</small>
          </p>
        )),
      )}
    </>
  );
}

export function Requirements({
  data,
  onTask,
}: {
  data: McRequirementCoverage;
  onTask?: ((id: string) => void) | undefined;
}): JSX.Element | null {
  const { coverage, missing, history, tasks } = data;
  if (!coverage.length) return null;
  const targets = new Map(tasks.map((t) => [t.taskId, t]));
  return (
    <section aria-label="要件と成果物" class="requirements">
      <h3>
        未対応（{missing.length} / {coverage.length}）
      </h3>
      <div class="actions">
        {missing.map((id) => (
          <RequirementButton key={id} id={id} />
        ))}
      </div>
      <h3>受入基準</h3>
      {coverage.map((row) => (
        <article key={row.requirementId} tabIndex={-1} id={'requirement-' + row.requirementId}>
          <strong>
            {row.requirementId} v{row.specRevision}
          </strong>{' '}
          {row.text}
          {row.links.map((link) => {
            const target = targets.get(link.taskId);
            return (
              <div class="actions" key={link.taskId}>
                <span class={link.status === '合格' ? 'pill' : 'pill error'}>{link.status}</span>
                {(onTask || target?.implementationHistory) && (
                  <button
                    type="button"
                    class="btn"
                    onClick={() => {
                      onTask?.(link.taskId);
                      jump('implementation-' + link.taskId);
                    }}
                  >
                    {link.taskId}の工程
                  </button>
                )}
                <button type="button" class="btn" onClick={() => jump('artifact-' + link.taskId)}>
                  {link.taskId} · 設計と変更
                </button>
                {target?.pullRequestUrl && <a href={target.pullRequestUrl}>PRを開く</a>}
              </div>
            );
          })}
          {row.links.some((l) => l.records.length) && (
            <details>
              <summary>検証結果と根拠</summary>
              <Evidence row={row} />
            </details>
          )}
        </article>
      ))}
      {history.length > 0 && (
        <details>
          <summary>旧版の履歴（参考）</summary>
          {history.map((row) => (
            <article key={row.requirementId + '@' + String(row.specRevision)}>
              <strong>
                {row.requirementId} v{row.specRevision}
              </strong>{' '}
              {row.text}
              <Evidence row={row} />
            </article>
          ))}
        </details>
      )}
      <h3>実装タスクの成果物</h3>
      {tasks.map((task) => (
        <article key={task.taskId} id={'artifact-' + task.taskId} tabIndex={-1}>
          <strong>
            {task.taskId} {task.title}
          </strong>
          {task.issueNumber && ' · #' + String(task.issueNumber)}
          <p>設計&#x3000;{task.design || '記録なし'}</p>
          <p>
            変更&#x3000;{task.pullRequestUrl && <a href={task.pullRequestUrl}>PRを開く</a>}{' '}
            <code>{task.changeRef}</code> {task.change || '報告なし'}
          </p>
          {task.implementationHistory && (
            <article id={'implementation-' + task.taskId} tabIndex={-1}>
              <strong>{task.taskId}の実装工程</strong> · 終了時&#x3000;
              {task.implementationHistory.status}
              <br />
              <small>
                実行回&#x3000;{task.implementationHistory.attemptIds.join('、') || '記録なし'}
              </small>
            </article>
          )}
          <div class="actions">
            対応する要件
            {coverage
              .filter((row) => row.links.some((l) => l.taskId === task.taskId))
              .map((row) => (
                <RequirementButton key={row.requirementId} id={row.requirementId} />
              ))}
          </div>
        </article>
      ))}
    </section>
  );
}
