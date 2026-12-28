import type { McControlAction, McWebviewMessage } from '../webview/missionControl/protocol';
import { isBrowserAntigravityControlAllowed } from './antigravityControl';
import { isBrowserLaunchAllowed } from './antigravityLaunch';

/**
 * ブラウザー版Mission Control（Issue #2517）から届くメッセージの許可表。
 *
 * ブラウザーのタブはVS Codeの外にあり、同じPCのほかのプログラムからも届きうる。そこで
 * `McWebviewMessage`の種類（type）と、会話への操作（controlのaction）の2段で絞る。
 * 表に無い種類は拒否する。`satisfies`で全種を列挙させ、protocol.tsに種類が増えたら型エラーで
 * ここの見直しを求める。
 */

type Verdict = 'allow' | 'deny';

const TYPE_POLICY = {
  // 読み取り
  ready: 'allow',
  refreshSnapshot: 'allow',
  watch: 'allow',
  conversation: 'allow',
  launchOptions: 'allow',
  antigravityModels: 'allow',
  // `launchOptions`で返す一覧の取り直し（Issue #2436）
  localEndpoints: 'allow',
  // 停止だけ下のcheckで拒否する
  localServer: 'allow',
  // 選択も確認もVS Codeに出すので、ブラウザーからは受けない（Issue #2434）
  manageModels: 'deny',
  previewPreset: 'allow',
  // 拡張ホスト側のエディタで設定画面・設定ファイルを開くため、ブラウザーからは出さない（Issue #2405）
  openSettingSource: 'deny',
  history: 'allow',
  handoffLedger: 'allow',
  workUnits: 'allow',
  workCalendar: 'allow',
  todos: 'allow',
  templates: 'allow',
  groups: 'allow',
  references: 'allow',
  referenceCite: 'allow',
  documentLinks: 'allow',
  artifacts: 'allow',
  providerHealth: 'allow',
  usageHistory: 'allow',
  tokenHistory: 'allow',
  usageForecast: 'allow',
  // 会話の処理記録の送信先を見せ、変える。送信先のパスは認証情報を含みうるため、VS Codeの画面だけ（Issue #2433）
  spanExport: 'deny',
  setSpanExport: 'deny',
  // ユーザー単位の設定ファイルを読み書きするため、VS Codeの画面からだけ受ける（Issue #2414）
  configSyncPreview: 'deny',
  configSyncApply: 'deny',
  issueList: 'allow',
  forgeListing: 'allow',
  forgeIssueBody: 'allow',
  // 起動・保存
  control: 'allow',
  // Antigravityの、操作を自動で承認する実行モードだけ下のcheckで拒否する（Issue #2653）
  launch: 'allow',
  // 実行モードの変更だけ下のcheckで拒否する（Issue #2654）
  antigravityControl: 'allow',
  // 読むだけ。スキル・MCPの名前と状態を返す（Issue #2404）
  antigravityCapabilities: 'allow',
  // 会話のやり取りを読むだけ。Claude Code・Codexの`recentTurns`と同じく許可する（Issue #2712）
  antigravityTurns: 'allow',
  // 子の会話を読むだけ。Claude Code・Codexの`childHistory`と同じく許可する（Issue #2714）
  antigravityChildHistory: 'allow',
  openSession: 'allow',
  historyOpen: 'allow',
  historySearch: 'allow',
  // 系列の関係を読むだけ。書き込みもCLIへの送信もしない（Issue #2399）
  historyLineage: 'allow',
  lineageEntries: 'allow',
  lineageDetail: 'allow',
  runOp: 'allow',
  runParallel: 'allow',
  issueStart: 'allow',
  todoSave: 'allow',
  todoDone: 'allow',
  templateSave: 'allow',
  // 既存のグループの参照を空にする保存も通るが、定型文・Todoの保存と同じく許す。消えるのは
  // 束ね方だけで、履歴やCLIの会話には触れないため（Issue #2398）
  groupSave: 'allow',
  // 共有を狭める操作なので受ける（Issue #2416）
  referenceRevoke: 'allow',
  // 共有先・期限を広げられる保存と、台帳の本文の読み出しはVS Codeの画面だけ（Issue #2416）
  referenceSave: 'deny',
  referenceFromHandoff: 'deny',
  // 利用者のCLIへ議題を送る。同意はVS Codeのmodalで取るので、ブラウザー版からは受けない（Issue #2418）
  roundtableStart: 'deny',
  roundtableCancel: 'deny',
  saveFilter: 'allow',
  deleteFilter: 'allow',
  setPref: 'allow',
  reviewAck: 'allow',
  // 切れた会話の再開は、今の動きのまま配信担当のウィンドウでタブを開く
  resume: 'allow',
  resumeDismiss: 'allow',
  // 中身で分ける（下のcheck参照）
  lifecycle: 'allow',
  runTaskOp: 'allow',
  previews: 'allow',
  // 起動の確認をVS Codeのmodalで取るので、ブラウザー版からは受けない（Issue #2430）
  devServers: 'deny',
  // 会話をVS Codeのタブで開き、適用の確認もVS Codeのmodalで取る（Issue #2439）
  candidates: 'deny',
  // 交代先の会話をVS Codeのタブで開くので、ブラウザー版からは受けない（Issue #2428）
  takeover: 'deny',
  // 分岐した会話をVS Codeのタブで開くので、ブラウザー版からは受けない（Issue #2429）
  restore: 'deny',
  restoreShown: 'deny',
  // VS Codeの画面・ダイアログに頼る操作
  runCommand: 'deny',
  // VS Codeのコマンド（agent.taskRun.start）で入力欄を出す
  runStart: 'deny',
  reloadWindow: 'deny',
  pickFolder: 'deny',
  pickAttachments: 'deny',
  checkAttachmentFiles: 'deny',
  openDiff: 'deny',
  // openDiffの代わりに、差分を文字で返してページ内に出す（Issue #2519）
  reviewDiff: 'allow',
  // 閉じた会話を開き直すと拡張ホストでCLIのプロセスを起動する（指示は送らず、再実行もしない）ため、
  // 遠隔の画面からは受けない（Issue #2413）
  runTaskOpenFailure: 'deny',
  handoffOpen: 'deny',
  copyRef: 'deny',
  // 削除
  todoDelete: 'deny',
  templateDelete: 'deny',
  groupDelete: 'deny',
  referenceDelete: 'deny',
  // Gitの読み取り・ステージ・ステージ解除・ブランチ作成と切替（Issue #2519）。適用はpreviewで
  // 見せた内容のトークンが無いと通らず、確認待ちは接続ごとのcontrollerが持つ。commit・pushは
  // 通信の型に無い
  gitChange: 'allow',
} as const satisfies Record<McWebviewMessage['type'], Verdict>;

