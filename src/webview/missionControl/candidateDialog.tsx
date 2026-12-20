/** 同じ課題の複数案を作り、並べて比べ、選んだ1案を適用する画面（Issue #2439）。 */

import type { JSX } from 'preact';
import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import type { Bridge } from './bridge';
import {
  DEFAULT_PARALLEL,
  MAX_CANDIDATES,
  MIN_CANDIDATES,
  type CandidateAntigravitySettings,
  type CandidatePreparation,
  type CandidateProvider,
  type CandidateRequest,
  type CandidateResult,
  type CandidateSpec,
  type CandidateStart,
  type CandidateView,
  type ComparisonView,
} from './candidateProtocol';
import { AntigravityFields, useAntigravityModels } from './antigravityLaunch';
import { DiffView } from './diffView';
import { LaunchSettingsFields, normalizeLaunchSettings } from './lifecycle';
import { formatCost, formatElapsed, formatTokens } from './logic';
import type { McLaunchChoices, McLaunchRepo } from './protocol';

const POLL_MS = 2_000;
const PROVIDERS: readonly CandidateProvider[] = ['claude', 'codex', 'antigravity'];
const PROVIDER_TEXT: Record<CandidateProvider, string> = {
  claude: 'Claude',
  codex: 'Codex',
  antigravity: 'Antigravity',
};

type Row = CandidateSpec & { key: number };

/** CLIを替えた案。設定の形が違うので引き継がず、同じCLIなら候補に無い値だけ外す。 */
function switchProvider(
  row: Row,
  provider: CandidateProvider,
  choices: McLaunchChoices | undefined,
): Row {
  if (provider === 'antigravity') {
    return row.provider === 'antigravity' ? row : { key: row.key, provider, settings: {} };
  }
  return {
    key: row.key,
    provider,
    settings: normalizeLaunchSettings(
      provider,
      row.provider === 'antigravity' ? {} : row.settings,
      choices,
    ),
  };
}

/** Antigravityの案のモデルと実行モード。モデルの候補は、この案を選んだときだけ聞く。 */
function AntigravityRowFields(props: {
  bridge: Bridge;
  cwd: string;
  value: CandidateAntigravitySettings;
  disabled: boolean;
  onChange: (next: CandidateAntigravitySettings) => void;
}): JSX.Element {
  const models = useAntigravityModels(props.bridge, props.cwd === '' ? undefined : props.cwd);
  return (
    <>
      <AntigravityFields
        browser={props.bridge.browser === true}
        models={models}
        value={props.value}
        disabled={props.disabled}
        onChange={props.onChange}
      />
      <p class="notice">
        Antigravityの案は、承認や回答を待っていても「実行中」と表示します。費用は取れません。
      </p>
    </>
  );
}

