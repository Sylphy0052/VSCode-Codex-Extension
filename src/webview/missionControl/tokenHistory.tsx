import { useEffect, useState } from 'preact/hooks';
import type { JSX } from 'preact';
import type { Bridge } from './bridge';
import { oneLine } from './globalLogic';
import type { McTokenHistory } from './protocol';
import {
  defaultRange,
  defaultTimeZone,
  formatCosts,
  formatTokenCount,
  timeZoneChoices,
} from './tokenHistoryLogic';

/**
 * 期間別のトークン・費用（Issue #2432）。閉じた会話も含め、ターンごとに残した利用量を、
 * 開始日・終了日・タイムゾーンで区切って日別・モデル別に出す。利用枠の推移のダイアログに置く。
 */

const MODEL_MAX_CHARS = 80;

type LoadState =
  | { status: 'loading' }
  | { status: 'error'; error: string }
  | { status: 'ready'; history: McTokenHistory };

export function TokenHistorySection(props: { bridge: Bridge }): JSX.Element {
  const [timeZone, setTimeZone] = useState(defaultTimeZone);
  const [range, setRange] = useState(() => defaultRange(Date.now(), defaultTimeZone()));
  const [modelId, setModelId] = useState('');
  const [state, setState] = useState<LoadState>({ status: 'loading' });
  useEffect(() => {
    let alive = true;
    setState({ status: 'loading' });
    void props.bridge
      .tokenHistory({
        from: range.from,
        to: range.to,
        timeZone,
        modelId: modelId === '' ? undefined : modelId,
      })
      .then((result) => {
        if (!alive) return;
        if (result.ok && result.tokenHistory !== undefined) {
          setState({ status: 'ready', history: result.tokenHistory });
        } else {
          setState({ status: 'error', error: result.error ?? '利用量の履歴を読めませんでした' });
        }
      });
    return () => {
      alive = false;
    };
  }, [props.bridge, range.from, range.to, timeZone, modelId]);
  const models = state.status === 'ready' ? state.history.models : [];
  return (
    <section data-token-history="section">
      <h3>期間別のトークン・費用</h3>
      <div class="token-history-form">
        <label>
          開始日
          <input
            type="date"
            value={range.from}
            max={range.to}
            onChange={(e) => {
              const value = (e.currentTarget as HTMLInputElement).value;
              if (value !== '') setRange((r) => ({ ...r, from: value }));
            }}
          />
        </label>
        <label>
          終了日
          <input
            type="date"
            value={range.to}
            min={range.from}
            onChange={(e) => {
              const value = (e.currentTarget as HTMLInputElement).value;
              if (value !== '') setRange((r) => ({ ...r, to: value }));
            }}
          />
        </label>
        <label>
          タイムゾーン
          <select
            value={timeZone}
            onChange={(e) => setTimeZone((e.currentTarget as HTMLSelectElement).value)}
          >
            {timeZoneChoices(timeZone).map((zone) => (
              <option key={zone} value={zone}>
                {zone}
              </option>
            ))}
          </select>
        </label>
        <label>
          モデル
          <select
            value={modelId}
            onChange={(e) => setModelId((e.currentTarget as HTMLSelectElement).value)}
          >
            <option value="">すべて</option>
            {[...new Set([...(modelId === '' ? [] : [modelId]), ...models])].map((model) => (
              <option key={model} value={model}>
                {oneLine(model, MODEL_MAX_CHARS)}
              </option>
            ))}
          </select>
        </label>
      </div>
      {state.status === 'loading' ? <p class="notice">利用量の履歴を読んでいます…</p> : null}
      {state.status === 'error' ? (
        <p class="notice" data-token-history="error">
          {oneLine(state.error, 200)}
        </p>
      ) : null}
      {state.status === 'ready' ? <TokenHistoryBody history={state.history} /> : null}
    </section>
  );
}