const ACTION_POLICY = {
  open: 'allow',
  interrupt: 'allow',
  pauseLoop: 'allow',
  resumeLoop: 'allow',
  approvalDetail: 'allow',
  recentTurns: 'allow',
  send: 'allow',
  approvalDecision: 'allow',
  answerQuestion: 'allow',
  answerPrompt: 'allow',
  answerTaskRunQuestion: 'allow',
  handoffDetail: 'allow',
  handoffDecision: 'allow',
  sideQuestion: 'allow',
  sideQuestionResult: 'allow',
  sendWithAttachments: 'allow',
  fileCandidates: 'allow',
  commandCandidates: 'allow',
  capabilities: 'allow',
  // 子の記録を読むだけ。親のやり取り（recentTurns）と同じく許可する（Issue #2438）
  childHistory: 'allow',
  queuedMessages: 'allow',
  cancelQueued: 'allow',
  sessionSettings: 'allow',
  // 承認レベルだけ下のcheckで拒否する
  changeSetting: 'allow',
  rename: 'allow',
  // 分岐・引き継ぎは新しい会話がVS Code側に開き、失敗の通知もVS Code側にだけ出る（Issue #2518）
  fork: 'deny',
  pin: 'allow',
  unpin: 'allow',
  handoff: 'deny',
  rewindPreview: 'allow',
  markRead: 'allow',
  clear: 'deny',
  rewind: 'deny',
} as const satisfies Record<McControlAction['action'] | 'markRead', Verdict>;

export const WEB_DENIED_MESSAGE = 'この操作はブラウザーからは使えません。VS Codeで操作してください';

function lookup<T extends Record<string, Verdict>>(table: T, key: unknown): Verdict {
  return (typeof key === 'string' && Object.hasOwn(table, key) && table[key]) || 'deny';
}

/** 旧WebUIの操作（`action`）が、ブラウザーから受けてよい操作の表で`allow`かどうか（Issue #2553）。 */
export function isWebControlActionAllowed(action: unknown): boolean {
  return lookup(ACTION_POLICY, action) === 'allow';
}

/** `request`の1項目を取り出す。requestがオブジェクトでなければundefined。 */
function requestField(m: Record<string, unknown>, field: 'op' | 'action' | 'selection'): unknown {
  const request = m.request;
  if (typeof request !== 'object' || request === null || Array.isArray(request)) return undefined;
  return (request as Record<string, unknown>)[field];
}

