import { join } from 'node:path';
import type { ProviderId } from './provider/id';
import { KeyedStateFile } from './util/keyedStateFile';
import type { AutoModelSettings } from './view/autoModel';

/** 設定を持つ会話は自動選択を有効にしたものだけなので、通常の利用では届かない。 */
const MAX_ENTRIES = 10_000;
/** 会話ごとに残す履歴の件数。 */
export const AUTO_MODEL_HISTORY_MAX = 20;
const FILE_NAME = 'auto-model-sessions.json';

/** 自動選択を使える会話のCLI。Antigravityは`ProviderId`に含まれないので、ここで足す（Issue #2426）。 */
export type AutoModelProvider = ProviderId | 'antigravity';

/** 1回分の選択の記録（Issue #2426）。 */
export interface AutoModelRecord {
  /** 記録した時刻（エポックミリ秒）。 */
  at: number;
  /**
   * `use`は選んで送った、`stop`は送信を止めた、`off`は自動選択を解除した。
   */
  kind: 'use' | 'stop' | 'off';
  /** `use`で選んだモデル。 */
  model?: string;
  reason: string;
  /** `use`の見込み額。実際の費用ではない。 */
  estimatedCost?: { amount: number; currency: string };
}

/** 会話ごとの自動選択。解除した後も、履歴を見られるよう記録は残す。 */
export interface AutoModelSession {
  /** 有効なときだけ持つ。 */
  settings?: AutoModelSettings;
  /** 新しい順。 */
  history: AutoModelRecord[];
}

export function autoModelFilePath(globalStorageDir: string): string {
  return join(globalStorageDir, FILE_NAME);
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

function readCost(value: unknown): { amount: number; currency: string } | undefined {
  return isRecord(value) &&
    typeof value['amount'] === 'number' &&
    Number.isFinite(value['amount']) &&
    typeof value['currency'] === 'string'
    ? { amount: value['amount'], currency: value['currency'] }
    : undefined;
}

function readSettings(value: unknown): AutoModelSettings | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const { light, heavy } = value;
  const budget = readCost(value['budget']);
  return typeof light === 'string' &&
    light !== '' &&
    typeof heavy === 'string' &&
    heavy !== '' &&
    budget !== undefined
    ? { light, heavy, budget }
    : undefined;
}

function readHistoryEntry(value: unknown): AutoModelRecord | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const { at, kind, model, reason } = value;
  if (
    typeof at !== 'number' ||
    (kind !== 'use' && kind !== 'stop' && kind !== 'off') ||
    typeof reason !== 'string'
  ) {
    return undefined;
  }
  const estimatedCost = readCost(value['estimatedCost']);
  return {
    at,
    kind,
    reason,
    ...(typeof model === 'string' ? { model } : {}),
    ...(estimatedCost === undefined ? {} : { estimatedCost }),
  };
}

/** 信用しない値（保存ファイル、別ウィンドウの応答）を読み解く。読めない履歴の項目は捨てる。 */
export function readAutoModelSession(value: unknown): AutoModelSession | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const settings = readSettings(value['settings']);
  const history = Array.isArray(value['history'])
    ? value['history']
        .map(readHistoryEntry)
        .filter((entry): entry is AutoModelRecord => entry !== undefined)
        .slice(0, AUTO_MODEL_HISTORY_MAX)
    : [];
  return { ...(settings === undefined ? {} : { settings }), history };
}

/** 会話ごとの自動選択の設定と履歴。`filePath`が`undefined`ならメモリ上にだけ持つ。 */
export class AutoModelStore {
  private readonly file: KeyedStateFile<AutoModelSession>;
  /** 保存が終わるたびに呼ぶ（失敗したときも）。画面を読み直すのに使う（Issue #2761）。 */
  onDidChange?: () => void;

  constructor(filePath?: string) {
    this.file = new KeyedStateFile(filePath, readAutoModelSession, MAX_ENTRIES);
  }

  get(provider: AutoModelProvider, sessionId: string): AutoModelSession | undefined {
    return this.file.get(`${provider}.${sessionId}`);
  }

  /** いちばん新しい履歴の時刻。履歴が無ければ`undefined`。 */
  lastRecordedAt(provider: AutoModelProvider, sessionId: string): number | undefined {
    return this.get(provider, sessionId)?.history[0]?.at;
  }

  /** 自動選択を有効にする（設定の変更も同じ）。 */
  async enable(
    provider: AutoModelProvider,
    sessionId: string,
    settings: AutoModelSettings,
  ): Promise<void> {
    const history = this.get(provider, sessionId)?.history ?? [];
    await this.save(provider, sessionId, { settings, history });
  }

  /** 自動選択を解除し、理由を履歴に残す。有効でなければ何もしない。 */
  async disable(provider: AutoModelProvider, sessionId: string, reason: string): Promise<void> {
    const session = this.get(provider, sessionId);
    if (session?.settings === undefined) {
      return;
    }
    await this.save(provider, sessionId, {
      history: prepend(session.history, { at: Date.now(), kind: 'off', reason }),
    });
  }

  async record(
    provider: AutoModelProvider,
    sessionId: string,
    record: Omit<AutoModelRecord, 'at'>,
  ): Promise<void> {
    const session = this.get(provider, sessionId);
    await this.save(provider, sessionId, {
      ...session,
      history: prepend(session?.history ?? [], { at: Date.now(), ...record }),
    });
  }

  async delete(provider: AutoModelProvider, sessionId: string): Promise<void> {
    await this.file.delete(`${provider}.${sessionId}`);
  }

  private async save(
    provider: AutoModelProvider,
    sessionId: string,
    session: AutoModelSession,
  ): Promise<void> {
    try {
      await this.file.set(`${provider}.${sessionId}`, session);
    } finally {
      this.onDidChange?.();
    }
  }
}

function prepend(history: readonly AutoModelRecord[], record: AutoModelRecord): AutoModelRecord[] {
  return [record, ...history].slice(0, AUTO_MODEL_HISTORY_MAX);
}
