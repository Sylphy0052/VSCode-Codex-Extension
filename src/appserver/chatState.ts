import {
  finishCodexTurnUsage,
  replayCodexTurnUsage,
  startCodexTurnUsage,
  updateCodexTurnUsage,
  type CodexTurnUsage,
} from './codexTurnUsage';
import type { TurnTokens } from '../provider/turnUsage';
import type { RewindChange } from './fileRewind';
import type { AskUserQuestionItem } from '../claude/askUserQuestion';
import type { Attachment, CodexSkillSelection } from '../provider/attachments';
import { NO_IMAGES, readUserInputImages, type ChatImage } from '../provider/imageRefs';
import {
  mergeRateLimitWindows,
  readRateLimitSnapshotWindows,
  summarizeRateLimitWindows,
  type RateLimitWindowInfo,
} from '../codex/usage';
import { readAutoApprovalReview } from './autoApprovalReview';
// hookの標準出力は拡張機能の外から来るテキストなので、外部由来テキストの集約モジュール
// （design.md §16.24）の整形を使う。`vscode` にも `src/orchestrator` の状態にも依存しない
// 純粋な関数のため、この層から呼んでも依存の向きは壊れない。
import { sanitizeInlineText } from '../orchestrator/untrustedText';
import { describeAsyncQuestion, isAsyncPrompt, asyncPromptId, type PendingPrompt } from './prompts';

/**
 * Claude CodeのEditツールが渡す置換前後の生の文字列（issue #310）。
 *
 * `diff`（表示用のテキスト、`MAX_DIFF_LINES` で切り詰められうる）とは別に持つ。
 * 復元（`src/util/diffRestore.ts` の `reverseApplyEditReplace`）は現在のファイル内容から
 * `newString` を検索する必要があり、切り詰められたテキストからの再構成では一致判定が
 * 壊れるため、切り詰め前の値をそのまま保持する。
 */
export interface EditReplace {
  oldString: string;
  newString: string;
}

/**
 * ファイル変更の種類（`FileUpdateChange` の `type`）。
 *
 * スキーマ由来の語彙だが、内側でunionとして宣言する（Issue #649）。`normalizeDiffBody`が
 * `add` / `delete` を名指しで見て差分の行頭記号を決めているため、綴りが食い違うと
 * **記号が付かないまま黙って通る**。unionにしておけばtscが落とす。
 *
 * `FileDiff.kind` 自体は `string` のまま置く。app-serverから届いた値をそのまま持つ
 * フィールドで、未知の種類が来ても捨てない方針（`normalizeItem` と同じ）のため。
 */
export type FileDiffKind = 'add' | 'delete' | 'update';

/** 1ファイル分の変更。app-server の `FileUpdateChange` に対応する。 */
export interface FileDiff {
  path: string;
  /** `add` / `delete` / `update`。未知の種類も捨てずに保持するため `string` にしてある。 */
  kind: string;
  /** 移動先。`update` で移動を伴う場合だけ入る。 */
  movePath: string | undefined;
  /**
   * unified diff。CLIが組み立てたものをそのまま持つ。ただし `add` / `delete` で
   * ファイルの中身がそのまま届いたときは行頭に + / - を補う（`normalizeDiffBody`）。
   */
  diff: string;
  /**
   * `diff` に行頭の印を補うとき、本文から落とした末尾の改行があった印（issue #2805）。
   * ファイル全体を組み立てるときに戻す（`computeDiffContents`）。立つのはCodexの
   * `add` / `delete` だけ。Claude CodeとAntigravityは末尾の改行を印だけの行として
   * 本文に残すため、付けない。
   */
  trailingNewline?: boolean | undefined;
  /**
   * Claude CodeのEditツール由来の `update` のときだけ入る置換前後の生の文字列（issue #310）。
   * Codex側では常に `undefined`。Claude CodeのWrite/NotebookEdit由来は、実行結果で
   * 既存ファイルの上書きと判った場合だけ入る（上書き前後の全文。issue #1176）。
   */
  editReplace: EditReplace | undefined;
  /**
   * `add` のうち、**新規作成だったことをまだ確認できていない**ものに立つ印（issue #1176）。
   *
   * Claude CodeのWrite / NotebookEditはツールの入力だけでは新規作成と上書きを区別できず、
   * 上書きを `add` として戻すとファイルの削除になってしまう。実行結果（`toolUseResult`）が
   * 届くまではこの印を立てておき、`create` と判った時点で外す（`applyFileChangeResult`）。
   * 印が立ったままの `add` は戻す操作を出さない（`planDiffActions`）。
   *
   * Codex CLI由来の `add` と、Claude CodeのEdit由来の差分には付かない。
   */
  createUnverified?: boolean | undefined;
}

/**
 * Web検索結果1件（issue #18）。
 *
 * `title` `url` の両方が空でない文字列として読めた要素だけをここへ積む
 * （`readWebSearchResults` を参照）。URLは全部見せる方針（design.md）のため、
 * 短縮・省略はしない。
 */
export interface WebSearchResult {
  title: string;
  url: string;
}

/** Web検索結果を持たない項目のための空配列。 */
export const NO_SEARCH_RESULTS: WebSearchResult[] = [];

/** Claude Codeのツールが失敗したときの項目のstatus。Codexは`failed`・`declined`を使う。 */
export const CLAUDE_FAILED_STATUS = 'エラー';

const UNAPPLIED_EDIT_STATUSES: ReadonlySet<string> = new Set([
  CLAUDE_FAILED_STATUS,
  'failed',
  'declined',
]);

/** 失敗したか拒否されて、ファイルを変えていない編集か（Issue #2785・#2876）。 */
export function isUnappliedEdit(item: Pick<ChatItem, 'kind' | 'status'>): boolean {
  return (
    item.kind === 'fileChange' &&
    item.status !== undefined &&
    UNAPPLIED_EDIT_STATUSES.has(item.status)
  );
}

/** ターン中の編集1回分（Issue #2785）。 */
export interface TurnEdit {
  /** 編集を頼んだtool_useのid。 */
  id: string;
  path: string;
  /** 失敗の結果が届いたか。 */
  failed: boolean;
}

export interface ChatItem {
  id: string;
  /** app-server の ThreadItem の種類。未知の種類も捨てずに保持する。 */
  kind: string;
  /** 本文。agentMessage はデルタで伸びる。 */
  text: string;
  /** Codexの進捗、回答中、確定した質問、最終応答。 */
  codexMessageKind?: 'commentary' | 'answering' | 'asyncQuestion' | 'finalAnswer';
  /** 更新通知だけに含まれる非同期質問も、解消まで報告から除く。 */
  reportQuestion?: boolean;
  /** 再掲の判定には質問時点の本文を使う。 */
  reportQuestionText?: string;
  /** 完了通知または完了日時を受け取った項目。 */
  reportFinalized?: boolean;
  /** 確定後に表示用本文が変化した場合の、確定時の回答。 */
  reportFinalText?: string;
  /** 種別がない完了本文。明示された最終回答より優先しない。 */
  reportLegacyText?: string;
  /** コマンド行やファイル名など、種類ごとの補足。 */
  detail: string;
  status: string | undefined;
  /** 進捗つき計画の全項目が完了した場合だけ真。 */
  planCompleted?: boolean;
  /** このitemが属するターン。会話内から分岐する際の `beforeTurnId` になる（Issue #1161）。 */
  turnId: string | undefined;
  /** ファイル変更の差分。他の種類では空。 */
  diffs: FileDiff[];
  /** 差分のないファイルと移動先も含む承認対象。表示用のdetailから復元しない。 */
  fileChangePaths?: string[] | undefined;
  /** 本文の先頭を捨てたか。コマンド出力が上限を超えたときだけ立つ。 */
  truncated?: boolean | undefined;
  /**
   * 本文をディスクへ退避したか（issue #1325）。
   *
   * ツール出力のセッション総量が `MAX_SESSION_OUTPUT_CHARS`（`outputOffload.ts`）を
   * 超えたとき、古い項目の本文はディスクへ移し、`text` には末尾のプレビューだけを残す。
   * 全文は項目のidで読み戻す（`OutputOffloadPort`）。パスをここへ持たせないのは、
   * webviewから届くidをパスの組み立てへ混ぜないため。
   */
  outputOffloaded?: boolean | undefined;
  /** 退避する前の本文の長さ（文字数）。退避した項目だけに入る。表示の注記に使う。 */
  outputChars?: number | undefined;
  /** 会話に出す画像。持たない項目では空。 */
  images?: ChatImage[] | undefined;
  /**
   * Web検索の結果（issue #18）。`webSearch` の項目でのみ使う。
   *
   * 結果が取れない・app-server/Claude Codeから届かないときは未設定のまま
   * （表示側は空配列と同じに扱い、クエリだけを出す従来の表示に留める。壊さない）。
   */
  searchResults?: WebSearchResult[] | undefined;
  /**
   * 応答に「推奨: model=... / effort=...」の行があったときの値（Issue #2056）。Claude Codeの
   * 確定した`agentMessage`だけが持つ。ストリーム中の途中の本文には付けない。
   */
  profileRecommendation?: { model: string; effort: string } | undefined;
  /**
   * 思考の全文（reasoningのみ）。
   *
   * `text` は要約として使う。CodexのReasoningThreadItemは要約(`summary`)と全文(`content`)を
   * 別々の配列で持つため、両方あるときだけここに全文を入れる。片方しか無い・両方無いときは
   * undefined（表示側はその場合 `text` だけを行数で畳む。issue #19）。
   */
  reasoningFull?: string | undefined;
  /**
   * 作業ディレクトリ。`commandExecution` のみ持つ（issue #33、design.md §14.23）。
   * バックグラウンドターミナルの一覧に出す以外では使わない。
   */
  cwd?: string | undefined;
  /**
   * 中断した時点で実行中だったコマンド（issue #246）。`commandExecution` のみ。
   *
   * `turn/interrupt` はターンを終わらせるが、実行中のコマンドの子プロセスは残る（実測）。
   * この印が立っている項目は、画面上は止まって見えてもCLI側でまだ動いている可能性がある。
   */
  interruptedWhileRunning?: boolean | undefined;
  /**
   * バックグラウンドで起動したコマンド（issue #1385）。Claude Codeの`commandExecution`のみ。
   *
   * `run_in_background: true`のBashは、起動した直後に成功のtool_resultが返る。その時点では
   * コマンドは終わっていないため、この印が立っている項目はtool_resultを`completed`ではなく
   * `background`（結果未確定）として扱う。
   */
  background?: boolean | undefined;
  /**
   * 実行中のPTYプロセスの識別子。`commandExecution` が `status: inProgress` の間だけ、
   * 実測で分かる場合がある（issue #33）。
   *
   * **停止には使えない**。`command/exec/terminate` はクライアント自身が `command/exec` で
   * 起動したプロセスにしか使えず、この値を渡すと `no active command/exec for process id`
   * で拒否されることを実測で確認した（design.md §14.23）。表示にのみ使う。
   */
  processId?: string | undefined;
  /**
   * skillを起動した時刻（ms、Issue #2173）。Claude Codeの`skillContext`のうち、起動そのものに
   * 当たる項目だけが持つ。圧縮後にCLIが付け直すSkill注入（transcriptの`invoked_skills`）には
   * 付けない（同じ起動を二重に数えないため）。Mission Controlのskill履歴だけが使う。
   */
  skillLaunchedAt?: number | undefined;
  /**
   * 子（subagent）の印（Issue #2424）。Claude Codeで、assistantイベントの
   * `parent_tool_use_id`（親が起動したAgent・Taskのtool_use id）を写したもの。
   * この項目はその子の中で起きた操作である。
   */
  parentToolUseId?: string | undefined;
  /**
   * 子（subagent）の印（Issue #2424）。Codexの`collabAgentToolCall`が指すthreadと、
   * 最新の状態（`agentsStates`のstatus）を構造のまま持つ。
   */
  agents?: CollabAgentRef[] | undefined;
}

/** `collabAgentToolCall`が指す子thread1つ分（Issue #2424）。 */
export interface CollabAgentRef {
  threadId: string;
  /** app-serverのCollabAgentStatus。空・未到達ならundefined。 */
  status: string | undefined;
  /**
   * 子から親へ届いた報告（`agentsStates`のmessage）。`text`では前後に別の文字が付くので、
   * 子の発言と突き合わせるために元の文のまま持つ（Issue #2438）。ホスト側だけが使い、
   * チャットのwebviewへは送らない。{@link MAX_COLLAB_MESSAGE_CHARS}を超える報告は持たない。
   */
  message?: string | undefined;
}

/** 突き合わせ用に持つ報告の長さの上限。出力の退避（issue #1325）が数えない分を抑える。 */
const MAX_COLLAB_MESSAGE_CHARS = 100_000;

/**
 * 項目のstatusが終端か（Issue #2424）。「進行中」の定義をここ1か所に置く。
 *
 * 終端の値の許可リストで見る。subAgentActivityのstatusはkind
 * （started・completed・interrupted・interacted）を入れるため、「進行中以外は終了」とすると
 * 誤る。Codexは`completed`・`failed`・`declined`、Claudeは`completed`・`エラー`・
 * `interrupted`・`background`・`exit <code>`を使う。
 *
 * subAgentActivityの`interrupted`も終端に数えるため、同じidへ`item/started`が再送されると
 * 項目は戻らない。手元のCodex履歴の実例7件では、活動ごとにidが別で、終了の通知だけが
 * 1回届いていた（開始の通知も同じidの再利用も無い）ため、この経路で固まることは無いとみている。
 */
export function isFinishedItemStatus(status: string | undefined): boolean {
  if (status === undefined) {
    return false;
  }
  return FINISHED_ITEM_STATUSES.has(status) || /^exit -?\d+$/u.test(status);
}

const FINISHED_ITEM_STATUSES: ReadonlySet<string> = new Set([
  'completed',
  'failed',
  'declined',
  'interrupted',
  'background',
  CLAUDE_FAILED_STATUS,
]);

/**
 * 1項目の本文として保持する上限。
 *
 * コマンドの出力は際限なく伸びうる（`find /` など）。全部持つと状態の受け渡しと
 * 描画が重くなるため、**末尾を残して先頭を捨てる**。TUIも古い行から流れて消える。
 */
export const MAX_OUTPUT_CHARS = 200_000;

/**
 * デルタの追記中に切り詰めを走らせる閾値（issue #246）。
 *
 * デルタが届くたびに `capOutput` を通すと、上限に達して以降は毎回 `MAX_OUTPUT_CHARS` 分の
 * 連結とコピーが走る（実測: `item/commandExecution/outputDelta` 2万件で4.6秒。1件0.23ms）。
 * `find / -type f` のような巨大な出力の最中はこれがイベントループを埋め、`turn/interrupt`
 * の応答を読むところまで手が回らなくなる（120秒の要求タイムアウトに達する）。
 *
 * そこで上限を超えてもすぐには切らず、この値を超えたときだけ末尾 `MAX_OUTPUT_CHARS` へ
 * 切る。保持する本文は `MAX_OUTPUT_CHARS` から `OUTPUT_SOFT_CAP_CHARS` の間で揺れる。
 */
export const OUTPUT_SOFT_CAP_CHARS = MAX_OUTPUT_CHARS + MAX_OUTPUT_CHARS / 4;

/** 画像生成に失敗したときの理由をそのまま出す上限。base64が紛れても画面を埋めない長さにする。 */
export const MAX_IMAGE_RESULT_CHARS = 2_000;

/**
 * 画像生成の本文（issue #247）。
 *
 * `result` は生成した画像そのもののbase64で、2MBを超えることがある（Codex CLI 0.147.0で実測）。
 * 保存先があるならサムネイルと修正後のプロンプトで足りるため、本文には出さない。
 * 保存先が無い（失敗した）ときだけ理由として出し、長すぎるものは切り詰める。
 */
