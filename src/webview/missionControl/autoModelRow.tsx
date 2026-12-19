import { useEffect, useState } from 'preact/hooks';
import type { JSX } from 'preact';
import { formatAmount } from '../../view/formatAmount';
import type {
  McAutoModel,
  McAutoModelRecord,
  McAutoModelRequest,
  McSessionSettings,
} from './protocol';

const RECORD_LABELS: Record<McAutoModelRecord['kind'], string> = {
  use: '使用',
  stop: '送信停止',
  off: '解除',
};

function recordTitle(record: McAutoModelRecord): string {
  const cost =
    record.estimatedCost === undefined
      ? ''
      : `（見込み${formatAmount(record.estimatedCost.amount, record.estimatedCost.currency)}）`;
  return `${RECORD_LABELS[record.kind]}${record.model === undefined ? '' : `: ${record.model}`}${cost}`;
}

/**
 * モデルの自動選択（Issue #2426）。許可する2モデルと上限額を決めて有効にし、選んだ理由の履歴を見て、
 * 解除する。単価の有無は受信側が確かめ、分からなければ有効にせず理由を返す。
 */
export function AutoModelRow(props: {
  autoModel: McAutoModel;
  models: McSessionSettings['models'];
  disabled: boolean;
  onChange: (value: McAutoModelRequest | null) => void;
}): JSX.Element {
  const { settings, history } = props.autoModel;
  const [light, setLight] = useState(settings?.light ?? '');
  const [heavy, setHeavy] = useState(settings?.heavy ?? '');
  const [amount, setAmount] = useState(
    settings === undefined ? '' : String(settings.budget.amount),
  );
  const budget = settings?.budget.amount;
  // 別の画面で設定が変わったら合わせる。解除されたときは、有効にし直せるよう値を残す
  useEffect(() => {
    if (settings === undefined) return;
    setLight(settings.light);
    setHeavy(settings.heavy);
    setAmount(String(settings.budget.amount));
  }, [settings?.light, settings?.heavy, budget]);
  const parsed = Number(amount);
  const isAmountValid = amount !== '' && Number.isFinite(parsed) && parsed > 0;
  const isSameModel = light !== '' && light === heavy;
  const isReady = light !== '' && heavy !== '' && !isSameModel && isAmountValid;
  // 既定（空文字）は実際のモデルが決まらず、単価を確かめられないので選ばせない
  const models = props.models.filter((m) => m.slug !== '');
  const labelOf = (slug: string): string => models.find((m) => m.slug === slug)?.label ?? slug;
  const picker = (label: string, value: string, onPick: (slug: string) => void): JSX.Element => (
    <select
      aria-label={label}
      value={value}
      disabled={props.disabled}
      onChange={(e) => onPick(e.currentTarget.value)}
    >
      <option value="">{label}を選ぶ</option>
      {models.map((m) => (
        <option key={m.slug} value={m.slug}>
          {`${label}: ${m.label}`}
        </option>
      ))}
      {value === '' || models.some((m) => m.slug === value) ? null : (
        <option value={value}>{`${label}: ${value}（候補にありません）`}</option>
      )}
    </select>
  );
  return (
    <div class="session-auto-model" data-settings-auto-model>
      <h4>モデルの自動選択</h4>
      <p class="notice" data-auto-model-status>
        {settings === undefined
          ? '無効（手動で選んだモデルを使います）'
          : `有効 · 軽い作業用: ${labelOf(settings.light)} · 重い作業用: ${labelOf(settings.heavy)} · 1回の上限額: ${formatAmount(settings.budget.amount, settings.budget.currency)}`}
      </p>
      <p class="notice">
        手動で送る直前に、依頼の内容と上限額から2つのモデルの一方を選びます。応答中の送信、待ち行列、自動の送信では選び直しません。手動でモデルを変えると解除します。
      </p>
      <p class="notice">
        上限額は1回の依頼の見込み額と比べる値で、実際の費用を保証しません。通貨は設定「agent.missionControl.tokenPrices」の単価と同じです。
      </p>
      <div class="launch-row">
        {picker('軽い作業用', light, setLight)}
        {picker('重い作業用', heavy, setHeavy)}
        <input
          type="number"
          min={0}
          step="any"
          aria-label="1回の依頼の上限額"
          placeholder="1回の上限額"
          value={amount}
          disabled={props.disabled}
          onInput={(e) => setAmount(e.currentTarget.value)}
        />
        <button
          type="button"
          class="btn"
          data-auto-model-apply
          disabled={props.disabled || !isReady}
          onClick={() => props.onChange({ light, heavy, amount: parsed })}
        >
          {settings === undefined ? '自動選択を有効にする' : '自動選択の設定を変える'}
        </button>
        {settings === undefined ? null : (
          <button
            type="button"
            class="btn"
            data-auto-model-off
            disabled={props.disabled}
            onClick={() => props.onChange(null)}
          >
            自動選択を解除する
          </button>
        )}
      </div>
      {isSameModel ? (
        <p class="notice">軽い作業用と重い作業用には、違うモデルを選んでください。</p>
      ) : null}
      {history.length === 0 ? null : (
        <details data-auto-model-history>
          <summary>{`選択の履歴（新しい順に${history.length}件）`}</summary>
          <ul>
            {history.map((record, index) => (
              <li key={`${record.at}-${index}`}>
                <time>{new Date(record.at).toLocaleString('ja-JP')}</time> {recordTitle(record)}
                <br />
                {record.reason}
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
