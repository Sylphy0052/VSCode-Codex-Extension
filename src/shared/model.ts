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

/** サイドバーに出す、利用者が見るべき物の種類。stopped: 止まった。stalled: 長い間、何も届かない。 */
export type AttentionKind = WaitingRequest['kind'] | 'stopped' | 'stalled';
export interface AttentionRow {
  /** 同じ会話に2つの要求があるので、行の印は会話の番号とは別に持つ。 */
  key: string;
  conversationId: string;
  kind: AttentionKind;
  title: string;
  /** 求められている操作や質問。止まった物には無い。 */
  request?: string;
  folder: string;
  cli: CliId;
  since: string;
  /** 止まった会話を、このウィンドウから閉じられるか。 */
  canClose: boolean;
}
/** long: 道具が長く動いている。stalled: 長い間、何も届かない。 */
export type WorkState = Status | 'long' | 'stalled';
export interface WorkRow {
  conversationId: string;
  title: string;
  state: WorkState;
  /** 動いている道具。 */
  tool?: string;
  cli: CliId;
  lastActiveAt: string;
}
/** ほかのウィンドウで開いているリポジトリ。 */
export interface FolderRow {
  path: string;
  name: string;
  waiting: number;
  stopped: number;
  running: number;
}
export interface Board {
  attention: AttentionRow[];
  work: WorkRow[];
  /** 一覧に出していない、前の会話の数。 */
  older: number;
  others: FolderRow[];
  /** 起動できないCLIと、その理由。 */
  blocked: { name: string; reason: string }[];
  /** 開いている全部のリポジトリで、作業中の会話の数。 */
  running: number;
  /** 記録が壊れていて読めない会話の数。 */
  unreadable: number;
  /** このウィンドウで開いているフォルダーの名前。無ければ、会話を始められない。 */
  here: string[];
}
export type ToSidebar = { type: 'board'; board: Board } | { type: 'failed'; text: string };
export type FromSidebar =
  | { type: 'ready' | 'newChat' | 'openFolder' | 'pick' }
  | { type: 'open' | 'close'; conversationId: string }
  | { type: 'focusFolder'; path: string };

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