export function imageGenerationText(result: string, savedPath: string): string {
  if (savedPath !== '') {
    return '';
  }
  return result.length <= MAX_IMAGE_RESULT_CHARS
    ? result
    : `${result.slice(0, MAX_IMAGE_RESULT_CHARS)}…`;
}

/**
 * 切り出した部分文字列を元の文字列から切り離す（issue #1325）。
 *
 * V8の `slice` は親への参照を持つ文字列（SlicedString）を返すため、切り詰めても元の全文が
 * 回収されない。**上限を掛けてもメモリには効かない**ということで、200件×120万文字を末尾
 * 4,000文字へ切り詰めて元を捨てた実測では `heapUsed` が237MBのまま残った（バイト列へ通して
 * コピーすると10MB）。再現は
 * `NODE_OPTIONS=--expose-gc npx tsx test/bench/outputOffloadBench.ts --retention slice|detach`。
 *
 * 切れ目でサロゲートペアが割れていた場合、その1文字はU+FFFDになる。切り出しの境界は
 * どのみち文字の途中を通るため、そこは許容する。
 */
export function detachSubstring(text: string): string {
  return Buffer.from(text, 'utf8').toString('utf8');
}

/**
 * コマンド出力を上限まで切り詰める。
 *
 * 印（「省略」など）は本文へ混ぜない。混ぜると「コピー」がそのまま使えなくなるため、
 * 捨てたかどうかは `truncated` で持ち、表示側が注記する。
 */
export function capOutput(text: string): { text: string; truncated: boolean } {
  if (text.length <= MAX_OUTPUT_CHARS) {
    return { text, truncated: false };
  }
  return { text: detachSubstring(text.slice(text.length - MAX_OUTPUT_CHARS)), truncated: true };
}

/**
 * 追記の途中で使う切り詰め（issue #246）。`OUTPUT_SOFT_CAP_CHARS` を超えたときだけ切る。
 *
 * 切る回数を減らすためのもので、切ったあとの長さは `capOutput` と同じ `MAX_OUTPUT_CHARS`。
 * まだ切っていない（上限を少し超えているだけの）間は `truncated` を立てない。実際に
 * 捨てていないものを「先頭は省略」と出さないため。
 */
function capOutputDuringAppend(text: string): { text: string; truncated: boolean } {
  if (text.length <= OUTPUT_SOFT_CAP_CHARS) {
    return { text, truncated: false };
  }
  return { text: detachSubstring(text.slice(text.length - MAX_OUTPUT_CHARS)), truncated: true };
}

/** 差分を持たない項目のための空配列。 */
export const NO_DIFFS: FileDiff[] = [];

/**
 * 直近の空でない `agentMessage` の本文。無ければ空文字（design.md §16.27、Issue #336）。
 *
 * `orchestrator/taskSummary.ts` の `buildResponseSummary`（1行要約・表示用）と
 * `loop/stallDetector.ts` の停滞判定の両方がここを起点にする。`loop/` は `orchestrator/`
 * より下位の層（`orchestrator/taskSession.ts` が `loop/loopController.ts` を使う向き）
 * のため、両者が依存してよい共通の置き場としてこの層（`appserver/chatState.ts`）に置く。
 * vscode APIには依存しない。
 */
export function lastNonEmptyAgentMessageText(items: readonly ChatItem[]): string {
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i];
    if (item !== undefined && item.kind === 'agentMessage' && item.text.trim() !== '') {
      return item.text;
    }
  }
  return '';
}

/**
 * TODO一覧の1件。Claude Codeの `TodoWrite` ツールの入力から作る
 * （`src/claude/transcript.ts` の `normalizeTodos` を参照）。
 */
export interface TodoItem {
  /** 完了形の説明（例: 「Aを準備する」）。既定の表示に使う。 */
  content: string;
  /** `pending` / `in_progress` / `completed`。CLIの語彙をそのまま持つ（実測で確認）。 */
  status: string;
  /** 進行中の表現（例: 「Aを準備中」）。`in_progress` のときに使う。 */
  activeForm: string;
}

/** TODOを持たない項目のための空配列。 */
export const NO_TODOS: TodoItem[] = [];

/**
 * TODO一覧が書き換わった時点の記録（issue #721）。進捗画面のタイムラインで
 * 「どのターンで何が終わったか」を出すために使う。
 *
 * `ChatState.todos` は最後に呼ばれた `TodoWrite` の内容で毎回上書きされるため、
 * それだけでは経過が辿れない。書き換わるたびにここへ積む。
 *
 * 時刻は持たない。ライブ（`src/claude/streamJson.ts`）も復元（`src/claude/transcript.ts`）も
 * 状態の畳み込みで、時計を持ち込むと同じ入力から同じ状態を作れなくなる。代わりに
 * 「何ターン目の出来事か」を `turnIndex` で持ち、これで表示位置が決まる。
 */
export interface TodoSnapshot {
  /** 書き換わった直後の一覧まるごと。`TodoWrite` は毎回全件を送ってくる（実測）。 */
  todos: TodoItem[];
  /**
   * その時点で何ターン目だったか（0起点）。会話項目のうち `userMessage` を数えた値から
   * 1を引いたもの。ユーザーの発言より前に書き換わった場合は 0 に丸める。
   */
  turnIndex: number;
}

/** TODOの書き換えが一度も起きていない状態のための空配列。 */
export const NO_TODO_HISTORY: TodoSnapshot[] = [];

/**
 * `todoHistory` として保持するスナップショットの上限（issue #1325）。
 *
 * 1件は `TodoWrite` が送ってきた一覧の全件コピーで、書き換わるたびに積まれる。
 * 上限が無いとセッションが伸びるほど増え続け、復元（`src/claude/transcript.ts`）では
 * 過去のTODO全件がそのまま常駐へ乗る。
 *
 * 進捗画面（`src/view/progressModel.ts` の `applyTodoChanges`）は履歴を隣り合う2件の
 * 差としてターンへ配るため、古い側を捨てても直近の変化は残る。捨てた分の変化表示は
 * 失われるが、切り詰めた後の先頭は空との差＝全件の追加として扱われるので、そこから
 * 先の差の積み上げはずれない。現在の一覧そのものは `ChatState.todos` が別に持つ。
 */
export const MAX_TODO_HISTORY = 200;

/**
 * `todoHistory` へ1件積む。上限を超えた分は古い側から捨てる。
 *
 * ライブ（`src/claude/streamJson.ts`）と復元（`src/claude/transcript.ts`）の両方が
 * 同じ形で使う。どちらも状態の畳み込みなので、渡された配列は変更せず新しい配列を返す。
 */
export function appendTodoSnapshot(
  history: readonly TodoSnapshot[],
  snapshot: TodoSnapshot,
): TodoSnapshot[] {
  const next = [...history, snapshot];
  return next.length > MAX_TODO_HISTORY ? next.slice(next.length - MAX_TODO_HISTORY) : next;
}

/**
 * 会話項目の並びから「いま何ターン目か」を数える（0起点、issue #721）。
 *
 * ターンの境界はユーザーの発言（`userMessage`）に置く。Claude Codeの項目は
 * `turnId` を持たない（`src/claude/streamJson.ts` が常に `undefined` で積む）ため、
 * `ChatItem.turnId` ではプロバイダをまたいで同じ数え方ができない。
 *
 * ユーザーの発言がまだ1件も無い状態（起動直後、`/`コマンドだけを送った直後など）は
 * 0を返す。「0ターン目」と「1ターン目より前」を区別する必要がある呼び出し元は無い。
 */
export function currentTurnIndex(items: readonly ChatItem[]): number {
  let count = 0;
  for (const item of items) {
    if (item.kind === 'userMessage') {
      count += 1;
    }
  }
  return count === 0 ? 0 : count - 1;
}

/**
 * バックグラウンドで走っているプロセスの一覧（issue #33、design.md §14.23、Codex `/ps` 相当）。
 *
 * CodexとClaude Codeで持つ情報も停止できるかどうかも違う（実測で確認した非対称。
 * design.md参照）ため、フィールドの一部はCLIごとに常に `undefined` のまま残る。
 *
 * - Codex: `commandExecution` ThreadItemのうち `status: inProgress` のものから作る
 *   （`deriveCodexBackgroundTerminals` を参照）。**停止する確定した経路が無い**
 *   （実測: `command/exec/terminate` は「no active command/exec for process id」で拒否される）。
 * - Claude Code: `background_tasks_changed` 通知から作る（`src/claude/streamJson.ts` を参照）。
 *   `stop_task` control requestで実際に止められることを実測で確認した。
 */
export interface BackgroundTerminalItem {
  /** 一覧の識別・停止操作に使うキー。Codexはitem id、Claude Codeはtask_id。 */
  id: string;
  /** 実行しているコマンド、またはその説明。 */
  command: string;
  /** 生のステータス文字列。CLIごとに語彙が違うため、表示側でラベルに変換する。 */
  status: string;
  /** 作業ディレクトリ。Codexのみ（実測。Claude Codeの通知には無い）。 */
  cwd: string | undefined;
  /** 実行中のPTYプロセスの識別子。Codexのみ、実測で分かる場合がある。表示にのみ使う（停止には使えない）。 */
  processId: string | undefined;
  /** タスクの種別（Claude Codeのみ。実測: `local_bash`）。 */
  taskType: string | undefined;
  /**
   * 停止操作を出せるか。Claude Codeは `stop_task` が実測で機能したため常にtrue、
   * Codexは確定した停止経路が無いため常にfalse（design.md §14.23）。
   */
  stoppable: boolean;
}

/** バックグラウンドターミナルを持たない状態のための空配列。 */
export const NO_BACKGROUND_TERMINALS: BackgroundTerminalItem[] = [];

/** 待ち行列の1件。応答中に送られた指示を、添えた画像ごと保つ。 */
export interface QueuedMessage {
  /** 取り消しの照合に使う安定したid（作成時に振る。位置や本文では見分けられないため）。 */
  id?: string;
  text: string;
  attachments: Attachment[];
  /** 送るときに読み込ませるskill（issue #1451）。 */
  skill?: CodexSkillSelection;
}

/**
 * 応答中に送ったが、まだCLIが取り込んでいない指示（Issue #2022）。
 *
 * Claude Codeは応答中に書き込んだ発言を、実行中のツール呼び出しが終わってから走っている
 * ターンへ取り込む。取り込んだ時点で`--replay-user-messages`のエコーが、送ったときに付けた
 * `uuid`のまま返る（実測: CLI 2.1.296）。それまで画面から消えないよう、ここに残す。
 */
export interface HeldMessage extends QueuedMessage {
  uuid: string;
}

export interface PendingApproval {
  /** JSON-RPCの要求id。応答を返すときに使う。 */
  requestId: number | string;
  /**
   * 要求の種類。応答の形がこれで決まる。
   * `applyPatch` と `execCommand` は旧形式で、decisionの語彙が他と違う。
   * `askUserQuestion`（issue #685）はCLIからの選択式の問い合わせで、`decide()`の
   * 4値では応答を表現できないため専用の`questions`/`answerAskUserQuestion()`経路を使う。
   */
  kind: 'command' | 'fileChange' | 'permissions' | 'applyPatch' | 'execCommand' | 'askUserQuestion';
  title: string;
  detail: string;
  /**
   * 対応する項目のid。
   *
   * ファイル変更の要求は差分を持たず、同じidの項目（`fileChange`）側に入っている。
   * 差分は要求より後に `item/fileChange/patchUpdated` で届くこともあるため、
   * 値を写さずidだけを持ち、表示のたびに項目から引く。
   */
  itemId: string | undefined;
  /**
   * 承認を待っているツール呼び出しの項目id（#2412）。実行時間から承認待ちを除くのに使う。
   * 表示用の`itemId`とは別に持つ（コマンドの承認は`itemId`を表示に使わないため）。
   */
  toolItemId?: string | undefined;
  /** 旧形式のapplyPatchは要求自体が変更対象を持つ。 */
  fileChangePaths?: string[];
  /** `kind === 'askUserQuestion'` のときだけ入る、選択UIを組むための質問一覧。 */
  questions?: AskUserQuestionItem[] | undefined;
}

export interface ChatUsage {
  /** Codex。レート制限の消費率。複数の窓があれば最も逼迫した窓のもの（issue #1212） */
  usedPercent: number | undefined;
  /**
   * 制限がリセットされる時刻（epoch秒）。Claude Codeは割合を返さないためこちらで示す。
   * Codexで上限に達した窓が複数あれば、そのうち最も遅いもの（自動再開の待ち時間の基準）
   */
  resetsAt: number | undefined;
  /** 上限に達した枠と回復時刻を通知で確認できた場合のepoch秒。 */
  blockingResetAt?: number | undefined;
  /** 制限の種類の表示名（`5時間` など） */
  limitLabel: string | undefined;
  /** 制限に到達しているか。Codexは既知の枠のどれかの窓が100%以上なら true */
  limited: boolean | undefined;
  /**
   * Codex。制限枠ごとの窓（issue #1212）。上の値はここから出した代表値。
   * `account/rateLimits/updated` は疎な更新なので、枠・窓ごとに前の値へ重ねて保つ。
   * Claude Codeの `rate_limit_event` には無い
   */
  windows?: RateLimitWindowInfo[] | undefined;
}

/**
 * コンテキストの使用量。レート制限の消費率（`ChatUsage`）とは別物なので混ぜない。
 *
 * Codexは `thread/tokenUsage/updated` の `last`、Claude Codeは control protocol の
 * `get_context_usage` から得る。どちらも「いまコンテキストに載っている量」を表す。
 */
export interface ContextUsage {
  /** いまコンテキストに載っているトークン数。 */
  usedTokens: number;
  /**
   * 残量の分母。auto-compactの上限が判ればそれ（Issue #1747）、判らなければモデルの
   * コンテキスト上限。CLIが返さないことがあるため無い場合を許す。
   */
  contextWindow: number | undefined;
  /** 残りの割合（0-100の整数）。上限が判らなければ undefined。 */
  remainingPercent: number | undefined;
  /**
   * `contextWindow` がauto-compactの上限か（Issue #1747）。`true` なら残量は
   * 「auto-compactが発火するまでの残り」を表す。
   */
  autoCompact?: boolean | undefined;
  /**
   * モデル本来のコンテキスト上限（Issue #1747）。`contextWindow` はauto-compactの上限に
   * 置き換わりうるため、分母を計算し直すときはこちらを渡す。
   */
  modelWindow?: number | undefined;
}

/**
 * 使用量と上限から表示用の値を作る。
 *
 * 上限が無い・0以下・使用量が負といった信用できない値では割合を出さない。
 * 誤った残量を出すくらいなら何も出さないほうがよい。
 *
 * `autoCompactLimit`（Issue #1747）が有効ならそれとモデルの上限の小さいほうを分母にし、
 * 残量を「auto-compactが発火するまでの残り」に揃える。表示と自動引き継ぎの閾値判定は
 * どちらもこの値を読むので、分母を変えるのはここだけでよい。無効なら従来どおりモデルの
 * 上限を使う。
 */
