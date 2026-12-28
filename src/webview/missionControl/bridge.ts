import { ArtifactStates } from './artifactStates';
import type { CapabilitiesView } from '../../provider/capabilities';
import type { ChildHistoryResult } from '../../provider/childHistoryTypes';
import type { ArtifactRequest, ArtifactResult } from './artifactProtocol';
import type { CandidateRequest, CandidateResult } from './candidateProtocol';
import type { DevServerRequest, DevServerResult } from './devServerProtocol';
import type { RestoreRequest, RestoreResult, RestoreTarget } from './restoreProtocol';
import type { TakeoverRequest, TakeoverResult, TakeoverTarget } from './takeoverProtocol';
import type { PreviewRequest, PreviewResult } from './previewProtocol';
import type { DocumentRequest, DocumentScreen } from './documentProtocol';
import type { GitRequest, GitScreen } from './gitProtocol';
import type { NoteDockRaw, NoteDockRequest } from './noteDock';
import type { RoundtableRecord } from '../../roundtable/types';
import type {
  McApprovalDetail,
  McAttachment,
  McAttachmentFile,
  McControlAction,
  McConversation,
  McConversationAction,
  McConversationView,
  McHandoffDetail,
  McHandoffListing,
  McHandoffQuery,
  McHistoryItem,
  McHistorySearchResult,
  McOpenMode,
  McOpening,
  McOpenResult,
  McHostMessage,
  McForgeListing,
  McIssueListing,
  McIssueStartRequest,
  McLaunchChoices,
  McLocalEndpoint,
  McLocalServer,
  McLaunchRepo,
  McAntigravityAction,
  McAntigravityModel,
  McAntigravitySession,
  McAnyLaunchRequest,
  McLaunchRequest,
  McPresetPreview,
  McPresetRow,
  McSettingOrigin,
  McLifecycleOp,
  McLifecycleOutcome,
  McProvider,
  McProviderHealth,
  McConfigCli,
  McConfigSyncApplied,
  McConfigSyncPreview,
  McFilterSpec,
  McPrefKey,
  McQueuedMessage,
  McRunOp,
  McRunTaskOp,
  McSessionSettings,
  McSideQuestion,
  McSlashCommand,
  McSnapshot,
  McTarget,
  McTurn,
  McTokenHistory,
  McSpanExport,
  McUsageForecast,
  McUsageHistory,
  McTodo,
  McTodoInput,
  McPromptTemplate,
  McPromptTemplateInput,
  McLineage,
  McLineageEntry,
  McLineageTarget,
  McSessionGroup,
  McSessionGroupInput,
  McReferenceInput,
  McReferenceTarget,
  McRoundtableRequest,
  McRemovedCitation,
  McSharedReference,
  McWorkCalendar,
  McUnitCost,
  McWorkUnit,
} from './protocol';
import { setHostVisible } from './visibility';

/** webviewの`acquireVsCodeApi()`が返すもの（使う分だけ）。 */
export interface VsCodeApi {
  postMessage(message: unknown): void;
  getState(): unknown;
  setState(state: unknown): void;
}

export interface ControlResult {
  ok: boolean;
  error?: string | undefined;
  approvals?: McApprovalDetail[] | undefined;
  turns?: McTurn[] | undefined;
  /** `turns`の先頭が会話の何件目か（0始まり）と会話全体の件数（Issue #2157）。古い版は返さない。 */
  turnStart?: number | undefined;
  turnTotal?: number | undefined;
  handoff?: McHandoffDetail | undefined;
  sideQuestion?: McSideQuestion | undefined;
  files?: string[] | undefined;
  commands?: McSlashCommand[] | undefined;
  /** `capabilities`の応答（Issue #2404）。 */
  capabilities?: CapabilitiesView | undefined;
  /** `childHistory`の応答（Issue #2438）。 */
  childHistory?: ChildHistoryResult | undefined;
  queued?: McQueuedMessage[] | undefined;
  settings?: McSessionSettings | undefined;
  /** `rewindPreview`の応答（Issue #2160）。 */
  rewindFiles?: string[] | undefined;
  /** 送信前の照合で使えない引用を外した下書き（Issue #2416）。このときは送っていない。 */
  citationDraft?: string | undefined;
  citationsRemoved?: McRemovedCitation[] | undefined;
}

/** `launchOptions`・`pickFolder`・`launch`の応答（Issue #2137）。 */
/** 議論の更新（Issue #2418）。記録か、失敗の理由のどちらか。 */
export interface RoundtableUpdate {
  discussionId: string;
  record?: RoundtableRecord | undefined;
  error?: string | undefined;
}

