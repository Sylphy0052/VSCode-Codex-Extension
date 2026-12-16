/**
 * 複数のAIを同席させる議論の画面（Issue #2418、F109）。
 *
 * 議題・参加者・進行役・上限を入れて始め、ホストが流す記録（`roundtableUpdate`）を周ごとに出す。
 * 同意はホストがVS Codeのmodalで取る。発言や整理は外部のAIが書いた文なので、そのままテキストとして
 * 描画する（HTMLとして解釈しない）。
 */
import type { JSX } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import type { Bridge } from './bridge';
import type { RoundtableRecord } from '../../roundtable/roundtable';
import type { McRoundtableRequest } from './protocol';

type Provider = McRoundtableRequest['participants'][number]['provider'];
type Share = McRoundtableRequest['participants'][number]['share'];

interface Row {
  id: string;
  provider: Provider;
  label: string;
  share: Share;
  model: string;
}

/** roundtable.tsの定数と同じ値。webviewのbundleへ進行部を入れないため写す。 */
const ROTATE = 'rotate';
const PARTICIPANTS_MIN = 2;
const PARTICIPANTS_MAX = 6;
const ROUND_LIMIT_MAX = 5;
const SEND_LIMIT_MAX = 60;
const DEFAULT_SEND_LIMIT = 12;

const PROVIDER_LABELS: Record<Provider, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  antigravity: 'Antigravity',
};
const SHARE_LABELS: Record<Share, string> = {
  summary: '前周の整理だけ',
  statements: '前周の発言も',
};
const STANCE_LABELS = { proposal: '提案', agree: '賛成', object: '反論', hold: '保留' } as const;
const END_LABELS = {
  chair: '進行役が終了と判断',
  roundLimit: '周回の上限',
  sendLimit: '送信回数の上限',
  cancelled: '取消',
  noParticipants: '参加者がいない',
} as const;
const LEAVE_LABELS = {
  timeout: '時間切れ',
  failed: '失敗',
  cancelled: '取消',
  denied: '拒否',
} as const;

