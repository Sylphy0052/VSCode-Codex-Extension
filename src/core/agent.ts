/** CLIごとの違いを閉じ込める境目。会話の側は、CLIの種類を知らずにこの形だけを使う。 */
import type {
  AgentStatus,
  Answer,
  Catalog,
  Choice,
  CliId,
  ContextUse,
  Mode,
  Profile,
  Question,
  Usage,
} from '../shared/model';
import type { Spent, Totals, Unmeasured } from '../shared/spent';
import type { Edit } from './edits';
import type { PictureSource } from './image/box';
import type { ImageFile } from './images';
import type { PastList, PastRecord, PastSession } from './past';
import type { Action, Verdict } from './review/review';

/** CLIから届く出来事は、この16種だけ。 */
export type AgentEvent =
  /** 応答が始まった。裏の作業が終わったときなど、発言を送らなくても始まることがある。 */
  | { type: 'begin' }
  | {
      type: 'text';
      id: string;
      text: string;
      /** 続きか、全文の置き換えか */ part: 'delta' | 'full';
    }
  | {
      type: 'tool';
      id: string;
      title: string;
      detail?: string;
      output?: string;
      status: 'running' | 'done' | 'failed';
      /** この道具が変えるファイル。 */
      paths?: string[];
      /** 計画の承認を求めるツールそのものか。返事を待つ間に終わる。 */
      isApproval?: true;
    }
  /** AIが画像を作った。会話の側が、元の物を保存領域へ写す。 */
  | { type: 'image'; id: string; source: PictureSource; title?: string }
  /** CLIが作ったらしい画像を、確かめられなかった。 */
  | { type: 'imageLost'; reason: string }
  /** 下位のエージェントの状態が変わった。応答が終わった後にも届く。idが道具と同じなら、その道具が始めた物。 */
  | {
      type: 'agent';
      id: string;
      name: string;
      status: AgentStatus;
      task?: string;
      result?: string;
    }
  | {
      type: 'permission';
      requestId: string;
      title: string;
      detail: string;
      /** 要求した、下位のエージェントの名前 */
      agent?: string;
      /** CLIが確認を求めた理由と、その種類。CLIが言わなければ無い */
      reason?: string;
      reasonType?: string;
      /** 計画の承認を待つ間の要求か */
      isPlanning?: boolean;
      /** 別の会話への送信か */
      isSpeaking?: boolean;
      /** ファイルの変更の中身。 */
      edits?: Edit[];
    }
  /** ふだんなら聞く操作を、聞かずに通した。toは、利用者が事前に許した公開の行き先。無ければ、Autoモードで通した。 */
  | { type: 'waived'; title: string; detail: string; agent?: string; reason: string; to?: string }
  | { type: 'question'; requestId: string; questions: Question[]; agent?: string }
  | { type: 'plan'; requestId: string; markdown: string }
  | ({ type: 'profile' } & Profile)
  | ({ type: 'context' } & ContextUse)
  /** 前に知らせた後に使った量。purposeは、会話の応答ではなく、拡張機能が裏で頼んだ物。modelsが空なら、何も使わなかった。 */
  | { type: 'spent'; purpose?: 'title' | 'ask'; models: (Spent | Unmeasured)[] }
  | { type: 'withdrawn'; /** CLIが答えを待つのをやめた要求 */ requestId: string }
  | {
      type: 'told';
      /** tellで渡した番号 */ id: string;
      /** CLIが読んだか。falseなら、読まれないまま取り消された */ isRead: boolean;
    }
  /** sendで渡した発言が、読まれないまま取り消されたか断られた。この後に、終わりか失敗を知らせる。 */
  | { type: 'unread' }
  /** 応答が終わり、CLIに渡した発言も残っていない。 */
  | { type: 'end'; interrupted: boolean }
  | { type: 'failure'; message: string; /** CLIが止まり、もう送れない */ fatal: boolean };

/** 計画への返事。textは、要求が残っていないときに次の発言として送る文。modeとchoiceは、返事の後の権限とモデル。 */
export type AgentAnswer = Exclude<Answer, { kind: 'plan' }> | PlanAnswer;
export interface PlanAnswer {
  kind: 'plan';
  approve: boolean;
  comment: string;
  text: string;
  mode: Mode;
  choice?: Choice | undefined;
}

/** 応答が終わっても動いている、裏の作業か下位のエージェント。 */
export interface BackgroundTask {
  id: string;
  /** CLIの言い方での種類。 */
  kind: string;
  /** コマンドか、頼んだことの説明。認証情報は伏せていない。 */
  name: string;
  /** この会話のAIが、シェルで動かした文。分からなければ無い。認証情報は伏せていない。 */
  command?: string;
}

