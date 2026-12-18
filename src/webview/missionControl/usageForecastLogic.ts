import type { UsageCli } from '../../provider/turnUsageReport';
import type {
  CostEstimate,
  ForecastRange,
  TokenEstimate,
  UsageForecast,
  UsageForecastItem,
} from '../../view/usageForecast';
import { MIN_FORECAST_SAMPLES } from '../../view/usageForecast';
import { oneLine } from './globalLogic';
import { formatCost, formatTokenCount } from './tokenHistoryLogic';

/** 「終了時の見込み」（Issue #2440）の表示用の整形。 */

const TITLE_MAX_CHARS = 60;
const MODEL_MAX_CHARS = 80;
const ID_HEAD_CHARS = 8;

const CLI_LABELS: Record<UsageCli, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  antigravity: 'Antigravity',
};

/** 会話の名前を引くための、Mission Controlの状態にある会話の一覧の1行。 */
export interface ConversationTitle {
  provider: string;
  threadId: string;
  title: string;
}

/**
 * 会話の名前。CLIと会話IDの一致でタイトルを引き、無ければCLI名と会話IDの先頭8文字。
 * タイトルは外部由来なので1行にして長さを切る。
 */
export function conversationName(
  cli: UsageCli,
  conversation: string,
  titles: readonly ConversationTitle[],
): string {
  const found = titles.find((t) => t.provider === cli && t.threadId === conversation);
  const title = found === undefined ? '' : oneLine(found.title, TITLE_MAX_CHARS);
  return title !== ''
    ? title
    : `${CLI_LABELS[cli]} ${oneLine(conversation, 200).slice(0, ID_HEAD_CHARS)}`;
}

export function formatEstimatedAt(ms: number): string {
  return new Date(ms).toLocaleString('ja-JP', { hour12: false });
}

function signed(value: number, format: (n: number) => string): string {
  const text = format(Math.abs(value));
  return value > 0 ? `+${text}` : value < 0 ? `-${text}` : text;
}

function tokenRange(range: ForecastRange): string {
  return `${formatTokenCount(range.median)}（${formatTokenCount(range.q1)}〜${formatTokenCount(range.q3)}）`;
}

function costRange(currency: string, range: ForecastRange): string {
  return `${formatCost(currency, range.median)}（${formatCost(currency, range.q1)}〜${formatCost(currency, range.q3)}）`;
}

/** トークンの見込み。出せないときは理由。 */
export function describeTokenEstimate(estimate: TokenEstimate): string {
  switch (estimate.kind) {
    case 'forecast':
      return tokenRange(estimate.range);
    case 'insufficient':
      return `出せません（似た会話が${String(estimate.sampleSize)}件で、${String(MIN_FORECAST_SAMPLES)}件に足りません）`;
    case 'noUsage':
      return '出せません（利用量を取れていません）';
  }
}

/** 費用の見込み。出せないときは理由。 */
export function describeCostEstimate(estimate: CostEstimate): string {
  switch (estimate.kind) {
    case 'forecast':
      return costRange(estimate.currency, estimate.range);
    case 'insufficient':
      return `出せません（似た会話が${String(estimate.sampleSize)}件で、${String(MIN_FORECAST_SAMPLES)}件に足りません）`;
    case 'noPrice':
      return '出せません（単価不明。費用の分からないターンがあります）';
    case 'mixedCurrency':
      return '出せません（費用が複数の通貨にまたがります）';
    case 'noUsage':
      return '出せません（利用量を取れていません）';
  }
}

export function describeActualTokens(forecast: UsageForecast): string {
  return forecast.tokens.kind === 'noUsage' ? '—' : formatTokenCount(forecast.actualTokens);
}

export function describeActualCost(estimate: CostEstimate): string {
  return estimate.kind === 'forecast' || estimate.kind === 'insufficient'
    ? formatCost(estimate.currency, estimate.actual)
    : '—';
}

/** 予測に使った事例の件数。トークンと費用は別々に数える。 */
export function describeSamples(forecast: UsageForecast): string {
  const tokens =
    forecast.tokens.kind === 'noUsage' ? '—' : `${String(forecast.tokens.sampleSize)}件`;
  const cost =
    forecast.cost.kind === 'forecast' || forecast.cost.kind === 'insufficient'
      ? `${String(forecast.cost.sampleSize)}件`
      : '—';
  return `トークン${tokens} / 費用${cost}`;
}