let counter = 0;
const nextId = (): string => {
  counter += 1;
  return `p${String(counter)}`;
};
const newRow = (provider: Provider): Row => ({
  id: nextId(),
  provider,
  label: PROVIDER_LABELS[provider],
  share: 'summary',
  model: '',
});
const newDiscussionId = (): string =>
  `rt-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

const clamp = (value: string, max: number, fallback: number): number => {
  const n = Number.parseInt(value, 10);
  return Number.isInteger(n) ? Math.min(Math.max(n, 1), max) : fallback;
};

export function RoundtableDialog(props: { bridge: Bridge; onClose: () => void }): JSX.Element {
  const { bridge } = props;
  const [topic, setTopic] = useState('');
  const [rows, setRows] = useState<Row[]>(() => [newRow('claude'), newRow('codex')]);
  const [chair, setChair] = useState(ROTATE);
  const [roundLimit, setRoundLimit] = useState(2);
  const [sendLimit, setSendLimit] = useState(DEFAULT_SEND_LIMIT);
  const [record, setRecord] = useState<RoundtableRecord | undefined>(undefined);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const active = useRef<string | undefined>(undefined);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    const off = bridge.onRoundtable((update) => {
      if (!alive.current || update.discussionId !== active.current) return;
      if (update.record !== undefined) setRecord(update.record);
      if (update.error !== undefined) setError(update.error);
    });
    return () => {
      alive.current = false;
      off();
    };
  }, [bridge]);

  const running = starting || record?.status === 'running';
  const chairValid = chair === ROTATE || rows.some((r) => r.id === chair);

  const patch = (id: string, change: Partial<Row>): void =>
    setRows((list) => list.map((r) => (r.id === id ? { ...r, ...change } : r)));

  const start = (): void => {
    if (running) return;
    const discussionId = newDiscussionId();
    const request: McRoundtableRequest = {
      discussionId,
      topic,
      participants: rows.map((r) => ({
        id: r.id,
        provider: r.provider,
        label: r.label,
        share: r.share,
        ...(r.model.trim() === '' ? {} : { model: r.model.trim() }),
      })),
      chair: chairValid ? chair : ROTATE,
      roundLimit,
      sendLimit,
    };
    active.current = discussionId;
    setError(undefined);
    setRecord(undefined);
    setStarting(true);
    void bridge.roundtableStart(request).then((result) => {
      if (!alive.current) return;
      setStarting(false);
      if (!result.ok) {
        active.current = undefined;
        setError(result.error ?? '議論を始められませんでした');
      }
    });
  };

  const cancel = (): void => {
    const id = active.current;
    if (id === undefined) return;
    void bridge.roundtableCancel(id).then((result) => {
      if (alive.current && !result.ok) setError(result.error ?? '議論を止められませんでした');
    });
  };

  const onKeyDown = (e: KeyboardEvent): void => {
    e.stopPropagation();
    if (e.isComposing) return;
    if (e.key === 'Escape' && !running) {
      e.preventDefault();
      props.onClose();
    }
  };

  return (
    <div class="help" role="dialog" aria-label="AIの議論" onKeyDown={onKeyDown}>
      <div class="help-box history-box roundtable-box">
        <h2>AIの議論</h2>
        <label>
          議題
          <textarea
            class="text-input"
            aria-label="議題"
            rows={3}
            value={topic}
            disabled={running}
            onInput={(e) => setTopic(e.currentTarget.value)}
          />
        </label>
        <fieldset class="roundtable-participants" disabled={running}>
          <legend>
            参加者（{String(PARTICIPANTS_MIN)}〜{String(PARTICIPANTS_MAX)}件）
          </legend>
          {rows.map((row, i) => (
            <div class="launch-row" key={row.id}>
              <select
                class="text-input"
                aria-label={`参加者${String(i + 1)}のCLI`}
                value={row.provider}
                onChange={(e) => patch(row.id, { provider: e.currentTarget.value as Provider })}
              >
                {(Object.keys(PROVIDER_LABELS) as Provider[]).map((p) => (
                  <option key={p} value={p}>
                    {PROVIDER_LABELS[p]}
                  </option>
                ))}
              </select>
              <input
                class="text-input"
                aria-label={`参加者${String(i + 1)}の表示名`}
                value={row.label}
                maxLength={40}
                onInput={(e) => patch(row.id, { label: e.currentTarget.value })}
              />
              <select
                class="text-input"
                aria-label={`参加者${String(i + 1)}の共有範囲`}
                value={row.share}
                onChange={(e) => patch(row.id, { share: e.currentTarget.value as Share })}
              >
                {(Object.keys(SHARE_LABELS) as Share[]).map((s) => (
                  <option key={s} value={s}>
                    {SHARE_LABELS[s]}
                  </option>
                ))}
              </select>
              <input
                class="text-input"
                aria-label={`参加者${String(i + 1)}のモデル`}
                placeholder="モデル（空なら既定）"
                value={row.model}
                onInput={(e) => patch(row.id, { model: e.currentTarget.value })}
              />
              <button
                type="button"
                class="btn"
                aria-label={`参加者${String(i + 1)}を外す`}
                disabled={rows.length <= PARTICIPANTS_MIN}
                onClick={() => setRows((list) => list.filter((r) => r.id !== row.id))}
              >
                外す
              </button>
            </div>
          ))}
          <button
            type="button"
            class="btn"
            disabled={rows.length >= PARTICIPANTS_MAX}
            onClick={() => setRows((list) => [...list, newRow('claude')])}
          >
            参加者を足す
          </button>
        </fieldset>
        <div class="launch-row">
          <label>
            進行役
            <select
              class="text-input"
              aria-label="進行役"
              value={chairValid ? chair : ROTATE}
              disabled={running}
              onChange={(e) => setChair(e.currentTarget.value)}
            >
              <option value={ROTATE}>周ごとに交代</option>
              {rows.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.label}
                </option>
              ))}
            </select>
          </label>
          <label>
            周回の上限
            <input
              class="text-input"
              type="number"
              aria-label="周回の上限"
              min={1}
              max={ROUND_LIMIT_MAX}
              value={roundLimit}
              disabled={running}
              onInput={(e) => setRoundLimit(clamp(e.currentTarget.value, ROUND_LIMIT_MAX, 2))}
            />
          </label>
          <label>
            送信回数の上限
            <input
              class="text-input"
              type="number"
              aria-label="送信回数の上限"
              min={1}
              max={SEND_LIMIT_MAX}
              value={sendLimit}
              disabled={running}
              onInput={(e) =>
                setSendLimit(clamp(e.currentTarget.value, SEND_LIMIT_MAX, DEFAULT_SEND_LIMIT))
              }
            />
          </label>
        </div>
        <p class="notice">
          議題と各周の発言は、選んだCLIへ送られます。始める前にVS Codeの確認が出ます。
        </p>
        {error === undefined ? null : (
          <p class="error" role="alert">
            {error}
          </p>
        )}
        <div class="actions">
          {running ? (
            <button type="button" class="btn" onClick={cancel}>
              取消
            </button>
          ) : (
            <button type="button" class="btn primary" onClick={start}>
              議論を始める
            </button>
          )}
          <button type="button" class="btn" disabled={running} onClick={props.onClose}>
            閉じる
          </button>
        </div>
        {record === undefined ? null : <RoundtableResult record={record} />}
      </div>
    </div>
  );
}

function RoundtableResult(props: { record: RoundtableRecord }): JSX.Element {
  const { record } = props;
  const names = new Map(record.participants.map((p) => [p.id, p.label]));
  const name = (id: string): string => names.get(id) ?? id;
  const list = (ids: string[]): string => (ids.length === 0 ? 'なし' : ids.map(name).join('、'));
  const rounds = [
    ...new Set([...record.statements.map((s) => s.round), ...record.summaries.map((s) => s.round)]),
  ].sort((a, b) => a - b);
  return (
    <section class="roundtable-result" aria-label="議論の記録">
      <h3>議論の記録</h3>
      <p class="notice">
        送信回数 {String(record.sends.used)} / {String(record.sends.limit)}
        {record.status === 'running'
          ? '（進行中）'
          : `（終了: ${record.endedBy === undefined ? '不明' : END_LABELS[record.endedBy]}）`}
      </p>
      {rounds.map((round) => {
        const summary = record.summaries.find((s) => s.round === round);
        return (
          <div class="roundtable-round" key={round}>
            <h4>{String(round)}周目</h4>
            <ul>
              {record.statements
                .filter((s) => s.round === round)
                .map((s) => (
                  <li key={s.seq}>
                    <strong>{name(s.from)}</strong>（{STANCE_LABELS[s.stance]}）: {s.text}
                  </li>
                ))}
            </ul>
            {summary === undefined ? null : (
              <div class="roundtable-summary">
                <p>
                  <strong>{name(summary.chair)}の整理</strong>
                  {summary.readable ? '' : '（書式を読めませんでした）'}
                </p>
                <TextList title="論点" items={summary.issues} />
                <TextList title="合意" items={summary.agreements} />
                <TextList title="異論" items={summary.dissents} />
                <TextList title="未決" items={summary.open} />
              </div>
            )}
            {record.agreements
              .filter((a) => a.round === round)
              .map((a, i) => (
                <p class="roundtable-agreement" key={`${String(round)}-${String(i)}`}>
                  合意: {a.text}（賛成: {list(a.supporters)} / 反論: {list(a.objectors)} / 不在:{' '}
                  {list(a.absent)}）
                </p>
              ))}
          </div>
        );
      })}
      {record.dissents.length === 0 ? null : (
        <div>
          <h4>少数意見</h4>
          <ul>
            {record.dissents.map((d, i) => (
              <li key={i}>
                {String(d.round)}周目 {name(d.from)}: {d.text}
              </li>
            ))}
          </ul>
        </div>
      )}
      <TextList title="未決事項" items={record.openQuestions} />
      {record.left.length === 0 ? null : (
        <div>
          <h4>離脱者</h4>
          <ul>
            {record.left.map((l) => (
              <li key={l.id}>
                {name(l.id)}（{String(l.round)}周目、{LEAVE_LABELS[l.reason]}）
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

function TextList(props: { title: string; items: string[] }): JSX.Element | null {
  if (props.items.length === 0) return null;
  return (
    <div>
      <h4>{props.title}</h4>
      <ul>
        {props.items.map((item, i) => (
          <li key={i}>{item}</li>
        ))}
      </ul>
    </div>
  );
}
