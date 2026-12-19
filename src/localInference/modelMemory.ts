import { isSameDigest } from './modelState';
import type { RunningModel } from './runtime';

/**
 * モデルが使っているメモリと、解放の予定（Issue #2437）。
 *
 * - `scheduled`: 解放の予定時刻が決まっている
 * - `indefinite`: 解放の予定が無い（常駐）。保持期間を無期限にしたときの値で判断する
 * - `unknown`: 予定を読めない。推論中、解放の処理中、期限情報が無いときを見分けられない
 */
export type ModelResidency = 'scheduled' | 'indefinite' | 'unknown';

/** どのモデルの値かを表す。接続先・モデル名・版・デバイスが変われば、別の値として扱う。 */
export interface ModelMemoryKey {
  /** 接続先の識別。登録の名前ではなく、推論先のURLで比べる。 */
  endpointRef: string;
  modelId: string;
  /** デバイスを区別できる実行環境でだけ指定する。区別できなければ`undefined`。 */
  deviceId: string | undefined;
  /** モデルの中身を表す値（digest）。 */
  generation: string | undefined;
}

export interface ModelMemory extends ModelMemoryKey {
  /** 実行環境がデバイスへの割り当てとして報告した量。報告が無ければ`undefined`で、0にしない。 */
  bytes: number | undefined;
  /** 解放の予定時刻（ISO 8601）。`residency`が`scheduled`のときだけある。 */
  expiresAt: string | undefined;
  residency: ModelResidency;
}

/**
 * これより先の予定は、期限が無いものとみなす。Ollamaは保持期間が負（無期限）だと
 * `math.MaxInt64`ナノ秒（約292年）を足した時刻を返す（Ollamaのソース`api/types.go`・`server/sched.go`で確認。実機では未確認）。
 */
const INDEFINITE_AFTER_MS = 100 * 365 * 24 * 60 * 60 * 1000;

interface Expiry {
  residency: ModelResidency;
  expiresAt: string | undefined;
  time: number;
}

/**
 * 解放の予定時刻を読む。
 *
 * Ollamaは、推論が終わって空いたときに`今 + 保持期間`で予定を更新する。推論中は前の値が残り、
 * 一度も空いていなければ零時刻（`0001-01-01`）になる。過去の値と零時刻は、推論中なのか解放の
 * 処理中なのか見分けられないため、常駐とはせず`unknown`にする。
 */
function readExpiry(expiresAt: string | undefined, now: number): Expiry {
  const time = expiresAt === undefined ? Number.NaN : Date.parse(expiresAt);
  if (!Number.isFinite(time) || time <= now) {
    return { residency: 'unknown', expiresAt: undefined, time: Number.NaN };
  }
  return time - now > INDEFINITE_AFTER_MS
    ? { residency: 'indefinite', expiresAt: undefined, time }
    : // 応答の文字列をそのまま画面へ渡さず、読めた時刻だけを渡す
      { residency: 'scheduled', expiresAt: new Date(time).toISOString(), time };
}

/** 同じモデルが複数の実行単位で読み込まれているとき、1つでも読めなければ量を断定しない。 */
function sumBytes(entries: readonly RunningModel[]): number | undefined {
  let total = 0;
  for (const entry of entries) {
    if (entry.vramBytes === undefined) {
      return undefined;
    }
    total += entry.vramBytes;
  }
  // 桁あふれした合計は、画面へ渡すと`null`になり0と区別できない
  return Number.isFinite(total) ? total : undefined;
}

/** 1つでも無期限なら解放されない。それ以外は、全部の予定を読めたときだけ予定ありとする。 */
function combineResidency(expiries: readonly Expiry[]): ModelResidency {
  if (expiries.some((expiry) => expiry.residency === 'indefinite')) {
    return 'indefinite';
  }
  return expiries.every((expiry) => expiry.residency === 'scheduled') ? 'scheduled' : 'unknown';
}

/**
 * 稼働中の一覧から、指定したモデルの使用量と解放の予定を求める。
 *
 * 一覧に無い（解放済み）、版が違う、デバイスを指定したのに実行環境が区別しない、版を比べられない
 * ときは`undefined`を返す。前回の値は引き継がない。
 */
export function modelMemory(
  running: readonly RunningModel[],
  key: ModelMemoryKey,
  now: number,
): ModelMemory | undefined {
  // Ollamaの`/api/ps`はデバイス別の量を返さない。指定されたデバイスの値として答えない
  if (key.deviceId !== undefined || key.generation === undefined) {
    return undefined;
  }
  const { generation } = key;
  const entries = running.filter(
    (entry) =>
      entry.id === key.modelId &&
      entry.digest !== undefined &&
      isSameDigest(entry.digest, generation),
  );
  if (entries.length === 0) {
    return undefined;
  }
  const expiries = entries.map((entry) => readExpiry(entry.expiresAt, now));
  const residency = combineResidency(expiries);
  return {
    ...key,
    bytes: sumBytes(entries),
    // 全部が解放されるのは、いちばん遅い予定の時刻
    expiresAt:
      residency === 'scheduled'
        ? expiries.reduce((a, b) => (b.time > a.time ? b : a)).expiresAt
        : undefined,
    residency,
  };
}
