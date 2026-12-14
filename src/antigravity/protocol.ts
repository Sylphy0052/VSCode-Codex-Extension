import type { SendOnMode } from '../view/sendKey';
import type { AttachmentView } from '../provider/attachments';
export const loginHint =
  '「設定」→「Agy」→「アカウント」でGoogleアカウントにログインしてください。';
export const BRANCH_TEXT_LIMIT = 90000;
export const BRANCH_DRAFT_LIMIT = BRANCH_TEXT_LIMIT + 1000;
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
  sendOn: SendOnMode;
  markdown: boolean;
  prosCons: boolean;
  turnSummary: boolean;
  autoHandoff: boolean;
  autoApprove: boolean;
}
export type Event =
  | { type: 'question'; detail: import('../webview/missionControl/protocol').McApprovalDetail }
  | { type: 'questionClosed'; id: string }
  | { type: 'state'; state: State }
  | { type: 'insert' | 'error' | 'status' | 'fatal' | 'usage'; text: string }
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
  | { type: 'sent'; text: string }
  | {
      type: 'chunk';
      role: 'user' | 'agent' | 'tool';
      text: string;
      edits?: { index: number; path: string }[];
    }
  | { type: 'image'; url: string; index: number }
  | { type: 'end'; operationId?: string }
  | { type: 'showUnread'; requestId: number; row: { kind: 'end'; id: string } };
