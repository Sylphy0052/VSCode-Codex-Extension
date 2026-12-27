import { useEffect, useState } from 'preact/hooks';
import type { JSX } from 'preact';
import type { Bridge, ReplyResult } from './bridge';
import type { McSpanExport } from './protocol';
import { visibleInterval } from './visibility';

/** 送信の状態を取り直す間隔。開いている間だけ動く。 */
const REFRESH_MS = 5_000;

const ERROR_LABELS: Readonly<Record<string, string>> = {
  timeout: '送信先の応答が時間内にありませんでした',
  network: '送信先へつながりませんでした',
  rejected: '送信先が一部の記録を受け取りませんでした',
  queueFull: '送信待ちが上限を超えたため、古い記録を捨てました',
};

/** 最後の送信結果の文。 */
export function formatLastResult(status: McSpanExport): string {
  const last = status.lastResult;
  if (last === undefined) return 'まだ送信していません';
  const at = new Date(last.at).toLocaleTimeString('ja-JP');
  if (last.ok) return `${at} 成功`;
  return `${at} 失敗（${ERROR_LABELS[last.error] ?? `応答コード ${last.error.replace('http', '')}`}）`;
}

const STATE_LABELS: Readonly<Record<McSpanExport['state'], string>> = {
  disabled: '無効',
  invalidEndpoint: '送信先のURLが使えないため停止中',
  enabled: '有効',
};

/** 処理記録の出力（OpenTelemetry。Issue #2433）。Mission Controlの設定の中に出す。 */
export function SpanExportSection(props: { bridge: Bridge }): JSX.Element {
  const { bridge } = props;
  const [status, setStatus] = useState<McSpanExport | undefined>(undefined);
  /** 入力した送信先。触るまでは設定の値を出す */
  const [draft, setDraft] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);

  useEffect(() => {
    let alive = true;
    const load = (): void => {
      void bridge.spanExport().then((result) => {
        if (!alive) return;
        if (result.spanExport !== undefined) setStatus(result.spanExport);
        else setError(result.error ?? '処理記録の出力の状態を読めませんでした');
      });
    };
    load();
    const stop = visibleInterval(load, REFRESH_MS);
    return () => {
      alive = false;
      stop();
    };
  }, [bridge]);

  const endpoint = draft ?? status?.url ?? '';
  const apply = (enabled: boolean): void => {
    if (busy || (enabled && endpoint.trim() === '')) return;
    setBusy(true);
    setError(undefined);
    void bridge.setSpanExport({ enabled, endpoint }).then((result: ReplyResult) => {
      setBusy(false);
      if (result.spanExport !== undefined) setStatus(result.spanExport);
      if (!result.ok) setError(result.error ?? '設定を変えられませんでした');
    });
  };

  return (
    <section data-section="span-export">
      <h3>処理記録の出力（OpenTelemetry）</h3>
      {status === undefined ? null : (
        <>
          <label class="check">
            送信先（OTLP/HTTP）
            <input
              class="text-input"
              type="text"
              placeholder="http://localhost:4318"
              aria-label="処理記録の送信先"
              value={endpoint}
              disabled={busy}
              onInput={(e) => setDraft((e.currentTarget as HTMLInputElement).value)}
              onKeyDown={(e) => {
                // 外側のフォーム（分数の変更）を送らない
                if (e.key === 'Enter' && !e.isComposing) {
                  e.preventDefault();
                  apply(true);
                }
              }}
            />
          </label>
          <details>
            <summary>送る項目</summary>
            <ul>
              {status.items.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
            <p class="notice">{status.excluded}</p>
          </details>
          <p class="notice" role="status">
            {STATE_LABELS[status.state]}。最後の送信: {formatLastResult(status)}
            。このウィンドウで送った記録 {String(status.sent)}件、送れなかった記録{' '}
            {String(status.dropped)}件。
          </p>
          <div class="actions">
            <button
              type="button"
              class="btn"
              disabled={busy || endpoint.trim() === ''}
              onClick={() => apply(true)}
            >
              {status.state === 'disabled' ? '確認して有効にする' : '確認して送信先を変える'}
            </button>
            <button
              type="button"
              class="btn"
              disabled={busy || status.state === 'disabled'}
              onClick={() => apply(false)}
            >
              無効にする
            </button>
          </div>
        </>
      )}
      {error === undefined ? null : (
        <p class="error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
