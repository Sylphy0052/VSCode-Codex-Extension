/** 本体と画面の両方で使う型。VS CodeにもNode.jsにも頼らない。 */

export type CliId = 'claude' | 'codex' | 'antigravity';
export const CLI_NAMES: Record<CliId, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  antigravity: 'Antigravity',
};
export function isCliId(value: unknown): value is CliId {
  return typeof value === 'string' && Object.hasOwn(CLI_NAMES, value);
}

/** plan: 変更をせずに計画だけを出す。default: 操作のたびにCLIの設定に従って許可を求める。 */
export type Mode = 'plan' | 'default';

export interface Question {
  id: string;
  text: string;
  options: { label: string; description?: string }[];
  multiple: boolean;
}

export type PlanState = 'waiting' | 'approved' | 'revised' | 'superseded';
/** 決めた内容がCLIに届いたか。unknownは、届いたかどうかを確かめられなかった。 */
export type Delivery = 'none' | 'sending' | 'sent' | 'unknown';

export type Item =
  | {
      id: string;
      kind: 'user';
      text: string;
      /** ほかのウィンドウから送った発言が届いたか。lostは、届かなかった。 */
      delivery?: Exclude<Delivery, 'none'> | 'lost';
      /** 届かなかった理由。 */
      reason?: string;
    }
  | { id: string; kind: 'text'; text: string; done: boolean }
  | {
      id: string;
      kind: 'tool';
      title: string;
      detail?: string;
      output?: string;
      status: 'running' | 'done' | 'failed';
    }
  | {
      id: string;
      kind: 'permission';
      title: string;
      detail: string;
      /** CLIが確認を求めた理由と、その種類 */
      reason?: string;
      reasonType?: string;
      state: 'waiting' | 'allowed' | 'denied' | 'expired';
    }
  | {
      id: string;
      kind: 'question';
      questions: Question[];
      state: 'waiting' | 'answered' | 'expired';
      answers?: Record<string, string[]>;
    }
  | {
      id: string;
      kind: 'plan';
      version: number;
      title: string;
      summary: string;
      changed: number;
      state: PlanState;
      delivery: Delivery;
      comment?: string;
    }
  | { id: string; kind: 'notice'; level: 'info' | 'error'; text: string };
export type ItemOf<K extends Item['kind']> = Extract<Item, { kind: K }>;

/**
 * 会話の状態。記録に残し、どのウィンドウから見ても同じ。
 * idle: 送れる。running: 作業中。waiting: 返事待ち。failed: 止まった。
 */
export type Status = 'idle' | 'running' | 'waiting' | 'failed';
/** 画面に出す名前。idleは、出すことが無い。 */
export const STATUS_NAMES: Record<Status, string> = {
  idle: '',
  running: '作業中',
  waiting: '返事待ち',
  failed: '止まった',
};

/** 利用者の返事を待っている要求。 */
export interface WaitingRequest {
  itemId: string;
  kind: 'permission' | 'question' | 'plan';
  title: string;
  /** 待ち始めた時刻。 */
  since: string;
}

export interface CliOption {
  id: CliId;
  name: string;
  /** 使えないときの理由。使えるときは無い。 */
  blocked?: string;
  /** 計画モードを使えないときの理由。 */
  planBlocked?: string;
}

export interface ChatMeta {
  /** 最初の送信までは無い。 */
  conversationId?: string;
  title: string;
  cli: CliId;
  mode: Mode;
  status: Status;
  /** 別のウィンドウが動かしているか。送った物は、そのウィンドウへ頼む。 */
  isRemote: boolean;
  /** 送り先。 */
  folder: string;
  branch?: string;
}

export type Answer =
  | { kind: 'permission'; allow: boolean }
  | { kind: 'question'; answers: Record<string, string[]> }
  | { kind: 'plan'; approve: boolean; comment: string };

export type ToChat =
  | { type: 'reset'; meta: ChatMeta; items: Item[]; clis: CliOption[] }
  | { type: 'patch'; meta: ChatMeta; items: Item[] }
  | { type: 'refused'; text: string; draft?: string };

export type FromChat =
  | { type: 'ready' }
  | { type: 'send'; text: string; cli: CliId; mode: Mode }
  | { type: 'interrupt' }
  /** 動かしているウィンドウを前に出す。 */
  | { type: 'reveal' }
  | { type: 'answer'; itemId: string; answer: Answer }
  | { type: 'redeliver'; itemId: string; send: boolean }
  | { type: 'openPlan'; version: number }
  | { type: 'openLink'; href: string };

export interface PlanView {
  conversationId: string;
  html: string;
  version: number;
  versions: number[];
  state: PlanState;
  delivery: Delivery;
  itemId: string;
  /** 送り先。承認のボタンのそばに出す。 */
  place: string;
}
export type ToPlan = { type: 'plan'; plan: PlanView } | { type: 'refused'; text: string };
export type FromPlan =
  | { type: 'ready' }
  | { type: 'show'; version: number }
  | { type: 'answer'; itemId: string; answer: Answer }
  | { type: 'openChat' };

/** 資料への返事の送り先になる会話。 */
export interface ViewerTarget {
  id: string;
  title: string;
  place: string;
}
export interface ViewerFile {
  path: string;
  html: string;
  targets: ViewerTarget[];
  /** この資料を作った会話。 */
  target?: string;
}
export type ToViewer =
  | { type: 'file'; file: ViewerFile }
  | { type: 'failed'; path: string; text: string }
  | { type: 'sent' }
  | { type: 'refused'; text: string };
export type FromViewer =
  | { type: 'ready' }
  | { type: 'openLink'; href: string }
  | { type: 'send'; conversationId: string; approve: boolean; comment: string };