function TokenHistoryBody(props: { history: McTokenHistory }): JSX.Element {
  const { history } = props;
  const { totals } = history;
  return (
    <>
      {history.coverageStart === undefined ? (
        <p class="notice" data-token-history="empty">
          記録がありません。ターンが終わるたびに残り、導入前の分は取り込みません。
        </p>
      ) : null}
      {history.uncoveredDays.length > 0 ? (
        <p class="notice" data-token-history="uncovered">
          対象外の期間: {history.uncoveredDays.join('、')}
          （記録が始まる前の分を含み、実際より少なく出ます。保存期間より前の分も同じです）
        </p>
      ) : null}
      {history.buckets.length === 0 ? (
        <p class="notice" data-token-history="none">
          この期間に残ったターンはありません。
        </p>
      ) : (
        <div class="chat-usage-table">
          <table data-token-history="table">
            <thead>
              <tr>
                <th scope="col">日</th>
                <th scope="col">モデル</th>
                <th scope="col">ターン</th>
                <th scope="col">入力</th>
                <th scope="col">キャッシュ読</th>
                <th scope="col">キャッシュ書</th>
                <th scope="col">出力</th>
                <th scope="col">合計</th>
                <th scope="col">費用</th>
              </tr>
            </thead>
            <tbody>
              {history.buckets.map((b) => (
                <tr key={`${b.day}\n${b.model}`}>
                  <th scope="row">{b.day}</th>
                  <td>{oneLine(b.model, MODEL_MAX_CHARS)}</td>
                  <td>{formatTokenCount(b.turns)}</td>
                  <td>{formatTokenCount(b.input)}</td>
                  <td>{formatTokenCount(b.cacheRead)}</td>
                  <td>{formatTokenCount(b.cacheWrite)}</td>
                  <td>{formatTokenCount(b.output)}</td>
                  <td>{formatTokenCount(b.total)}</td>
                  <td>
                    {formatCosts(b.costs)}
                    {b.unknownCostTurns > 0 ? `（不明${String(b.unknownCostTurns)}件）` : ''}
                  </td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr data-token-history="totals">
                <th scope="row">合計</th>
                <td />
                <td>{formatTokenCount(totals.turns)}</td>
                <td>{formatTokenCount(totals.input)}</td>
                <td>{formatTokenCount(totals.cacheRead)}</td>
                <td>{formatTokenCount(totals.cacheWrite)}</td>
                <td>{formatTokenCount(totals.output)}</td>
                <td>{formatTokenCount(totals.total)}</td>
                <td>{formatCosts(totals.costs)}</td>
              </tr>
            </tfoot>
          </table>
        </div>
      )}
      {totals.unknownCostTurns > 0 ? (
        <p class="notice" data-token-history="unknown-cost">
          費用を出せなかったターンが{formatTokenCount(totals.unknownCostTurns)}
          件あります（合計には足していません）。CLIが費用を返さないモデルは、設定のagent.missionControl.tokenPricesに単価を入れると換算します。
        </p>
      ) : null}
      {history.missing.turns > 0 ? (
        <p class="notice" data-token-history="missing">
          利用量を取れなかったターンが{formatTokenCount(history.missing.turns)}
          件あります（応答の途中での終了、Antigravityなど）。トークンにも費用にも入っていません。モデルの指定に関わらず数えています。
        </p>
      ) : null}
      {history.unrecordedTurns > 0 ? (
        <p class="notice" data-token-history="unrecorded">
          この起動以降、保存に失敗したターンが{formatTokenCount(history.unrecordedTurns)}
          件あります（ディスクの空きや権限を確認してください）。期間に関わらず数えていて、集計には入っていません。
        </p>
      ) : null}
      {history.unreadableFiles > 0 ? (
        <p class="notice" data-token-history="unreadable">
          読めなかった日のファイルが{formatTokenCount(history.unreadableFiles)}
          件あります。その日の分は実際より少なく出ています。
        </p>
      ) : null}
      {history.provisionalTurns > 0 ? (
        <p class="notice" data-token-history="provisional">
          途中で切れたため、最後に見えた値で数えたターンが
          {formatTokenCount(history.provisionalTurns)}件あります。
        </p>
      ) : null}
      <p class="notice">
        拡張機能の中で動かした会話の本体だけを数えます（要約などの補助の呼び出しと、端末など拡張の外の会話は含みません）。トークンの合計はキャッシュを含む入力と出力の和で、費用は通貨ごとに分けています。
      </p>
    </>
  );
}