export function buildContextUsage(
  usedTokens: number,
  contextWindow: number | undefined,
  autoCompactLimit?: number | undefined,
): ContextUsage | undefined {
  if (!Number.isFinite(usedTokens) || usedTokens < 0) {
    return undefined;
  }
  const modelWindow = positiveOrUndefined(contextWindow);
  const compactLimit = atLeastMinCompactLimit(autoCompactLimit);
  // 分母にauto-compactの上限を使うのは、モデルの上限以下のとき（または上限が判らないとき）。
  // `contextFromAssistant` は前回の分母を渡し直すため、同じ値が来ても `autoCompact` を保つよう
  // 等号を含める
  const autoCompact =
    compactLimit !== undefined && (modelWindow === undefined || compactLimit <= modelWindow);
  const window = autoCompact ? compactLimit : modelWindow;
  if (window === undefined) {
    return { usedTokens, contextWindow: undefined, remainingPercent: undefined };
  }
  const remaining = Math.max(0, Math.min(100, Math.round(((window - usedTokens) / window) * 100)));
  return {
    usedTokens,
    contextWindow: window,
    remainingPercent: remaining,
    autoCompact,
    modelWindow,
  };
}

/**
 * auto-compactの上限が変わったときに、いまの残量を新しい分母で出し直す（Issue #1747）。
 * 次の使用量の通知を待つと、その間は古い分母の残量で表示と引き継ぎ判定が走るため。
 */
export function rebaseContextUsage(
  context: ContextUsage | undefined,
  autoCompactLimit: number | undefined,
): ContextUsage | undefined {
  if (context === undefined) {
    return undefined;
  }
  return buildContextUsage(context.usedTokens, modelWindowOf(context), autoCompactLimit) ?? context;
}

/**
 * 前回の残量からモデル本来の上限を取り出す（Issue #1747）。`contextWindow` がauto-compactの
 * 上限に置き換わっているときは、それをモデルの上限として渡し直すと、上限が後から広がっても
 * 分母が小さいまま戻らないので使わない。
 */
export function modelWindowOf(context: ContextUsage | undefined): number | undefined {
  if (context === undefined) {
    return undefined;
  }
  return context.modelWindow ?? (context.autoCompact === true ? undefined : context.contextWindow);
}

/**
 * `config/read` の応答から、Codexのauto-compactの上限を読む（Issue #1747）。
 *
 * `model_auto_compact_token_limit_scope` が `body_after_prefix` のときは、上限に数えるのが
 * コンテキストの一部だけで、`thread/tokenUsage/updated` の `last.totalTokens` とは比べられない。
 * その場合と未設定の場合は `undefined` を返し、分母を `modelContextWindow` に戻す。
 */
export function readAutoCompactTokenLimit(result: unknown): number | undefined {
  const config = rec(rec(result)?.['config']);
  const scope = config?.['model_auto_compact_token_limit_scope'];
  if (scope !== undefined && scope !== null && scope !== 'total') {
    return undefined;
  }
  return atLeastMinCompactLimit(numberOf(config?.['model_auto_compact_token_limit']));
}

/** auto-compact上限の下限。これ未満だと残量が常に0%になり、引き継ぎが即発火する。 */
export const MIN_AUTO_COMPACT_LIMIT = 10_000;

function atLeastMinCompactLimit(value: number | undefined): number | undefined {
  return value !== undefined && value >= MIN_AUTO_COMPACT_LIMIT ? value : undefined;
}

function positiveOrUndefined(value: number | undefined): number | undefined {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : undefined;
}

/**
 * 自動圧縮の窓サイズ（issue #201、design.md §14.37）。Claude Codeのみが持つ概念。
 *
 * control protocolに問い合わせ手段が無く（`initialize` / `get_settings` のどちらの応答にも
 * 現れないことを実測済み。design.md参照）、`/autocompact` をローカルコマンドとして送った
 * ときの応答（`model:"<synthetic>"` の固定書式テキスト）から読む
 * （`src/claude/autocompactText.ts` の `parseAutocompactReport` を参照）。CLIの文言が
 * 変われば読めなくなるため、値そのものが `ChatState.autocompactWindow` ごと `undefined`
 * になりうる。
 */
export interface AutocompactWindowView {
  /** `'auto'`（CLI既定・モデルに応じた自動選定）か `'fixed'`（数値で固定）か。 */
  mode: 'auto' | 'fixed';
  /** `mode: 'fixed'` のときの窓サイズ（トークン数）。`'auto'` のときは undefined。 */
  tokens: number | undefined;
}

/**
 * セッションのコスト（issue #37、design.md TP-60）。Claude Codeのみが持つ概念で、
 * レート制限の消費率（`ChatUsage`）ともコンテキストの使用量（`ContextUsage`）とも別物。
 *
 * `get_usage` control requestの応答から作る（`src/claude/costText.ts` の `parseSessionCost`
 * を参照）。CLIはこの値を読んだ時刻を返さないため、`capturedAt` は呼び出し側の
 * wall clockで埋める。
 */
export interface SessionCostView {
  /** このセッションで使った推定コスト（USD）。サブスクリプションでは実際の請求額ではなく、
   * API料金換算の見積もり（`subscriptionType` が入っているときはその旨を表示側で注記する）。 */
  totalCostUsd: number;
  totalLinesAdded: number;
  totalLinesRemoved: number;
  /** サブスクリプションの種別（例: 'max'）。APIキー利用など無い場合は undefined。 */
  subscriptionType: string | undefined;
  /** この値を読み取った時刻（epoch ms、クライアント側のwall clock）。 */
  capturedAt: number;
}

/**
 * 追加クレジット（usage credits）の状態（issue #204、design.md §14.38）。Claude Codeのみが
 * 持つ概念。基本プランのレート制限（`ChatUsage`）を使い切ったときに、追加で使える有償
 * クレジットの設定・消費状況を表す。
 *
 * `sessionCost`と同じ`get_usage` control requestの応答（`rate_limits.extra_usage`）から
 * 作る（`src/claude/control.ts` の `readExtraUsage` を参照）。組織が対応しない・古いCLIでは
 * `rate_limits.extra_usage` 自体が応答に無く、その場合は `ChatState.extraUsage` ごと
 * `undefined` になる（画面は表示・導線ごと出さない。「無効」と決め付けない）。
 */
export interface ExtraUsageView {
  /** 追加クレジットが有効か。 */
  isEnabled: boolean;
  /**
   * 月次の上限額（`currency`建ての実額。応答の`decimal_places`で割った値）。
   * 上限が読めない場合は `undefined`（0円と決め付けない）。
   */
  monthlyLimit: number | undefined;
  /** 今月使った額（`monthlyLimit`と同じ単位）。読めない場合は0扱い（`totalLinesAdded`等と同じ丸め方）。 */
  usedCredits: number;
  /** 消費率（0-100の整数）。CLIが返さない場合は `undefined`。 */
  utilization: number | undefined;
  /** 通貨コード（例: `'USD'`）。 */
  currency: string | undefined;
  /**
   * 無効になっている理由（例: `'out_of_credits'`）。CLIの語彙をそのまま持ち、
   * 訳語は表示側（`chatScript.ts`）で当てる。
   */
  disabledReason: string | undefined;
  /** 月次の上限に達しているか。フッターの導線を出す条件の一つ（issue #204の受入基準）。 */
  spendLimitReached: boolean;
}

/**
 * ターンが失敗した理由の区分（issue #1199）。
 *
 * Codex CLI 0.154.0の`CodexErrorInfo`は上限の種類を区別できる。待てば解ける上限と、
 * それ以外の失敗を分けて持ち、自動再開の対象を前者に絞る。
 */
export type TurnFailureKind = 'usageLimit' | 'other';

/** 使っていないタブのCLIを終了した状態（Issue #1808）。`ChatState.processSuspension`を参照。 */
export type ProcessSuspension = 'stopping' | 'suspended' | 'resuming' | 'resumeFailed';

/**
 * CLIが実際に使ったmodel/effortの出所（Issue #2016）。
 *
 * - `systemInit`: Claude Codeの`system/init`。CLIが解決したmodel（API呼出の前）
 * - `messageStart`: Claude Codeの`message_start`。APIが応答したmodel（出力の前）
 * - `threadStart`: Codexの`thread/start`の応答（最初の`turn/start`の前）
 * - `rerouted`: Codexの`model/rerouted`。サーバ側の振替
 * - `transcript` / `rollout`: CLIの会話ログ。effortはここにしか残らない
 */
export type ObservedModelSource =
  'systemInit' | 'messageStart' | 'threadStart' | 'rerouted' | 'transcript' | 'rollout';

/** CLIが実際に使ったmodel/effort（Issue #2016）。取れなかった項目は`undefined`。 */
export interface ObservedModel {
  model?: string | undefined;
  effort?: string | undefined;
  source: ObservedModelSource;
  /** `model/rerouted`の振替元と理由。振替でないときは`undefined`。 */
  rerouted?: { fromModel: string; reason: string } | undefined;
}