/** `onOpen`は、案の会話を一覧で選ぶ。 */
export function CandidateDialog(props: {
  bridge: Bridge;
  onOpen: (provider: CandidateProvider, threadId: string) => void;
  onClose: () => void;
}): JSX.Element {
  const { bridge } = props;
  const [comparisons, setComparisons] = useState<ComparisonView[]>();
  const [selectedId, setSelectedId] = useState<string>();
  const [creating, setCreating] = useState(false);
  const [preparation, setPreparation] = useState<CandidatePreparation & { id: string }>();
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<{ text: string; isError: boolean }>();
  const alive = useRef(true);
  // 定期の取得と操作の応答が入れ替わって届いても、後から頼んだ方を残す
  const order = useRef({ sent: 0, shown: 0 });

  const send = useCallback(
    async (request: CandidateRequest): Promise<CandidateResult | string> => {
      order.current.sent += 1;
      const mine = order.current.sent;
      const reply = await bridge.candidates(request);
      const result = reply.ok ? reply.candidates : undefined;
      if (result === undefined) return reply.error ?? '結果を確認できませんでした。';
      if (alive.current && mine > order.current.shown) {
        order.current.shown = mine;
        setComparisons(result.comparisons);
      }
      return result;
    },
    [bridge],
  );

  /** 利用者の操作。終わるまで、ほかの操作を受けない。 */
  const act = async (request: CandidateRequest): Promise<CandidateResult | undefined> => {
    setBusy(true);
    setStatus(undefined);
    setPreparation(undefined);
    const result = await send(request);
    if (!alive.current) return undefined;
    setBusy(false);
    if (typeof result === 'string') {
      setStatus({ text: result, isError: true });
      return undefined;
    }
    if (result.message !== undefined) setStatus({ text: result.message, isError: false });
    return result;
  };

  useEffect(() => {
    alive.current = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = async (): Promise<void> => {
      // 隠れている画面のために聞き続けない
      if (!document.hidden) {
        const result = await send({ kind: 'list' });
        if (!alive.current) return;
        if (typeof result === 'string') setStatus({ text: result, isError: true });
      }
      timer = setTimeout(() => void read(), POLL_MS);
    };
    void read();
    return () => {
      alive.current = false;
      clearTimeout(timer);
    };
  }, [send]);

  const selected = comparisons?.find((item) => item.id === selectedId) ?? comparisons?.[0];
  const showForm = creating || comparisons?.length === 0;

  // 止まった案の差分は、止まるたびに1回だけ自動で読む
  const id = selected?.id;
  const stopped = (selected?.candidates ?? [])
    .filter((candidate) => candidate.state === 'stopped')
    .map((candidate) => `${candidate.id}:${candidate.stoppedAt ?? 0}`)
    .join();
  useEffect(() => {
    if (id !== undefined && stopped !== '') void send({ kind: 'inspect', id });
  }, [send, id, stopped]);

  const start = async (input: CandidateStart): Promise<void> => {
    const result = await act({ kind: 'start', ...input });
    if (result?.startedId === undefined) return;
    setSelectedId(result.startedId);
    setCreating(false);
  };
  const prepare = async (comparison: ComparisonView, candidateId: string): Promise<void> => {
    const result = await act({ kind: 'prepare', id: comparison.id, candidateId });
    if (result?.preparation) setPreparation({ ...result.preparation, id: comparison.id });
  };

  return (
    <div class="help" role="dialog" aria-label="複数案の比較">
      <div class="help-box candidate-box">
        <h2>複数案の比較</h2>
        <p class="notice">
          同じ課題を、案ごとに別の作業フォルダーで実行します。選んだ1案だけを、元のフォルダーへ未コミットの変更として適用します。
        </p>
        <div class="launch-row">
          {comparisons !== undefined && comparisons.length > 0 ? (
            <>
              <select
                class="text-input"
                aria-label="比較"
                value={selected?.id ?? ''}
                disabled={busy || creating}
                onChange={(e) => {
                  setSelectedId(e.currentTarget.value);
                  setPreparation(undefined);
                }}
              >
                {comparisons.map((item) => (
                  <option key={item.id} value={item.id}>
                    {new Date(item.createdAt).toLocaleString('ja-JP')}{' '}
                    {item.prompt.trim().split('\n')[0]?.slice(0, 60)}
                  </option>
                ))}
              </select>
              <button
                type="button"
                class="btn"
                disabled={busy}
                onClick={() => {
                  setCreating(!creating);
                  setPreparation(undefined);
                }}
              >
                {creating ? '一覧へ戻る' : '新しい比較'}
              </button>
            </>
          ) : null}
          <button type="button" class="btn" onClick={props.onClose}>
            閉じる
          </button>
        </div>
        <div role="status" class={status?.isError ? 'error' : 'notice'}>
          {busy ? '処理中…（VS Codeに確認が出ることがあります）' : status?.text}
        </div>
        {comparisons === undefined ? <p class="notice">読み込み中…</p> : null}
        {showForm ? (
          <StartForm bridge={bridge} busy={busy} onStart={(input) => void start(input)} />
        ) : selected === undefined ? null : (
          <Comparison
            comparison={selected}
            busy={busy}
            onAct={(request) => void act(request)}
            onPrepare={(candidateId) => void prepare(selected, candidateId)}
            onOpen={props.onOpen}
          />
        )}
        {preparation !== undefined && preparation.id === selected?.id && !showForm ? (
          <Preparation
            preparation={preparation}
            root={selected.root}
            busy={busy}
            onApply={() =>
              void act({
                kind: 'apply',
                id: preparation.id,
                candidateId: preparation.candidateId,
                token: preparation.token,
              })
            }
            onCancel={() => setPreparation(undefined)}
          />
        ) : null}
      </div>
    </div>
  );
}

