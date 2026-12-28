import type { SendOnMode } from '../view/sendKey';
import type { AttachmentView } from '../provider/attachments';
import type { McSettingSource } from '../webview/missionControl/protocol';
export const loginHint =
  '「設定」→「Agy」→「アカウント」でGoogleアカウントにログインしてください。';
export const BRANCH_TEXT_LIMIT = 90000;
export const BRANCH_DRAFT_LIMIT = BRANCH_TEXT_LIMIT + 1000;
/** 実行モードの候補（値・表示名・説明）。操作を自動で承認する範囲を決める。 */
export const AGY_MODES = [
  ['', '既定', 'CLIの起動時の設定を使います。'],
  ['plan', 'Plan', '変更を加える前に計画を立てます。'],
  ['default', 'Default', 'CLIの許可設定に従って編集やコマンドの実行を確認します。'],
  ['accept-edits', 'Accept edits', '作業フォルダー内の編集を自動で承認します。'],
  ['auto', 'Auto', '編集とCLIが安全と判断したコマンドを自動で承認します。'],
] as const;
/** ブラウザー版Mission Controlから選べる実行モードか。自動で承認するものは選べない（Issue #2653）。 */
export function isBrowserAgyMode(mode: unknown): boolean {
  return mode === '' || mode === 'plan' || mode === 'default';
}
/** Antigravityの会話のモデル・実行モードを決めた経路（Issue #2405）。 */
export type AgySettingOrigin =
  | 'conversation'
  | 'list'
  | 'autoModel'
  | 'cliNotice'
  | 'review'
  | 'takeover'
  | 'launch'
  | 'sidebar'
  | 'branch'
  | 'handoff'
  | 'reopened'
  | 'saved'
  | 'local'
  | 'repick'
  | 'restored'
  | 'cliDefault'
  | 'failed';
/** 採用経路の1行。値は拡張ホストでマスク済み。開ける設定は無い。 */
export type AgySettingSource = Omit<McSettingSource, 'origin'> & { origin: AgySettingOrigin };
export interface Choice {
  id: string;
  name: string;
  description: string;
}
export interface State {
  cwd: string;
  sessionId: string;
  models: Choice[];
  modes: Choice[];
  model: string;
  mode: string;
  cliOnly: Choice[];
  messaging: boolean;
  fork: boolean;
  image: boolean;
  /** ローカルのモデルの会話（Issue #2671）なら、内容の届く先と作業フォルダーの設定の告知。 */
  local?: string;
  sendOn: SendOnMode;
  markdown: boolean;
  /** 次の送信に付く任意指示の説明（Issue #2340）。無ければ空。 */
  instructionHint: string;
  autoHandoff: boolean;
  autoApprove: boolean;
  /** まだ系列に残していない分岐元（Issue #2721）。応答の前にタブを開き直しても失わないよう持つ。 */
  branchedFrom?: string;
  /** モデル・実行モードの採用経路（新しい順）。 */
  origins?: Record<'model' | 'mode', AgySettingSource[]>;
}
export type Event =
  | { type: 'question'; detail: import('../webview/missionControl/protocol').McApprovalDetail }
  | { type: 'questionClosed'; id: string }
  | { type: 'state'; state: State }
  /** 分岐元を系列に残した。`state`を送ると表示中の状態文が消えるので分ける（Issue #2721）。 */
  | { type: 'forkNoted' }
  | { type: 'insert' | 'error' | 'status' | 'fatal' | 'usage'; text: string }
  /**
   * 会話の保存先の空きが少ないことの警告（Issue #2850）。空文字は解消。`error`と`status`は次の
   * 送信や応答の終わりで消え、別の知らせとも上書きし合うので分ける。
   */
  | { type: 'storage'; text: string }
  /** 次の送信に付く任意指示の説明（Issue #2340）。`state`は出ている知らせを消すので分ける。 */
  | { type: 'instructionHint'; text: string }
  | { type: 'attachments'; items: AttachmentView[] }
  | { type: 'commands'; items: Choice[] }
  | { type: 'queue'; items: { id: number; text: string }[] }
  | { type: 'activity'; busy: boolean; locked: boolean }
  | {
      type: 'loop';
      running: boolean;
      paused: boolean;
      iteration: number;
      maxIterations: number;
      stopReason: string | undefined;
    }
  /** `images`は添えた画像の枚数（Issue #2717）。 */
  | { type: 'sent'; text: string; images: number }
  | {
      type: 'chunk';
      role: 'user' | 'agent' | 'tool';
      text: string;
      /** ツールの見出し（`role`が`tool`のときだけ。エラーを引用するときの発生場所。Issue #2401）。 */
      title?: string;
      edits?: { index: number; path: string }[];
      /** 子（subagent）の操作。前の発言を区切らない。 */
      isChild?: boolean;
    }
  | { type: 'image'; url: string; index: number; isChild?: boolean }
  | { type: 'end'; operationId?: string }
  | { type: 'showUnread'; requestId: number; row: { kind: 'end'; id: string } };

/** 会話に出す指示の末尾へ、添えた画像の枚数を足す（Issue #2717）。画像そのものは会話に出さない。 */
export function withImageNote(text: string, images: number): string {
  return images === 0 ? text : `${text}\n\n（画像${String(images)}枚）`;
}
