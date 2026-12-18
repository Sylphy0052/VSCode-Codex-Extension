import { tokenCount, type TurnTokens } from '../provider/turnUsage';
import { modelUsageFromTokens, type ModelTurnUsage } from '../provider/turnUsageReport';

/** 会話の累計（モデル別）。Claude Codeの`modelUsage`・`get_usage`の`model_usage`と同じ形。 */
interface Counters {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  costUsd: number | undefined;
}

export type CumulativeModelUsage = ReadonlyMap<string, Counters>;

const COUNTER_KEYS = [
  ['input', 'inputTokens'],
  ['output', 'outputTokens'],
  ['cacheRead', 'cacheReadInputTokens'],
  ['cacheWrite', 'cacheCreationInputTokens'],
] as const;

/** 費用の引き算で出る浮動小数の誤差を丸める。 */
function roundCost(value: number): number {
  return Math.round(value * 1e9) / 1e9;
}

/**
 * `result.modelUsage`または`get_usage`の`session.model_usage`を読む。
 * オブジェクトでなければ`undefined`（累計が分からない）。空のオブジェクトは「まだ0」。
 */
export function readModelUsage(raw: unknown): CumulativeModelUsage | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return undefined;
  }
  const result = new Map<string, Counters>();
  for (const [model, value] of Object.entries(raw)) {
    if (typeof value !== 'object' || value === null) {
      continue;
    }
    const fields = value as Record<string, unknown>;
    const cost = fields['costUSD'];
    const counters: Counters = {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      costUsd: typeof cost === 'number' && Number.isFinite(cost) && cost >= 0 ? cost : undefined,
    };
    for (const [key, field] of COUNTER_KEYS) {
      counters[key] = tokenCount(fields[field]) ?? 0;
    }
    result.set(model, counters);
  }
  return result;
}

function decreased(before: Counters, after: Counters): boolean {
  return (
    COUNTER_KEYS.some(([key]) => after[key] < before[key]) ||
    (before.costUsd !== undefined && after.costUsd !== undefined && after.costUsd < before.costUsd)
  );
}

function toRow(model: string, delta: Counters): ModelTurnUsage | undefined {
  const total = delta.input + delta.output + delta.cacheRead + delta.cacheWrite;
  if (total === 0 && (delta.costUsd ?? 0) === 0) {
    return undefined;
  }
  return {
    model,
    inputTokens: delta.input,
    cachedInputTokens: delta.cacheRead,
    cacheWriteInputTokens: delta.cacheWrite,
    outputTokens: delta.output,
    totalTokens: total,
    ...(delta.costUsd === undefined ? {} : { costUsd: delta.costUsd }),
  };
}

/** 累計から直前の累計を引く。累計が減ったモデルは0へ戻ったものとして、減った後の値を使う。 */
function diff(before: CumulativeModelUsage, after: CumulativeModelUsage): ModelTurnUsage[] {
  const rows: ModelTurnUsage[] = [];
  for (const [model, current] of after) {
    const previous = before.get(model);
    if (previous === undefined || decreased(previous, current)) {
      const row = toRow(model, current);
      if (row !== undefined) rows.push(row);
      continue;
    }
    const delta: Counters = {
      input: current.input - previous.input,
      output: current.output - previous.output,
      cacheRead: current.cacheRead - previous.cacheRead,
      cacheWrite: current.cacheWrite - previous.cacheWrite,
      costUsd:
        current.costUsd === undefined || previous.costUsd === undefined
          ? undefined
          : roundCost(current.costUsd - previous.costUsd),
    };
    const row = toRow(model, delta);
    if (row !== undefined) rows.push(row);
  }
  return rows;
}

export interface MeteredTurn {
  models: ModelTurnUsage[];
  /** 起点が分からず、`result.usage`のトークンだけで数えた（費用は不明）。 */
  approximate: boolean;
}

/**
 * Claude Codeの`modelUsage`は会話の累計で、再開しても続きから増える。そのまま足すと二重計上に
 * なるため、直前の累計を引いて1ターン分にする。起点はCLIを起動するたびに取り直す。
 *
 * 実測（CLI 2.1.351）: 新しい会話の`get_usage`は`{}`、再開・分岐は親までの累計を返す。
 * `/clear`で0へ戻る。中断したターンは`usage`が0でも`modelUsage`に消費が載る。
 */
export class ModelUsageMeter {
  private baseline: CumulativeModelUsage | undefined;

  /** CLIを（再）起動したとき。以前の起点は別のプロセスの累計なので捨てる。 */
  reset(): void {
    this.baseline = undefined;
  }

  /**
   * 同じプロセスの中で会話が替わったとき（`/clear`）。新しい会話の累計は0から始まるので、
   * 古い起点（別の会話の累計）を残すと、同じモデルの最初の分を引き過ぎる。
   */
  restartFromZero(): void {
    this.baseline = new Map();
  }

  /** 起動直後の`get_usage`の応答から起点を置く。最初のターンの後に届いたものは使わない。 */
  setBaseline(raw: unknown): void {
    if (this.baseline !== undefined) {
      return;
    }
    this.baseline = readModelUsage(raw);
  }

  /** `result`の`modelUsage`と`usage`から、このターンの分を取り出す。 */
  take(rawModelUsage: unknown, usage: TurnTokens | undefined): MeteredTurn {
    const current = readModelUsage(rawModelUsage);
    const before = this.baseline;
    if (current !== undefined) {
      // 累計が減ったモデルがあれば0へ戻っている。そのとき`current`に無いモデルの古い値は
      // 別の会話の累計なので引き継がない
      const wasReset =
        before !== undefined &&
        [...current].some(([model, counters]) => {
          const previous = before.get(model);
          return previous !== undefined && decreased(previous, counters);
        });
      this.baseline = new Map([...(wasReset ? [] : (before ?? [])), ...current]);
    }
    if (current !== undefined && before !== undefined) {
      return { models: diff(before, current), approximate: false };
    }
    // 起点が分からない。モデルが1つに決まるときだけ、その名前で`usage`のトークンを数える
    const names = current === undefined ? [] : [...current.keys()];
    const model = names.length === 1 ? (names[0] ?? 'unknown') : 'unknown';
    const row = modelUsageFromTokens(model, usage);
    return { models: row === undefined ? [] : [row], approximate: true };
  }
}
