import { useEffect, useState } from 'preact/hooks';
import {
  CLI_NAMES,
  type FromPlans,
  type PlanResult,
  type PlanRow,
  type PlanState,
  type ToPlans,
} from '../../shared/model';

const DECISIONS: Record<PlanState, string> = {
  waiting: '返事待ち',
  approved: '承認した',
  revised: '差し戻した',
  superseded: '返事の前に新しい版が届いた',
};
const RESULTS: Record<PlanResult, string> = {
  done: '終わった',
  stopped: '止まった',
  running: '作業中',
  unsent: '承認を送っていない',
  unsure: '承認が届いたか確かめられない',
  unreadable: '結果を読めない',
  unknown: '結果の記録が無い',
};

export function App({ post }: { post(message: FromPlans): void }) {
  const [state, setState] = useState<ToPlans | undefined>(undefined);
  useEffect(() => {
    const receive = (event: MessageEvent<ToPlans>): void => setState(event.data);
    window.addEventListener('message', receive);
    post({ type: 'ready' });
    return () => window.removeEventListener('message', receive);
  }, []);
  if (state === undefined) return <p class="loading muted">読み込み中</p>;
  if (state.type === 'failed') {
    return (
      <p class="loading refused" role="alert">
        計画の一覧を読めない: {state.text}。5秒ごとに読み直す
      </p>
    );
  }
  const { rows, unreadable } = state;
  return (
    <main class="plans">
      <h1>過去の計画</h1>
      {unreadable > 0 && (
        <p class="refused" role="alert">
          記録が壊れていて読めない会話が{unreadable}件ある。ほかの会話の計画は出している
        </p>
      )}
      {rows.length === 0 ? (
        <p class="muted">計画はまだ無い。会話で「先に計画を出す」を選ぶと、ここに残る</p>
      ) : (
        <ul>
          {rows.map((row) => (
            <Row key={`${row.conversationId}:${row.version}`} row={row} post={post} />
          ))}
        </ul>
      )}
    </main>
  );
}

const timeOf = (at: string): string => new Date(at).toLocaleString('ja-JP');

function Row({ row, post }: { row: PlanRow; post(message: FromPlans): void }) {
  const { conversationId, version, state, result, decidedAt } = row;
  return (
    <li>
      <button class="item" onClick={() => post({ type: 'open', conversationId, version })}>
        <b>
          {row.title}（第{version}版）
        </b>
        <span class="states">
          <span class={`tag ${state}`}>{DECISIONS[state]}</span>
          {result !== undefined && <span class={`tag ${result}`}>{RESULTS[result]}</span>}
        </span>
        {row.summary !== '' && <span class="summary">{row.summary}</span>}
        <span class="small muted">
          {timeOf(row.createdAt)}に届いた｜
          {decidedAt !== undefined && `${timeOf(decidedAt)}に決めた｜`}
          {row.folder}｜{CLI_NAMES[row.cli]}｜{row.conversation}
        </span>
      </button>
    </li>
  );
}
