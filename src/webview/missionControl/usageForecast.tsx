import { useEffect, useState } from 'preact/hooks';
import type { JSX } from 'preact';
import type { Bridge } from './bridge';
import { oneLine } from './globalLogic';
import type { McUsageForecast } from './protocol';
import { describeItem, describeOmitted, type ConversationTitle } from './usageForecastLogic';

/**
 * 終了時の見込み（Issue #2440）。進行中の会話は、終わるときのトークン数と費用の範囲を出す。
 * 終わった会話は、最初に出せた予測と最終の実績の差を出す。表示だけに使い、作業の停止や
 * 通知の条件にはしない。利用枠の推移のダイアログに置く。
 */

type LoadState =
  | { status: 'loading' }
  | { status: 'error'; error: string }
  | { status: 'ready'; forecast: McUsageForecast };

export function UsageForecastSection(props: {
  bridge: Bridge;
  titles: readonly ConversationTitle[];
}): JSX.Element {
  const [state, setState] = useState<LoadState>({ status: 'loading' });
  useEffect(() => {
    let alive = true;
    void props.bridge.usageForecast().then((result) => {
      if (!alive) return;
      if (result.ok && result.usageForecast !== undefined) {
        setState({ status: 'ready', forecast: result.usageForecast });
      } else {
        setState({ status: 'error', error: result.error ?? '終了時の見込みを読めませんでした' });
      }
    });
    return () => {
      alive = false;
    };
  }, [props.bridge]);
  return (
    <section data-usage-forecast="section">
      <h3>終了時の見込み</h3>
      <p class="notice">
        過去の似た会話（同じCLIで、ここまでに主に使ったモデルが同じ会話）が、同じターン数から
        終わるまでに使った量を、ここまでの実績に足した見込みです。括弧内は4分の1から4分の3の範囲で、
        実績がこの範囲に入るのは半分程度が目安です。表示だけに使い、作業は止めません。
      </p>
      {state.status === 'loading' ? <p class="notice">見込みを計算しています…</p> : null}
      {state.status === 'error' ? (
        <p class="notice" data-usage-forecast="error">
          {oneLine(state.error, 200)}
        </p>
      ) : null}
      {state.status === 'ready' ? (
        <UsageForecastBody forecast={state.forecast} titles={props.titles} />
      ) : null}
    </section>
  );
}

function UsageForecastBody(props: {
  forecast: McUsageForecast;
  titles: readonly ConversationTitle[];
}): JSX.Element {
  const rows = props.forecast.items.map((item) => describeItem(item, props.titles));
  const omitted = describeOmitted(props.forecast.omitted);
  if (rows.length === 0) {
    return (
      <p class="notice" data-usage-forecast="none">
        見込みを出せる会話はまだありません。ターンが終わるたびに計算して残します。
      </p>
    );
  }
  return (
    <>
      <div class="chat-usage-table usage-forecast-table">
        <table data-usage-forecast="table">
          <thead>
            <tr>
              <th scope="col">会話</th>
              <th scope="col">実績</th>
              <th scope="col">見込み（中央値と範囲）</th>
              <th scope="col">差（実績−中央値）</th>
              <th scope="col">推定の根拠</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={`${row.state}\n${row.key}`} data-usage-forecast-state={row.state}>
                <th scope="row">
                  <div>{row.name}</div>
                  <div class="notice">{row.stateLabel}</div>
                </th>
                <td>
                  <div>トークン: {row.actualTokens}</div>
                  <div>費用: {row.actualCost}</div>
                </td>
                <td>
                  <div>トークン: {row.tokenForecast}</div>
                  <div>費用: {row.costForecast}</div>
                </td>
                <td>
                  <div>トークン: {row.tokenDiff}</div>
                  <div>費用: {row.costDiff}</div>
                </td>
                <td>
                  <div>似た会話: {row.samples}</div>
                  <div>{row.estimatedAt}に推定</div>
                  <div>{row.notes.join('。')}</div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {omitted !== '' ? (
        <p class="notice" data-usage-forecast="omitted">
          {omitted}
        </p>
      ) : null}
    </>
  );
}
