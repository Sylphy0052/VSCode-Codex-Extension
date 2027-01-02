/** 本体と画面の両方で使う型。VS CodeにもNode.jsにも頼らない。 */

import type { UsageView } from './spent';

export type CliId = 'claude' | 'codex' | 'antigravity';
export const CLI_NAMES: Record<CliId, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  antigravity: 'Antigravity',
};
export function isCliId(value: unknown): value is CliId {
  return typeof value === 'string' && Object.hasOwn(CLI_NAMES, value);
}

/**
 * 権限の選び方。default: 変更の前に毎回聞く。edit: 作業場所の編集は聞かずに任せる。
 * trust: 公開・取り消せない操作・セキュリティに関わる操作だけを聞く（Autoモードなら聞かない）。
 * plan: 変更をせずに計画だけを出し、承認の後は、計画の前に選んでいた権限で進める。
 */
export type Mode = 'default' | 'edit' | 'trust' | 'plan';
export const MODE_NAMES: Record<Mode, string> = {
  default: '毎回聞く',
  edit: '編集は任せる',
  trust: '確認を省く',
  plan: '先に計画を出す',
};
export function isMode(value: unknown): value is Mode {
  return typeof value === 'string' && Object.hasOwn(MODE_NAMES, value);
}
const TRUST_SCOPE =
  '公開（設定で先に許した分を除く）、取り消せない操作、セキュリティに関わる操作、中身を読めない操作の前だけ聞く。ほかの編集とコマンドは聞かない。スクリプトの中と、sshの先で動く物の中までは分からない';
/** Autoモードの間の、「確認を省く」の範囲。 */
export const AUTO_SCOPE =
  'Autoモードなので、公開や取り消せない操作も含めて聞かない。止めるには、設定の「Agent Sessions: Auto Mode」をオフにする';
const PLAN_SCOPE = '承認するまで変更しない。承認の後は、計画の前に選んでいた権限で進める';
/** 選んだ権限で、実際に許す範囲。 */
export const MODE_SCOPES: Record<CliId, Record<Mode, string>> = {
  claude: {
    default:
      '編集とコマンドの前に聞く。読むだけの操作と、Claude Codeの設定で許可した操作は聞かない',
    edit: '作業場所の編集と、mkdirなどのファイル操作は聞かない。ほかのコマンドの前には聞く',
    trust: TRUST_SCOPE,
    plan: PLAN_SCOPE,
  },
  codex: {
    default: '編集と、書き込みや通信をするコマンドの前に聞く。読むだけのコマンドは聞かない',
    edit: '作業場所の中の編集とコマンドは聞かない。外への書き込みと通信の前には聞く。Codexの設定で許した場所と通信は聞かない',
    trust: TRUST_SCOPE,
    plan: PLAN_SCOPE,
  },
  antigravity: {
    default:
      '編集とコマンドの前に聞く。一時フォルダーの中の編集と、Antigravityの設定で許可した操作は聞かない',
    edit: '作業場所と一時フォルダーの編集は聞かない。コマンドの前には聞く',
    trust: TRUST_SCOPE,
    plan: PLAN_SCOPE,
  },
};

/** CLIが返した、今の設定。言い方はCLIのまま。頼んだだけの値は入れない。 */
export interface Profile {
  model?: string;
  /** モデルが、CLIが指定として受け付けただけの値か。実際に答えたモデルは、まだ分からない。 */
  isModelAsked?: boolean;
  permission?: string;
  /** 考える深さ。選べないモデルではundefined。 */
  effort?: string | undefined;
}