/** ブラウザーから受けるGitの要求（Issue #2519）。commit・pushは通信の型に無い。 */
const WEB_GIT_ACTIONS: ReadonlySet<unknown> = new Set(['read', 'preview', 'apply']);

/** ブラウザーから下見できるGitの操作。適用は下見のトークンが要るので、下見の段で絞れば足りる。 */
const WEB_GIT_OPS: ReadonlySet<unknown> = new Set(['stage', 'unstage', 'create', 'switch']);

function isWebGitRequest(m: Record<string, unknown>): boolean {
  const action = requestField(m, 'action');
  if (!WEB_GIT_ACTIONS.has(action)) return false;
  if (action !== 'preview') return true;
  const selection = requestField(m, 'selection');
  if (typeof selection !== 'object' || selection === null || Array.isArray(selection)) return false;
  return WEB_GIT_OPS.has((selection as Record<string, unknown>).op);
}

function isAllowed(m: Record<string, unknown>): boolean {
  if (lookup(TYPE_POLICY, m.type) === 'deny') return false;
  switch (m.type) {
    case 'launch':
      return isBrowserLaunchAllowed(m);
    case 'antigravityControl':
      return isBrowserAntigravityControlAllowed(m);
    case 'localServer':
      // 停止はVS Codeにmodalの確認を出すので、ブラウザーからは受けない（Issue #2435）
      return m.action === 'start';
    case 'lifecycle':
      return m.op === 'close' || m.op === 'archive';
    case 'runTaskOp':
      // 停止は拡張ホストがVS Codeに確認を出すので、ブラウザーからは受けない
      return m.op === 'retry';
    case 'runOp':
      // 中断・再開・終了はVS Codeにmodalの確認を出し、切替はKanbanをVS Codeの前面へ出す（Issue #2518）
      return m.op === 'pause' || m.op === 'unpause';
    case 'documentLinks':
      // 選ぶ・開く操作はVS Codeの選択欄やエディタに出るので、ブラウザーからは選び直しの再読込だけ受ける（Issue #2518）
      return requestField(m, 'op') === 'refresh';
    case 'artifacts':
      // 開く操作はVS Codeのエディタで開くので、ブラウザーからは一覧と再読込だけ受ける（Issue #2518）
      return requestField(m, 'op') === 'list' || requestField(m, 'op') === 'reload';
    case 'previews':
      // 開く操作はVS Codeに確認を出し、VS Code側でURLを開くので、ブラウザーからは一覧だけ受ける。
      // 一覧はループバックへの接続確認を伴い、ポートの開閉がブラウザーに見える。対象は会話の出力に
      // 出たポート（会話の中身はブラウザーから読める）に限り、接続して即切るだけなので受け入れる
      return requestField(m, 'op') === 'list';
    case 'references':
    case 'referenceRevoke':
      // 全件の一覧（共有先の外の資料の本文も入る）はVS Codeの画面だけに返す。ブラウザーからは
      // 会話を指定した要求だけを受け、その会話で使える資料だけを返させる（Issue #2416）
      return typeof m.usableBy === 'object' && m.usableBy !== null && !Array.isArray(m.usableBy);
    case 'gitChange':
      return isWebGitRequest(m);
    case 'control':
      if (lookup(ACTION_POLICY, m.action) === 'deny') return false;
      return !(
        m.action === 'changeSetting' &&
        (m.setting === 'approvalLevel' || m.setting === 'roots')
      );
    default:
      return true;
  }
}

export type WebMessageCheck =
  | { allowed: true }
  /** `reply`は待っている画面へ返す拒否の応答。要求の番号が無ければ返さない。 */
  | { allowed: false; reply: Record<string, unknown> | undefined };

/** ブラウザーから届いた1件を許可表で判定する。 */
export function checkWebMessage(message: unknown): WebMessageCheck {
  if (typeof message !== 'object' || message === null) return { allowed: false, reply: undefined };
  const m = message as Record<string, unknown>;
  if (isAllowed(m)) return { allowed: true };
  if (typeof m.seq !== 'number') return { allowed: false, reply: undefined };
  // 会話への操作は`controlResult`、それ以外は共通の`reply`で応答を待っている
  const type = m.type === 'control' ? 'controlResult' : 'reply';
  return {
    allowed: false,
    reply: { type, seq: m.seq, ok: false, error: WEB_DENIED_MESSAGE },
  };
}