export interface ChatState {
  threadId: string | undefined;
  /**
   * VS Codeの再読み込みで復元された会話本文の状態。
   *
   * `thread/resume` は会話全体を返すため、復元直後に自動実行すると大きなロールアウトが
   * app-server接続全体を圧迫する。復元タブだけは人が読み込みを選ぶまで待たせる。
   */
  restore?: { state: 'deferred' | 'loading' | 'failed'; message: string | undefined } | undefined;
  /** Codexが会話内容から付ける要約名。ユーザーが変更することもできる。 */
  name: string | undefined;
  /** Codexが応答中かどうか。入力欄の活性制御に使う。 */
  busy: boolean;
  /** 進行中のターン。`turn/interrupt` が要求するため保持する。 */
  turnId: string | undefined;
  /**
   * 直前のターンが失敗して終わったか。
   *
   * 完了と失敗はどちらも `busy` を落とすため、それだけでは区別できない。
   * ループ実行が壊れた状態で回り続けないよう、失敗を別に持つ。
   */
  turnFailed: boolean;
  /**
   * 直前のターンが失敗した理由の区分（issue #1199）。
   *
   * `'usageLimit'`は待てば解ける上限（`usageLimitExceeded` / `rateLimitExceeded`）。
   * 自動再開はこの区分だけを対象にする。`sessionBudgetExceeded`は時間では戻らないため
   * `'other'`へ入れる。失敗していないターンでは`undefined`。
   *
   * レート制限の通知（`usage.limited`）はアカウント単位で全タブへ届くため、どのターンが
   * 上限で落ちたかはこちらでしか判らない。
   */
  turnFailureKind: TurnFailureKind | undefined;
  /**
   * 直前のターンが認証の失敗（未ログイン・トークン切れ・401）で落ちたか（Issue #2427）。
   * Codexは`turn/completed`の`codexErrorInfo: unauthorized`で立てる。会話ごとに再ログインを
   * 案内するのに使う。区分は`turnFailureKind`を増やさず別に持つ（`'other'`を数える側を乱さないため）。
   */
  turnAuthFailed?: boolean;
  /**
   * ストリーミング中のメッセージid（Claude Codeのみ）。
   *
   * 断片の通知には message.id が入らないため、`message_start` で得た値を覚えておき、
   * 完成メッセージと同じ項目に積む。Codexは通知ごとにitemIdが来るので使わない。
   */
  streamingMessageId: string | undefined;
  /**
   * 完成メッセージ（`assistant`）で受け取り済みのブロック数（Claude Codeのみ、issue #1239）。
   *
   * 1つのメッセージがブロックごとに分かれて届くと、各イベントのcontent配列での位置が常に0に
   * なり、断片側のid（メッセージ内の絶対ブロック番号で作る）とずれる。同じ`messageId`が
   * 続く間はここの`count`を足して絶対番号へ戻す。Codexは通知ごとにitemIdが来るので使わない。
   */
  completedBlockOffset: { messageId: string; count: number } | undefined;
  /**
   * 応答の途中で切れ、CLIが捨てたと知らせたブロックの範囲（Claude Codeのみ、Issue #2832）。
   *
   * `messageId`のメッセージの`fromIndex`番目以降は、完成が届かない。やり直しが始まれば項目を
   * 消し、やり直しも失敗すれば、CLIが出し直す本文で置き換える。ターンの終わりと次のターンの
   * 始まりで忘れる（中断などで残した本文を、後から消さないため）。
   */
  abandonedBlocks?: { messageId: string; fromIndex: number } | undefined;
  /**
   * 子の会話（subagent）の、受け取り済みのブロック数（Claude Codeのみ、Issue #2832）。キーは
   * 起動元のtool_use id。意味は`completedBlockOffset`と同じで、本線と子、子どうしの行が
   * 交互に届いても取り違えないよう分けて持つ。
   */
  childBlockOffsets?: ReadonlyMap<string, { messageId: string; count: number }>;
  /**
   * 応答中に送られた指示。ターンが終わってから順に送る。
   *
   * CLIは応答中の指示を受け取れないため、捨てずにここへ積む。
   */
  queued: QueuedMessage[];
  /**
   * 利用者が待ち行列から取り消した指示（新しい順に末尾へ足し、直近`MAX_CANCELLED_QUEUED`件だけ持つ）。
   * 待ち行列から消えた理由が「送られた」のか「取り消した」のかを、外から推測せず見分けるために残す
   * （ローカルレビュー指摘の照合。Issue #1381）。
   */
  cancelledQueued: { id?: string; text: string }[];
  /**
   * 応答中に送り、CLIの取り込みを待っている指示（Issue #2022。Claude Codeのみ）。
   *
   * 残っている間は走っているターンが続くため、`result`が来ても応答中のままにする。
   */
  held: HeldMessage[];
  items: ChatItem[];
  approvals: PendingApproval[];
  /** ユーザーへの問い合わせ（ツールの質問・MCPサーバのフォーム）。 */
  prompts: PendingPrompt[];
  usage: ChatUsage | undefined;
  /** コンテキストの使用量。まだ判らない間は undefined（数字を出さない）。 */
  context: ContextUsage | undefined;
  /**
   * セッションのコスト（Claude Codeのみ）。まだ判らない間・Codexのセッションでは undefined。
   */
  sessionCost: SessionCostView | undefined;
  /**
   * セッション累計のトークン数（Codexのみ、issue #294）。
   *
   * `thread/tokenUsage/updated` の `tokenUsage.total.totalTokens`（スレッド全体の累計）から得る。
   * `context.usedTokens`（`last.totalTokens`、いまコンテキストに載っている量）とは別物で、
   * 圧縮しても減らない（design.md §14.9で実測: `total` は圧縮の前後で変わらない）。
   *
   * Codexには金額（コスト）を取得する経路が無い（design.md §14.17で確認済み。
   * `account/usage/read` は金額を持たず、しかもアカウント全体・全期間の値でセッション単位の
   * コストではない）。そのためClaude Codeの `sessionCost`（金額）に相当する表示として、
   * こちらはトークン数を出す。まだ届いていない間は undefined（0や-を出さない。issue #294の
   * 受入基準）。Claude Codeのセッションでは常に undefined のまま。
   */
  sessionTokens: number | undefined;
  /**
   * 直近のターンで消費したトークンの内訳（Issue #1320）。まだ届いていない間は undefined。
   *
   * ローカルの利用量計測と送信本文の計測に使う。画面表示には使わない。
   */
  turnTokens: TurnTokens | undefined;
  /** Codexの累計からターン差分を求めるための基準。 */
  codexTurnUsage?: CodexTurnUsage | undefined;
  /** Claude Codeの処理済みresult UUID。 */
  claudeResultIds?: ReadonlySet<string> | undefined;
  /**
   * 追加クレジット（usage credits）の状態（Claude Codeのみ、issue #204、design.md §14.38）。
   *
   * `sessionCost`と同じく`get_usage`の応答から作る（同じ要求への同じ応答なので、追加の
   * control requestは要らない）。対応しない・まだ問い合わせていない間・Codexのセッション
   * では `undefined` で、画面は追加クレジットの表示・導線ごと出さない。
   */
  extraUsage?: ExtraUsageView | undefined;
  /**
   * Plan mode（読み取りだけに絞って計画を立てる状態）か。
   *
   * Codexはこちらで持つ（app-serverに状態を返す口が無いため）。Claude Codeは
   * `permissionMode` が `plan` かどうかで、CLIからの通知を正として決める。
   */
  planMode: boolean;
  /**
   * CLIが通知した、いま効いている承認方法（Issue #1888）。
   *
   * Claude Codeだけが持つ。`initialize`の応答と`system/status`通知から入れ、CLIを
   * 休止させたら（プロセスが無く効いている値が無いため）`undefined`へ戻す。画面の承認
   * レベルはこれを正として出し、全体の設定値は見ない。
   */
  permissionMode?: string | undefined;
  /**
   * CLIが通知した、実際に使っているmodel/effort（Issue #2016）。
   *
   * 画面の設定値（`modelSettings`）はCLIへ渡した値で、CLIが実際に使った値とは限らない。
   * 引き継ぎ先の検証と、入力欄の下の表示に使う。通知が無ければ`undefined`のまま。
   */
  observedModel?: ObservedModel | undefined;
  /**
   * 自動引き継ぎ（Issue #1079）がこのセッションで有効か。
   *
   * 初期値はユーザー設定（`agent.autoHandoff.enabled`、既定ON）から入り、そこから先は
   * 会話ごとに入れたい／入れたくないが分かれるためセッション単位で持つ。切り替えは入力欄の
   * 「…」メニューのトグルからで、拡張機能側だけで完結する状態のためCLIへは何も送らず、
   * 設定へも書き戻さない。閾値はユーザー設定（`agent.autoHandoff.thresholdPercent`）で持つ。
   *
   * 下の `initialChatState` が `false` なのは、この層とセッション層が `vscode` を
   * importしないため（CONTRIBUTING.mdの「レイヤの制約」）。設定を読むのはview層で、
   * セッションの構築時に初期値として渡される。
   */
  autoHandoff: boolean;
  /**
   * 自動引き継ぎの自動承認（Issue #1350）がこのセッションで有効か。
   *
   * `autoHandoff`と全く同じ二段構え。初期値はユーザー設定（`agent.autoHandoff.autoApprove`、
   * 既定ON）から入り、そこから先は会話ごとにセッション単位で持つ。ONのときは、自動発火
   * の引き継ぎでも手動の引き継ぎボタンでも（Issue #1510）確認ダイアログとセッション統括
   * ページの保留カードを出さず、提案をそのまま採用する（`handoffModelChoice.ts`参照）。
   */
  autoHandoffAutoApprove: boolean;
  /**
   * 自動返信モード（Issue #1353）がこのセッションで有効か。
   *
   * 初期値はユーザー設定（`agent.chat.autoReply.enabled`、既定OFF）から入り、そこから先は
   * `autoHandoff`と同じく会話ごとにセッション単位で持つ。切り替えは入力欄の「…」メニューの
   * トグルからで、設定へは書き戻さない。既存のループ（`loop/start`）とは排他で、片方が
   * 走っている間はもう片方をOFFにする。
   *
   * 下の `initialChatState` が `false` なのは `autoHandoff` と同じ理由（この層は `vscode`
   * をimportしないため）。設定を読むのはview層で、セッションの構築時に初期値として渡される。
   */
  autoReply: boolean;
  /**
   * 自動返信（Issue #1602）が今している処理を、入力欄の近くへ出す1行の文言。
   *
   * 完了の検証・返信役の応答待ち・危険度の確認・質問への自動回答の間だけ入れ、終わったら
   * `undefined`へ戻す。拡張機能側だけで完結する一時的な表示で、CLIへは何も送らない。
   */
  autoReplyActivity?: string | undefined;
  /**
   * 自動引き継ぎが、バックグラウンド処理の終了だけを待っている間は`true`（Issue #2004）。
   *
   * バックグラウンド実行中は引き継がない（Issue #1307 / #1315）ため、区切りで終わっても
   * 処理が終わるまで始まらない。止まっている理由が他に無いときだけ入れ、入力欄の近くへ
   * 1行出す。拡張機能側だけで完結する一時的な表示で、CLIへは何も送らない。
   */
  autoHandoffBackgroundWait?: boolean | undefined;
  /**
   * 使っていないタブのCLIを終了した状態（Claude Codeのみ、Issue #1808）。
   *
   * `stopping`は終了を待っている間、`suspended`は終了済みで次の送信で`--resume`する状態、
   * `resuming`は起動し直して最初のターンが始まるのを待つ間、`resumeFailed`は起動し直せなかった
   * 状態。CLIが動いている通常の状態とCodexのセッションでは`undefined`。
   */
  processSuspension?: ProcessSuspension | undefined;
  /**
   * Fast mode（Claude Codeの `/fast`。Issue #198）の現在値。
   *
   * `initialize` の応答の `fast_mode_state` 由来。**Claude Code側にしか無い**概念で、
   * Codexでは常に `undefined`。対応しない版・そもそも情報が来ない場合も `undefined` に
   * なり、画面はトグル自体を出さない（`planMode` と違って三値を区別する）。
   */
  fastMode?: boolean | undefined;
  /**
   * 自動圧縮の窓サイズの現在値（Claude Codeのみ、issue #201、design.md §14.37）。
   *
   * `fastMode` と同じく、対応しない・まだ問い合わせていない間は `undefined` のままで、
   * 画面は表示自体を出さない（「自動」だと決め付けない）。`/autocompact` を送るたびに
   * 応答から読み直す（`streamJson.ts` の `applyAssistant` 参照）。Codexのセッションでは
   * 常に `undefined`。
   */
  autocompactWindow?: AutocompactWindowView | undefined;
  /**
   * auto-compactが発火する上限のトークン数（Issue #1747）。残量の分母に使う。
   *
   * Claude Codeはsettingsの `autoCompactWindow`（`/autocompact` の応答が届けばそちら）、
   * Codexは `config/read` の `model_auto_compact_token_limit` から入れる。判らない間は
   * `undefined` で、残量は従来どおりモデルの上限を分母にする。
   */
  autoCompactLimit?: number | undefined;
  /**
   * Codexのレビュー中か（`review/start` で開始したターン）。
   *
   * app-serverの `NonSteerableTurnKind` に `review` があり、レビュー中のターンへは
   * `turn/steer` を受け付けないと分かる（スキーマが根拠。実機は未確認）。`routeSend` は
   * このフラグを見て、応答中の指示を割り込みではなく待ち行列へ回す。
   * Claude Codeには対応する概念が無く、常にfalseのまま。
   */
  reviewing: boolean;
  /**
   * 直前に完了/失敗したターンの応答テキスト。作業記録の成果行（`kind: 'result'`）に使う。
   * ターンが終わるたびに上書きする。
   */
  turnResultText: string;
  /**
   * ターンの結果が確定した回数（issue #939）。
   *
   * **未確定だった1つのターンが終局の状態へ確定したときに1増える。同じターンについて
   * 2回以上増やしてはいけない（exactly once）。** 増やす場所はイベント名ではなくこの
   * 意味で決める。現在の該当箇所は次の通り。
   *
   * - プロバイダの終局通知: Codexの `turn/completed` / `turn/failed`、Claude Codeの `result`
   * - 終局通知を受け取れないと確定できる場合の代替: 接続断・CLIプロセスの消失
   *   （`chatSession.markTurnFailed()` / `streamSession.stateAfterProcessGone()`）と、
   *   Claude Codeの中断（`result` が返らないことがある）
   *
   * **`thread/status/changed` では増やさない。** Codexは `thread/status/changed`（idle）を
   * `turn/completed` より先に送るため、`busy` の立ち下がりは「threadが暇になった」を表す
   * だけで、「そのターンの結果が確定した」を表さない。その時点の `turnResultText` は
   * `turn/started` で空に戻したままなので、`busy` の立ち下がりを完了とみなす読み手は
   * 必ず空を見る。
   *
   * **Codexの中断でも増やさない。** app-serverは `turn/interrupt` が成功したターンも
   * `turn/completed`（`status: "interrupted"`）で終わらせるため、中断側でも増やすと
   * 同じターンを2回確定させてしまう。
   *
   * 真偽値ではなく単調増加の数にしてあるのは、ターン開始時の戻し忘れを構造的に無くす
   * ため。読み手は「前に見た値と違うか」だけを見ればよく、途中に何件のイベントが挟まって
   * も、`turnResultText` が正当に空でも、完了そのものは判定できる。
   */
  turnCompletionSeq: number;
  /** プロバイダーが正常終了を確定したターンの番号。 */
  successfulTurnSeq?: number | undefined;
  /** turn/completedで保持し、報告に使う回答を同じターンに絞る。 */
  completedReportTurnId?: string | undefined;
  /**
   * 直前に完了/失敗したターンで編集したファイルパス。
   * Codexは items を turnId で辿って作るため、ここは常に turn/completed・turn/failed 時点で埋める。
   * Claude Codeは tool_use（Edit/Write/NotebookEdit）から都度積み、ターン開始時にリセットする。
   * 失敗の結果（`is_error`）が届いた編集は除く（Issue #2785）。
   */
  turnEditedFiles: string[];
  /**
   * `turnEditedFiles`の元になる、このターンの編集1回ごとの記録（Claude Codeのみ、Issue #2785）。
   * 同じファイルを何度も編集し、一部だけ失敗したときに、一覧から外してよいかを決めるために持つ。
   */
  turnEdits?: readonly TurnEdit[] | undefined;
  /**
   * TODO一覧（Claude Codeのみ）。`TodoWrite` を使わないセッションでは空のまま。
   *
   * Codexは `plan`（`turn/plan/updated`）で同種の情報を会話内の項目として持つため、
   * この一覧は使わない（既存の表示で足りているため。詳細はdocs/design.mdを参照）。
   */
  todos: TodoItem[];
  /**
   * TODO一覧が書き換わった履歴（issue #721）。進捗画面だけが読む。
   *
   * Claude Codeの `TodoWrite` からのみ積まれる。Codexには対応する概念が無いため
   * （`src/codex/` にTODOを読む処理が無い）、Codexのセッションでは常に空のまま。
   */
  todoHistory: TodoSnapshot[];
  /**
   * バックグラウンドで走っているプロセスの一覧（issue #33、design.md §14.23）。
   * `BackgroundTerminalItem` のJSDocを参照。走っているものが無い間は空のまま。
   */
  backgroundTerminals: BackgroundTerminalItem[];
}

export const initialChatState: ChatState = {
  threadId: undefined,
  restore: undefined,
  name: undefined,
  busy: false,
  turnId: undefined,
  turnFailed: false,
  turnFailureKind: undefined,
  streamingMessageId: undefined,
  completedBlockOffset: undefined,
  queued: [],
  cancelledQueued: [],
  held: [],
  items: [],
  approvals: [],
  prompts: [],
  usage: undefined,
  context: undefined,
  sessionCost: undefined,
  sessionTokens: undefined,
  turnTokens: undefined,
  planMode: false,
  autoHandoff: false,
  autoHandoffAutoApprove: false,
  autoReply: false,
  reviewing: false,
  turnResultText: '',
  turnEditedFiles: [],
  turnCompletionSeq: 0,
  todos: NO_TODOS,
  todoHistory: NO_TODO_HISTORY,
  backgroundTerminals: NO_BACKGROUND_TERMINALS,
};

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const strOrUndefined = (v: unknown): string | undefined => {
  const s = str(v);
  return s === '' ? undefined : s;
};
const numberOf = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) ? v : undefined;
const rec = (v: unknown): Record<string, unknown> | undefined =>
  typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : undefined;

/**
 * ブロック時の注記へ載せるテキスト1件あたりの長さ上限。`statusMessage` と理由の両方に使う。
 *
 * 単位は`sanitizeInlineText`に合わせてUTF-16コード単位（`String.length`）。
 */
const HOOK_BLOCK_TEXT_MAX_LENGTH = 200;
/** 注記へ載せるブロック理由の最大件数。 */
const HOOK_BLOCK_REASON_MAX_COUNT = 3;

/**
 * `hook/completed` の `run.entries` からブロック理由のテキストを取り出す（issue #1343）。
 *
 * 取り出すのは `kind` が `stop`（hookが処理を止めた）と `error`（hook自身の失敗）の2種だけ。
 * `warning` `feedback` `context` はモデルへの助言や補足であって拒否の理由とは限らないため
 * 載せない。hookの出力は拡張機能の外から来るテキストなので、改行や制御文字で注記の行を
 * 割られないよう `sanitizeInlineText` を通し、件数も絞る。
 */
function readHookBlockReasons(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const reasons: string[] = [];
  for (const raw of value) {
    const entry = rec(raw);
    const kind = str(entry?.['kind']);
    if (kind !== 'stop' && kind !== 'error') {
      continue;
    }
    const text = sanitizeInlineText(str(entry?.['text']), HOOK_BLOCK_TEXT_MAX_LENGTH).trim();
    if (text === '') {
      continue;
    }
    reasons.push(text);
    if (reasons.length >= HOOK_BLOCK_REASON_MAX_COUNT) {
      break;
    }
  }
  return reasons;
}

/**
 * reasoning の `summary` / `content` からテキストを取り出す。
 *
 * ReasoningThreadItemのスキーマ（`codex app-server generate-json-schema`で実測・確認）では
 * どちらも文字列の配列（`string[]`）。要約が複数のパートに分かれることがあるため、
 * 空でない要素だけを段落区切り（空行）で繋ぐ。
 */
function readStringArray(value: unknown): string {
  if (!Array.isArray(value)) {
    return '';
  }
  return value.filter((v): v is string => typeof v === 'string' && v !== '').join('\n\n');
}

/**
 * `collabAgentToolCall` の `tool`（`CollabAgentTool`）を日本語にする（issue #34）。
 *
 * `detail` には他の種類（`mcpToolCall` の server/tool 名など）と違って翻訳の通り道が無いため
 * （`status` はチャット画面側の `STATUS_LABEL` を経由する。`chatScript.ts` 参照）、ここで直接
 * 日本語へ変える。未知の値（スキーマ追加）はそのまま出す。
 *
 * キーをunionで閉じるかを検討し、閉じないと決めた（Issue #649）。この語彙を見ているのは
 * すぐ下の索く1行だけで、辞書の外にこの値で分岐するコードが無い
 * （`spawnAgent` などの綴りは `src/` のここ以外に現れない）。unionを足しても
 * tscが守る対象が増えず、読む型だけが増える。`autoApprovalReview.ts` の
 * `AutoApprovalReviewStatus` を閉じたのは、あちらには綴りを名指しで見る
 * `isBlockedByReview` があるため。
 */
const COLLAB_TOOL_LABEL: Record<string, string> = {
  spawnAgent: 'エージェントを起動',
  sendInput: '入力を送信',
  resumeAgent: 'エージェントを再開',
  wait: '完了を待機',
  closeAgent: 'エージェントを終了',
};

/**
 * `agentsStates` 内の `CollabAgentStatus` を日本語にする（issue #34）。未知の値はそのまま出す。
 *
 * `COLLAB_TOOL_LABEL` と同じ理由でunionでは閉じない（Issue #649）。辞書の外にこの語彙で
 * 分岐するコードが無い。
 */
const COLLAB_AGENT_STATUS_LABEL: Record<string, string> = {
  pendingInit: '初期化待ち',
  running: '実行中',
  interrupted: '中断',
  completed: '完了',
  errored: 'エラー',
  shutdown: '終了',
  notFound: '見つかりません',
};

/**
 * サブエージェントを操作するツール呼び出し（`collabAgentToolCall`）の中身を読める形にする
 * （issue #34）。種類名だけでは「何をしているエージェントか」が分からないため、
 * 指示・モデル・reasoning effort・送信先・対象エージェントごとの状態を1行ずつ組み立てる。
 *
 * スキーマ根拠（`codex app-server generate-json-schema`、CollabAgentToolCallThreadItem）:
 * `agentsStates` は `{[threadId]: {status: CollabAgentStatus, message: string | null}}`という
 * 辞書。空・未定義の項目は行を出さない（無いことを無理に表示しない）。
 */