export interface ReplyResult {
  documents?: DocumentScreen | undefined;
  artifact?: ArtifactResult | undefined;
  /** `previews`の応答（Issue #2410）。 */
  portPreview?: PreviewResult | undefined;
  /** `devServers`の応答（Issue #2430）。 */
  devServers?: DevServerResult | undefined;
  /** `candidates`の応答（Issue #2439）。 */
  candidates?: CandidateResult | undefined;
  /** `takeover`の応答（Issue #2428）。 */
  takeover?: TakeoverResult | undefined;
  /** `restore`の応答（Issue #2429）。 */
  restore?: RestoreResult | undefined;
  git?: GitScreen | undefined;
  /** `reviewDiff`の応答（Issue #2519）。 */
  diff?: string | undefined;
  /** HTML報告を開く1回限りのURL（ブラウザー版だけ。Issue #2519）。 */
  url?: string | undefined;
  ok: boolean;
  error?: string | undefined;
  repos?: McLaunchRepo[] | undefined;
  repo?: McLaunchRepo | undefined;
  cwd?: string | undefined;
  /** `launch`で起動した会話のID（Issue #2518）。 */
  threadId?: string | undefined;
  choices?: McLaunchChoices | undefined;
  localEndpoints?: McLocalEndpoint[] | undefined;
  /** 応答が来ないまま打ち切ったか。届いて実行された可能性が残る。 */
  timedOut?: boolean | undefined;
  /** `antigravityModels`の応答（Issue #2653）。 */
  antigravityModels?: McAntigravityModel[] | undefined;
  /** `antigravityCapabilities`の応答（Issue #2404）。 */
  capabilities?: CapabilitiesView | undefined;
  /** `antigravityChildHistory`の応答（Issue #2714）。 */
  childHistory?: ChildHistoryResult | undefined;
  /** `antigravityTurns`の応答（Issue #2712）。範囲の意味は`ControlResult`と同じ。 */
  turns?: McTurn[] | undefined;
  turnStart?: number | undefined;
  turnTotal?: number | undefined;
  server?: McLocalServer | undefined;
  preview?: McPresetPreview | undefined;
  outcomes?: McLifecycleOutcome[] | undefined;
  opened?: McOpenResult | undefined;
  history?: McHistoryItem[] | undefined;
  historyOmitted?: number | undefined;
  historySearch?: McHistorySearchResult | undefined;
  handoffs?: McHandoffListing | undefined;
  workUnits?: McWorkUnit[] | undefined;
  unitCost?: McUnitCost | undefined;
  calendar?: McWorkCalendar | undefined;
  todos?: McTodo[] | undefined;
  /** 定型文の応答（Issue #2415）。 */
  templates?: McPromptTemplate[] | undefined;
  templateConflict?: McPromptTemplate | null | undefined;
  templateRepo?: string | null | undefined;
  /** 会話グループの応答（Issue #2398）。 */
  groups?: McSessionGroup[] | undefined;
  savedGroup?: McSessionGroup | undefined;
  groupConflict?: McSessionGroup | null | undefined;
  lineage?: McLineage | undefined;
  lineageEntries?: McLineageEntry[] | undefined;
  /** 参照資料の応答（Issue #2416）。 */
  references?: McSharedReference[] | undefined;
  referenceConflict?: McSharedReference | null | undefined;
  citation?: string | undefined;
  /** Antigravityへの送信で、使えない引用を外した下書きと外した引用（Issue #2716）。 */
  citationDraft?: string | undefined;
  citationsRemoved?: McRemovedCitation[] | undefined;
  referenceDraft?: { title: string; body: string; sourceLabel: string } | undefined;
  issues?: McIssueListing | undefined;
  forge?: McForgeListing | undefined;
  issueBody?: string | undefined;
  message?: string | undefined;
  attachments?: McAttachment[] | undefined;
  paths?: string[] | undefined;
  /** `checkAttachmentFiles`の応答（Issue #2402）。 */
  changedFiles?: string[] | undefined;
  /** `usageHistory`の応答（Issue #2176）。 */
  usageHistory?: McUsageHistory | undefined;
  /** `tokenHistory`の応答（Issue #2432）。 */
  tokenHistory?: McTokenHistory | undefined;
  /** `usageForecast`の応答（Issue #2440）。 */
  usageForecast?: McUsageForecast | undefined;
  /** `spanExport`・`setSpanExport`の応答（Issue #2433）。 */
  spanExport?: McSpanExport | undefined;
  providerHealth?: McProviderHealth | undefined;
  configSyncPreview?: McConfigSyncPreview | undefined;
  configSyncApplied?: McConfigSyncApplied | undefined;
  stale?: boolean | undefined;
}

/** ライブtailで届いた直近のやり取り。 */
export interface LiveTurns {
  target: McTarget;
  ok: boolean;
  error?: string | undefined;
  turns?: McTurn[] | undefined;
  turnStart?: number | undefined;
  turnTotal?: number | undefined;
}