function StartForm(props: {
  bridge: Bridge;
  busy: boolean;
  onStart: (input: CandidateStart) => void;
}): JSX.Element {
  const { bridge, busy } = props;
  const [repos, setRepos] = useState<McLaunchRepo[]>();
  const [choices, setChoices] = useState<McLaunchChoices>();
  const [cwd, setCwd] = useState('');
  const [prompt, setPrompt] = useState('');
  const nextKey = useRef(2);
  const [rows, setRows] = useState<Row[]>([
    { key: 0, provider: 'claude', settings: {} },
    { key: 1, provider: 'codex', settings: {} },
  ]);
  const [parallel, setParallel] = useState(DEFAULT_PARALLEL);
  const [limit, setLimit] = useState('');
  const [command, setCommand] = useState('');
  const [error, setError] = useState<string>();

  useEffect(() => {
    let active = true;
    void bridge.launchOptions().then((result) => {
      if (!active) return;
      if (!result.ok) setError(result.error ?? 'フォルダーの候補を読めませんでした。');
      const list = result.repos ?? [];
      setRepos(list);
      // プリセットとローカルの推論先は、案では使わない
      setChoices(result.choices && { ...result.choices, presets: [], localEndpoints: undefined });
      setCwd((current) => current || (list[0]?.path ?? ''));
    });
    return () => {
      active = false;
    };
  }, [bridge]);

  const pick = async (): Promise<void> => {
    const { ok, repo, error: reason } = await bridge.pickFolder();
    if (!ok) setError(reason ?? 'フォルダーを選べませんでした。');
    if (repo === undefined) return;
    setRepos((list = []) => [repo, ...list.filter((item) => item.path !== repo.path)]);
    setCwd(repo.path);
  };
  const patch = (key: number, change: (row: Row) => Row): void =>
    setRows((list) => list.map((row) => (row.key === key ? change(row) : row)));
  const tokenLimit = limit.trim() === '' ? undefined : Number(limit);
  const limitInvalid =
    tokenLimit !== undefined && !(Number.isSafeInteger(tokenLimit) && tokenLimit > 0);
  const blocked = busy || cwd === '' || prompt.trim() === '' || limitInvalid;

  return (
    <form
      class="candidate-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (blocked) return;
        props.onStart({
          cwd,
          prompt,
          candidates: rows.map(({ provider, settings }) => ({ provider, settings })),
          parallel: Math.min(parallel, rows.length),
          tokenLimit,
          command: command.trim() === '' ? undefined : command.trim(),
        });
      }}
    >
      <label>
        フォルダー
        <span class="launch-row">
          <select
            class="text-input"
            aria-label="課題のフォルダー"
            value={cwd}
            disabled={busy}
            onChange={(e) => setCwd(e.currentTarget.value)}
          >
            {repos?.map((repo) => (
              <option key={repo.path} value={repo.path}>
                {repo.label}（{repo.path}）
              </option>
            ))}
          </select>
          <button type="button" class="btn" disabled={busy} onClick={() => void pick()}>
            フォルダーを選ぶ…
          </button>
        </span>
      </label>
      {repos === undefined ? <p class="notice">候補を取り寄せ中…</p> : null}
      <label>
        課題（全案に同じ文を送る）
        <textarea
          class="text-input"
          rows={4}
          value={prompt}
          disabled={busy}
          onInput={(e) => setPrompt(e.currentTarget.value)}
        />
      </label>
      {rows.map((row, index) => (
        <fieldset key={row.key}>
          <legend>案{index + 1}</legend>
          <div class="launch-row">
            <div class="seg" role="group" aria-label={`案${index + 1}のCLI`}>
              {PROVIDERS.map((provider) => (
                <button
                  key={provider}
                  type="button"
                  aria-pressed={row.provider === provider}
                  disabled={busy}
                  onClick={() =>
                    patch(row.key, (current) => switchProvider(current, provider, choices))
                  }
                >
                  {PROVIDER_TEXT[provider]}
                </button>
              ))}
            </div>
            {rows.length > MIN_CANDIDATES ? (
              <button
                type="button"
                class="btn"
                disabled={busy}
                aria-label={`案${index + 1}を外す`}
                onClick={() => setRows((list) => list.filter((item) => item.key !== row.key))}
              >
                外す
              </button>
            ) : null}
          </div>
          {row.provider === 'antigravity' ? (
            <AntigravityRowFields
              bridge={bridge}
              cwd={cwd}
              value={row.settings}
              disabled={busy}
              onChange={(settings) =>
                patch(row.key, (current) => ({ ...current, provider: 'antigravity', settings }))
              }
            />
          ) : (
            <LaunchSettingsFields
              choices={choices}
              provider={row.provider}
              value={row.settings}
              disabled={busy}
              bridge={bridge}
              hidePresets
              onChange={(settings) =>
                patch(row.key, (current) => ({ ...current, provider: row.provider, settings }))
              }
              onProvider={(provider) => patch(row.key, (current) => ({ ...current, provider }))}
            />
          )}
        </fieldset>
      ))}
      {rows.length < MAX_CANDIDATES ? (
        <div>
          <button
            type="button"
            class="btn"
            disabled={busy}
            onClick={() => {
              const key = nextKey.current;
              nextKey.current += 1;
              setRows((list) => [...list, { key, provider: 'claude', settings: {} }]);
            }}
          >
            案を足す
          </button>
        </div>
      ) : null}
      <div class="launch-grid">
        <label>
          同時に動かす数
          <select
            class="text-input"
            value={String(Math.min(parallel, rows.length))}
            disabled={busy}
            onChange={(e) => setParallel(Number(e.currentTarget.value))}
          >
            {rows.map((row, index) => (
              <option key={row.key} value={String(index + 1)}>
                {index + 1}
              </option>
            ))}
          </select>
        </label>
        <label>
          合計トークンの上限（空なら無し）
          <input
            class="text-input"
            inputMode="numeric"
            value={limit}
            disabled={busy}
            aria-invalid={limitInvalid}
            onInput={(e) => setLimit(e.currentTarget.value)}
          />
        </label>
      </div>
      <p class="notice">
        上限に届くと、待っている案を始めません。動いている案は止まらないため、合計は上限を超えることがあります。
      </p>
      <label>
        受入の確認コマンド（全案に共通。空なら確認しない）
        <input
          class="text-input"
          placeholder="npm test"
          value={command}
          disabled={busy}
          onInput={(e) => setCommand(e.currentTarget.value)}
        />
      </label>
      <p class="notice">
        新しい作業フォルダーには、node_modulesなどGitの管理外のファイルがありません。必要なら、準備もコマンドに含めてください（例:
        npm ci &amp;&amp; npm test）。
      </p>
      {limitInvalid ? <p class="error">上限は1以上の整数にしてください。</p> : null}
      {error === undefined ? null : (
        <p class="error" role="alert">
          {error}
        </p>
      )}
      <div class="actions">
        <button type="submit" class="btn primary" disabled={blocked}>
          案を作る…
        </button>
      </div>
    </form>
  );
}