/** 終わったことがAIへ届いていない作業を、持っておく数。 */
export const MAX_FINISHED_KEPT = 20;
/** 終わったことがAIへ届いていない作業。AIが自分で読みに行ったかは分からない。認証情報は伏せていない。 */
export interface FinishedTask {
  name: string;
  isFailed: boolean;
  /** 出力か、下位のエージェントの答え。無ければ空。 */
  output: string;
}

export interface AgentSession {
  /** 権限とモデルが前と違えば、変えてから送る。choiceが無ければ、CLIが使っている物のままにする。 */
  send(text: string, mode: Mode, choice?: Choice, images?: ImageFile[]): void;
  /**
   * 応答の途中へ、作業を止めずに伝える。CLIが読んだら、同じ番号のtoldを返す。
   * 応答が終わるまでに読んだと分からない物は、toldを返さないことがある。今は渡せなければfalse。
   */
  tell(id: string, text: string, images?: ImageFile[]): boolean;
  /** sendで渡した発言を、CLIがまだ読んでいないか。その間に届く物は、前の作業の物。分からないCLIには無い。 */
  hasUnread?(): boolean;
  /** 要求がもう残っていなければfalse。 */
  answer(requestId: string, answer: AgentAnswer): boolean;
  interrupt(): void;
  /**
   * 計画への返事を待つ間、道具を全部断る。待っている許可の要求も断り、承認のツールの返事が渡った後に、応答と裏の作業を止める。
   * 次のsendで解く。断る仕組みが動いたと確かめられないか、作業が止まらなければ、CLIを止めて失敗を知らせる。
   */
  freeze(): void;
  /** 止めて手放す直前に呼ぶ。溜めていて、まだ知らせていない物を知らせる。 */
  beforeStop?(): void;
  stop(): void;
  /** CLIのプロセスの番号。止めた後に、いなくなったことを確かめるのに使う。 */
  readonly pid?: number | undefined;
  /** 応答が終わっても動いている、裏の作業と下位のエージェントの数。分からなければundefined。 */
  backgroundCount(): number | undefined;
  /** その中身。分からないCLIには無い。 */
  background?(): readonly BackgroundTask[];
  /** 終わったことがAIへ届いていない作業。古い順。終わるとAIへ知らせるCLIには無い。 */
  finished?(): readonly FinishedTask[];
  /** 裏の作業が終わったばかりで、その結果を読む応答が、すぐ始まるかもしれないか。 */
  isSettling?(): boolean;
  /** 応答か、数えられる裏の作業が残っているか。 */
  isWorking(): boolean;
  /** 依頼に付ける短い題。会話の流れには残さない。作れなければundefined。 */
  title?(request: string): Promise<string | undefined>;
  /** 会話の流れに残さずに質問する。答えられなければ投げる。無ければ、provider.askを使う。 */
  ask?(question: string): Promise<string>;
}

/** 別の会話へ送る前に、利用者に見せる物。 */
export interface SpeechReview {
  title: string;
  detail: string;
}
/** 会話間のツールの受け口。CLIを動かすたびに作り、止めたら使えなくする。 */
export interface ToolLink {
  /** MCPの名前。 */
  readonly name: string;
  /** MCPの1通に答える。通知にはundefinedを返す。 */
  handle(message: unknown, signal?: AbortSignal): Promise<Record<string, unknown> | undefined>;
  /** HTTPで話すCLIに渡す受け口。 */
  endpoint(): Promise<{ url: string; token: string }>;
  /** 同じ合言葉で、`<受け口>/<名前>`に届いた物を、ほかのサーバーに答えさせる。 */
  serve(servers: Pick<ServerLink, 'names' | 'handle'>): void;
  /** send_messageを使う前に、利用者に聞く内容。聞かなくてよければundefined。 */
  review(args: Record<string, unknown>): SpeechReview | undefined;
  /** 利用者が許可した。同じ中身の送信を1回だけ通す。CLIへ許可を返す前に呼ぶ。 */
  permit(args: Record<string, unknown>): void;
  /** この会話の間は、聞かずに送ってよいか。 */
  canSpeak(): boolean;
  /** 動いている呼び出しを取りやめる。利用者が応答を中断したことは、CLIからは届かないことがある。 */
  cancel(): void;
  close(): void;
}