export interface Bridge {
  conversations: ConversationBridge;
  /** ブラウザー版（Issue #2517）。VS Codeのダイアログ・エディタに頼るボタンを隠す。 */
  browser?: boolean | undefined;
  request(target: McTarget, action: McControlAction): Promise<ControlResult>;
  /** 起動先の候補を取り寄せる。 */
  launchOptions(): Promise<ReplyResult>;
  /** ローカルの推論先と、モデルの読み込みの状態を聞き直す（Issue #2436）。 */
  localEndpoints(): Promise<ReplyResult>;
  /** 推論サーバーを起動・停止する（Issue #2435）。停止の確認は拡張ホストが出す。 */
  localServer(
    endpointId: string,
    action: 'start' | 'stop',
    generation?: string,
  ): Promise<ReplyResult>;
  /** モデルの取得・削除の画面をVS Codeに出させる（Issue #2434）。取得の終わりは待たない。 */
  manageModels(endpointId: string): Promise<ReplyResult>;
  /** フォルダ選択のダイアログを出させる。 */
  pickFolder(): Promise<ReplyResult>;
  previewPreset(request: McLaunchRequest): Promise<ReplyResult>;
  /** 起動値の採用元を開く（Issue #2405）。 */
  openSettingSource(
    provider: McProvider,
    key: McPresetRow['key'],
    origin: McSettingOrigin,
  ): Promise<ReplyResult>;
  launch(request: McAnyLaunchRequest): Promise<ReplyResult>;
  /** Antigravityのモデルの候補を聞く（Issue #2653）。 */
  antigravityModels(cwd: string): Promise<ReplyResult>;
  /** 一覧からAntigravityのタブを操作する（Issue #2654）。 */
  antigravityControl(
    target: Pick<McAntigravitySession, 'threadId' | 'cwdFull'>,
    action: McAntigravityAction,
  ): Promise<ReplyResult>;
  /** Antigravityの会話で使えるスキル・MCPを聞く（Issue #2404）。 */
  antigravityCapabilities(
    target: Pick<McAntigravitySession, 'threadId' | 'cwdFull'>,
  ): Promise<ReplyResult>;
  /** Antigravityの会話のやり取りを範囲指定で読む（Issue #2712）。`before`を省くと末尾から取る。 */
  antigravityTurns(
    target: Pick<McAntigravitySession, 'threadId' | 'cwdFull'>,
    range: { limit: number; before?: number | undefined },
  ): Promise<ReplyResult>;
  /** Antigravityの子の会話の全文を読む（Issue #2714）。`cursor`を省くと末尾から取る。 */
  antigravityChildHistory(
    target: Pick<McAntigravitySession, 'threadId' | 'cwdFull'>,
    page: { childId: string; cursor?: string | undefined; limit: number },
  ): Promise<ReplyResult>;
  /** 閉じる・archive・delete（Issue #2149の1）。確認は拡張ホストが出す。 */
  lifecycle(op: McLifecycleOp, targets: readonly McTarget[]): Promise<ReplyResult>;
  /** 履歴（archive済みを含む）を取り寄せる。 */
  history(): Promise<ReplyResult>;
  openSession(opening: McOpening, sessionId: string, mode: McOpenMode): Promise<ReplyResult>;
  /** 履歴の1件を開き直す。 */
  historyOpen(provider: McProvider, threadId: string): Promise<ReplyResult>;
  /** 履歴の本文を検索する（Issue #2397）。応答は`historySearch`。 */
  historySearch(
    query: string,
    cursor: number | undefined,
    generation: number,
  ): Promise<ReplyResult>;
  /** handoff台帳を絞り込んで取り寄せる（Issue #2178）。 */
  handoffLedger(query: McHandoffQuery): Promise<ReplyResult>;
  /** handoff本文をエディタで開かせる。 */
  handoffOpen(name: string): Promise<ReplyResult>;
  /** 作業単位の集計を取り寄せる（Issue #2177）。`days`は直近何日分か（0なら全部）。 */
  workUnits(days: number): Promise<ReplyResult>;
  /** 作業履歴カレンダーの1か月分を取り寄せる（Issue #2179）。`month`は1〜12。 */
  workCalendar(year: number, month: number): Promise<ReplyResult>;
  /** 期日付きのTodoの一覧（Issue #2180）。変更の応答も`todos`に変更後の一覧を返す。 */
  todos(): Promise<ReplyResult>;
  todoSave(todo: McTodoInput): Promise<ReplyResult>;
  todoDone(id: string, done: boolean): Promise<ReplyResult>;
  todoDelete(id: string): Promise<ReplyResult>;
  /**
   * 定型文（Issue #2415）。`repoKey`は選んだ会話のもので、プロジェクト用の範囲を決める。
   * 応答の`templates`は個人用と、そのrepoKeyのプロジェクト用。
   */
  templates(repoKey: string | undefined): Promise<ReplyResult>;
  templateSave(repoKey: string | undefined, template: McPromptTemplateInput): Promise<ReplyResult>;
  templateDelete(
    repoKey: string | undefined,
    template: Pick<McPromptTemplate, 'id' | 'scope' | 'revision'>,
  ): Promise<ReplyResult>;
  /**
   * 会話のグループ（Issue #2398）。応答の`groups`は変更後の一覧。`groupSave`で新しく足す
   * 参照は、直前に取り寄せた履歴の一覧にあるものだけが通る。
   */
  groups(): Promise<ReplyResult>;
  groupSave(group: McSessionGroupInput): Promise<ReplyResult>;
  groupDelete(group: Pick<McSessionGroup, 'id' | 'revision'>): Promise<ReplyResult>;
  /** 会話の系列の関係（Issue #2399）。`ref`は`<provider>:<会話ID>`。 */
  historyLineage(ref: string): Promise<ReplyResult>;
  /** 年表の行の項目（Issue #2742）。`refs`は古い順。応答の`lineageEntries`に入る。 */
  lineageEntries(refs: string[]): Promise<ReplyResult>;
  /** 年表の1つの会話の詳細（Issue #2742）。応答の`lineageEntries`に1件入る。 */
  lineageDetail(ref: string): Promise<ReplyResult>;
  /**
   * 参照資料（Issue #2416）。`usableBy`を渡すと、その会話で今使える資料だけを返す。
   * 無ければ管理の一覧（すべて）。
   */
  references(usableBy?: ReferenceSession): Promise<ReplyResult>;
  referenceSave(reference: McReferenceInput): Promise<ReplyResult>;
  /** `usableBy`を付けると、応答の一覧はその会話で使える資料だけになる。 */
  referenceRevoke(
    reference: Pick<McSharedReference, 'id' | 'revision'>,
    usableBy?: ReferenceSession,
  ): Promise<ReplyResult>;
  referenceDelete(reference: Pick<McSharedReference, 'id' | 'revision'>): Promise<ReplyResult>;
  /** 挿入する引用を受け取る。ホストが共有先・期限・取消・版を照合する。 */
  referenceCite(
    to: ReferenceSession,
    reference: Pick<McSharedReference, 'id' | 'revision'>,
  ): Promise<ReplyResult>;
  referenceFromHandoff(name: string): Promise<ReplyResult>;
  /** 議論を始める（Issue #2418）。同意の後に応答し、進み具合は`onRoundtable`で受ける。 */
  roundtableStart(request: McRoundtableRequest): Promise<ReplyResult>;
  roundtableCancel(discussionId: string): Promise<ReplyResult>;
  onRoundtable(listener: (update: RoundtableUpdate) => void): () => void;
  /** 会話画面の帯から、系列の年表を開くよう頼まれた（Issue #2742）。 */
  onOpenLineage(listener: (target: McLineageTarget) => void): () => void;
  /** レビュー待ちの1ファイルをdiffエディタで開かせる（Issue #2138の1）。 */
  openDiff(target: McTarget, path: string): Promise<ReplyResult>;
  /** レビュー待ちの1ファイルの差分を文字で受け取る（ブラウザー版のページ内表示。Issue #2519）。 */
  reviewDiff(target: McTarget, path: string): Promise<ReplyResult>;
  /**
   * 会話のHTML報告を開く1回限りのURLを受け取る（Issue #2519）。ブラウザー版だけが持ち、
   * VS Code版は今までどおり報告をVS Codeで開く。
   */
  reportUrl?: ((target: McTarget) => Promise<ReplyResult>) | undefined;
  /**
   * NoteDockの設定・一覧・本文をWebUIのサーバーから受け取る（Issue #2519）。ブラウザー版だけが
   * 持つ。応答の形は`noteDock.ts`の`parseNoteDock*`で確かめる。
   */
  noteDock?: ((request: NoteDockRequest) => Promise<NoteDockRaw>) | undefined;
  documentLinks(
    conversationKey: string,
    expectedRevision: number,
    request: DocumentRequest,
  ): Promise<ReplyResult>;
  artifacts(
    conversationKey: string,
    expectedRevision: number,
    request: ArtifactRequest,
  ): Promise<ReplyResult>;
  /** 会話のプレビュー用ポートの一覧・開く（Issue #2410）。 */
  previews(
    conversationKey: string,
    expectedRevision: number,
    request: PreviewRequest,
  ): Promise<ReplyResult>;
  /** 会話の作業フォルダーの開発サーバーの一覧・起動・停止（Issue #2430）。 */
  devServers(conversationKey: string, request: DevServerRequest): Promise<ReplyResult>;
  /** 複数案の開始・比較・適用（Issue #2439）。 */
  candidates(request: CandidateRequest): Promise<ReplyResult>;
  /** 会話の担当CLIの交代（Issue #2428）。 */
  takeover(target: TakeoverTarget, request: TakeoverRequest): Promise<ReplyResult>;
  /** 会話とファイルの復元（Issue #2429）。 */
  restore(target: RestoreTarget, request: RestoreRequest): Promise<ReplyResult>;
  /** 復元の失敗を画面に表示したと知らせる。知らせなければ拡張が通知する（Issue #2338）。 */
  restoreShown(previewId: string): void;
  /** 応答の後に届く復元の失敗を受ける（Issue #2338）。戻り値で解除する。 */
  onRestoreFailed(target: RestoreTarget, listener: (message: string) => void): () => void;
  /** 成果物ごとの更新状態（editorRefで引く）。会話画面を閉じても残す。 */
  artifactStates: ArtifactStates;
  gitChange(
    target: McTarget | { conversationKey: string },
    request: GitRequest,
  ): Promise<ReplyResult>;
  /** レビュー待ちを「確認済み」にする。 */
  reviewAck(target: McTarget): Promise<ReplyResult>;
  /** 再開待ちの会話を開き直す（Issue #2138の3）。 */
  resume(target: McTarget): Promise<ReplyResult>;
  /** 再開待ちを一覧から外す。 */
  resumeDismiss(target: McTarget): Promise<ReplyResult>;
  /** ウィンドウのReloadを頼む。確認は拡張ホストが出す。 */
  reloadWindow(): Promise<ReplyResult>;
  /** セッションid（`send_message`の宛先）をクリップボードへコピーさせる。 */
  copyRef(target: McTarget): Promise<ReplyResult>;
  /** 添付するファイルを選ばせる（Issue #2158）。`cwd`はダイアログの初期位置。 */
  pickAttachments(cwd: string | undefined): Promise<ReplyResult>;
  /** 添付の元ファイルが選んだ時から変わっていないかを確かめる（Issue #2402）。 */
  checkAttachmentFiles(files: readonly McAttachmentFile[]): Promise<ReplyResult>;
  /** runへの操作（Issue #2150）。 */
  runOp(op: McRunOp, runId: string): Promise<ReplyResult>;
  runParallel(runId: string, maxParallel: number): Promise<ReplyResult>;
  runStart(): Promise<ReplyResult>;
  issueList(folder: string): Promise<ReplyResult>;
  /** IssueとPR/MRの一覧（Issue #2519）。ブラウザー版の画面だけが使う。 */
  forgeListing(folder: string): Promise<ReplyResult>;
  /** Issue本文（Issue #2519）。ブラウザー版の画面だけが使う。 */
  forgeIssueBody(folder: string, issue: number): Promise<ReplyResult>;
  issueStart(request: McIssueStartRequest): Promise<ReplyResult>;
  /**
   * 許可リストの拡張コマンドを実行させる（Issue #2161）。送るのはidだけ。`target`は
   * 選択中のセッションのproviderを渡すコマンドにだけ付ける。
   */
  runCommand(command: string, target?: McTarget): Promise<ReplyResult>;
  /** runのタスク1件への操作（Issue #2162）。 */
  runTaskOp(op: McRunTaskOp, runId: string, taskId: string): Promise<ReplyResult>;
  /** 失敗した実行回の会話を開く（Issue #2413）。 */
  runTaskOpenFailure(
    runId: string,
    taskId: string,
    stage: string,
    attempt: number,
  ): Promise<ReplyResult>;
  /** MCの設定を1つ変える（Issue #2162）。 */
  setPref(key: McPrefKey, value: boolean | number): Promise<ReplyResult>;
  /** 絞り込みに名前を付けて保存する（Issue #2162）。 */
  saveFilter(name: string, filter: McFilterSpec): Promise<ReplyResult>;
  deleteFilter(name: string): Promise<ReplyResult>;
  /** 作業履歴から利用枠の推移を組ませる（Issue #2176）。 */
  usageHistory(): Promise<ReplyResult>;
  /** 期間別のトークン・費用の集計（Issue #2432）。 */
  tokenHistory(query: {
    from: string;
    to: string;
    timeZone: string;
    modelId?: string | undefined;
  }): Promise<ReplyResult>;
  /** 会話の終了時の予測（Issue #2440）。 */
  usageForecast(): Promise<ReplyResult>;
  /** 処理記録の出力の状態と変更（Issue #2433）。 */
  spanExport(): Promise<ReplyResult>;
  setSpanExport(change: { enabled: boolean; endpoint: string }): Promise<ReplyResult>;
  providerHealth(sourceId: McProviderHealth['sourceId'], refresh: boolean): Promise<ReplyResult>;
  /** 設定の同期の比較（Issue #2414）。 */
  configSyncPreview(from: McConfigCli, to: McConfigCli): Promise<ReplyResult>;
  /** 設定の同期の反映（Issue #2414）。確認ダイアログは拡張ホストが出す。 */
  configSyncApply(
    from: McConfigCli,
    to: McConfigCli,
    destVersion: string,
    selectedIds: string[],
  ): Promise<ReplyResult>;
  /** ライブtailの対象を伝える。`undefined`で止める。 */
  watch(target: McTarget | undefined, sessionDetail?: boolean): void;
  onLiveTurns(listener: (live: LiveTurns) => void): () => void;
  onSnapshot(listener: (snapshot: McSnapshot) => void): () => void;
  /** 画面がメッセージを受けられるようになったことを知らせる。拡張ホストは最初の一覧を返す。 */
  ready(): void;
  refreshSnapshot(): void;
  getState(): unknown;
  setState(state: unknown): void;
}