/** 利用者が選んだモデルと、考える深さ。無い物は、CLIの設定に任せる。 */
export interface Choice {
  model?: string;
  effort?: string;
}
export interface ModelOption {
  id: string;
  name: string;
  note?: string;
  /** このモデルで選べる深さ。選べなければ空。 */
  efforts: string[];
}
/** `/`で動かせるコマンドかskill。 */
export interface CommandOption {
  name: string;
  note?: string;
  /** 引数の書き方。 */
  hint?: string;
}
/** 選べるモデルと、使えるコマンド。 */
export interface Catalog {
  models: ModelOption[];
  /** CLIが一覧を返さなければ無い。 */
  commands?: CommandOption[];
  /** コマンドだけを読めなかった理由。 */
  commandsProblem?: string;
  /** 選ばないときに使われるモデル。分からなければ無い。 */
  unset?: Pick<ModelOption, 'name' | 'efforts'>;
}
/** 次の会話の初めの値。CLIごとに、最後に選んだ物。 */
export interface Start {
  mode: Mode;
  choice: Choice;
}

/** 会話が使っている量。単位はトークン。 */
export interface ContextUse {
  used: number;
  /** 自動で要約が始まる量。分からなければ無い。 */
  compactAt?: number;
  /** モデルが1度に読める量。要約が始まる量より多いことがある。分からなければ無い。 */
  max?: number;
}
/** 利用枠の1つ。 */
export interface UsageWindow {
  name: string;
  /** 使った割合。0〜100。 */
  usedPercent: number;
  resetsAt?: string;
}
/** アカウントの利用枠。 */
export interface Usage {
  windows: UsageWindow[];
  readAt: string;
  /** CLIが枠を1つも返さない理由。 */
  missing?: string;
}

/** 作業中のまま何も届かないとき、応答なしとみなすまでの時間。 */
export const STALL_MS = 10 * 60_000;
/** 止まった作業の続きを頼む発言。 */
export const RESUME_TEXT = '続けて';

export interface Question {
  id: string;
  text: string;
  options: { label: string; description?: string }[];
  multiple: boolean;
}

export type PlanState = 'waiting' | 'approved' | 'revised' | 'superseded';
/** 決めた内容がCLIに届いたか。unknownは、届いたかどうかを確かめられなかった。 */
export type Delivery = 'none' | 'sending' | 'sent' | 'unknown';

/** unknown: 始めたが、CLIがその後を知らせない。stopped: 途中で止めた。 */
export type AgentStatus = 'running' | 'done' | 'failed' | 'stopped' | 'unknown';

/** 文をやり取りする、もう1つの会話。 */
export interface Peer {
  id: string;
  title: string;
  cli: CliId;
}
/**
 * 別の会話へ送った文が、どこまで進んだか。
 * accepted: 受け付けた。sending: 相手のCLIへ送っている。sent: 届いた。lost: 届かなかった。
 * unknown: 届いたか確かめられない。
 */
export type LetterState = 'accepted' | 'sending' | 'sent' | 'lost' | 'unknown';