/** 利用者が設定に書いた、都度起動のMCPサーバーの受け口（onDemand/）。CLIを動かすたびに作り、止めたら本体も止める。 */
export interface ServerLink {
  /** サーバーの名前。会話間のツールとは重ならない。 */
  readonly names: readonly string[];
  /** そのサーバーあての、MCPの1通に答える。通知にはundefinedを返す。 */
  handle(
    name: string,
    message: unknown,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown> | undefined>;
  /** HTTPで話すCLIに渡す、そのサーバーの受け口。 */
  endpoint(name: string): Promise<{ url: string; token: string }>;
  /** サーバーのことを利用者に知らせる。同じ文は、1つの会話で1度だけ出す。 */
  tellOnce(text: string): void;
  /** 動いている呼び出しを取りやめる。本体は止めない。 */
  cancel(): void;
  close(): void;
}

export interface AgentStart {
  cwd: string;
  mode: Mode;
  /** 続きから始める会話の番号。 */
  resume?: string;
  /** AIが使う、会話間のツール。無ければ渡さない。 */
  tools?: ToolLink;
  /** 都度起動のMCPサーバー。無ければ渡さない。利用者がCLIに登録した物と同じに、許可と制限を受ける。 */
  servers?: ServerLink;
  /** 長くなったら、拡張機能が自動で引き継ぐか。利用者のフックが、別に引き継ぎを求めないように知らせる。 */
  willHandOff?: boolean;
  /**
   * 「確認を省く」権限で、この操作を聞かずに通してよいか。無ければ全部聞く。
   * doubtは、CLIの安全確認が止めた理由。審査で気づかなくても聞く。
   */
  review?(action: Action, doubt?: string): Verdict;
  /** 累計で知らせてくるCLIの、この会話の前の累計。数えたことが無ければ無い。 */
  totals?: Totals;
  /** 累計が変わった。CLIを起動し直した後に、totalsで渡す。 */
  onTotals?(totals: Totals): void;
  onSession(ref: string): void;
  emit(event: AgentEvent): void;
  /** CLIのプロセスを作り直すときに、今の物を止める直前に呼ぶ。pidは、止める物の番号。 */
  onLeave?(pid: number): void;
}

export interface AgentProvider {
  id: CliId;
  /** 止めたCLIがいなくなったことを確かめて、会話を引き継げるか。 */
  canHandOff?: boolean;
  /** 使った量を、応答の終わりより前に知らせるか。後に知らせるCLIでは、終わりの時点の量は前の応答の物。 */
  hasUsageBeforeEnd?: boolean;
  /** 応答の外で作業が終わっても、AIへ知らせが届かないか。 */
  canMissFinish?: boolean;
  /** 使えないときの理由。画面を開くたびに確かめる。 */
  blocked?(): string | undefined;
  /** 計画モードを使えないときの理由。 */
  planBlocked?(): string | undefined;
  /** 「確認を省く」権限を使えないときの理由。無ければ、まだ作っていない。 */
  trustBlocked?(): string | undefined;
  /** この文を渡せない理由。渡すと一部が消える物を、送る前に断る。 */
  whyNotSay?(text: string, imageCount: number): string | undefined;
  start(options: AgentStart): AgentSession;
  /** 選べるモデルと`/`コマンド。読めなければ投げる。CLIの側に会話は残さない。 */
  catalog(cwd: string): Promise<Catalog>;
  /** アカウントの利用枠。読めなければ投げる。CLIの側に会話は残さない。 */
  usage(cwd: string): Promise<Usage>;
  /**
   * CLIの記録に、決めた内容が残っているか。markerは送った文に入れた印、requestIdは答えた要求の番号（次の発言として送った物には無い）。
   * 確かめる手段が無いか、記録を読めなければunknownを返す。
   */
  wasDelivered(query: {
    cwd: string;
    ref: string;
    marker: string;
    requestId?: string;
  }): Promise<'delivered' | 'missing' | 'unknown'>;
  /** このフォルダーで始めた前の会話。ターミナルや旧版で始めた物も含み、裏の呼び出しは除く。読めなければ投げる。 */
  listPast(folders: string[]): Promise<PastList>;
  /** 会話を開かずに、その流れに残さずに質問する。道具は使わせない。答えられなければ投げる。 */
  ask?(query: {
    cwd: string;
    ref: string;
    question: string;
    /** 質問に使った量か、分からなかったこと。会話の次の累計に混ざるCLIでは呼ばない。 */
    onSpent?(models: (Spent | Unmeasured)[]): void;
    /** 取りやめの知らせ。届いたらCLIを止め、その理由を投げる。 */
    signal?: AbortSignal;
  }): Promise<string>;
  /** 前のやり取り。読めなければ投げる。 */
  readPast(past: Pick<PastSession, 'cwd' | 'ref'>): Promise<PastRecord>;
}