function Comparison(props: {
  comparison: ComparisonView;
  busy: boolean;
  onAct: (request: CandidateRequest) => void;
  onPrepare: (candidateId: string) => void;
  onOpen: (provider: CandidateProvider, threadId: string) => void;
}): JSX.Element {
  const { comparison, busy } = props;
  const { id, candidates, command } = comparison;
  const verifying = candidates.some((candidate) => candidate.verifying);
  const hasStopped = candidates.some((candidate) => candidate.state === 'stopped');
  return (
    <section class="candidate-detail" aria-label="案の一覧">
      <details>
        <summary>課題と条件</summary>
        <pre class="candidate-text">{comparison.prompt}</pre>
        <div>適用先: {comparison.root}</div>
        <div>
          基点: {comparison.base.slice(0, 12)}・同時に{comparison.parallel}
          個まで・合計トークンの上限{' '}
          {comparison.tokenLimit === undefined ? '無し' : formatTokens(comparison.tokenLimit)}
        </div>
        <div>受入の確認: {command ?? '無し'}</div>
      </details>
      {comparison.paused ? (
        <p class="warn" role="alert">
          ウィンドウを読み込み直したため、待っている案の開始を止めています。{' '}
          <button
            type="button"
            class="btn"
            disabled={busy}
            onClick={() => props.onAct({ kind: 'resume', id })}
          >
            続ける
          </button>
        </p>
      ) : null}
      <div class="candidate-scroll">
        <table>
          <thead>
            <tr>
              <th>案</th>
              <th>状態</th>
              <th>差分</th>
              <th>受入</th>
              <th>利用量</th>
              <th>時間</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            {candidates.map((candidate) => (
              <CandidateRow
                key={candidate.id}
                candidate={candidate}
                hasCommand={command !== undefined}
                busy={busy || verifying}
                onPrepare={() => props.onPrepare(candidate.id)}
                onOpen={props.onOpen}
              />
            ))}
          </tbody>
        </table>
      </div>
      <div class="launch-row">
        {command === undefined ? null : verifying ? (
          <button
            type="button"
            class="btn"
            disabled={busy}
            onClick={() => props.onAct({ kind: 'stopVerify', id })}
          >
            受入の確認を止める
          </button>
        ) : (
          <button
            type="button"
            class="btn"
            disabled={busy || !hasStopped}
            onClick={() => props.onAct({ kind: 'verify', id })}
          >
            受入を確認…
          </button>
        )}
        <button
          type="button"
          class="btn"
          disabled={busy || verifying || !hasStopped}
          onClick={() => props.onAct({ kind: 'inspect', id })}
        >
          差分を読み直す
        </button>
        <button
          type="button"
          class="btn"
          disabled={busy || verifying}
          onClick={() => props.onAct({ kind: 'forget', id })}
        >
          一覧から外す…
        </button>
      </div>
    </section>
  );
}