function describeCollabAgentToolCall(item: Record<string, unknown>): {
  detail: string;
  text: string;
} {
  const tool = str(item['tool']);
  const detail = COLLAB_TOOL_LABEL[tool] ?? tool;

  const lines: string[] = [];
  const prompt = strOrUndefined(item['prompt']);
  if (prompt !== undefined) {
    lines.push(`指示: ${prompt}`);
  }
  const model = strOrUndefined(item['model']);
  if (model !== undefined) {
    lines.push(`モデル: ${model}`);
  }
  const effort = strOrUndefined(item['reasoningEffort']);
  if (effort !== undefined) {
    lines.push(`reasoning effort: ${effort}`);
  }
  const receivers = item['receiverThreadIds'];
  if (Array.isArray(receivers)) {
    const ids = receivers.filter((r): r is string => typeof r === 'string' && r !== '');
    if (ids.length > 0) {
      lines.push(`対象スレッド: ${ids.join(', ')}`);
    }
  }
  const states = rec(item['agentsStates']);
  if (states !== undefined) {
    for (const [threadId, raw] of Object.entries(states)) {
      const state = rec(raw);
      const statusValue = str(state?.['status']);
      if (statusValue === '') {
        continue;
      }
      const statusLabel = COLLAB_AGENT_STATUS_LABEL[statusValue] ?? statusValue;
      const message = strOrUndefined(state?.['message']);
      lines.push(`${threadId}: ${statusLabel}${message !== undefined ? `（${message}）` : ''}`);
    }
  }
  return { detail, text: lines.join('\n') };
}

/**
 * `collabAgentToolCall`が指す子threadを、`receiverThreadIds`と`agentsStates`から集める
 * （Issue #2424）。receiverに無くagentsStatesだけにあるthreadも拾う。
 * `describeCollabAgentToolCall`と同じ読み方をする（あちらは表示用の文字列、こちらは構造）。
 */
export function readCollabAgents(item: Record<string, unknown>): CollabAgentRef[] {
  const states = rec(item['agentsStates']);
  const ids: string[] = [];
  const receivers = item['receiverThreadIds'];
  if (Array.isArray(receivers)) {
    for (const r of receivers) {
      if (typeof r === 'string' && r !== '' && !ids.includes(r)) {
        ids.push(r);
      }
    }
  }
  if (states !== undefined) {
    for (const id of Object.keys(states)) {
      if (id !== '' && !ids.includes(id)) {
        ids.push(id);
      }
    }
  }
  return ids.map((threadId) => {
    const state = rec(states?.[threadId]);
    const status = str(state?.['status']);
    const message = strOrUndefined(state?.['message']);
    return {
      threadId,
      status: status === '' ? undefined : status,
      ...(message !== undefined && message.length <= MAX_COLLAB_MESSAGE_CHARS ? { message } : {}),
    };
  });
}

/** userMessage の content 配列からテキストを取り出す。 */
function readContentText(content: unknown): string {
  if (!Array.isArray(content)) {
    return '';
  }
  return content
    .map((part) => {
      const p = rec(part);
      return p?.['type'] === 'text' ? str(p['text']) : '';
    })
    .filter((t) => t !== '')
    .join('\n');
}

/**
 * 生のThreadItemを表示用に正規化する。未知の種類は種類名だけ残す。
 * メッセージの分類は項目の完了通知または完了済みの履歴で確定する。
 */
export function normalizeItem(raw: unknown, messageFinalized = false): ChatItem | undefined {
  const item = rec(raw);
  const id = item?.['id'];
  const kind = item?.['type'];
  if (item === undefined || typeof id !== 'string' || typeof kind !== 'string') {
    return undefined;
  }

  const base: ChatItem = {
    id,
    kind,
    text: '',
    detail: '',
    status: undefined,
    turnId: undefined,
    diffs: NO_DIFFS,
    images: NO_IMAGES,
    searchResults: NO_SEARCH_RESULTS,
  };
  const status = item['status'];
  if (typeof status === 'string') {
    base.status = status;
  }

  switch (kind) {
    case 'userMessage':
      return {
        ...base,
        text: readContentText(item['content']),
        images: readUserInputImages(item['content']),
      };
    case 'agentMessage': {
      const completedAtMs = item['completedAtMs'];
      const finalized =
        messageFinalized || (typeof completedAtMs === 'number' && completedAtMs > 0);
      const message = {
        ...base,
        ...(finalized && { reportFinalized: true }),
        ...(item['delivery'] === 'async' &&
          Array.isArray(item['questions']) &&
          item['questions'].length > 0 && {
            reportQuestion: true,
            reportQuestionText: str(item['text']).trim(),
          }),
        text: str(item['text']),
        ...(item['phase'] === 'commentary' ? { codexMessageKind: 'commentary' as const } : {}),
      };
      if (!finalized) {
        // 更新通知にだけphaseが付く場合も、回答への切り替わりを保持する。
        // 質問の重複表示を抑えるfinalAnswer判定は確定まで待つ。
        return item['phase'] === 'final_answer'
          ? { ...message, codexMessageKind: 'answering' }
          : message;
      }
      const delivery = item['delivery'];
      const questions = item['questions'];
      if (delivery === 'async' && Array.isArray(questions) && questions.length > 0) {
        return { ...message, codexMessageKind: 'asyncQuestion' };
      }
      if (
        item['phase'] === 'final_answer' &&
        (delivery === null || delivery === undefined) &&
        (questions === null ||
          questions === undefined ||
          (Array.isArray(questions) && questions.length === 0))
      ) {
        return {
          ...message,
          codexMessageKind: 'finalAnswer',
          ...(Array.isArray(questions) && questions.length === 0 && { reportQuestion: false }),
        };
      }
      return message;
    }
    case 'plan':
      return { ...base, text: str(item['text']) };
    case 'reasoning': {
      // summaryとcontentは別々のstring[]（実測・スキーマとも確認）。両方あるときだけ
      // reasoningFullへ全文を持たせ、表示側で要約↔全文の切り替えに使う（issue #19）。
      const summary = readStringArray(item['summary']);
      const content = readStringArray(item['content']);
      return { ...base, text: summary, reasoningFull: content === '' ? undefined : content };
    }
    case 'commandExecution': {
      const exitCode = item['exitCode'];
      const output = capOutput(str(item['aggregatedOutput']));
      return {
        ...base,
        text: output.text,
        truncated: output.truncated,
        detail: str(item['command']),
        status: typeof exitCode === 'number' ? `exit ${exitCode}` : base.status,
        cwd: strOrUndefined(item['cwd']),
        processId: strOrUndefined(item['processId']),
      };
    }
    case 'fileChange':
      return { ...base, ...describeFileChanges(item['changes']) };
    case 'mcpToolCall':
      return { ...base, detail: `${str(item['server'])} / ${str(item['tool'])}` };
    case 'webSearch':
      // `results` はapp-server側で意図的に不透明なJSON（スキーマ上 `items: true`）として
      // 扱われている。実測（本issueで実際にWeb検索を伴うターンを回して確認）した形は
      // `{type:'text_result', title, url, domain, snippet, ref_id}` だが、スキーマの
      // 説明文どおり将来別の結果種別が増えても壊れないよう、形は決め打ちしない
      return {
        ...base,
        detail: str(item['query']),
        searchResults: readWebSearchResults(item['results']),
      };
    // レビューの開始/終了。`review` フィールドは対象の説明（不透明な文字列として扱う）
    case 'enteredReviewMode':
    case 'exitedReviewMode':
      return { ...base, detail: str(item['review']) };
    /**
     * サブエージェントの活動（issue #34）。`agentPath` がどのエージェントか、`kind`
     * （`SubAgentActivityKind`: started/interacted/interrupted）がstatusとして
     * チャット画面の`STATUS_LABEL`（`chatScript.ts`）を通って日本語になる。
     * `agentThreadId` は履歴には出ないため、本文へ1行残す。
     */
    case 'subAgentActivity': {
      const kind = str(item['kind']);
      const agentThreadId = str(item['agentThreadId']);
      return {
        ...base,
        detail: str(item['agentPath']),
        status: kind === '' ? base.status : kind,
        text: agentThreadId === '' ? '' : `エージェントスレッド: ${agentThreadId}`,
        // 子の印（Issue #2438）。statusにはkindをそのまま持たせ、子の状態への写しは`childRefsOf`が行う
        ...(agentThreadId === ''
          ? {}
          : { agents: [{ threadId: agentThreadId, status: kind === '' ? undefined : kind }] }),
      };
    }
    // サブエージェントを操作するツール呼び出し（issue #34）。中身は describeCollabAgentToolCall参照
    case 'collabAgentToolCall': {
      const described = describeCollabAgentToolCall(item);
      const agents = readCollabAgents(item);
      return {
        ...base,
        detail: described.detail,
        text: described.text,
        ...(agents.length > 0 ? { agents } : {}),
      };
    }
    // モデルが見た画像。パスだけが届くので、読むのはホスト側の役目
    case 'imageView': {
      const filePath = str(item['path']);
      return {
        ...base,
        detail: filePath,
        images:
          filePath === '' ? NO_IMAGES : [{ dataUrl: undefined, path: filePath, alt: filePath }],
      };
    }
    // モデルが生成した画像。失敗したターンでは savedPath が無い
    case 'imageGeneration': {
      const savedPath = str(item['savedPath']);
      return {
        ...base,
        text: imageGenerationText(str(item['result']), savedPath),
        detail: str(item['revisedPrompt']),
        images:
          savedPath === ''
            ? NO_IMAGES
            : [{ dataUrl: undefined, path: savedPath, alt: '生成した画像' }],
      };
    }
    default:
      return base;
  }
}

/** unified diff かどうかの判定に使う。ハンク見出しの行が1つでもあれば unified とみなす。 */
const HUNK_HEADER = /^@@/m;

/**
 * 差分の本文を整える（issue #244）。
 *
 * app-server は `add` / `delete` のとき `diff` にファイルの中身をそのまま入れてくる
 * （Codex CLI 0.147.0で実測）。行頭に + / - が無いため、画面では追加行にも削除行にも
 * 見えず素のテキストとして出てしまう。ここで行頭の印を補う。
 *
 * unified diff が届いているときは触らない。CLIの版によってどちらで来るか変わりうるため、
 * 形式で見分けて必要なときだけ整える。
 *
 * 整えた本文は末尾の改行を持たないため、元の中身にあったかを `trailingNewline` で返す
 * （issue #2805）。
 */
export function normalizeDiffBody(
  diff: string,
  kind: string,
): Pick<FileDiff, 'diff' | 'trailingNewline'> {
  if (HUNK_HEADER.test(diff)) {
    return { diff };
  }
  // satisfiesで綴りをFileDiffKindに突き合わせる。型注釈付きの変数を挟むより、
  // 「この2つはFileDiffKindの値である」という主張がその場に残る
  const marker =
    kind === ('add' satisfies FileDiffKind)
      ? '+'
      : kind === ('delete' satisfies FileDiffKind)
        ? '-'
        : undefined;
  if (marker === undefined) {
    return { diff };
  }
  const lines = diff.split('\n');
  // 末尾の改行で生まれる空要素は落とす。印だけの行が増えるのを避ける。
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return {
    diff: lines.map((line) => marker + line).join('\n'),
    trailingNewline: diff.endsWith('\n') ? true : undefined,
  };
}

/**
 * 変更の差分を取り出す。
 *
 * `diff` を持たない要素は落とす。パスだけの一覧は `describeFileChanges` が担うため、
 * ここで空の差分を残すと「開いても何も無い」表示になる。
 */
export function readFileDiffs(changes: unknown): FileDiff[] {
  if (!Array.isArray(changes)) {
    return NO_DIFFS;
  }
  const diffs: FileDiff[] = [];
  for (const raw of changes) {
    const change = rec(raw);
    const diff = str(change?.['diff']);
    const path = str(change?.['path']);
    if (change === undefined || diff === '' || path === '') {
      continue;
    }
    const kind = rec(change['kind']);
    const movePath = str(kind?.['move_path']);
    const kindName = str(kind?.['type']);
    diffs.push({
      path,
      kind: kindName,
      movePath: movePath === '' ? undefined : movePath,
      ...normalizeDiffBody(diff, kindName),
      // Codex側は old_string/new_string を持たないため常に undefined（issue #310）
      editReplace: undefined,
    });
  }
  return diffs.length === 0 ? NO_DIFFS : diffs;
}

/**
 * 外部ブラウザで開いてよいURLか。
 *
 * `http:` / `https:` 以外（`javascript:` `data:` `file:` 等）は弾く。Web検索の結果は
 * 外部から届く文字列で、`href` やホストへの要求へそのまま渡す前にここで一度絞る
 * （design.md §9.9の `url` モードと同じ「行き先は全部見せるが、危険なスキームは開かせない」
 * 考え方）。
 */
export function isOpenableSearchUrl(url: string): boolean {
  return /^https?:\/\//iu.test(url);
}

/**
 * Web検索結果の配列を正規化する（issue #18）。
 *
 * `title` `url` の両方が空でない文字列として読める要素だけを拾い、それ以外
 * （形が違う・スキームが安全でない）は黙って捨てる。CodexとClaude Codeで結果の
 * 届き方（生の配列か、ネストした構造から取り出した配列か）が違うため、どちらも
 * 「`{title, url}` らしき要素の配列」まで揃えてからここへ渡す（Codex: `normalizeItem`、
 * Claude Code: `src/claude/transcript.ts`）。
 */
export function readWebSearchResults(results: unknown): WebSearchResult[] {
  if (!Array.isArray(results)) {
    return NO_SEARCH_RESULTS;
  }
  const items: WebSearchResult[] = [];
  for (const raw of results) {
    const entry = rec(raw);
    const title = str(entry?.['title']);
    const url = str(entry?.['url']);
    if (title === '' || url === '' || !isOpenableSearchUrl(url)) {
      continue;
    }
    items.push({ title, url });
  }
  return items.length === 0 ? NO_SEARCH_RESULTS : items;
}

/**
 * 計画の進捗記号。絵文字は使わない（環境で欠けるため）。
 *
 * `COLLAB_TOOL_LABEL` と同じ理由でunionでは閉じない（Issue #649）。辞書の外にこの語彙で
 * 分岐するコードが無い。**`chatScript.ts` の `TODO_MARK` とは別の語彙である**——
 * あちらはClaude Codeの `TodoWrite`（`in_progress`。区切りが`_`）、こちらはCodexの
 * `turn/plan/updated`（`inProgress`）で、記号が同じでも由来が違う。
 */
const PLAN_MARK: Record<string, string> = {
  pending: '[ ]',
  inProgress: '[~]',
  completed: '[x]',
};

/**
 * 計画のステップを1つのテキストにする。
 *
 * `turn/plan/updated` は進むたびに計画の全体を送ってくるので、そのまま置き換える。
 * 未知の状態はCLIの表記のまま出す（種類が増えても行が消えないように）。
 */
export function describePlan(plan: unknown): string {
  if (!Array.isArray(plan)) {
    return '';
  }
  return plan
    .map((raw) => {
      const entry = rec(raw);
      const step = str(entry?.['step']);
      if (step === '') {
        return '';
      }
      const status = str(entry?.['status']);
      return `${PLAN_MARK[status] ?? `[${status}]`} ${step}`;
    })
    .filter((line) => line !== '')
    .join('\n');
}