export type Item =
  | {
      id: string;
      kind: 'user';
      text: string;
      /**
       * 待ち行列から送った物、応答の途中へ伝えた物、ほかのウィンドウから送った物が届いたか。
       * lost: 届かなかった。queued: 待ち行列に入れたので、会話には出さない。
       */
      delivery?: Exclude<Delivery, 'none'> | 'lost' | 'queued';
      /** 届かなかった理由。 */
      reason?: string;
      /** 別の会話のAIが書いた文なら、その会話。利用者の発言には無い。 */
      from?: Peer;
      /** 前の会話から引き継いだ、始めの文か。拡張機能が書く。 */
      isOpening?: boolean;
    }
  | { id: string; kind: 'text'; text: string; done: boolean }
  /** この会話のAIが、別の会話へ送った文。 */
  | {
      id: string;
      kind: 'letter';
      to: Peer;
      text: string;
      /** 送った時刻。 */
      at: string;
      delivery: LetterState;
      /** 届かなかったか、確かめられない理由。待っているときは、待っている理由。 */
      reason?: string;
    }
  | {
      id: string;
      kind: 'tool';
      title: string;
      detail?: string;
      output?: string;
      status: 'running' | 'done' | 'failed';
      /** この道具が変えるファイル。 */
      paths?: string[];
    }
  /** AIが作った画像。pathは、会話の保存領域へ写した物の絶対パス。titleは、何の画像かの文。 */
  | { id: string; kind: 'image'; path: string; title?: string }
  | {
      id: string;
      kind: 'agent';
      /** 下位のエージェントの名前。 */
      name: string;
      status: AgentStatus;
      /** 頼まれたことと、その結果。CLIが知らせなければ無い。 */
      task?: string;
      result?: string;
    }
  | {
      id: string;
      kind: 'permission';
      title: string;
      detail: string;
      /** 要求した、下位のエージェントの名前。 */
      agent?: string;
      /** CLIが確認を求めた理由と、その種類 */
      reason?: string;
      reasonType?: string;
      /** 計画の承認を待つ間の要求か。許可すると、承認の前に動く。 */
      isPlanning?: boolean;
      /** 変えるファイル。problem: 変更前と後を出せない理由。 */
      files?: { name: string; problem?: string }[];
      /** 別の会話への送信か。「この会話の間は許可」を選べる。 */
      isSpeaking?: boolean;
      /** 聞かずに通したか。waivedToは、利用者が事前に許した公開の行き先。無ければ、Autoモードで通した。 */
      isWaived?: boolean;
      waivedTo?: string;
      /** どの応答で出た要求か（src/core/talk.tsのturnId）。この番号が無い古い記録もある。 */
      turnId?: string;
      state: 'waiting' | 'allowed' | 'denied' | 'expired';
    }
  | {
      id: string;
      kind: 'question';
      questions: Question[];
      /** 聞いた、下位のエージェントの名前。 */
      agent?: string;
      /** どの応答で出た要求か（src/core/talk.tsのturnId）。この番号が無い古い記録もある。 */
      turnId?: string;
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

/** interrupted: 利用者が止めた。failed: CLIの側の失敗で止まった。lost: 動かしていたウィンドウが落ちたか、閉じた。 */
export type EndKind = 'done' | 'interrupted' | 'failed' | 'lost';

/** 待ち行列の1件。応答が終わると、先頭から1件ずつ送る。 */
export interface QueueEntry {
  id: string;
  text: string;
  mode: Mode;
  /** 認証情報に見える部分を伏せた文しか残っていないか。 */
  isMasked?: boolean;
  /** 別の会話から届いた文なら、その会話。 */
  from?: Peer;
  /** 前の会話から引き継いだ、始めの文か。消すことも直すこともできない。 */
  isOpening?: boolean;
}
/**
 * 待ち行列を止めている理由。止めている間は、応答が終わっても送らない。
 * interrupted: 中断した。failed: 作業が失敗した。reopened: 会話を開き直した。editing: 直している途中。
 * left: 直し終えないまま、タブを閉じたか、保存できなかった。carried: 引き継ぐ前の会話で、止めてあった。
 */
export type HoldReason = 'interrupted' | 'failed' | 'reopened' | 'editing' | 'left' | 'carried';
export interface QueueView {
  entries: QueueEntry[];
  held?: HoldReason;
}
/**
 * 待ち行列への操作。editで止めて直し始め、saveかcancelで戻す。tellは、応答の途中へ今すぐ伝える。
 * leave: 直し終えないままやめた。続けて送らず、止めたままにする。by: 直している画面。どちらも、タブの側が付ける。
 */
export type QueueOp =
  | {
      op: 'edit' | 'cancel' | 'leave' | 'remove' | 'up' | 'down' | 'tell';
      id: string;
      by?: string;
    }
  | { op: 'save'; id: string; text: string; by?: string }
  | { op: 'resume' };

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
  /** 答える相手の要求。止まった物には無い。 */
  itemId?: string;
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
  /** 待ち行列に残っている指示の数。 */
  queued?: number;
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
/** 時間の線の1本。時刻はUnix時刻（ミリ秒）。 */
export interface FlowBar {
  state: 'running' | 'waiting';
  from: number;
  /** まだ続いていれば無い。 */
  to?: number;
  /** 作業がここで終わったなら、その終わり方。返事待ちに変わっただけなら無い。 */
  how?: EndKind;
}
/** 画面に出す1日。日の境は、画面を見ている人の時計で決める。 */
export interface DaySpan {
  from: number;
  to: number;
}
export interface TimelineRow {
  conversationId: string;
  title: string;
  cli: CliId;
  /** この日に掛かる線。古い順。日の外へ出る分は切ってある。 */
  bars: FlowBar[];
  /** 前の日から続いている。 */
  isFromBefore: boolean;
  /** 次の日へ続いている。 */
  isToNext: boolean;
  /** 線がまだ続いているときの、今の状態。 */
  state?: WorkState;
}
export interface TimelineFolder {
  path: string;
  name: string;
  /** このウィンドウで開いているか。 */
  isHere: boolean;
  rows: TimelineRow[];
}
export interface Timeline extends DaySpan {
  folders: TimelineFolder[];
  /** VS Codeで開いていないリポジトリにある、この日の仕事の数。 */
  hidden: number;
  /** 記録が壊れていて読めない会話の数。 */
  unreadable: number;
  /** 要対応の件数。 */
  attention: number;
  hasFolder: boolean;
  /** この日に限らず、会話が1件でもあるか。 */
  hasConversations: boolean;
}
export type ToTimeline =
  { type: 'timeline'; timeline: Timeline } | { type: 'failed'; text: string };
export type FromTimeline =
  | { type: 'newChat' | 'openFolder' | 'openNow' }
  /** この日を出す。開いたときと、日を替えたときに届く。 */
  | ({ type: 'show' } & DaySpan)
  | { type: 'open'; conversationId: string };

export type ToSidebar = { type: 'board'; board: Board } | { type: 'failed'; text: string };
export type FromSidebar =
  | { type: 'ready' | 'newChat' | 'openFolder' | 'pick' | 'openClis' | 'openTimeline' }
  | { type: 'open' | 'close'; conversationId: string }
  /** 要対応の1件を「いま」に出す。 */
  | { type: 'answer'; key: string }
  | { type: 'focusFolder'; path: string };

/**
 * 送った返事が、どこまで進んだか。
 * sent: 送った。delivered: CLIに届いた。resumed: 作業が動き出した。missed: 届かなかった。
 * unknown: 届いたか確かめられない。確かめて送り直せる。stopped: 届いた後に、作業が止まった。
 * silent: CLIが何も返さないまま作業が終わり、届いたか確かめられない。もう一度続けられる。
 */
export type ReplyStep =
  'sent' | 'delivered' | 'resumed' | 'unknown' | 'missed' | 'stopped' | 'silent';
export interface ReplyView {
  step: ReplyStep;
  /** 許可しないか、差し戻す返事か。届いても、求められた操作は実行されない。 */
  isNo: boolean;
  /** 届かなかったか、確かめられなかった理由。 */
  reason?: string;
  /** 送ろうとした文。 */
  text: string;
}
/** 「いま」に出す1件と、答える材料。 */
export interface NowCard {
  row: AttentionRow;
  branch?: string;
  /** 頼んだこと。 */
  asked?: string;
  /** 質問か許可を求めるすぐ前に、AIが書いた文。 */
  before?: string;
  /** 答える相手。止まった物には無い。 */
  item?: ItemOf<'permission' | 'question' | 'plan'>;
  /** 計画の全文。 */
  html?: string;
  /** 計画を承認した後の権限。 */
  nextMode?: Mode;
  /** 止まる前の、最後の応答とエラー。 */
  lastText?: string;
  error?: string;
  /** 答える材料を読めなかった理由。 */
  problem?: string;
  /** 見ている間に、返事を待つ物ではなくなった理由。 */
  gone?: string;
  /** 同じ会話に届いた、新しい版の計画。 */
  newer?: { key: string };
  reply?: ReplyView;
}
export interface NowView {
  card?: NowCard;
  /** 要対応の中の何件目か。もう要対応に無ければ0。 */
  at: number;
  count: number;
  /** 次に出す1件。 */
  next?: { key: string; title: string };
  hasFolder: boolean;
  hasConversations: boolean;
  /** 返事が届いた物。その書きかけは、もう要らない。 */
  arrived?: string[];
}
export type ToNow =
  | { type: 'now'; view: NowView }
  | { type: 'failed'; text: string }
  | { type: 'refused'; text: string };
export type FromNow =
  | { type: 'ready' | 'newChat' | 'openFolder' | 'openTimeline' }
  /** keyの1件へ移る。 */
  | { type: 'show'; key: string }
  /** 今出している1件への操作。keyが今の物と違えば、受け付けない。 */
  | { type: 'later' | 'interrupt' | 'close' | 'openChat'; key: string }
  | { type: 'answer'; key: string; itemId: string; answer: Answer }
  /** 許可の要求にあるファイルの、変更前と後を見る。 */
  | { type: 'openEdit'; key: string; itemId: string; index: number }
  | { type: 'resume'; key: string; text: string }
  | { type: 'redeliver'; key: string; send: boolean };

export interface CliOption {
  id: CliId;
  name: string;
  /** 使えないときの理由。使えるときは無い。 */
  blocked?: string;
  /** 計画モードを使えないときの理由。 */
  planBlocked?: string;
  /** 「確認を省く」権限を使えないときの理由。 */
  trustBlocked?: string;
  /** Autoモードで、「確認を省く」権限の会話が何も聞かないか。 */
  isAuto?: boolean;
  start: Start;
}

export interface ChatMeta {
  /** 最初の送信までは無い。 */
  conversationId?: string;
  title: string;
  cli: CliId;
  mode: Mode;
  /** 1度も選んでいなければ無い。 */
  choice?: Choice;
  profile?: Profile;
  /** CLIがまだ返していなければ無い。 */
  context?: ContextUse;
  status: Status;
  /** 1件も無ければ無い。 */
  queue?: QueueView;
  /** 別のウィンドウが動かしているか。送った物は、そのウィンドウへ頼む。 */
  isRemote: boolean;
  /** 送り先。 */
  folder: string;
  branch?: string;
  /** 新しい会話へ引き継いでいる途中か、引き継いだか。 */
  handoff?: HandoffStep;
  /** 前の会話から引き継いだか。 */
  isInherited?: boolean;
}

/** reserved: 作業の区切りを待っている。stopping: 前の作業を止めている。moved: 新しい会話へ移した。 */
export type HandoffStep = 'reserved' | 'stopping' | 'moved';

export type Answer =
  /** isForAll: 別の会話への送信を、この会話の間は聞かずに許す。 */
  | { kind: 'permission'; allow: boolean; isForAll?: boolean }
  | { kind: 'question'; answers: Record<string, string[]> }
  | { kind: 'plan'; approve: boolean; comment: string };

/** 会話の始めから変わったファイル。 */
export interface ChangedFile {
  /** 絶対パス。 */
  path: string;
  /** 画面に出す名前。 */
  name: string;
  /** unknown: 変えたことだけが分かる。 */
  kind: 'added' | 'changed' | 'deleted' | 'moved' | 'unknown';
  /** 名前を変える前。 */
  from?: Pick<ChangedFile, 'path' | 'name'>;
  /** 道具の記録にあるか。無ければ、コマンドか、この会話の外の変更。 */
  isByTool: boolean;
  canDiff: boolean;
}
export interface ConversationChanges {
  files: ChangedFile[];
  /** 出せない分と、その理由。 */
  notes: string[];
  /** 控えと比べていない。ここに無いファイルも、変わったかもしれない。 */
  isPartial?: boolean;
}

export type ToChat =
  /** canBrowse: 資料を、利用者の手元のブラウザーで開ける環境か。 */
  | { type: 'reset'; meta: ChatMeta; items: Item[]; clis: CliOption[]; canBrowse?: boolean }
  | { type: 'patch'; meta: ChatMeta; items: Item[] }
  | { type: 'refused'; text: string; draft?: string }
  /** problem: 候補を読めなかった理由。 */
  | { type: 'catalog'; cli: CliId; catalog?: Catalog; problem?: string }
  /** problem: 利用枠を読めなかった理由。 */
  | { type: 'usage'; cli: CliId; usage?: Usage; problem?: string }
  /** `@`の候補。problem: 読めなかった理由。note: 候補と一緒に伝えること。 */
  | { type: 'files'; query: string; paths: string[]; problem?: string; note?: string }
  /** 文に入れる物。画像の印、ファイル、選択範囲。isPasted: 貼り付けた画像の返事か。problem: 付けられない理由。 */
  | { type: 'insert'; text?: string; isPasted?: boolean; problem?: string }
  /** 文に付いた画像。problem: 出せない理由。 */
  | { type: 'image'; id: string; src?: string; problem?: string }
  /** AIが作った画像の中身。大きいので、文字列にせずに渡す。problem: 出せない理由。 */
  | {
      type: 'picture';
      itemId: string;
      data?: Uint8Array<ArrayBuffer>;
      mime?: string;
      problem?: string;
    }
  /** ブラウザーの起動を待っている資料の全部。hrefは、頼まれたままの文。 */
  | { type: 'browsing'; hrefs: string[] }
  /** 会話の全変更。problem: 読めなかった理由。 */
  | { type: 'changes'; changes?: ConversationChanges; problem?: string };

export type FromChat =
  | { type: 'ready' }
  /** choiceは、会話を始めるときだけ使う。始めた後はchooseで変える。 */
  | { type: 'send'; text: string; cli: CliId; mode: Mode; choice: Choice }
  /** 権限・モデル・深さを選んだ。モデルと深さは、次に送る発言から効く。 */
  | { type: 'choose'; cli: CliId; mode: Mode; choice?: Choice }
  /** 選べるモデルを知りたい。 */
  | { type: 'catalog'; cli: CliId }
  /** 利用枠を知りたい。isForced: 少し前に読んだ物があっても、読み直す。 */
  | { type: 'usage'; cli: CliId; isForced?: boolean }
  /** 応答の途中へ、作業を止めずに伝える。 */
  | { type: 'tell'; text: string; mode: Mode }
  | { type: 'queue'; op: QueueOp }
  /** `@`の候補を知りたい。 */
  | { type: 'files'; query: string }
  /** 貼り付けた画像。dataはbase64。 */
  | { type: 'paste'; data: string }
  /** 付けるファイルを選ぶ。 */
  | { type: 'pickFiles' }
  /** 文に付いた画像を見たい。 */
  | { type: 'image'; id: string }
  /** AIが作った画像を見たい。 */
  | { type: 'picture'; itemId: string }
  /** AIが作った画像のファイルを開く。 */
  | { type: 'openPicture'; itemId: string }
  | { type: 'interrupt' }
  /** 動かしているウィンドウを前に出す。 */
  | { type: 'reveal' }
  | { type: 'answer'; itemId: string; answer: Answer }
  | { type: 'redeliver'; itemId: string; send: boolean }
  | { type: 'openPlan'; version: number }
  /** 許可の要求にあるファイルの、変更前と後を見る。 */
  | { type: 'openEdit'; itemId: string; index: number }
  /** 会話の全変更を知りたい。 */
  | { type: 'changes' }
  /** 会話の変更を差分で見る。pathが無ければ全部。 */
  | { type: 'openChange'; path?: string }
  | { type: 'openLink'; href: string }
  /** 資料を、普段のブラウザーで開く。 */
  | { type: 'browse'; href: string }
  /** 資料の場所をクリップボードへ写す。 */
  | { type: 'copyPlace'; href: string }
  /** 入力欄に、書きかけの文があるか。変わるたびに知らせる。 */
  | { type: 'drafting'; isDrafting: boolean }
  /** 引き継ぎの予約をやめるか、引き継ぎ先か引き継ぎ元の会話を開く。 */
  | { type: 'handoff'; op: HandoffOp };

export const HANDOFF_OPS = ['cancel', 'openNext', 'openPrevious'] as const;
export type HandoffOp = (typeof HANDOFF_OPS)[number];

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
  /** 承認した後の権限。 */
  nextMode: Mode;
}
export type ToPlan = { type: 'plan'; plan: PlanView } | { type: 'refused'; text: string };
export type FromPlan =
  | { type: 'ready' }
  | { type: 'show'; version: number }
  | { type: 'answer'; itemId: string; answer: Answer }
  | { type: 'openChat' }
  /** 過去の計画の一覧を開く。 */
  | { type: 'openHistory' };