/** `window`のうち使う分だけ。DOMの型に依らず単体テストから渡せるようにする。 */
export interface MessageTarget {
  addEventListener(
    type: 'message',
    listener: (event: { data: unknown; source?: unknown }) => void,
  ): void;
}

/** HTML報告のURLを受け取れなかったときの文言（Issue #2519） */
export const REPORT_URL_ERROR = 'HTML報告を開けませんでした';

/** 親をたどる段数の上限。入れ子のフレームが深くても止まるようにする */
const MAX_FRAME_DEPTH = 16;

/**
 * `source`が`self`の子孫のフレームか。ブラウザー版のHTML報告（Issue #2519）はAIが作る信頼できない
 * 入力で、sandboxの中からでも`parent.postMessage`でホストのメッセージを装える。それを受けないために使う。
 * VS Code版のホストのメッセージは親のフレームから、ブラウザー版のshimのものは`source`無しで届く。
 * 別オリジンのフレームでも`parent`は読める。
 */
export function isFromDescendantFrame(source: unknown, self: unknown): boolean {
  let frame = source;
  for (let depth = 0; depth < MAX_FRAME_DEPTH; depth += 1) {
    if (typeof frame !== 'object' || frame === null || frame === self) {
      return false;
    }
    const parent: unknown = (frame as { parent?: unknown }).parent;
    if (parent === self) {
      return true;
    }
    if (parent === frame) {
      return false;
    }
    frame = parent;
  }
  // たどり切れないほど深いものは、子孫かどうか確かめられないので受けない
  return true;
}