function describeFileChanges(
  changes: unknown,
): Pick<ChatItem, 'detail' | 'diffs' | 'fileChangePaths'> {
  const paths: string[] = [];
  let complete = true;
  if (Array.isArray(changes)) {
    for (const raw of changes) {
      const change = rec(raw);
      const path = str(change?.['path']) || str(change?.['file']);
      const move = rec(change?.['kind'])?.['move_path'];
      if (path.trim()) paths.push(path);
      else complete = false;
      if (move !== undefined && move !== null) {
        if (typeof move === 'string' && move.trim()) paths.push(move);
        else complete = false;
      }
    }
  }
  return {
    detail: paths.join(', '),
    diffs: readFileDiffs(changes),
    // 未着はundefined、一部を読めなかった場合は空配列として承認を保留する。
    fileChangePaths: complete ? (paths.length ? uniqueOrdered(paths) : undefined) : [],
  };
}

// 同じ項目の差分通知に、先に届いたパスがすべて含まれるとは限らない。
function mergeFileChanges(
  previous: ChatItem | undefined,
  update: Pick<ChatItem, 'fileChangePaths'>,
) {
  const before = previous?.fileChangePaths;
  const next = update.fileChangePaths;
  if (!before?.length || next?.length === 0) return {};
  const fileChangePaths = next ? uniqueOrdered([...before, ...next]) : before;
  return { fileChangePaths, detail: fileChangePaths.join(', ') };
}

/**
 * 完了したターンの応答テキストと編集ファイルを items から集める。
 * turnId が判らないと items 全体（他ターン分を含む）を拾ってしまうため、
 * その場合は何も返さない。
 */
export function summarizeTurn(
  items: readonly ChatItem[],
  turnId: string | undefined,
): { text: string; editedFiles: string[] } {
  if (turnId === undefined) {
    return { text: '', editedFiles: [] };
  }

  const turnItems = items.filter((i) => i.turnId === turnId);
  const text = turnItems
    .filter((i) => i.kind === 'agentMessage')
    .map((i) => i.text)
    .join('\n');
  const editedFiles = uniqueOrdered(
    turnItems
      .filter((i) => i.kind === 'fileChange')
      .flatMap((i) => i.fileChangePaths ?? i.detail.split(', '))
      .map((p) => p.trim())
      .filter((p) => p !== ''),
  );
  return { text, editedFiles };
}

function uniqueOrdered(values: readonly string[]): string[] {
  return [...new Set(values)];
}

/**
 * レビュー中かどうかを items から求める。
 *
 * `enteredReviewMode` / `exitedReviewMode` はレビューの開始と終了を示す項目で、
 * より後に現れたほうが現在の状態を表す。どちらも現れていなければレビュー中ではない。
 */
export function deriveReviewing(items: readonly ChatItem[]): boolean {
  for (let i = items.length - 1; i >= 0; i--) {
    const kind = items[i]?.kind;
    if (kind === 'enteredReviewMode') {
      return true;
    }
    if (kind === 'exitedReviewMode') {
      return false;
    }
  }
  return false;
}

/**
 * Codexのバックグラウンドターミナル一覧をitemsから求める（issue #33、design.md §14.23）。
 *
 * `commandExecution` のうち `status: inProgress` のものだけを拾う。実測（本issueの調査）:
 * シェルの `&` で明示的にバックグラウンド化したコマンドは、`command/exec`
 * の呼び出し自体がすぐ完了扱いになり（`status: completed` へ即座に遷移）、この一覧には
 * 一瞬しか載らない。長く動き続けるコマンド（ビルド・テスト等）は `inProgress` のまま残り、
 * ここに載り続ける。停止は確定した経路が無いため常に `stoppable: false`（`command/exec/terminate`
 * を実際のprocessIdに対して呼び、「no active command/exec for process id」で拒否されることを
 * 実測で確認した）。
 */
export function deriveCodexBackgroundTerminals(
  items: readonly ChatItem[],
): BackgroundTerminalItem[] {
  const result: BackgroundTerminalItem[] = [];
  for (const item of items) {
    if (item.kind !== 'commandExecution' || item.status !== 'inProgress') {
      continue;
    }
    // 中断した時点で走っていたコマンドは `inProgress` のまま固定される（`keepsInterruptedMark`
    // が意図的に印を残すため）。ここで拾い続けると、ターンが終わっているのに画面の外周が
    // 黄色（バックグラウンド実行中）のままになる（issue #897）。CLI側に子プロセスが残る
    // ことは会話に出した注記が伝えており、この一覧が二重に伝える必要は無い
    if (item.interruptedWhileRunning === true) {
      continue;
    }
    result.push({
      id: item.id,
      command: item.detail,
      status: item.status,
      cwd: item.cwd,
      processId: item.processId,
      taskType: undefined,
      stoppable: false,
    });
  }
  return result;
}

export type ReportMessage = Pick<
  ChatItem,
  | 'text'
  | 'codexMessageKind'
  | 'reportQuestion'
  | 'reportQuestionText'
  | 'reportFinalized'
  | 'reportFinalText'
  | 'reportLegacyText'
>;

// 同じ項目の完了通知で質問情報が省略された場合、質問待ちを解除しない。
export function pendingReportQuestion(previous: ReportMessage | undefined, update: ReportMessage) {
  if (update.reportQuestion) return update.reportQuestionText ?? update.text.trim();
  if (!previous?.reportQuestion) return;
  const original = previous.reportQuestionText ?? previous.text.trim();
  const answer = update.text.trim();
  if (update.reportQuestion === false && answer && answer !== original) return;
  return original;
}

// 表示用の本文が変わっても、報告には確定時の本文を使う。
export function completedReportText(item: ReportMessage | undefined) {
  if (!item || item.reportQuestion) return {};
  if (item.reportFinalText !== undefined) return { reportFinalText: item.reportFinalText };
  if (
    item.reportFinalized &&
    (item.codexMessageKind === 'finalAnswer' || item.codexMessageKind === 'answering')
  ) {
    return { reportFinalText: item.text };
  }
  if (!item.codexMessageKind && (item.reportFinalized || item.reportLegacyText !== undefined))
    return { reportLegacyText: item.reportLegacyText ?? item.text };
  return {};
}

function upsertItem(items: readonly ChatItem[], item: ChatItem): ChatItem[] {
  const index = items.findIndex((i) => i.id === item.id);
  if (index === -1) {
    return [...items, item];
  }
  const existing = items[index];
  const question = pendingReportQuestion(existing, item);
  // 同じIDで回答に切り替わったときに、直前の進捗本文を回答として引き継がない。
  const startsAnswer =
    existing?.codexMessageKind === 'commentary' &&
    (item.codexMessageKind === 'answering' || item.codexMessageKind === 'finalAnswer');
  const keepText = item.text === '' && existing !== undefined && !startsAnswer;
  const next = [...items];
  next[index] = {
    ...item,
    ...(question !== undefined
      ? { reportQuestion: true, reportQuestionText: question }
      : completedReportText(existing)),
    // 開始通知だけにphaseが付く場合も、進捗を最終回答として保存しない。
    ...(existing?.codexMessageKind && !item.codexMessageKind
      ? { codexMessageKind: existing.codexMessageKind }
      : {}),
    // デルタで積んだ本文を、本文が空の completed で消さない
    text: keepText ? existing.text : item.text,
    truncated: keepText ? existing.truncated : item.truncated,
    // 退避の印は本文と対で動かす（issue #1325）。本文をデルタの蓄積（退避済みなら
    // プレビュー）で残したのに印だけ落とすと、プレビューを全文として見せてしまう
    outputOffloaded: keepText ? existing.outputOffloaded : item.outputOffloaded,
    outputChars: keepText ? existing.outputChars : item.outputChars,
    // reasoningの全文も同様。completedのcontentが空配列で届いてもデルタの蓄積を消さない
    reasoningFull:
      item.reasoningFull === undefined && existing !== undefined
        ? existing.reasoningFull
        : item.reasoningFull,
    // turnIdは後続の通知で判ることがあるため、一度得た値を保持する
    turnId: item.turnId ?? existing?.turnId,
    // 差分は patchUpdated が先に届くことがある。空で上書きしない
    diffs: item.diffs.length === 0 && existing !== undefined ? existing.diffs : item.diffs,
    ...(item.kind === 'fileChange' ? mergeFileChanges(existing, item) : {}),
    // 中断の印は通知には乗らないので、こちらで引き継ぐ（issue #246）
    interruptedWhileRunning:
      existing?.interruptedWhileRunning === true && keepsInterruptedMark(item) ? true : undefined,
  };
  return next;
}

/**
 * デルタ通知を本文へ追記する。
 *
 * まだ項目が無い場合（`item/started` を取り逃した、通知の順序が入れ替わった）は
 * `kind` で作る。コマンド出力だけは上限を超えた分の先頭を捨てる。
 */
function appendDelta(
  items: readonly ChatItem[],
  itemId: string,
  delta: string,
  kind: string,
): ChatItem[] {
  const cap = (text: string): { text: string; truncated: boolean } =>
    kind === 'commandExecution' ? capOutputDuringAppend(text) : { text, truncated: false };

  const index = items.findIndex((i) => i.id === itemId);
  if (index === -1) {
    const created = cap(delta);
    return [
      ...items,
      {
        id: itemId,
        kind,
        text: created.text,
        detail: '',
        status: undefined,
        turnId: undefined,
        diffs: NO_DIFFS,
        truncated: created.truncated,
      },
    ];
  }
  const next = [...items];
  const existing = next[index];
  if (existing !== undefined) {
    const appended = cap(existing.text + delta);
    next[index] = {
      ...existing,
      ...(kind === 'agentMessage' && completedReportText(existing)),
      text: appended.text,
      // 一度でも捨てたら、その後の追記で上限を下回っても捨てた事実は残る
      truncated: existing.truncated === true || appended.truncated,
      // 退避済みの項目へ追記が届いた（通知の順序が入れ替わった）ときは退避の印を落とす
      // （issue #1325）。印を残すと、本文はプレビューへ継ぎ足して伸びていくのに
      // 「全文を開く」が退避した時点の内容を指したままになり、二度と退避もされない
      outputOffloaded: undefined,
      outputChars: undefined,
    };
  }
  return next;
}

/**
 * reasoningのデルタ通知を要約(summary)/全文(content)のどちらかへ追記する。
 *
 * `item/started` を取り逃した場合は`kind: 'reasoning'`で作る。上限は設けない
 * （コマンド出力と違って際限なく伸びる性質のものではないため。issue #19のスコープ外）。
 */
function appendReasoningDelta(
  items: readonly ChatItem[],
  itemId: string,
  target: 'summary' | 'content',
  delta: string,
): ChatItem[] {
  const index = items.findIndex((i) => i.id === itemId);
  if (index === -1) {
    const created: ChatItem = {
      id: itemId,
      kind: 'reasoning',
      text: target === 'summary' ? delta : '',
      detail: '',
      status: undefined,
      turnId: undefined,
      diffs: NO_DIFFS,
      reasoningFull: target === 'content' ? delta : undefined,
    };
    return [...items, created];
  }
  const next = [...items];
  const existing = next[index];
  if (existing === undefined) {
    return next;
  }
  next[index] =
    target === 'summary'
      ? { ...existing, text: existing.text + delta }
      : { ...existing, reasoningFull: (existing.reasoningFull ?? '') + delta };
  return next;
}

/**
 * 失敗したターンの`error`から理由の区分を決める（issue #1199）。
 *
 * `codexErrorInfo`は文字列（`"usageLimitExceeded"`等）とオブジェクト
 * （`{ httpConnectionFailed: { httpStatusCode } }`等）の両方を取る。待てば解ける上限だけを
 * `'usageLimit'`と見なし、それ以外の失敗は`'other'`にする（誤って自動再開を予約しない）。
 * `sessionBudgetExceeded`は時間では戻らないため上限には含めない。`error`自体が無いときは
 * 理由を決め打ちせず`undefined`を返す。
 */
function classifyTurnFailure(
  error: Record<string, unknown> | undefined,
): TurnFailureKind | undefined {
  if (error === undefined) {
    // 型の上では失敗したターンに必ず入るが、届かなければ理由を決め打ちしない。
    // `undefined`のままにして、レート制限の通知（`usage.limited`）側の判定へ委ねる
    return undefined;
  }
  const info = error['codexErrorInfo'];
  return info === 'usageLimitExceeded' || info === 'rateLimitExceeded' ? 'usageLimit' : 'other';
}

/** 失敗したターンの`error`が認証の失敗（`unauthorized`）か（Issue #2427）。 */
export function isUnauthorizedError(error: Record<string, unknown> | undefined): boolean {
  return error?.['codexErrorInfo'] === 'unauthorized';
}

/**
 * app-serverの通知を状態に畳み込む。
 *
 * 扱うのは `item/*` `turn/*` `thread/status/changed` と使用量のみ。
 * 未知の通知は状態を変えずに素通しする（プロトコルの追加で壊れないようにするため）。
 */
export function applyEvent(
  state: ChatState,
  method: string,
  params: Record<string, unknown>,
): ChatState {
  // 再接続できて処理が進んだら、再接続中の注記を消す（Issue #2630）
  const next = applyEventInner(state, method, params);
  return method.startsWith('turn/') || method.startsWith('item/')
    ? removeReconnectNotice(next)
    : next;
}

/**
 * CLIが利用者側の行として会話へ足した項目の種類（Claude Codeのみ、Issue #2833）。
 *
 * `hookFeedback`はhookの差し戻し、`peerMessage`は別のセッションからの連絡。利用者の発言でも
 * モデルの出力でもないので、「利用者の発言以外は応答」と分ける処理では、これを使って除く。
 */
export const CLI_INSERTED_KINDS: ReadonlySet<string> = new Set(['hookFeedback', 'peerMessage']);

/** 再接続中・無応答・やり直し中（Claude Code）の注記の項目id。会話（ChatState）ごとに1つだけ持つ。 */
export const RECONNECT_NOTICE_ID = 'reconnecting';

export function hasReconnectNotice(state: ChatState): boolean {
  return state.items.some((item) => item.id === RECONNECT_NOTICE_ID);
}

export function removeReconnectNotice(state: ChatState): ChatState {
  return hasReconnectNotice(state)
    ? { ...state, items: state.items.filter((item) => item.id !== RECONNECT_NOTICE_ID) }
    : state;
}

