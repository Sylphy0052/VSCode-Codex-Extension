/** 同じ課題の複数案を並べる画面の通信（Issue #2439）。 */

import type { McAntigravityLaunchRequest, McLaunchSettings, McProvider } from './protocol';

export const MIN_CANDIDATES = 2;
export const MAX_CANDIDATES = 4;
export const DEFAULT_PARALLEL = 2;
/** 一覧に載せるファイルの数。記録を保存するので抑える。件数と行数は全体で数える。 */
export const MAX_LISTED_FILES = 200;

/**
 * 案に使えるCLI。Antigravityは`McProvider`に入れない方針（設計書）なので、ここだけで足す。
 * 複数providerを扱う他の処理へ渡すと型エラーになる。
 */
export type CandidateProvider = McProvider | 'antigravity';

/** Antigravityの案が持つ設定。Codex・Claudeと指定できる項目が違う。 */
export type CandidateAntigravitySettings = Pick<McAntigravityLaunchRequest, 'model' | 'mode'>;

/** 案1件の、開始前に決める内容。設定の形はCLIごとに違う。 */
export type CandidateSpec =
  | { provider: McProvider; settings: McLaunchSettings }
  | { provider: 'antigravity'; settings: CandidateAntigravitySettings };

export interface CandidateStart {
  cwd: string;
  prompt: string;
  candidates: CandidateSpec[];
  /** 同時に動かす数。 */
  parallel: number;
  /** 比較全体の合計トークンの上限。届いたら待っている案を始めない。 */
  tokenLimit?: number | undefined;
  /** 受入を確かめるコマンド。全案に共通。 */
  command?: string | undefined;
}

export interface CandidateFile {
  path: string;
  /** バイナリは行数を持たない。 */
  added?: number | undefined;
  deleted?: number | undefined;
}

/** 案の変更のまとめ。 */
export interface CandidateChanges {
  count: number;
  added: number;
  deleted: number;
  /** 先頭から{@link MAX_LISTED_FILES}件まで。 */
  files: CandidateFile[];
}

/**
 * 案の状態。`waiting`は順番待ち、`running`は会話が動作中か承認・回答待ち、`stopped`は会話が
 * 止まっている、`skipped`は上限に届いて始めなかった、`failed`は始められなかった。
 */
export type CandidateState = 'waiting' | 'starting' | 'running' | 'stopped' | 'skipped' | 'failed';

export interface CandidateVerdict {
  outcome: 'pass' | 'fail' | 'unknown';
  /** 確かめた後に案の内容が変わった。結果は今の内容のものではない。 */
  stale: boolean;
  /** `unknown`の理由。 */
  reason?: string | undefined;
  exitCode?: number | undefined;
  durationMs: number;
  /** 出力の末尾。外部由来なので文字列として描くだけにする。 */
  output: string;
}

export interface CandidateView {
  id: string;
  /** `案1`など。 */
  label: string;
  provider: CandidateProvider;
  /** 指定したモデルとeffort（Antigravityはモデルと実行モード）。既定のままなら空文字。 */
  model: string;
  state: CandidateState;
  /**
   * 承認か回答を待っている。`undefined`は分からない（Antigravityは待ち状態を取れず、承認待ちも
   * 実行中として見える）。`false`とは区別する。
   */
  needsReply?: boolean | undefined;
  /** 始められなかった理由。 */
  error?: string | undefined;
  /** 作業フォルダー。作る前は無い。 */
  cwd?: string | undefined;
  threadId?: string | undefined;
  startedAt?: number | undefined;
  /** 最後に止まった時刻。動いている間は無い。 */
  stoppedAt?: number | undefined;
  /** 利用量の記録が届いたターンの合計。1件も無ければ`undefined`。 */
  tokens?: number | undefined;
  /** CLIが返した費用の合計（USD）。返さないCLI（Antigravityを含む）では`undefined`で、0とは違う。 */
  costUsd?: number | undefined;
  /** 最後に読んだ差分。まだ読んでいなければ`undefined`。 */
  changes?: CandidateChanges | undefined;
  verdict?: CandidateVerdict | undefined;
  verifying: boolean;
  appliedAt?: number | undefined;
}

export interface ComparisonView {
  id: string;
  prompt: string;
  /** 適用先の作業ツリーの最上位。 */
  root: string;
  base: string;
  createdAt: number;
  parallel: number;
  tokenLimit?: number | undefined;
  command?: string | undefined;
  /** ウィンドウの再読み込みで、待っている案の開始を止めている。 */
  paused: boolean;
  candidates: CandidateView[];
}

export interface CandidatePreparation {
  candidateId: string;
  /** この内容を見たことの印。適用の要求に付ける。 */
  token: string;
  diff: string;
  truncated: boolean;
  changes: CandidateChanges;
  /** 当てられない理由。あれば適用できない。 */
  blocked?: string | undefined;
  /** 当てられるが、先に知っておくこと。 */
  warnings: string[];
}

export type CandidateRequest =
  | { kind: 'list' }
  | ({ kind: 'start' } & CandidateStart)
  | { kind: 'resume'; id: string }
  /** 止まっている案の差分を読み直す。 */
  | { kind: 'inspect'; id: string }
  | { kind: 'verify'; id: string }
  | { kind: 'stopVerify'; id: string }
  | { kind: 'prepare'; id: string; candidateId: string }
  | { kind: 'apply'; id: string; candidateId: string; token: string }
  /** 一覧から外す。作業フォルダーと会話は残る。 */
  | { kind: 'forget'; id: string };

export interface CandidateResult {
  comparisons: ComparisonView[];
  /** `start`で作った比較。確認で取りやめたら無い。 */
  startedId?: string | undefined;
  preparation?: CandidatePreparation | undefined;
  /** 操作の結果の1文。 */
  message?: string | undefined;
}