/** 応答が来ない操作を打ち切るまでの時間。拡張ホスト側は別ウィンドウ宛てを5秒で打ち切る。 */
const REQUEST_TIMEOUT_MS = 15_000;
/**
 * 拡張ホストが別ウィンドウ宛てを長く待つ操作（画像付きの送信・候補の取り寄せ。Issue #2158）の打ち切り。
 * 拡張ホスト側の上限（45秒）より長くとり、ホストの失敗の理由を先に受け取る。
 */
const LONG_REQUEST_TIMEOUT_MS = 60_000;
const LONG_ACTIONS: ReadonlySet<McControlAction['action']> = new Set([
  'sendWithAttachments',
  'fileCandidates',
  'commandCandidates',
  'capabilities',
  // 子の記録のファイルを読む（Issue #2438）
  'childHistory',
  // 全承認の同意ダイアログを人が閉じるまで返らない（Issue #2159）
  'changeSetting',
  // 名前の保存・分岐・タブの作り直し・CLIへの巻き戻しの問い合わせ（Issue #2160）
  'rename',
  'fork',
  'clear',
  'rewindPreview',
  'rewind',
]);

function timeoutFor(action: McControlAction): number {
  return LONG_ACTIONS.has(action.action) ? LONG_REQUEST_TIMEOUT_MS : REQUEST_TIMEOUT_MS;
}

/**
 * `launchOptions`・`pickFolder`・`launch`の打ち切り。フォルダ選択のダイアログは人が閉じるまで
 * 返らず、worktreeの作成も時間がかかるため、操作より長く待つ。
 */
const REPLY_TIMEOUT_MS = 10 * 60_000;

/** Antigravityのタブの操作の打ち切り。設定の変更はCLIの応答を待つので、少し長く取る。 */
const ANTIGRAVITY_CONTROL_TIMEOUT_MS = 60_000;

/**
 * 拡張ホストとのやり取り。操作には通し番号（`seq`）を振り、`controlResult`の応答と結び付ける。
 * 拡張ホストから届くメッセージは`type`で振り分け、知らない形は捨てる。
 */