function applyEventInner(
  state: ChatState,
  method: string,
  params: Record<string, unknown>,
): ChatState {
  switch (method) {
    case 'turn/started': {
      // turnIdはトップレベルではなく turn オブジェクトの中にある（実機で確認）
      const turnId = str(rec(params['turn'])?.['id']) || undefined;
      if (
        turnId !== undefined &&
        (turnId === state.codexTurnUsage?.turnId ||
          state.codexTurnUsage?.completedTurnIds?.has(turnId) === true)
      ) {
        return state;
      }
      return {
        ...state,
        busy: true,
        turnId,
        turnTokens: undefined,
        codexTurnUsage: startCodexTurnUsage(state.codexTurnUsage, turnId),
        turnFailed: false,
        turnFailureKind: undefined,
        successfulTurnSeq: undefined,
        completedReportTurnId: undefined,
        // 前のターンの成果を次のターンへ持ち越さない
        turnResultText: '',
        turnEditedFiles: [],
      };
    }

    // サーバ側でmodelを振り替えた（Issue #2016）。effortは通知に無いので前の値を残す
    case 'model/rerouted': {
      const toModel = str(params['toModel']);
      if (toModel === '') {
        return state;
      }
      return {
        ...state,
        observedModel: {
          model: toModel,
          effort: state.observedModel?.effort,
          source: 'rerouted',
          rerouted: { fromModel: str(params['fromModel']), reason: str(params['reason']) },
        },
      };
    }

    case 'turn/completed': {
      const completedId = str(rec(params['turn'])?.['id']) || undefined;
      const activeId = state.codexTurnUsage?.turnId;
      if (
        completedId !== undefined &&
        (state.codexTurnUsage?.completedTurnIds?.has(completedId) === true ||
          (activeId !== undefined && completedId !== activeId))
      ) {
        return state;
      }
      const summary = summarizeTurn(state.items, state.turnId);
      // 失敗はこの通知が`turn.status`で運ぶ（issue #1199）。`turn/failed`という通知は
      // Codex CLI 0.154.0の`ServerNotification`に無く、下の`turn/failed`分岐は古いCLI
      // 向けに残してあるだけで現行では届かない。statusを読まないと、上限で落ちたターンが
      // 成功として扱われ、自動再開の対象から外れる
      const turn = rec(params['turn']);
      const status = str(turn?.['status']);
      const failed = status === 'failed';
      const authFailed = failed && isUnauthorizedError(rec(turn?.['error']));
      const failureKind = failed ? classifyTurnFailure(rec(turn?.['error'])) : undefined;
      const completed: ChatState = {
        ...state,
        busy: false,
        turnId: undefined,
        turnTokens: activeId === undefined ? undefined : state.turnTokens,
        codexTurnUsage: finishCodexTurnUsage(state.codexTurnUsage, completedId),
        turnFailed: failed,
        completedReportTurnId: completedId ?? state.turnId,
        successfulTurnSeq: status === 'completed' ? state.turnCompletionSeq + 1 : undefined,
        turnFailureKind: failureKind,
        // 認証切れの印。前のターンで立てた分は、このターンの結果で必ず上書きする
        ...(authFailed || state.turnAuthFailed === true ? { turnAuthFailed: authFailed } : {}),
        // ターンが終われば走っているコマンドも無い。`item/completed` を取り逃した項目が
        // `inProgress` のまま残ると、画面の外周が黄色のままになる（issue #897）
        backgroundTerminals: NO_BACKGROUND_TERMINALS,
        turnResultText: summary.text,
        turnEditedFiles: summary.editedFiles,
        turnCompletionSeq: state.turnCompletionSeq + 1,
      };
      // 接続切れなどで失敗したことを会話へ残す（Issue #2637）。上限・認証切れは別の表示がある
      return failed && failureKind === 'other' && !authFailed
        ? appendNotice(
            completed,
            `turnFailed:${completedId ?? state.turnId ?? `seq${completed.turnCompletionSeq}`}`,
            failureNoticeText(rec(turn?.['error'])),
          )
        : completed;
    }

    case 'turn/failed': {
      const summary = summarizeTurn(state.items, state.turnId);
      return {
        ...state,
        busy: false,
        turnId: undefined,
        turnTokens: state.codexTurnUsage?.turnId === undefined ? undefined : state.turnTokens,
        codexTurnUsage: finishCodexTurnUsage(state.codexTurnUsage, undefined),
        turnFailed: true,
        // 古いCLI向けの分岐なので理由の区別は持たない（issue #1199）。上限かどうかは
        // `usage.limited`側の判定に委ねる
        turnFailureKind: undefined,
        ...(state.turnAuthFailed === true ? { turnAuthFailed: false } : {}),
        // `turn/completed` と同じ理由で落とす（issue #897）
        backgroundTerminals: NO_BACKGROUND_TERMINALS,
        turnResultText: summary.text,
        turnEditedFiles: summary.editedFiles,
        turnCompletionSeq: state.turnCompletionSeq + 1,
      };
    }

    case 'thread/name/updated': {
      const name = params['threadName'];
      return { ...state, name: typeof name === 'string' && name !== '' ? name : undefined };
    }

    case 'thread/status/changed': {
      // ここでは `turnCompletionSeq` を増やさない（issue #939）。この通知は
      // `turn/completed` より先に届き、その時点では `turnResultText` がまだ空である。
      // ターンの結果を読む側は `busy` ではなく `turnCompletionSeq` の変化を見る
      const status = rec(params['status']);
      return { ...state, busy: str(status?.['type']) === 'active' };
    }

    case 'item/started':
    case 'item/updated':
    case 'item/completed': {
      const item = normalizeItem(params['item'], method === 'item/completed');
      if (item === undefined) {
        return state;
      }
      const turnId = str(params['turnId']);
      const withTurn = turnId === '' ? item : { ...item, turnId };
      // 再送された開始通知で、終了済みの項目を戻さない（Issue #2424）
      const resent =
        method === 'item/started' &&
        state.items.some((i) => i.id === item.id && isFinishedItemStatus(i.status));
      const items = resent ? state.items : upsertItem(state.items, withTurn);
      return {
        ...state,
        prompts: applyAsyncQuestionPrompts(state.prompts, item, rec(params['item'])?.['questions']),
        // turn/started を取り逃しても中断できるよう、item側の値でも補う
        turnId: turnId === '' ? state.turnId : turnId,
        items,
        reviewing: deriveReviewing(items),
        backgroundTerminals: deriveCodexBackgroundTerminals(items),
      };
    }

    case 'item/agentMessage/delta': {
      const itemId = str(params['itemId']);
      const delta = str(params['delta']);
      if (itemId === '' || delta === '') {
        return state;
      }
      return { ...state, items: appendDelta(state.items, itemId, delta, 'agentMessage') };
    }

    /**
     * コマンド出力の逐次表示。
     *
     * これを見ないと `item/completed` の `aggregatedOutput` まで何も出ず、長いコマンドは
     * 進んでいるのかどうかが画面から分からない。
     */
    case 'item/commandExecution/outputDelta': {
      const itemId = str(params['itemId']);
      const delta = str(params['delta']);
      if (itemId === '' || delta === '') {
        return state;
      }
      return { ...state, items: appendDelta(state.items, itemId, delta, 'commandExecution') };
    }

    /**
     * 思考の要約・全文の逐次表示（issue #19）。
     *
     * Phase 0の実測では `item/completed` の `reasoning` は `summary` / `content` が
     * どちらも空配列で届いた。中身はこの3つのデルタ通知でしか来ていない可能性が高いため、
     * 逐次で積む。`item/reasoning/summaryPartAdded` は本文を持たず、新しい段落の開始を
     * 知らせるだけなので、既にある要約の続きへ区切り（空行）を挟む合図として使う。
     */
    case 'item/reasoning/summaryTextDelta': {
      const itemId = str(params['itemId']);
      const delta = str(params['delta']);
      if (itemId === '' || delta === '') {
        return state;
      }
      return { ...state, items: appendReasoningDelta(state.items, itemId, 'summary', delta) };
    }

    case 'item/reasoning/summaryPartAdded': {
      const itemId = str(params['itemId']);
      const existing = state.items.find((i) => i.id === itemId);
      if (itemId === '' || existing === undefined || existing.text === '') {
        return state;
      }
      return { ...state, items: appendReasoningDelta(state.items, itemId, 'summary', '\n\n') };
    }

    case 'item/reasoning/textDelta': {
      const itemId = str(params['itemId']);
      const delta = str(params['delta']);
      if (itemId === '' || delta === '') {
        return state;
      }
      return { ...state, items: appendReasoningDelta(state.items, itemId, 'content', delta) };
    }

    case 'account/rateLimits/updated': {
      // primary だけでなく secondary、別の limitId の枠も判定に使う（issue #1212）。
      // 通知は疎なので既知の窓へ重ね、代表値（使用率・上限・リセット時刻）は全窓から出し直す
      const incoming = readRateLimitSnapshotWindows(params['rateLimits']);
      if (incoming.length === 0) {
        return state;
      }
      const windows = mergeRateLimitWindows(
        state.usage?.windows ?? [],
        incoming.map((window) => ({ ...window, resetAtReported: window.resetsAt !== undefined })),
      );
      const summary = summarizeRateLimitWindows(windows);
      const exhausted = windows.filter((window) => window.usedPercent >= 100);
      const confirmed =
        exhausted.length > 0 &&
        exhausted.every(
          (window) =>
            window.limitId !== undefined && window.resetAtReported && (window.resetsAt ?? 0) > 0,
        );
      return {
        ...state,
        usage: {
          usedPercent: summary.usedPercent,
          resetsAt: summary.resetsAt,
          ...(confirmed ? { blockingResetAt: summary.resetsAt } : {}),
          limitLabel: state.usage?.limitLabel,
          limited: summary.limited,
          windows,
        },
      };
    }

    case 'thread/tokenUsage/updated': {
      // `total` はスレッド全体の累計。コンテキストの占有量は `last` 側で、
      // 圧縮すると（実測で 21541 → 4831 のように）そちらだけが下がる
      const tokenUsage = rec(params['tokenUsage']);
      if (tokenUsage === undefined) {
        return state;
      }
      const total = rec(tokenUsage['total']);
      const last = rec(tokenUsage['last']);
      const tracker = state.codexTurnUsage;
      const matchesActiveTurn =
        tracker?.turnId !== undefined &&
        tracker.turnId === params['turnId'] &&
        (state.threadId === undefined || state.threadId === params['threadId']);
      const measurement = matchesActiveTurn
        ? updateCodexTurnUsage(tracker, total, last)
        : undefined;
      if (matchesActiveTurn && measurement === undefined) {
        return state;
      }
      // thread/resumeが返す履歴の累計は次のターンの基準にだけ使う。
      const replay =
        tracker?.acceptReplay === true && state.threadId === params['threadId']
          ? replayCodexTurnUsage(tracker, total)
          : undefined;
      const usedTokens = numberOf(last?.['totalTokens']);
      const context =
        usedTokens === undefined
          ? undefined
          : buildContextUsage(
              usedTokens,
              numberOf(tokenUsage['modelContextWindow']),
              state.autoCompactLimit,
            );
      // セッション表示とターン計測は個別に更新する。コンテキストの値は引き続きlastを使う。
      const sessionTokens = numberOf(total?.['totalTokens']);
      if (
        context === undefined &&
        sessionTokens === undefined &&
        measurement === undefined &&
        replay === undefined
      ) {
        return state;
      }
      return {
        ...state,
        context: context ?? state.context,
        sessionTokens: sessionTokens ?? state.sessionTokens,
        turnTokens: measurement === undefined ? state.turnTokens : measurement.tokens,
        codexTurnUsage: measurement?.usage ?? replay ?? tracker,
      };
    }

    case 'turn/plan/updated': {
      // 計画は進むたびに全体が届く。1件の項目を書き換えて、増やさない
      const plan = params['plan'];
      const text = describePlan(plan);
      if (text === '') {
        return state;
      }
      const turnId = str(params['turnId']);
      return {
        ...state,
        items: upsertItem(state.items, {
          id: `plan:${turnId}`,
          kind: 'plan',
          text,
          planCompleted:
            Array.isArray(plan) &&
            plan.every((step: unknown) => rec(step)?.['status'] === 'completed'),
          detail: str(params['explanation']),
          status: undefined,
          turnId: turnId === '' ? undefined : turnId,
          diffs: NO_DIFFS,
        }),
      };
    }

    case 'item/fileChange/patchUpdated': {
      // 差分だけが後から届く。項目そのものは item/* で作られている
      const itemId = str(params['itemId']);
      const index = state.items.findIndex((i) => i.id === itemId);
      const existing = state.items[index];
      if (index === -1 || existing === undefined) {
        return state;
      }
      const patch = describeFileChanges(params['changes']);
      if (!patch.fileChangePaths) return state;
      const items = [...state.items];
      items[index] = {
        ...existing,
        ...patch,
        ...mergeFileChanges(existing, patch),
        diffs: patch.diffs.length ? patch.diffs : existing.diffs,
      };
      return { ...state, items };
    }

    /**
     * 承認要求の自動レビュー（`approvalsReviewer: auto_review`）。
     *
     * 開始と完了が同じ `reviewId` で届く。1件の項目として状態が進むように見せる
     * （増やすと、判定中と結果が二重に並ぶ）。人が押していない承認が裏で進むため、
     * **何が審査され、どう判定されたかは必ず会話へ残す。**
     */
    case 'item/autoApprovalReview/started':
    case 'item/autoApprovalReview/completed': {
      const review = readAutoApprovalReview(params);
      if (review === undefined) {
        return state;
      }
      return {
        ...state,
        items: upsertItem(state.items, {
          id: `autoReview:${review.reviewId}`,
          kind: 'autoApprovalReview',
          text: review.action,
          detail: review.outcome,
          status: review.status === '' ? undefined : review.status,
          turnId: review.turnId,
          diffs: NO_DIFFS,
        }),
      };
    }

    /** 自動レビューからの警告。判定そのものではないため、一言だけ残す。 */
    case 'guardianWarning': {
      const message = str(params['message']);
      return message === ''
        ? state
        : appendNotice(state, `guardianWarning:${message}`, `自動レビュー: ${message}`);
    }

    case 'serverRequest/resolved': {
      // 別のウィンドウやTUIで承認・回答された。こちらのカードは用済み
      const requestId = params['requestId'];
      if (typeof requestId !== 'number' && typeof requestId !== 'string') {
        return state;
      }
      const next = removePrompt(removeApproval(state, requestId), requestId);
      return next.approvals.length === state.approvals.length &&
        next.prompts.length === state.prompts.length
        ? state
        : next;
    }

    /**
     * hookの実行結果（issue #28、#1343）。
     *
     * `HookRunStatus` は `running` `completed` `failed` `blocked` `stopped` の5値
     * （codex-cli 0.155.1 の `codex app-server generate-json-schema` が出す
     * v2 `HookCompletedNotification.json` で確認）。`blocked` は**実行されたhookが操作を
     * 拒否した**状態であって、hookの信頼状態ではない。信頼状態は `hooks/list` の
     * `trustStatus`（`managed` `untrusted` `trusted` `modified`）という別系統で表される。
     *
     * 未信頼のhookに対しては `hook/started` も `hook/completed` も届かない
     * （issue #249で実測。hookのコマンド自体も実行されない）。したがって「未信頼だから
     * blockedが届く」という当初の想定（issue #28）は成り立たず、ここでは
     * 「hookが操作をブロックした」ことだけを伝える。未信頼のhookに気づく手立ては
     * 設定パネルのhooks一覧の「未信頼」バッジが担う（design.md §14.15）。
     *
     * 拒否の理由は `run.entries`（`{ kind, text }` の配列。`kind` は `warning` `stop`
     * `feedback` `context` `error` の5種）に入る。ここでは拒否理由として確実な
     * `stop` と `error` だけを拾う。hookの出力は拡張機能の外から来るテキストなので、
     * 注記の行を割られないよう `sanitizeInlineText` を通し、件数と長さを制限する。
     */
    case 'hook/completed': {
      const run = rec(params['run']);
      if (str(run?.['status']) !== 'blocked') {
        return state;
      }
      const eventName = str(run?.['eventName']) || '不明なイベント';
      const sourcePath = str(run?.['sourcePath']);
      const statusMessage = str(run?.['statusMessage']);
      const reasons = readHookBlockReasons(run?.['entries']);
      const detail =
        `hookが操作をブロックしました: ${eventName}` +
        (statusMessage === ''
          ? ''
          : ` / ${sanitizeInlineText(statusMessage, HOOK_BLOCK_TEXT_MAX_LENGTH)}`) +
        (sourcePath === '' ? '' : ` (${sourcePath})`) +
        (reasons.length === 0 ? '' : `。理由: ${reasons.join(' / ')}`);
      return appendNotice(state, `hookBlocked:${str(run?.['id'])}`, detail);
    }

    // 推論先との接続が切れ、CLIが再接続を試している間（Issue #2630）。この間は`turn/completed`が
    // 届かず「応答中」のまま見えるので、切れていることと止め方を会話へ出す。同じidで上書きする
    case 'error': {
      // busyでない間と、別の会話の通知では出さない
      const threadId = str(params['threadId']);
      if (
        params['willRetry'] !== true ||
        !state.busy ||
        (threadId !== '' && state.threadId !== undefined && threadId !== state.threadId)
      ) {
        return state;
      }
      const message = str(rec(params['error'])?.['message']);
      const detail =
        '推論先との接続が切れている。再接続を試しているため応答が止まって見える。待てない場合は中断ボタンで止める' +
        (message === '' ? '' : `（${sanitizeInlineText(message, RECONNECT_TEXT_MAX_LENGTH)}）`);
      return appendNotice(state, RECONNECT_NOTICE_ID, detail);
    }

    default:
      return state;
  }
}

