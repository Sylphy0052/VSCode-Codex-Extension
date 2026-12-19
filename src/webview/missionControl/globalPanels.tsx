import { useEffect, useRef, useState } from 'preact/hooks';
import type { JSX } from 'preact';
import type { ChatUsageMetric } from '../../provider/chatUsageMetrics';
import { SpanExportSection } from './spanExport';
import type { Bridge } from './bridge';
import {
  activeSavedFilter,
  formatCapturedAt,
  formatCostTotal,
  formatUsageProjection,
  formatUsageSummary,
  formatUsageWindow,
  isUsageLimited,
  oneLine,
  totalCost,
} from './globalLogic';
import { keyLabelFor } from './keys';
import type { McFilter } from './logic';
import type {
  McBooleanPrefKey,
  McChatUsage,
  McChatUsageRow,
  McNumberPrefKey,
  McPrefs,
  McProviderHealth,
  McSavedFilter,
  McSession,
  McUsage,
  McUsageSource,
} from './protocol';

/**
 * ヘッダの費用・利用枠と、MCの設定・絞り込みの保存のダイアログ（Issue #2162）。
 */

/** 拡張ホストの`MAX_FILTER_NAME_CHARS`（`missionControlPrefs.ts`）に合わせる。 */
const MAX_FILTER_NAME_CHARS = 40;
/**
 * 分数の設定の範囲（`package.json`の`agent.missionControl.stallMinutes`・`replyWaitMinutes`。
 * 返事待ちはIssue #2171）。
 */
const MINUTES_MIN = 1;
const MINUTES_MAX = 1440;

const MINUTES_PREF_ROWS: ReadonlyArray<readonly [McNumberPrefKey, string]> = [
  ['missionControl.stallMinutes', '停滞とみなす分数'],
  ['missionControl.replyWaitMinutes', '返事待ちを強調する分数'],
];

function isValidMinutes(text: string): boolean {
  const value = Number(text);
  return (
    text.trim() !== '' && Number.isInteger(value) && value >= MINUTES_MIN && value <= MINUTES_MAX
  );
}

const PROVIDER_USAGE: ReadonlyArray<readonly ['codex' | 'claude', string]> = [
  ['codex', 'Codex'],
  ['claude', 'Claude Code'],
];

export function McHeader(props: {
  sessions: readonly McSession[];
  usage: McUsage | undefined;
  now: number;
  savedFilters: readonly McSavedFilter[];
  filter: McFilter;
  onUsage: () => void;
  onPrefs: () => void;
  /** 無ければ「設定の同期」を出さない（ブラウザー版は許可表で拒否されるため）。 */
  onConfigSync: (() => void) | undefined;
  onSaveFilter: () => void;
  /** 要約の区画（Issue #2518）。 */
  summary: JSX.Element;
}): JSX.Element {
  const cost = formatCostTotal(totalCost(props.sessions));
  const active = activeSavedFilter(props.savedFilters, props.filter);
  return (
    <header class="mc-header" aria-label="要約と費用・利用枠">
      {props.summary}
      <button
        type="button"
        class="mc-header-usage"
        onClick={props.onUsage}
        title={`費用・利用枠と提供元の状態（${keyLabelFor('usage') ?? ''}）`}
        data-key-label={keyLabelFor('usage')}
      >
        <span class="mc-header-item" data-usage="cost">
          <span class="notice">費用</span> {cost}
        </span>
        {PROVIDER_USAGE.map(([provider, label]) => {
          const source = props.usage?.[provider];
          return (
            <span
              key={provider}
              class={isUsageLimited(source) ? 'mc-header-item limited' : 'mc-header-item'}
              data-usage={provider}
            >
              <span class="notice">{label}</span> {formatUsageSummary(source, props.now)}
            </span>
          );
        })}
      </button>
      <span class="mc-header-filter" data-saved-filter={active === undefined ? '' : 'active'}>
        <span class="notice">絞り込み</span>{' '}
        {active === undefined
          ? props.savedFilters.length === 0
            ? '保存なし'
            : `保存${String(props.savedFilters.length)}件（${keyLabelFor('savedFilter') ?? ']'}で切替）`
          : oneLine(active.name, MAX_FILTER_NAME_CHARS)}
      </span>
      <button
        type="button"
        class="btn"
        onClick={props.onSaveFilter}
        title={`今の絞り込みを保存（${keyLabelFor('saveFilter') ?? ''}）`}
        data-key-label={keyLabelFor('saveFilter')}
      >
        絞り込みを保存
      </button>
      <button
        type="button"
        class="btn"
        onClick={props.onPrefs}
        title={`Mission Controlの設定（${keyLabelFor('prefs') ?? ''}）`}
        data-key-label={keyLabelFor('prefs')}
      >
        設定
      </button>
      {props.onConfigSync === undefined ? null : (
        <button
          type="button"
          class="btn"
          onClick={props.onConfigSync}
          title="3つのCLIの間でMCPサーバーとスキルを同期"
        >
          設定の同期
        </button>
      )}
    </header>
  );
}

