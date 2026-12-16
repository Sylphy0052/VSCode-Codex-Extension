/**
 * 複数のAIの議論（Issue #2418、F109）の型と上限値。
 *
 * webviewのbundleからも読むので、Node.jsやvscodeに依存するモジュールをimportしない。
 */

export type RoundtableProvider = 'claude' | 'codex' | 'antigravity';
/** 参加者へ渡す範囲。summaryは前周の進行役の整理だけ、statementsは前周の発言も渡す。 */
export type ShareScope = 'summary' | 'statements';
export type Stance = 'proposal' | 'agree' | 'object' | 'hold';
export type AskFailure = 'timeout' | 'failed' | 'cancelled' | 'denied';
export type AskResult = { ok: true; text: string } | { ok: false; reason: AskFailure };
export type EndReason = 'chair' | 'roundLimit' | 'sendLimit' | 'cancelled' | 'noParticipants';

export interface Participant {
  id: string;
  provider: RoundtableProvider;
  label: string;
  share: ShareScope;
  /** 空なら各CLIの既定のモデル。 */
  model?: string;
}

export interface RoundtableRequest {
  discussionId: string;
  topic: string;
  participants: Participant[];
  /** 参加者のidか、周ごとに参加者の順で交代する'rotate'。 */
  chair: string;
  roundLimit: number;
  sendLimit: number;
}

export interface Statement {
  round: number;
  seq: number;
  from: string;
  stance: Stance;
  text: string;
}

export interface RoundSummary {
  round: number;
  chair: string;
  issues: string[];
  agreements: string[];
  dissents: string[];
  open: string[];
  done: boolean;
  /** 決まった書式で読めたか。読めない整理からは合意も終了も採らない。 */
  readable: boolean;
}

export interface Agreement {
  round: number;
  text: string;
  /** その周に提案・賛成と答えた参加者。離脱・未回答は含めない。 */
  supporters: string[];
  objectors: string[];
  /** その時点で離脱していた参加者と、その周に答えなかった参加者。 */
  absent: string[];
}

export interface Dissent {
  round: number;
  from: string;
  text: string;
}

export interface Departure {
  id: string;
  round: number;
  reason: AskFailure;
}

export interface RoundtableRecord {
  discussionId: string;
  topic: string;
  participants: Participant[];
  roundLimit: number;
  statements: Statement[];
  summaries: RoundSummary[];
  agreements: Agreement[];
  dissents: Dissent[];
  openQuestions: string[];
  left: Departure[];
  sends: { used: number; limit: number };
  status: 'running' | 'done';
  endedBy?: EndReason;
}

export interface RoundtablePort {
  ask(participant: Participant, prompt: string, signal: AbortSignal): Promise<AskResult>;
}

export const ROTATE = 'rotate';
export const ROUND_LIMIT_MAX = 5;
export const PARTICIPANTS_MIN = 2;
export const PARTICIPANTS_MAX = 6;
/** 送信回数の上限。package.jsonの`agent.roundtable.sendLimit`の既定値・最大値と合わせる。 */
export const SEND_LIMIT_DEFAULT = 12;
export const SEND_LIMIT_MAX = 60;
/** 1回の問いの期限（秒）。package.jsonの`agent.roundtable.timeoutSeconds`と合わせる。 */
export const TIMEOUT_DEFAULT_SECONDS = 120;
export const TIMEOUT_MIN_SECONDS = 10;
export const TIMEOUT_MAX_SECONDS = 600;