/** 失敗したターンの注記の文言。CLIのメッセージが読めなければ理由は書かない。 */
export function failureNoticeText(error: Record<string, unknown> | undefined): string {
  const message = sanitizeInlineText(str(error?.['message']), RECONNECT_TEXT_MAX_LENGTH);
  return message === '' ? '応答が失敗した' : `応答が失敗した（${message}）`;
}

/** 再接続中の通知へ付けるCLIのメッセージの長さの上限。 */
const RECONNECT_TEXT_MAX_LENGTH = 200;

/** 指示の送り先。 */
export type SendRoute =
  /** 新しいターンを始める。 */
  | 'start'
  /** 進行中のターンへ割り込む。 */
  | 'steer'
  /** 送れないので待ち行列へ積む。 */
  | 'queue';

/**
 * 応答中の指示をどう送るか決める。
 *
 * `turn/steer` は割り込む先のターンidを要求する。idが判らない場合だけ待ち行列へ回す。
 */
export function routeSend(state: ChatState): SendRoute {
  if (!state.busy) {
    return 'start';
  }
  if (state.reviewing) {
    // app-serverはレビュー中のターンへの turn/steer を受け付けない（スキーマ根拠）
    return 'queue';
  }
  return state.turnId === undefined ? 'queue' : 'steer';
}

/**
 * 非同期の質問（Issue #2533）を問い合わせへ出し入れする。
 *
 * 質問が確定したら出し、利用者の発言が届いたら外す（答えが別の指示に変わったため）。
 * ターンの終了では外さない。ターンの後に答えるのが通常の流れのため。
 */
function applyAsyncQuestionPrompts(
  prompts: PendingPrompt[],
  item: ChatItem,
  questions: unknown,
): PendingPrompt[] {
  if (item.kind === 'userMessage') {
    return prompts.some(isAsyncPrompt) ? prompts.filter((p) => !isAsyncPrompt(p)) : prompts;
  }
  if (item.codexMessageKind !== 'asyncQuestion') {
    return prompts;
  }
  if (prompts.some((p) => p.requestId === asyncPromptId(item.id))) {
    return prompts;
  }
  const prompt = describeAsyncQuestion(item.id, questions);
  return prompt === undefined ? prompts : [...prompts, prompt];
}

/** 待ち行列の項目へ振るidの連番。 */
let queuedSeq = 0;

/**
 * 応答中の指示を待ち行列の末尾へ積む。
 *
 * 添えた画像も一緒に積む。テキストだけ積むと、応答中に貼った画像が黙って消える。
 */
export function enqueue(
  state: ChatState,
  text: string,
  attachments: Attachment[] = [],
  skill?: CodexSkillSelection,
): ChatState {
  if (text.trim() === '' && attachments.length === 0) {
    return state;
  }
  queuedSeq += 1;
  const id = `q${String(queuedSeq)}-${Date.now().toString(36)}`;
  const message: QueuedMessage =
    skill === undefined ? { id, text, attachments } : { id, text, attachments, skill };
  return { ...state, queued: [...state.queued, message] };
}

/** 先頭の指示を取り出す。空なら取り出さない。 */
export function takeQueued(state: ChatState): {
  message: QueuedMessage | undefined;
  next: ChatState;
} {
  return takeQueuedAt(state, 0);
}

/** 指定した位置の指示を取り出す。空または範囲外なら取り出さない。 */
export function takeQueuedAt(
  state: ChatState,
  index: number,
): {
  message: QueuedMessage | undefined;
  next: ChatState;
} {
  const message = state.queued[index];
  if (message === undefined) {
    return { message: undefined, next: state };
  }
  return { message, next: { ...state, queued: state.queued.filter((_, i) => i !== index) } };
}

/** 送信失敗で取り出した指示を元の位置へ戻す。 */
export function restoreQueued(state: ChatState, index: number, message: QueuedMessage): ChatState {
  const insertionIndex = Math.max(0, Math.min(index, state.queued.length));
  return {
    ...state,
    queued: [
      ...state.queued.slice(0, insertionIndex),
      message,
      ...state.queued.slice(insertionIndex),
    ],
  };
}

/** CLIが取り込んだ（エコーが返った）指示を取り込み待ちから外す（Issue #2022）。 */
export function releaseHeld(state: ChatState, uuid: string): ChatState {
  if (!state.held.some((m) => m.uuid === uuid)) {
    return state;
  }
  return { ...state, held: state.held.filter((m) => m.uuid !== uuid) };
}

/** 末尾の指示を取り出す。空なら取り出さない。入力欄への書き戻し（Esc）に使う。 */
export function popLastQueued(state: ChatState): {
  message: QueuedMessage | undefined;
  next: ChatState;
} {
  const last = state.queued[state.queued.length - 1];
  if (last === undefined) {
    return { message: undefined, next: state };
  }
  return {
    message: last,
    next: {
      ...state,
      queued: state.queued.slice(0, -1),
      cancelledQueued: recordCancelled(state, last),
    },
  };
}

/** 取り消した指示を`cancelledQueued`へ足した新しい配列。上限を超えたら古いものから捨てる。 */
const MAX_CANCELLED_QUEUED = 20;
function recordCancelled(state: ChatState, message: QueuedMessage): ChatState['cancelledQueued'] {
  const entry =
    message.id === undefined ? { text: message.text } : { id: message.id, text: message.text };
  return [...state.cancelledQueued, entry].slice(-MAX_CANCELLED_QUEUED);
}

/** 待機中の指示を1件取り消す。 */
export function removeQueued(state: ChatState, index: number): ChatState {
  const target = state.queued[index];
  if (target === undefined) {
    return state;
  }
  return {
    ...state,
    queued: state.queued.filter((_, i) => i !== index),
    cancelledQueued: recordCancelled(state, target),
  };
}

export function clearQueue(state: ChatState): ChatState {
  return state.queued.length === 0 ? state : { ...state, queued: [] };
}

/**
 * 会話とは別に起きたことを1行残す。設定の変更のように、CLIとのやり取りの結果を
 * 見せる用途に使う。同じidで呼び直すと上書きする。
 */
export function appendNotice(state: ChatState, id: string, text: string): ChatState {
  return {
    ...state,
    items: upsertItem(state.items, {
      id,
      kind: 'settingsChanged',
      text: '',
      detail: text,
      status: undefined,
      turnId: undefined,
      diffs: NO_DIFFS,
    }),
  };
}

/**
 * 脇道の質問（issue #334、design.md §14.62、Codex TUIの `/btw` 相当）を会話へ1項目として
 * 残す/更新する。
 *
 * `appendNotice`と同じく「同じidで呼び直すと上書きする」形にする。送信中→（リトライ中）
 * →完了/失敗、と状態が進むたびに同じ項目を書き換え、新しい項目を積み増さない。
 * 表示の中身（`text`/`detail`/`status`）は`vscode`を持ち込まない純粋なロジック層
 * （`src/claude/sideQuestion.ts`）が組み立てたものをそのまま入れる。
 */
export function appendSideQuestion(
  state: ChatState,
  id: string,
  display: { status: string; text: string; detail: string },
): ChatState {
  return {
    ...state,
    items: upsertItem(state.items, {
      id,
      kind: 'sideQuestion',
      text: display.text,
      detail: display.detail,
      status: display.status,
      turnId: undefined,
      diffs: NO_DIFFS,
    }),
  };
}

/**
 * セカンドオピニオン（Issue #894）を会話へ1項目として残す/更新する。
 *
 * `appendSideQuestion` と同じく「同じidで呼び直すと上書きする」形にする（実行中 →
 * 完了/失敗と状態が進むたびに同じ項目を書き換え、項目を積み増さない）。表示の中身は
 * `src/secondOpinion/display.ts`（`vscode`を持ち込まない純粋なロジック層）が組み立てる。
 * 脇道の質問とは別の種類にしてあるのは、渡している文脈が正反対（脇道の質問は本流の
 * 会話を踏まえる／セカンドオピニオンは踏まえない）で、読み手が取り違えると指摘の
 * 重みを誤って判断するため。
 */
export function appendSecondOpinion(
  state: ChatState,
  id: string,
  display: { status: string; text: string; detail: string },
): ChatState {
  return {
    ...state,
    items: upsertItem(state.items, {
      id,
      kind: 'secondOpinion',
      text: display.text,
      detail: display.detail,
      status: display.status,
      turnId: undefined,
      diffs: NO_DIFFS,
    }),
  };
}

/**
 * 要約エージェント（issue #1473）の注記を足す/更新する。同じidなら上書きする。
 *
 * 別のAIに作らせた要約を会話へ残すだけで、作業中のAIの履歴には入らない。
 */
export function appendEndSummary(
  state: ChatState,
  id: string,
  display: { status: string; text: string; detail: string },
): ChatState {
  return {
    ...state,
    items: upsertItem(state.items, {
      id,
      kind: 'endSummary',
      text: display.text,
      detail: display.detail,
      status: display.status,
      turnId: undefined,
      diffs: NO_DIFFS,
    }),
  };
}

/**
 * 中断の注記のid（issue #258）。
 *
 * ターンごとに別のidにする。中断はターンを終わらせるので、1回の中断につき1行になり、
 * 同じターンで呼び直しても増えない。会話画面は新しい項目を末尾へ足すだけで既存の並びを
 * 変えないため（`chatScript.ts` の `syncItems`）、固定idのままだと2回目以降の注記が
 * 1回目の位置に留まってしまう。ターンごとに別のidにすることで、そのときの末尾に出る。
 *
 * ターンが判らないときは固定のidへ落とす。`ChatSession.interrupt` は進行中のターンが
 * 無ければ何もしないので、そこから来る限りこの分岐には入らない（想定外の呼び方への保険）。
 */
export function interruptedCommandsNoticeId(turnId: string | undefined): string {
  return turnId === undefined || turnId === ''
    ? 'interruptedCommands'
    : `interruptedCommands:${turnId}`;
}

/**
 * 中断の要求そのものが失敗したときの注記のid（issue #261）。
 *
 * `interruptedCommandsNoticeId` と同じくターンごとに分ける。中断できたときの注記とは
 * 別のidにする（伝える内容が逆であり、上書きし合うと最後に起きたことしか残らない）。
 */
export function interruptFailedNoticeId(turnId: string | undefined): string {
  return turnId === undefined || turnId === '' ? 'interruptFailed' : `interruptFailed:${turnId}`;
}

/** 中断の対象になりうる（実行中の）コマンドか。CodexはinProgress、Claude Codeはrunning。 */
function isRunningCommand(item: ChatItem): boolean {
  return (
    item.kind === 'commandExecution' && (item.status === 'inProgress' || item.status === 'running')
  );
}

/**
 * 中断の印（`interruptedWhileRunning`）を後続の通知でも残すか（issue #246）。
 *
 * 判断の材料は通知の種類ではなく、届いた項目の `status`。終わったと読めたときだけ落とす。
 * `status` が読めない更新で落とすと「中断が効かない」ようにしか見えない元の問題へ戻るため、
 * 分からないうちは残す側に倒す。
 */
function keepsInterruptedMark(item: ChatItem): boolean {
  if (item.kind !== 'commandExecution') {
    return false;
  }
  return item.status === undefined || item.status === '' || isRunningCommand(item);
}

/**
 * 中断した時点で実行中だったコマンドに印を付け、会話へ1行残す（issue #246）。
 *
 * `turn/interrupt` は即座に成功を返してターンを終わらせるが、実行中のコマンドの子プロセスは
 * 残り、`item/commandExecution/outputDelta` が届き続ける（実測。design.md §9.6）。
 * 画面がそれを伝えないと「中断が効かない」としか見えないため、対象のカードに印を付けたうえで
 * 注記を1行出す。実行中のコマンドが無ければ何もしない（余計な行を残さない）。
 *
 * 注記は `turnId` ごとに1行にする（issue #258）。中断の要求を投げる前に捕まえた値を
 * 渡すこと。`state.turnId` を読むと、応答を待つ間に中断がもう一度呼ばれたときに値が
 * 落ちていて、同じ中断に対して別idの注記がもう1行出てしまう。渡し忘れを型で捕まえたいので
 * 既定値は置かない。
 */
export function markInterruptedCommands(state: ChatState, turnId: string | undefined): ChatState {
  if (!state.items.some(isRunningCommand)) {
    return state;
  }
  const items = state.items.map((item) =>
    isRunningCommand(item) ? { ...item, interruptedWhileRunning: true } : item,
  );
  return appendNotice(
    // 印を付けた項目は「バックグラウンドで実行中」の一覧から外れる（issue #897）。
    // 中断後に `item/completed` が届く保証は無く、再派生をここで行わないと一覧が残り続ける。
    // 派生し直してよいのは、この関数の呼び出し元がCodexの`chatSession.ts`だけであり、
    // Codexの一覧が常に`items`から作られるため。Claude Codeの一覧は
    // `background_tasks_changed`通知だけを正とするので、この関数をClaude Code側から
    // 呼ぶことになったら、ここで派生し直してはいけない
    { ...state, items, backgroundTerminals: deriveCodexBackgroundTerminals(items) },
    interruptedCommandsNoticeId(turnId),
    'ターンを中断しました。実行中だったコマンドはCLI側で走り続けることがあります' +
      '（中断はターンを終わらせますが、コマンドの子プロセスは残ります）。' +
      '止めるにはターミナルでそのプロセスを終わらせてください。',
  );
}

export function addApproval(state: ChatState, approval: PendingApproval): ChatState {
  return { ...state, approvals: [...state.approvals, approval] };
}

export function removeApproval(state: ChatState, requestId: number | string): ChatState {
  return { ...state, approvals: state.approvals.filter((a) => a.requestId !== requestId) };
}

export function addPrompt(state: ChatState, prompt: PendingPrompt): ChatState {
  return { ...state, prompts: [...state.prompts, prompt] };
}

export function removePrompt(state: ChatState, requestId: number | string): ChatState {
  return { ...state, prompts: state.prompts.filter((p) => p.requestId !== requestId) };
}

/**
 * 検証で止めた理由を問い合わせへ載せる。カードは消さない。
 *
 * 画面は入力中の値をDOMだけで持つため、理由を出すためにカードを作り直せない。
 * 状態には理由だけを置き、既存のカードへ反映させる。
 */
export function setPromptErrors(
  state: ChatState,
  requestId: number | string,
  errors: Record<string, string>,
): ChatState {
  return {
    ...state,
    prompts: state.prompts.map((p) => (p.requestId === requestId ? { ...p, errors } : p)),
  };
}

/** 表示用の正規化で末尾改行や空ファイルを失わない復元用入力。 */
export function readRewindChanges(changes: unknown): RewindChange[] {
  if (!Array.isArray(changes)) return [];
  return changes.map((raw) => {
    const change = rec(raw);
    const kind = rec(change?.['kind']);
    return {
      path: str(change?.['path']),
      kind: str(kind?.['type']),
      movePath: strOrUndefined(kind?.['move_path']),
      diff: typeof change?.['diff'] === 'string' ? change['diff'] : '\0',
    };
  });
}