export function UsageDialog(props: {
  bridge: Bridge;
  sessions: readonly McSession[];
  usage: McUsage | undefined;
  chatUsage: McChatUsage | undefined;
  now: number;
  onClose: () => void;
  /** 利用枠の推移グラフへ切り替える（Issue #2176）。 */
  onHistory: () => void;
}): JSX.Element {
  const total = totalCost(props.sessions);
  return (
    <div class="help" role="dialog" aria-label="費用と利用枠">
      <div class="help-box usage-detail">
        <h2>費用と利用枠</h2>
        <h3>費用（開いているセッションの合計）</h3>
        <p data-usage-detail="cost">{formatCostTotal(total)}</p>
        <p class="notice">
          費用はClaude
          Codeのセッションだけ、トークン数はCodexのセッションだけが持ちます。閉じたセッションの分は含みません。
        </p>
        <h3>提供元の状態</h3>
        <p class="notice">
          確認を押すと、選んだ提供元の公式情報を取得します。提供元全体の発表で、個別のCLIの稼働状況とは異なる場合があります。
        </p>
        <table>
          <thead>
            <tr>
              <th>接続先・公式情報</th>
              <th>最終確認時の状態</th>
              <th>最終確認</th>
              <th>取得結果</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            <HealthRow bridge={props.bridge} sourceId="claude" label="Claude Code" />
            <HealthRow bridge={props.bridge} sourceId="codex" label="Codex" />
            <HealthRow bridge={props.bridge} sourceId="antigravity" label="Antigravity" />
          </tbody>
        </table>
        <ChatUsageDetails usage={props.chatUsage} />
        {PROVIDER_USAGE.map(([provider, label]) => (
          <UsageSourceDetail
            key={provider}
            label={label}
            source={props.usage?.[provider]}
            now={props.now}
          />
        ))}
        <p class="notice">
          利用枠はステータスバーと同じ値です。Claude
          Codeはチャット画面を開いている間に届いた値だけを出します。
        </p>
        <div class="actions">
          <button
            type="button"
            class="btn"
            onClick={props.onHistory}
            data-key-label={keyLabelFor('usageHistory')}
          >
            推移グラフ（{keyLabelFor('usageHistory') ?? ''}）
          </button>
          <button type="button" class="btn" onClick={props.onClose}>
            閉じる（Esc）
          </button>
        </div>
      </div>
    </div>
  );
}

const CHAT_USAGE_COLUMNS = [
  ['totalInput', '総入力'],
  ['input', '非キャッシュ入力'],
  ['cacheRead', 'キャッシュ読取'],
  ['cacheWrite', 'キャッシュ書込'],
  ['output', '出力'],
  ['waitMs', '待ち（ms）'],
  ['runMs', '実行（ms）'],
] as const satisfies ReadonlyArray<readonly [ChatUsageMetric, string]>;

const CHAT_USAGE_LABELS: Readonly<Record<string, string>> = {
  sessionPurpose: '目的要約',
  endSummary: '終了時要約',
  goalDraft: 'ゴール案',
  advisor: 'ループの助言',
  evaluator: 'ゴール判定',
  other: 'その他',
};