export function createBridge(api: VsCodeApi, target: MessageTarget): Bridge {
  const conversations = new ConversationBridge(api);
  const artifactStates = new ArtifactStates();
  let seq = 0;
  const waiting = new Map<number, (result: ControlResult) => void>();
  const replies = new Map<number, (result: ReplyResult) => void>();
  const listeners = new Set<(snapshot: McSnapshot) => void>();
  const liveListeners = new Set<(live: LiveTurns) => void>();
  const roundtableListeners = new Set<(update: RoundtableUpdate) => void>();
  const openLineageListeners = new Set<(target: McLineageTarget) => void>();
  const restoreFailureListeners = new Set<
    (provider: string, threadId: string, text: string) => void
  >();
  const call = (
    message: Record<string, unknown>,
    timeoutMs = REPLY_TIMEOUT_MS,
  ): Promise<ReplyResult> => {
    seq += 1;
    const id = seq;
    return new Promise<ReplyResult>((resolve) => {
      const timer = setTimeout(() => {
        if (replies.delete(id)) {
          resolve({ ok: false, error: '拡張機能から応答がありませんでした', timedOut: true });
        }
      }, timeoutMs);
      replies.set(id, (result) => {
        clearTimeout(timer);
        resolve(result);
      });
      api.postMessage({ ...message, seq: id });
    });
  };
  target.addEventListener('message', (event) => {
    if (isFromDescendantFrame(event.source, target)) {
      return;
    }
    const message = event.data as McHostMessage | undefined;
    if (typeof message !== 'object' || message === null) {
      return;
    }
    if (message.type === 'conversations') {
      conversations.receive(message);
      return;
    }
    if (message.type === 'openLineage') {
      for (const listener of openLineageListeners) {
        listener({ ref: message.ref, focus: message.focus });
      }
      return;
    }
    if (message.type === 'restoreFailed') {
      for (const listener of restoreFailureListeners) {
        listener(message.provider, message.threadId, message.message);
      }
      return;
    }
    if (message.type === 'roundtableUpdate') {
      for (const listener of roundtableListeners) {
        listener({
          discussionId: message.discussionId,
          record: message.record,
          error: message.error,
        });
      }
      return;
    }
    if (message.type === 'artifactUpdate') {
      artifactStates.set(message.update);
      return;
    }
    if (message.type === 'visibility') {
      setHostVisible(message.visible);
      return;
    }
    if (message.type === 'snapshot') {
      for (const listener of listeners) {
        listener(message.snapshot);
      }
      return;
    }
    if (message.type === 'reply') {
      const resolve = replies.get(message.seq);
      if (resolve !== undefined) {
        replies.delete(message.seq);
        // 項目を1つずつ写すと、応答へ足した項目が画面へ届かなくなる（Issue #2712）
        resolve(message);
      }
      return;
    }
    if (message.type === 'liveTurns') {
      for (const listener of liveListeners) {
        listener({
          target: message.target,
          ok: message.ok,
          error: message.error,
          turns: message.turns,
          turnStart: message.turnStart,
          turnTotal: message.turnTotal,
        });
      }
      return;
    }
    if (message.type === 'controlResult') {
      const resolve = waiting.get(message.seq);
      if (resolve !== undefined) {
        waiting.delete(message.seq);
        resolve({
          ok: message.ok,
          error: message.error,
          approvals: message.approvals,
          turns: message.turns,
          turnStart: message.turnStart,
          turnTotal: message.turnTotal,
          handoff: message.handoff,
          sideQuestion: message.sideQuestion,
          files: message.files,
          commands: message.commands,
          capabilities: message.capabilities,
          childHistory: message.childHistory,
          queued: message.queued,
          settings: message.settings,
          rewindFiles: message.rewindFiles,
          citationDraft: message.citationDraft,
          citationsRemoved: message.citationsRemoved,
        });
      }
    }
  });
  return {
    conversations,
    request(to, action) {
      seq += 1;
      const id = seq;
      return new Promise<ControlResult>((resolve) => {
        const timer = setTimeout(() => {
          if (waiting.delete(id)) {
            resolve({ ok: false, error: '拡張機能から応答がありませんでした' });
          }
        }, timeoutFor(action));
        waiting.set(id, (result) => {
          clearTimeout(timer);
          resolve(result);
        });
        // 宛先は3つの値だけを載せる（Inboxの項目をそのまま渡されても、余計な値を送らない）
        api.postMessage({
          type: 'control',
          seq: id,
          windowId: to.windowId,
          provider: to.provider,
          threadId: to.threadId,
          ...action,
        });
      });
    },
    launchOptions: () => call({ type: 'launchOptions' }),
    localEndpoints: () => call({ type: 'localEndpoints' }),
    localServer: (endpointId, action, generation) =>
      call({ type: 'localServer', endpointId, action, generation }),
    manageModels: (endpointId) => call({ type: 'manageModels', endpointId }),
    pickFolder: () => call({ type: 'pickFolder' }),
    previewPreset: (request) => call({ ...request, type: 'previewPreset' }),
    openSettingSource: (provider, key, origin) =>
      call({ type: 'openSettingSource', provider, key, origin }),
    antigravityModels: (cwd) => call({ type: 'antigravityModels', cwd }),
    antigravityControl: ({ threadId, cwdFull }, action) =>
      call(
        { ...action, type: 'antigravityControl', threadId, cwd: cwdFull },
        ANTIGRAVITY_CONTROL_TIMEOUT_MS,
      ),
    antigravityCapabilities: ({ threadId, cwdFull }) =>
      call({ type: 'antigravityCapabilities', threadId, cwd: cwdFull }),
    antigravityTurns: ({ threadId, cwdFull }, range) =>
      call({ type: 'antigravityTurns', threadId, cwd: cwdFull, ...range }),
    antigravityChildHistory: ({ threadId, cwdFull }, page) =>
      call({ type: 'antigravityChildHistory', threadId, cwd: cwdFull, ...page }),
    launch: (request) => {
      if (request.provider === 'antigravity') {
        const { cwd, provider, prompt, worktree, draft, model, mode, localEndpoint, localModel } =
          request;
        return call({
          type: 'launch',
          cwd,
          provider,
          prompt,
          worktree,
          draft,
          model,
          mode,
          localEndpoint,
          localModel,
        });
      }
      return call({
        type: 'launch',
        cwd: request.cwd,
        provider: request.provider,
        prompt: request.prompt,
        worktree: request.worktree,
        draft: request.draft,
        model: request.model,
        effort: request.effort,
        approval: request.approval,
        preset: request.preset,
        profile: request.profile,
        localEndpoint: request.localEndpoint,
        localModel: request.localModel,
        previewRevision: request.previewRevision,
      });
    },
    lifecycle: (op, targets) => call({ type: 'lifecycle', op, targets: targets.map(targetOnly) }),
    history: () => call({ type: 'history' }),
    openSession: ({ windowId, generation }, sessionId, mode) =>
      call({ type: 'openSession', windowId, generation, sessionId, mode }),
    historyOpen: (provider, threadId) => call({ type: 'historyOpen', provider, threadId }),
    historySearch: (query, cursor, generation) =>
      call({ type: 'historySearch', query, cursor, generation }),
    handoffLedger: (query) => call({ type: 'handoffLedger', query }),
    handoffOpen: (name) => call({ type: 'handoffOpen', name }),
    workUnits: (days) => call({ type: 'workUnits', days }),
    workCalendar: (year, month) => call({ type: 'workCalendar', year, month }),
    todos: () => call({ type: 'todos' }),
    todoSave: (todo) => call({ type: 'todoSave', todo }),
    todoDone: (id, done) => call({ type: 'todoDone', id, done }),
    todoDelete: (id) => call({ type: 'todoDelete', id }),
    templates: (repoKey) => call({ type: 'templates', repoKey }),
    templateSave: (repoKey, template) => call({ type: 'templateSave', repoKey, template }),
    templateDelete: (repoKey, { id, scope, revision }) =>
      call({ type: 'templateDelete', repoKey, id, scope, revision }),
    groups: () => call({ type: 'groups' }),
    groupSave: (group) => call({ type: 'groupSave', group }),
    groupDelete: ({ id, revision }) => call({ type: 'groupDelete', id, revision }),
    historyLineage: (ref) => call({ type: 'historyLineage', ref }),
    lineageEntries: (refs) => call({ type: 'lineageEntries', refs }),
    lineageDetail: (ref) => call({ type: 'lineageDetail', ref }),
    references: (usableBy) =>
      call({ type: 'references', usableBy: usableBy && referenceTargetOnly(usableBy) }),
    referenceSave: (reference) => call({ type: 'referenceSave', reference }),
    referenceRevoke: ({ id, revision }, usableBy) =>
      call({
        type: 'referenceRevoke',
        id,
        revision,
        usableBy: usableBy && referenceTargetOnly(usableBy),
      }),
    referenceDelete: ({ id, revision }) => call({ type: 'referenceDelete', id, revision }),
    referenceCite: (to, { id, revision }) =>
      call({ type: 'referenceCite', ...referenceTargetOnly(to), id, revision }),
    referenceFromHandoff: (name) => call({ type: 'referenceFromHandoff', name }),
    roundtableStart: (request) => call({ type: 'roundtableStart', request }),
    roundtableCancel: (discussionId) => call({ type: 'roundtableCancel', discussionId }),
    onOpenLineage(listener) {
      openLineageListeners.add(listener);
      return () => {
        openLineageListeners.delete(listener);
      };
    },
    onRoundtable(listener) {
      roundtableListeners.add(listener);
      return () => {
        roundtableListeners.delete(listener);
      };
    },
    openDiff: (to, file) => call({ type: 'openDiff', ...targetOnly(to), path: file }),
    reviewDiff: (to, file) => call({ type: 'reviewDiff', ...targetOnly(to), path: file }),
    documentLinks: (conversationKey, expectedRevision, request) =>
      call({ type: 'documentLinks', conversationKey, expectedRevision, request }),
    artifacts: (conversationKey, expectedRevision, request) =>
      call({ type: 'artifacts', conversationKey, expectedRevision, request }),
    previews: (conversationKey, expectedRevision, request) =>
      call({ type: 'previews', conversationKey, expectedRevision, request }),
    devServers: (conversationKey, request) =>
      call({ type: 'devServers', conversationKey, request }),
    candidates: (request) => call({ type: 'candidates', request }),
    takeover: ({ windowId, provider, threadId }, request) =>
      call({ type: 'takeover', windowId, provider, threadId, request }),
    restoreShown(previewId) {
      api.postMessage({ type: 'restoreShown', previewId });
    },
    onRestoreFailed(target, listener) {
      const receive = (provider: string, threadId: string, text: string) => {
        if (provider === target.provider && threadId === target.threadId) listener(text);
      };
      restoreFailureListeners.add(receive);
      return () => {
        restoreFailureListeners.delete(receive);
      };
    },
    restore: ({ windowId, provider, threadId }, request) =>
      call({ type: 'restore', windowId, provider, threadId, request }),
    artifactStates,
    gitChange: (to, request) =>
      call({
        type: 'gitChange',
        ...('conversationKey' in to ? { conversationKey: to.conversationKey } : targetOnly(to)),
        request,
      }),
    reviewAck: (to) => call({ type: 'reviewAck', ...targetOnly(to) }),
    resume: (to) => call({ type: 'resume', ...targetOnly(to) }),
    resumeDismiss: (to) => call({ type: 'resumeDismiss', ...targetOnly(to) }),
    reloadWindow: () => call({ type: 'reloadWindow' }),
    copyRef: (to) => call({ type: 'copyRef', ...targetOnly(to) }),
    pickAttachments: (cwd) => call({ type: 'pickAttachments', cwd }),
    checkAttachmentFiles: (files) => call({ type: 'checkAttachmentFiles', files: [...files] }),
    runOp: (op, runId) => call({ type: 'runOp', op, runId }),
    runParallel: (runId, maxParallel) => call({ type: 'runParallel', runId, maxParallel }),
    runStart: () => call({ type: 'runStart' }),
    issueList: (folder) => call({ type: 'issueList', folder }),
    forgeListing: (folder) => call({ type: 'forgeListing', folder }),
    forgeIssueBody: (folder, issue) => call({ type: 'forgeIssueBody', folder, number: issue }),
    issueStart: (request) =>
      call({
        type: 'issueStart',
        folder: request.folder,
        engine: request.engine,
        roadmapIssueNumbers: request.roadmapIssueNumbers,
        issueNumbers: request.issueNumbers,
      }),
    runCommand: (command, to) =>
      call(
        to === undefined
          ? { type: 'runCommand', command }
          : { type: 'runCommand', command, ...targetOnly(to) },
      ),
    runTaskOp: (op, runId, taskId) => call({ type: 'runTaskOp', op, runId, taskId }),
    runTaskOpenFailure: (runId, taskId, stage, attempt) =>
      call({ type: 'runTaskOpenFailure', runId, taskId, stage, attempt }),
    setPref: (key, value) => call({ type: 'setPref', key, value }),
    saveFilter: (name, filter) => call({ type: 'saveFilter', name, filter }),
    deleteFilter: (name) => call({ type: 'deleteFilter', name }),
    providerHealth: (sourceId, refresh) => call({ type: 'providerHealth', sourceId, refresh }),
    usageHistory: () => call({ type: 'usageHistory' }),
    tokenHistory: (query) => call({ type: 'tokenHistory', ...query }),
    usageForecast: () => call({ type: 'usageForecast' }),
    spanExport: () => call({ type: 'spanExport' }),
    setSpanExport: (change) => call({ type: 'setSpanExport', ...change }),
    configSyncPreview: (from, to) => call({ type: 'configSyncPreview', from, to }),
    configSyncApply: (from, to, destVersion, selectedIds) =>
      call({ type: 'configSyncApply', from, to, destVersion, selectedIds }),
    watch(target, sessionDetail) {
      api.postMessage({
        type: 'watch',
        sessionDetail,
        target:
          target === undefined
            ? undefined
            : { windowId: target.windowId, provider: target.provider, threadId: target.threadId },
      });
    },
    onLiveTurns(listener) {
      liveListeners.add(listener);
      return () => {
        liveListeners.delete(listener);
      };
    },
    onSnapshot(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    ready: () => api.postMessage({ type: 'ready' }),
    refreshSnapshot: () => api.postMessage({ type: 'refreshSnapshot' }),
    getState: () => api.getState(),
    setState: (state) => api.setState(state),
  };
}

/** 参照資料を使う会話。Antigravityの行は、照合先を見分ける作業ディレクトリも使う（Issue #2716）。 */
export type ReferenceSession =
  McTarget | Pick<McAntigravitySession, 'provider' | 'threadId' | 'cwdFull'>;

/** 宛先の3つの値だけを取り出す（行の項目をそのまま渡されても、余計な値を送らない）。 */
function targetOnly(target: McTarget): McTarget {
  return { windowId: target.windowId, provider: target.provider, threadId: target.threadId };
}

function referenceTargetOnly(session: ReferenceSession): McReferenceTarget {
  return session.provider === 'antigravity'
    ? { provider: session.provider, threadId: session.threadId, cwd: session.cwdFull }
    : targetOnly(session);
}

/** タブを切り替えても下書きは会話ごとに保持し、webviewの永続状態には入れない。 */
export class ConversationBridge {
  private seq = 0;
  private readonly drafts = new Map<string, string>();
  private readonly listeners = new Set<() => void>();
  private sending: { key: string; text: string } | undefined;
  view: McConversationView | undefined;
  readonly disconnectedDrafts = new Map<
    string,
    { target: McConversation['target']; text: string }
  >();

  constructor(private readonly api: VsCodeApi) {}

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  get draft(): string {
    return this.drafts.get(this.view?.selected ?? '') ?? '';
  }

  set draft(text: string) {
    const key = this.view?.selected;
    if (key) this.drafts.set(key, text);
    this.notify();
  }

  get busy(): boolean {
    return !!this.view?.pending || this.view?.seq !== this.seq;
  }

  dispatch(action: McConversationAction): void {
    if (action.action === 'execute' && this.busy) return;
    this.sending =
      action.action === 'execute' && action.feature === 'send' && action.text
        ? { key: action.key, text: action.text }
        : undefined;
    this.api.postMessage({ type: 'conversation', seq: ++this.seq, ...action });
    this.notify();
  }

  /** 一覧から会話を選んだ回数（Issue #2654）。増えたら「会話の接続」欄を開く。 */
  openCount = 0;
  /** 会話を選び、「会話の接続」欄を開く。選び直すと購読が切れるので、選択済みなら開くだけにする。 */
  open(key: string): void {
    this.openCount += 1;
    if (this.view?.selected === key) this.notify();
    else this.dispatch({ action: 'select', key });
  }

  receive(view: McConversationView): void {
    if (view.seq !== this.seq || !(view.version > (this.view?.version ?? 0))) return;
    if (this.view && this.drafts.size) {
      const keys = new Set(view.entries.map((entry) => entry.key));
      for (const { key, target } of this.view.entries) {
        if (keys.has(key)) continue;
        const text = this.drafts.get(key);
        if (text) this.disconnectedDrafts.set(key, { target, text });
        this.drafts.delete(key);
      }
    }
    // 待ち項目のIDを送らない旧形式では、操作可能な要求はない。
    this.view = Array.isArray(view.pendingIds) ? view : { ...view, pendingIds: [] };
    if (!view.pending && this.sending) {
      if (
        view.completed === 'send' &&
        this.sending.key === view.selected &&
        this.draft === this.sending.text
      ) {
        this.drafts.delete(this.sending.key);
      }
      this.sending = undefined;
    }
    this.notify();
  }

  private notify(): void {
    for (const listener of this.listeners) listener();
  }
}