/** 承認した計画の作業が、どう終わったか。 */
export type PlanOutcome = 'done' | 'stopped';
/**
 * 承認した計画の、その後。running: 作業中。unsent: 承認をCLIへ送っていない。
 * unsure: 送った承認が、届いたか確かめられない。unreadable: 結果の記録が壊れている。
 * unknown: 終わり方の記録が無い（結果を残す前の版で作った計画など）。
 */
export type PlanResult = PlanOutcome | 'running' | 'unsent' | 'unsure' | 'unreadable' | 'unknown';
export interface PlanRow {
  conversationId: string;
  version: number;
  title: string;
  summary: string;
  /** 計画を出した会話の題。 */
  conversation: string;
  folder: string;
  cli: CliId;
  createdAt: string;
  state: PlanState;
  decidedAt?: string;
  /** 承認した計画にだけある。 */
  result?: PlanResult;
}
export type ToPlans =
  | { type: 'plans'; rows: PlanRow[]; /** 記録を読めない会話の数。 */ unreadable: number }
  | { type: 'failed'; text: string };
/** CLIのログイン。unknown: 確かめられなかった。 */
export type LoginState = 'in' | 'out' | 'unknown';
export interface CliLimit {
  what: string;
  instead: string;
}
export interface CliInfo {
  cli: CliId;
  /** 実行ファイルの場所。見つからなければ無い。 */
  path?: string;
  version?: string;
  login?: LoginState;
  /** ログインの方法。 */
  loginBy?: string;
  /** 使えないか、確かめられなかった理由。 */
  problems: string[];
  limits: CliLimit[];
}
/** infoは、前に読んだ物。読み直す間も出しておく。 */
export interface CliView {
  cli: CliId;
  isReading: boolean;
  info?: CliInfo;
}
/** ログアウトで止まる会話。 */
export interface AffectedChat {
  id: string;
  title: string;
  folder: string;
  /** background: 裏の作業だけが残っている。unsure: 残っているかを確かめられない。 */
  state: 'running' | 'waiting' | 'background' | 'unsure';
}
export type ToClis =
  | { type: 'clis'; clis: CliView[] }
  | { type: 'usage'; usage: UsageView }
  /** isChanged: 前に見せた後に、止まる会話か、読めない会話が増えた。 */
  | {
      type: 'confirm';
      cli: CliId;
      chats: AffectedChat[];
      isChanged: boolean;
      /** 記録を読めず、止まるかが分からない会話の数。 */
      unreadable: number;
    }
  /** ログアウトしなかった理由。 */
  | { type: 'failed'; text: string };
export type FromClis =
  | { type: 'ready' | 'refresh' }
  | { type: 'login' | 'askLogout' | 'openSetting'; cli: CliId }
  /** seen: 確かめたときに見せた会話の番号。unreadable: そのときに読めなかった会話の数。 */
  | { type: 'logout'; cli: CliId; seen: string[]; unreadable: number };

export type FromPlans =
  { type: 'ready' } | { type: 'open'; conversationId: string; version: number };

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
  /** isQueued: 送り先が作業中などで、待ち行列に入った。 */
  | { type: 'sent'; isQueued?: boolean }
  | { type: 'refused'; text: string };
export type FromViewer =
  | { type: 'ready' }
  | { type: 'openLink'; href: string }
  | { type: 'send'; conversationId: string; approve: boolean; comment: string };