function ChatUsageDetails({ usage }: { usage: McChatUsage | undefined }): JSX.Element {
  return (
    <section>
      <h3>処理別の利用量</h3>
      {usage === undefined ? (
        <p class="notice">処理別の計測データを取得できません。</p>
      ) : (
        <>
          <p class="notice">
            開いているウィンドウの起動後の記録です。トークン数と時間は取得できた値の合計です。
          </p>
          {usage.unavailableWindows > 0 ? (
            <p class="notice">
              旧版などで集計を取得できないウィンドウ {usage.unavailableWindows}件
            </p>
          ) : null}
          <div class="chat-usage-table">
            <table aria-label="処理別の利用量">
              <thead>
                <tr>
                  <th scope="col">処理</th>
                  <th scope="col">記録</th>
                  <th scope="col">起動</th>
                  <th scope="col">再試行</th>
                  {CHAT_USAGE_COLUMNS.map(([key, label]) => (
                    <th scope="col" key={key}>
                      {label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {usage.rows.map((row) => (
                  <tr key={`${row.kind}:${row.purpose}`}>
                    <th scope="row">
                      {row.kind === 'main'
                        ? '会話'
                        : row.purpose === ''
                          ? '補助処理の合計'
                          : (CHAT_USAGE_LABELS[row.purpose] ?? 'その他')}
                    </th>
                    <td>{row.records}</td>
                    <td>{row.kind === 'aux' ? row.launches : '—'}</td>
                    <td>{row.kind === 'aux' ? row.retries : '—'}</td>
                    {CHAT_USAGE_COLUMNS.map(([key]) => (
                      <td key={key}>{formatChatUsageMeasurement(row, key)}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </section>
  );
}

function formatChatUsageMeasurement(row: McChatUsageRow, key: ChatUsageMetric): string {
  const time = key === 'waitMs' || key === 'runMs';
  if (time && row.kind === 'main') {
    return '—';
  }
  const samples = time ? row.records : row.records - row.skipped;
  const { known, missing } = row.metrics[key];
  if (samples === 0) {
    return '—';
  }
  if (missing >= samples) {
    return `欠測${missing}件`;
  }
  const total = known.toLocaleString('ja-JP');
  return missing === 0 ? total : `${total}（欠測${missing}件）`;
}

function UsageSourceDetail(props: {
  label: string;
  source: McUsageSource | undefined;
  now: number;
}): JSX.Element {
  const { source } = props;
  const captured = formatCapturedAt(source, props.now);
  return (
    <section data-usage-detail={props.label}>
      <h3>
        {props.label}の利用枠
        {captured === '' ? null : <span class="notice">（{captured}）</span>}
      </h3>
      {source === undefined || source.windows.length === 0 ? (
        <p class="notice">取得できない（まだ値が届いていません）</p>
      ) : (
        <ul>
          {source.windows.map((w, i) => {
            const projection = formatUsageProjection(w, props.now);
            return (
              <li key={String(i)} class={w.limited ? 'limited' : undefined}>
                {formatUsageWindow(w, props.now)}
                {projection === '' ? null : (
                  <span class="notice" data-usage-projection="">
                    {' '}
                    {projection}
                  </span>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {source?.plan === undefined ? null : (
        <p class="notice">プラン: {oneLine(source.plan, MAX_FILTER_NAME_CHARS)}</p>
      )}
    </section>
  );
}

const BOOLEAN_PREF_ROWS: ReadonlyArray<readonly [McBooleanPrefKey, string]> = [
  ['notifications.approvalPending', '承認待ち・質問で止まったら通知する'],
  ['notifications.turnComplete', 'ターンが終わったら通知する'],
  ['notifications.sound.enabled', '通知音を鳴らす'],
  ['notifications.sound.turnComplete', '音: ターンが終わったとき'],
  ['notifications.sound.approvalPending', '音: 承認待ち・質問で止まったとき'],
  ['notifications.sound.handoff', '音: 自動引き継ぎの確認が出たとき'],
  ['notifications.sound.onlyWhenHidden', '音: タブが見えているときは鳴らさない'],
];

export function PrefsDialog(props: {
  bridge: Bridge;
  prefs: McPrefs | undefined;
  onClose: () => void;
  onDone: (message: string) => void;
}): JSX.Element {
  const { bridge, prefs } = props;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const [minutes, setMinutes] = useState<Record<McNumberPrefKey, string>>(() => ({
    'missionControl.stallMinutes':
      prefs === undefined ? '' : String(prefs['missionControl.stallMinutes']),
    'missionControl.replyWaitMinutes':
      prefs === undefined ? '' : String(prefs['missionControl.replyWaitMinutes']),
  }));
  const firstRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    firstRef.current?.focus();
  }, []);

  if (prefs === undefined) {
    return (
      <div class="help" role="dialog" aria-label="Mission Controlの設定">
        <div class="help-box">
          <h2>Mission Controlの設定</h2>
          <p class="notice">この版の拡張機能からは設定を読めません。</p>
          <div class="actions">
            <button type="button" class="btn" onClick={props.onClose}>
              閉じる（Esc）
            </button>
          </div>
        </div>
      </div>
    );
  }

  const send = (key: Parameters<Bridge['setPref']>[0], value: boolean | number): void => {
    setBusy(true);
    setError(undefined);
    void bridge.setPref(key, value).then((result) => {
      setBusy(false);
      if (!result.ok) {
        setError(result.error ?? '設定を変えられませんでした');
        return;
      }
      props.onDone('設定を変えました');
    });
  };

  // 変えた分数だけを、1件ずつ順に送る（返事待ちの分数はIssue #2171）
  const minutesValid = MINUTES_PREF_ROWS.every(([key]) => isValidMinutes(minutes[key]));
  const minutesChanged = MINUTES_PREF_ROWS.filter(
    ([key]) => Number(minutes[key]) !== prefs[key],
  ).map(([key]) => key);
  const submitMinutes = (e: Event): void => {
    e.preventDefault();
    if (!minutesValid || busy || minutesChanged.length === 0) {
      return;
    }
    setBusy(true);
    setError(undefined);
    void (async () => {
      for (const key of minutesChanged) {
        const result = await bridge.setPref(key, Number(minutes[key]));
        if (!result.ok) {
          setBusy(false);
          setError(result.error ?? '設定を変えられませんでした');
          return;
        }
      }
      setBusy(false);
      props.onDone('設定を変えました');
    })();
  };

  return (
    <div class="help" role="dialog" aria-label="Mission Controlの設定">
      <form class="help-box" onSubmit={submitMinutes}>
        <h2>Mission Controlの設定</h2>
        {MINUTES_PREF_ROWS.map(([key, label], index) => (
          <label key={key} class="check" data-pref={key}>
            {label}（{String(MINUTES_MIN)}〜{String(MINUTES_MAX)}）
            <input
              {...(index === 0 ? { ref: firstRef } : {})}
              class="text-input"
              type="number"
              min={MINUTES_MIN}
              max={MINUTES_MAX}
              step={1}
              aria-label={label}
              value={minutes[key]}
              disabled={busy}
              onInput={(e) => {
                const value = (e.currentTarget as HTMLInputElement).value;
                setMinutes((prev) => ({ ...prev, [key]: value }));
              }}
            />
          </label>
        ))}
        <div class="actions">
          <button
            type="submit"
            class="btn primary"
            disabled={busy || !minutesValid || minutesChanged.length === 0}
          >
            分数を変える（Enter）
          </button>
        </div>
        <h3>通知</h3>
        {BOOLEAN_PREF_ROWS.map(([key, label]) => (
          <label key={key} class="check" data-pref={key}>
            <input
              type="checkbox"
              checked={prefs[key]}
              disabled={busy}
              onChange={(e) => send(key, (e.currentTarget as HTMLInputElement).checked)}
            />
            {label}
          </label>
        ))}
        <p class="notice">
          チェックを変えるとすぐに設定へ書きます（ユーザー設定。ワークスペースに値があればそちら）。音のファイルと再生コマンドは設定エディタで変えてください。
        </p>
        <SpanExportSection bridge={bridge} />
        {error === undefined ? null : (
          <p class="error" role="alert">
            {error}
          </p>
        )}
        <div class="actions">
          <button type="button" class="btn" disabled={busy} onClick={props.onClose}>
            閉じる（Esc）
          </button>
        </div>
      </form>
    </div>
  );
}

export function SaveFilterDialog(props: {
  bridge: Bridge;
  filter: McFilter;
  savedFilters: readonly McSavedFilter[];
  toSpec: (filter: McFilter) => Parameters<Bridge['saveFilter']>[1];
  onClose: () => void;
  onDone: (message: string) => void;
}): JSX.Element {
  const { bridge } = props;
  const current = activeSavedFilter(props.savedFilters, props.filter);
  const [name, setName] = useState(current?.name ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  const normalized = oneLine(name, MAX_FILTER_NAME_CHARS * 2);
  const invalid = normalized === '' || [...normalized].length > MAX_FILTER_NAME_CHARS;
  const overwrite = props.savedFilters.some((f) => f.name === normalized);
  const submit = (e: Event): void => {
    e.preventDefault();
    if (invalid || busy) {
      return;
    }
    setBusy(true);
    setError(undefined);
    void bridge.saveFilter(normalized, props.toSpec(props.filter)).then((result) => {
      setBusy(false);
      if (!result.ok) {
        setError(result.error ?? '絞り込みを保存できませんでした');
        return;
      }
      props.onDone(`絞り込み「${normalized}」を保存しました`);
    });
  };

  return (
    <div class="help" role="dialog" aria-label="絞り込みの保存">
      <form class="help-box" onSubmit={submit}>
        <h2>今の絞り込みに名前を付けて保存</h2>
        <input
          ref={inputRef}
          class="text-input"
          type="text"
          aria-label="絞り込みの名前"
          maxLength={MAX_FILTER_NAME_CHARS}
          value={name}
          onInput={(e) => setName((e.currentTarget as HTMLInputElement).value)}
        />
        <p class="notice">
          {overwrite ? '同じ名前の絞り込みを上書きします。' : ''}
          保存した絞り込みは ] / [ で切り替えます。
        </p>
        {error === undefined ? null : (
          <p class="error" role="alert">
            {error}
          </p>
        )}
        <div class="actions">
          <button type="submit" class="btn primary" disabled={busy || invalid}>
            {busy ? '保存しています…' : '保存（Enter）'}
          </button>
          <button type="button" class="btn" disabled={busy} onClick={props.onClose}>
            閉じる（Esc）
          </button>
        </div>
      </form>
    </div>
  );
}

const healthErrors = {
  noSource: '確認不能（公式情報源の登録なし）',
  network: '取得失敗（通信エラー）',
  timeout: '取得失敗（タイムアウト）',
  auth: '取得失敗（認証・アクセス拒否）',
  http: '取得失敗（HTTPエラー）',
  time: '取得失敗（更新時刻が不明）',
  format: '取得失敗（状態情報の形式が不明）',
  stale: '取得失敗（前回より古い情報）',
} satisfies Record<NonNullable<McProviderHealth['fetchError']>, string>;

const healthLabels = {
  none: '障害の報告なし',
  minor: '軽微な障害',
  major: '大規模な障害',
  critical: '重大な障害',
  maintenance: 'メンテナンス中',
};

function HealthRow({
  bridge,
  sourceId,
  label,
}: {
  bridge: Bridge;
  sourceId: McProviderHealth['sourceId'];
  label: string;
}): JSX.Element {
  const [health, setHealth] = useState<McProviderHealth>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(true);
  const generation = useRef(0);

  function load(refresh: boolean): void {
    const request = ++generation.current;
    setBusy(true);
    setError(undefined);
    void bridge.providerHealth(sourceId, refresh).then((reply) => {
      if (request !== generation.current) return;
      setBusy(false);
      if (reply.ok && reply.providerHealth?.sourceId === sourceId) {
        setHealth(reply.providerHealth);
      } else {
        setError(reply.error ?? '取得失敗（応答が不正です）');
      }
    });
  }
  useEffect(() => {
    load(false);
    return () => {
      generation.current++;
    };
  }, [bridge, sourceId]);

  return (
    <tr>
      <td>
        {label}
        {health?.officialUrl && (
          <div>
            <a href={health.officialUrl}>{new URL(health.officialUrl).host}</a>
          </div>
        )}
      </td>
      <td>{health?.incident ? healthLabels[health.incident] : '未確認'}</td>
      <td>
        {health?.observedAt === undefined ? '—' : new Date(health.observedAt).toLocaleString()}
      </td>
      <td aria-live="polite">
        {busy
          ? '確認中…'
          : (error ??
            (health?.fetchError
              ? healthErrors[health.fetchError]
              : health?.observedAt === undefined
                ? '未取得'
                : '取得成功'))}
      </td>
      <td>
        {health?.fetchError !== 'noSource' && (
          <button class="btn" type="button" disabled={busy} onClick={() => load(true)}>
            {health?.fetchedAt === undefined ? '確認' : '再取得'}
          </button>
        )}
      </td>
    </tr>
  );
}
