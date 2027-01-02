/** 拡張機能から使った量。期間はCLIに共通で、表はCLIごとに出す。 */
import {
  PERIODS,
  type Period,
  type Tokens,
  type UsageRow,
  type UsageTable,
  type UsageView,
} from '../../shared/spent';

/** 12.3Kか4.5Mの形。四捨五入で1000.0Kにはしない。 */
export function shortCount(count: number): string {
  if (count < 1_000) return String(count);
  if (count < 999_950) return `${(count / 1_000).toFixed(1)}K`;
  return `${(count / 1_000_000).toFixed(1)}M`;
}
/** 使っているのに$0.00とは見せない。 */
const moneyOf = (cost: number): string =>
  cost > 0 && cost < 0.005 ? '$0.01未満' : `$${cost.toFixed(2)}`;

const costOf = ({ costUsd, isCostPartial }: UsageRow): string =>
  costUsd === undefined ? '不明' : `${moneyOf(costUsd)}${isCostPartial ? ' + 不明' : ''}`;

interface PeriodsProps {
  usage: UsageView | undefined;
  period: Period;
  onChange(period: Period): void;
}
export function Periods({ usage, period, onChange }: PeriodsProps) {
  return (
    <section class="usage" aria-label="使用量">
      <div class="actions" role="group" aria-label="使用量の期間">
        <span>使用量</span>
        {(Object.keys(PERIODS) as Period[]).map((id) => (
          <button key={id} aria-pressed={id === period} onClick={() => onChange(id)}>
            {PERIODS[id].name}
          </button>
        ))}
      </div>
      <p class="small muted">拡張から使った分だけ。金額はCLIの計算で、定額のプランの請求とは違う</p>
      {usage !== undefined && 'broken' in usage && usage.broken[period] > 0 && (
        <p class="refused" role="alert">
          読めない記録が{usage.broken[period]}行あり、表に入っていない
        </p>
      )}
      {usage !== undefined && 'problem' in usage && (
        <p class="refused" role="alert">
          使用量の記録を読めない: {usage.problem}
        </p>
      )}
    </section>
  );
}

const COLUMNS = [
  { key: 'input', name: '入力' },
  { key: 'cacheRead', name: 'キャッシュ読み' },
  { key: 'cacheWrite', name: 'キャッシュ書き' },
  { key: 'output', name: '出力' },
] as const;
const inWords = (tokens: Tokens): string =>
  COLUMNS.map(({ key, name }) => `${name}${shortCount(tokens[key])}`).join('、');

const UNKNOWNS = [
  { key: 'answers', name: '応答' },
  { key: 'asked', name: '題と引き継ぎの判定' },
  { key: 'drawn', name: '画像の生成' },
] as const;

export function Usage({ table }: { table: UsageTable | undefined }) {
  if (table === undefined) return <p class="small muted">この期間の記録は無い</p>;
  const { rows, asked, drawn, unknown } = table;
  return (
    <div>
      {rows.length > 0 && (
        <div class="scroll">
          <Rows rows={rows} />
        </div>
      )}
      {rows.some(({ isCostPartial }) => isCostPartial) && (
        <p class="small">「+ 不明」は、一部の応答の金額が分からない物</p>
      )}
      {asked !== undefined && <p class="small muted">うち、題と引き継ぎの判定: {inWords(asked)}</p>}
      {drawn !== undefined && <p class="small muted">うち、画像の生成: {inWords(drawn)}</p>}
      {unknown !== undefined && (
        <p class="small">
          ほかに、量が分からない物がある:{' '}
          {UNKNOWNS.filter(({ key }) => unknown[key] > 0)
            .map(({ key, name }) => `${name}${unknown[key]}件`)
            .join('、')}
        </p>
      )}
    </div>
  );
}

function Rows({ rows }: Pick<UsageTable, 'rows'>) {
  const hasCost = rows.some(({ costUsd }) => costUsd !== undefined);
  return (
    <table>
      <thead>
        <tr>
          <th scope="col">モデル</th>
          {COLUMNS.map(({ key, name }) => (
            <th key={key} scope="col">
              {name}
            </th>
          ))}
          {hasCost && <th scope="col">金額</th>}
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr key={row.model}>
            <th scope="row">{row.model || '不明'}</th>
            {COLUMNS.map(({ key }) => (
              <td key={key}>{shortCount(row[key])}</td>
            ))}
            {hasCost && <td>{costOf(row)}</td>}
          </tr>
        ))}
      </tbody>
    </table>
  );
}
