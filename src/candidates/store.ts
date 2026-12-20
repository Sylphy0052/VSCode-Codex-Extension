/** 比較の記録と、保存した記録の読み込み（Issue #2439）。 */

import type {
  CandidateChanges,
  CandidateSpec,
  CandidateVerdict,
} from '../webview/missionControl/candidateProtocol';

export const CANDIDATES_KEY = 'agent.missionControl.candidates';
/** 覚えておく比較の数。作業フォルダーが残るので、古いものを黙って捨てず、開始を断る。 */
export const MAX_COMPARISONS = 20;

export interface TurnTotal {
  tokens?: number | undefined;
  costUsd?: number | undefined;
}

export interface StoredVerdict extends Omit<CandidateVerdict, 'stale'> {
  /** 確かめたときの案の内容。 */
  tree: string;
}

export interface StoredCandidate {
  id: string;
  spec: CandidateSpec;
  /** `started`は会話を開いた後。動いているかは会話の一覧から決める。 */
  phase: 'waiting' | 'starting' | 'started' | 'skipped' | 'failed';
  error?: string | undefined;
  cwd?: string | undefined;
  /** この案の作業フォルダーで動いた会話。引き継ぎで増える。 */
  threads: string[];
  startedAt?: number | undefined;
  settledAt?: number | undefined;
  /** 会話が動いたところを見たか。開いた直後の、まだ動いていない状態を「止まった」と取り違えない。 */
  sawRunning: boolean;
  /** ターンごとの利用量。CLIが同じターンを送り直すので、ターンのIDで置き換える。 */
  turns: Record<string, TurnTotal>;
  /** 会話ごとの累計の費用（USD）。届いた会話は、ターンごとの費用より優先する。 */
  costs?: Record<string, number> | undefined;
  snapshot?: { tree: string; changes: CandidateChanges } | undefined;
  verdict?: StoredVerdict | undefined;
  appliedAt?: number | undefined;
}

export interface StoredComparison {
  id: string;
  prompt: string;
  root: string;
  base: string;
  createdAt: number;
  parallel: number;
  tokenLimit?: number | undefined;
  command?: string | undefined;
  paused: boolean;
  candidates: StoredCandidate[];
}

/** vscodeの`Memento`のうち使う分。 */
export interface CandidateMemento {
  get(key: string): unknown;
  update(key: string, value: unknown): Thenable<void>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function isCandidate(value: unknown): value is StoredCandidate {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.phase === 'string' &&
    Array.isArray(value.threads) &&
    isRecord(value.turns) &&
    isRecord(value.spec) &&
    (value.spec.provider === 'codex' ||
      value.spec.provider === 'claude' ||
      value.spec.provider === 'antigravity') &&
    isRecord(value.spec.settings)
  );
}

function isComparison(value: unknown): value is StoredComparison {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.prompt === 'string' &&
    typeof value.root === 'string' &&
    typeof value.base === 'string' &&
    typeof value.createdAt === 'number' &&
    typeof value.parallel === 'number' &&
    Array.isArray(value.candidates) &&
    value.candidates.every(isCandidate)
  );
}

/**
 * 保存した比較を読む。形の合わないものは捨てる。再読み込みの前に会話が開いていなかった案は
 * 失敗にし、待っていた案は利用者が続けるまで始めない。
 */
export function loadComparisons(memento: CandidateMemento): StoredComparison[] {
  const raw = memento.get(CANDIDATES_KEY);
  if (!Array.isArray(raw)) return [];
  return raw.filter(isComparison).map((comparison) => {
    const candidates = comparison.candidates.map((candidate) =>
      candidate.phase !== 'starting'
        ? candidate
        : candidate.threads.length > 0
          ? { ...candidate, phase: 'started' as const }
          : {
              ...candidate,
              phase: 'failed' as const,
              error: '開始の途中でウィンドウが再読み込みされました。',
            },
    );
    return {
      ...comparison,
      candidates,
      paused: candidates.some((candidate) => candidate.phase === 'waiting'),
    };
  });
}