function stateText({ state, needsReply }: CandidateView): string {
  switch (state) {
    case 'waiting':
      return '順番待ち';
    case 'starting':
      return '開始中';
    case 'running':
      if (needsReply === undefined) return '実行中（承認・回答待ちかは不明）';
      return needsReply ? '承認・回答待ち' : '実行中';
    case 'stopped':
      return '停止';
    case 'skipped':
      return '上限に届いたため未実行';
    case 'failed':
      return '開始に失敗';
  }
}

function verdictText({ verdict, verifying }: CandidateView, hasCommand: boolean): string {
  if (verdict === undefined) return verifying ? '確認中…' : hasCommand ? '未確認' : '—';
  const outcome =
    verdict.outcome === 'pass'
      ? '合格'
      : verdict.outcome === 'fail'
        ? `不合格（終了コード${verdict.exitCode ?? '不明'}）`
        : `判定できず（${verdict.reason ?? '理由不明'}）`;
  return verdict.stale && verdict.outcome !== 'unknown' ? `${outcome}・変更前の内容` : outcome;
}

function CandidateRow(props: {
  candidate: CandidateView;
  hasCommand: boolean;
  busy: boolean;
  onPrepare: () => void;
  onOpen: (provider: CandidateProvider, threadId: string) => void;
}): JSX.Element {
  const { candidate, busy } = props;
  const { changes, verdict, threadId, startedAt, stoppedAt } = candidate;
  return (
    <tr>
      <td>
        <strong>{candidate.label}</strong>
        {candidate.appliedAt === undefined ? null : '（適用済み）'}
        <div>
          {PROVIDER_TEXT[candidate.provider]}
          {candidate.model === '' ? null : `・${candidate.model}`}
        </div>
      </td>
      <td>
        {stateText(candidate)}
        {candidate.error === undefined ? null : <div class="error">{candidate.error}</div>}
      </td>
      <td>
        {changes === undefined ? (
          '—'
        ) : changes.count === 0 ? (
          '変更なし'
        ) : (
          <details>
            <summary>
              {changes.count}ファイル +{changes.added} −{changes.deleted}
            </summary>
            <ul>
              {changes.files.map((file) => (
                <li key={file.path}>
                  {file.path}{' '}
                  {file.added === undefined
                    ? '（バイナリ）'
                    : `+${file.added} −${file.deleted ?? 0}`}
                </li>
              ))}
            </ul>
            {changes.count > changes.files.length ? (
              <div>ほか{changes.count - changes.files.length}ファイル</div>
            ) : null}
          </details>
        )}
      </td>
      <td>
        {verdictText(candidate, props.hasCommand)}
        {verdict === undefined || verdict.output === '' ? null : (
          <details>
            <summary>出力</summary>
            <pre class="candidate-text">{verdict.output}</pre>
          </details>
        )}
      </td>
      <td>
        {candidate.tokens === undefined ? '記録なし' : `${formatTokens(candidate.tokens)} tokens`}
        {candidate.costUsd === undefined ? (
          candidate.provider === 'antigravity' ? (
            <div>費用: 不明</div>
          ) : null
        ) : (
          <div>{formatCost(candidate.costUsd)}</div>
        )}
      </td>
      <td>
        {startedAt === undefined ? '—' : formatElapsed((stoppedAt ?? Date.now()) - startedAt)}
      </td>
      <td>
        <div class="launch-row">
          <button
            type="button"
            class="btn"
            disabled={threadId === undefined}
            aria-label={`${candidate.label}の会話を見る`}
            onClick={() => threadId !== undefined && props.onOpen(candidate.provider, threadId)}
          >
            会話
          </button>
          <button
            type="button"
            class="btn"
            disabled={busy || candidate.state !== 'stopped'}
            aria-label={`${candidate.label}の適用を準備`}
            onClick={props.onPrepare}
          >
            適用の準備
          </button>
        </div>
        {candidate.cwd === undefined ? null : <div class="candidate-path">{candidate.cwd}</div>}
      </td>
    </tr>
  );
}