/** 実績に含んでいないターン・暫定値のターンの注記。 */
export function describeTurnNotes(forecast: UsageForecast): string[] {
  const notes = [`${String(forecast.k)}ターン`];
  if (forecast.model !== undefined)
    notes.push(`基準のモデル: ${oneLine(forecast.model, MODEL_MAX_CHARS)}`);
  if (forecast.missingTurns > 0) {
    notes.push(`利用量を取れず実績に含まないターン: ${String(forecast.missingTurns)}`);
  }
  if (forecast.provisionalTurns > 0) {
    notes.push(`途中で切れた暫定値のターン: ${String(forecast.provisionalTurns)}`);
  }
  return notes;
}

/** 実績−予測の中央値。範囲内だったかも添える。 */
function describeDiff(actual: number, range: ForecastRange, format: (n: number) => string): string {
  const diff = signed(actual - range.median, format);
  const where =
    actual < range.q1 ? '範囲より少なかった' : actual > range.q3 ? '範囲より多かった' : '範囲内';
  return `${diff}（${where}）`;
}

export interface ForecastRowView {
  key: string;
  name: string;
  state: 'active' | 'ended';
  stateLabel: string;
  actualTokens: string;
  tokenForecast: string;
  actualCost: string;
  costForecast: string;
  samples: string;
  estimatedAt: string;
  /** 終わった会話の、トークンの実績と予測の差。進行中と、予測を出せなかった会話は`—`。 */
  tokenDiff: string;
  /** 費用の差。費用の予測を出せなかった会話は`—`。 */
  costDiff: string;
  notes: string[];
}

export function describeItem(
  item: UsageForecastItem,
  titles: readonly ConversationTitle[],
): ForecastRowView {
  const base = item.state === 'active' ? item.forecast : item.last;
  const key = JSON.stringify([base.cli, base.account, base.conversation]);
  const name = conversationName(base.cli, base.conversation, titles);
  if (item.state === 'active') {
    const f = item.forecast;
    return {
      key,
      name,
      state: 'active',
      stateLabel: '進行中',
      actualTokens: describeActualTokens(f),
      tokenForecast: describeTokenEstimate(f.tokens),
      actualCost: describeActualCost(f.cost),
      costForecast: describeCostEstimate(f.cost),
      samples: describeSamples(f),
      estimatedAt: formatEstimatedAt(f.estimatedAt),
      tokenDiff: '—',
      costDiff: '—',
      notes: describeTurnNotes(f),
    };
  }
  // 終わった会話: 見込みは最初に出せた保存行（無ければ最後の保存行の理由）、実績は数え直した値
  const predicted = item.first ?? item.last;
  const final = item.final;
  const tokenDiff =
    predicted.tokens.kind === 'forecast' && final.tokens.kind !== 'noUsage'
      ? describeDiff(final.actualTokens, predicted.tokens.range, formatTokenCount)
      : '—';
  const finalCost = final.cost;
  const predictedCost = predicted.cost;
  const costDiff =
    predictedCost.kind === 'forecast' &&
    (finalCost.kind === 'forecast' || finalCost.kind === 'insufficient') &&
    finalCost.currency === predictedCost.currency
      ? describeDiff(finalCost.actual, predictedCost.range, (n) =>
          formatCost(predictedCost.currency, n),
        )
      : '—';
  return {
    key,
    name,
    state: 'ended',
    stateLabel: '終了',
    actualTokens: describeActualTokens(final),
    tokenForecast: describeTokenEstimate(predicted.tokens),
    actualCost: describeActualCost(final.cost),
    costForecast: describeCostEstimate(predicted.cost),
    samples: describeSamples(predicted),
    estimatedAt: formatEstimatedAt(predicted.estimatedAt),
    tokenDiff,
    costDiff,
    notes: describeTurnNotes(final),
  };
}

/** 省いた会話の数の注記。無ければ空。 */
export function describeOmitted(omitted: { active: number; ended: number }): string {
  const parts: string[] = [];
  if (omitted.active > 0) parts.push(`進行中の会話${String(omitted.active)}件`);
  if (omitted.ended > 0) parts.push(`終わった会話${String(omitted.ended)}件`);
  return parts.length === 0 ? '' : `新しい順に表示しています。省いた会話: ${parts.join('、')}`;
}