function Preparation(props: {
  preparation: CandidatePreparation;
  root: string;
  busy: boolean;
  onApply: () => void;
  onCancel: () => void;
}): JSX.Element {
  const { preparation, busy } = props;
  const { blocked, warnings, changes } = preparation;
  return (
    <section class="candidate-detail" aria-label="適用の準備">
      <h3>
        案{preparation.candidateId}の適用（{changes.count}ファイル）
      </h3>
      <div>適用先: {props.root}</div>
      {blocked === undefined ? null : (
        <pre class="candidate-text error" role="alert">
          {blocked}
        </pre>
      )}
      {warnings.length === 0 ? null : (
        <ul class="warn">
          {warnings.map((warning) => (
            <li key={warning}>{warning}</li>
          ))}
        </ul>
      )}
      <DiffView diff={preparation.diff} empty="変更はありません。" />
      {preparation.truncated ? (
        <p class="warn">
          差分が大きいため、途中までを表示しています。適用すると、表示していない分も書き込みます。
        </p>
      ) : null}
      <div class="launch-row">
        <button
          type="button"
          class="btn primary"
          disabled={busy || blocked !== undefined}
          onClick={props.onApply}
        >
          この案を適用…
        </button>
        <button type="button" class="btn" disabled={busy} onClick={props.onCancel}>
          取りやめる
        </button>
      </div>
    </section>
  );
}
