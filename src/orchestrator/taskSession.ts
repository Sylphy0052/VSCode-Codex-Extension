import type { ApprovalDecision } from '../appserver/approvals';
import type { ChatState, PendingApproval } from '../appserver/chatState';
import type { ClaudeSandboxMode } from '../claude/sandbox';
import type { LoopPlan, LoopStopReason } from '../loop/loopController';
import type { TeamRole } from './rolePresets';

/**
 * チャット画面側がオーケストレータへ提供する口（design.md §16.10）。
 *
 * `ChatViewManager`（Codex）と `ClaudeChatViewManager`（Claude Code）の両方がこれを
 * 実装し、`runner.ts`（次の依頼で実装）はプロバイダを見ずにタスクを進行させる。
 */

/**
 * 承認ハンドラの判定結果。
 *
 * design.mdのTaskSession定義は `setApprovalHandler(handler: (approval) =>
 * Promise<ApprovalDecision>): void` だが、そのままでは「承認カードを出して人を待つ」
 * （`ask`）を表現できない。`ApprovalDecision`（'accept' | 'acceptForSession' |
 * 'decline' | 'cancel'）はWebviewの承認カードが返す**確定した決定**の語彙であり、
 * 'ask' に相当する値が無い。`decline`/`cancel` を代用すると「危険なので人に聞きたい」
 * 要求が判定を経ずに即座に拒否されてしまい、design.mdの「askなら従来どおり承認カードを
 * 出して人を待つ」という要件と矛盾する。
 *
 * そのため、ここでは `auto`（即決）と `ask`（従来の承認カードへ委ねる）を明示的な
 * 判別可能ユニオンにした。`ApprovalDecision` はWebviewの実際の決定にだけ使う語彙として
 * 温存し、意味の異なる2つの概念を1つの型に押し込めない。
 *
 * `auto`の`message`は、Claudeの`AskUserQuestion`を拒否するときにCLIへ返す理由
 * （Issue #1694）。それ以外の要求では使わない。
 */
export type ApprovalHandlerResult =
  { kind: 'auto'; decision: ApprovalDecision; message?: string } | { kind: 'ask' };

/**
 * 承認要求の判定を差し込むハンドラ。`classifyApprovalRequest`（escalation.ts）の呼び出しはrunner.tsの責務。
 *
 * design.mdのTaskSession定義は `handler: (approval: PendingApproval) => ...` だが、
 * ここでは第2引数に**生の要求パラメータ**（`ServerRequest.params` / Claudeの
 * control_request payload）を追加している。`PendingApproval` は表示用に `title` /
 * `detail` を文字列結合した形（`describeApproval` / `describeCanUseTool`）で、
 * `command` / `cwd` / 変更対象パス / `networkApprovalContext` などの構造化フィールドを
 * 個別に持たない。design.md §16.7が「判定関数には表示用に整形済みのPendingApprovalでは
 * なく生の要求パラメータを渡す」と明記しているため、`PendingApproval`だけでは
 * `classifyApprovalRequest` の入力を組み立てられない（文字列を逆にパースするのは
 * describeApprovalが避けている「文字列結合」を呼び出し側で再現するだけで本末転倒）。
 */
export type ApprovalHandler = (
  approval: PendingApproval,
  rawParams: Record<string, unknown>,
) => Promise<ApprovalHandlerResult>;

/** MCPサーバが発行するelicitationを自動許可できるか判定する。 */
export type McpElicitationHandler = (params: Record<string, unknown>) => boolean;

/** `setApprovalHandler` が `ask` を返した要求が、その後どう解決したか。 */
export interface ApprovalOutcome {
  requestId: number | string;
  decision: ApprovalDecision;
}

/** タスク単位で上書きできる設定。プロバイダ間で共通の語彙に正規化してある。 */
export interface TaskSessionConfig {
  /** 空文字は「拡張機能の既定に委ねる」を意味する（既存の `CodexConfig`/`ClaudeConfig` と同じ流儀）。 */
  model: string;
  /** Codexの `reasoningEffort` / Claudeの `effort` に対応する。 */
  effort: string;
  /** Codexの `approvalMode` / Claudeの `permissionMode` に対応する。 */
  approvalMode: string;
}

export interface TaskSessionInput {
  /**
   * Codexで会話を動かすアカウントのプロファイルID（Issue #2427）。省略は既定のアカウント。
   * 解決できないときは既定のアカウントへ切り替えず、開始を失敗させる。
   */
  profileId?: string;
  /**
   * このセッションの役割（design.md §16.23）。既定は `task`（従来どおりのタスク用）。
   *
   * `orchestrator` はrunごとに1つだけ開く「人と話すセッション」で、依存グラフのノードでは
   * ない。ホスト側はタブ名を分ける用途に使う。**権限の決定には使わない**（クランプは
   * `buildOrchestratorConfig` が済ませた値が `config` / `sandbox` に入っている）。
   */
  role?: 'task' | 'orchestrator';
  /**
   * 衝突解決セッション（design.md §16.17「コンフリクト」・Issue #413 PR4）を開くときに、
   * 対象タスクのidを渡す。`role`と同じく**タブ名を分ける用途だけに使う**（権限の決定には
   * 使わない）。省略時（通常のタスク・オーケストレーターセッション）は従来どおりの
   * タブ名になる。渡さないと、統合worktree上で開く衝突解決セッションのタブ名が固定文字列
   * （`'Codex'`/`LABEL`）になり、複数並んだときにどのタスクの解決か見分けられない。
   */
  mergeResolutionTaskId?: string;
  /**
   * このセッションが担当するタスクのid（Issue #599）。`role`・`mergeResolutionTaskId`と
   * 同じく**タブ名を分ける用途だけに使う**（権限の決定には使わない）。
   *
   * 渡さないと、ワークフローが並列に開いたタスクのタブが全部同じ名前（`'Codex'`/`LABEL`）に
   * なり、どのタブがどのタスクか画面から分からない。衝突解決セッションだけは
   * `mergeResolutionTaskId`が先に効くため、こちらは通常のタスクにだけ現れる。
   */
  taskId?: string;
  /**
   * このタスクが対応するIssue番号（Issue #1201）。`taskId`と同じく**タブ名を分ける用途
   * だけに使う**（権限の決定にも、PR本文の`Closes #`にも使わない。後者は
   * `WorkflowTask.issue`と`live.createdTaskIssues`を直接読む既存の経路が持つ）。
   *
   * 渡すと、タブ名が`T1`のような内部idではなく`#1200`になり、どの作業のタブかを
   * 画面から追える。定義ファイルに`issue`が無く自動起票もされていない場合は省略し、
   * 従来どおり`taskId`へ落ちる。
   */
  issue?: number;
  /**
   * このタスクの役割（Issue #1201）。`taskId`と同じく**タブ名を分ける用途だけに使う**
   * （`model`/`effort`の既定値の解決は`rolePresets.ts`が済ませた値が`config`に入っている）。
   *
   * 名前を`role`にしないのは、このinterfaceの`role`（`'task' | 'orchestrator'`。
   * セッションの種別）が別物のため。同じ名前にすると、権限に関与しない表示用の値と
   * セッションの種別が混ざる。
   */
  teamRole?: TeamRole;
  /** タスクの作業ディレクトリ（worktreeまたは明示cwd）。 */
  cwd: string;
  config: TaskSessionConfig;
  /**
   * `thread/start` 時の1回きりの指定（Codexのみ意味を持つ）。
   * Claude側は起動引数に相当するものが無いため無視する。
   */
  sandbox: string;
  /**
   * Claude CLIのsandbox（Issue #1541）で、Bashの書き込み先を制限し、その内側で済むコマンドを
   * 承認ダイアログなしで通す。オーケストレータモードとロードマップ実行のセッションだけが渡す
   * （通常のチャットと従来のワークフローは渡さず、起動引数を変えない）。
   *
   * Claude側（`claudeChatView.ts`）だけが読む。依存（bubblewrap・socat）が揃わない環境では
   * sandboxを付けず従来どおり起動し、その旨をログへ残す。Codex側は無視する（Codexの
   * 権限は{@link sandbox}と承認方針のクランプが担い、利用者の設定より緩めない）。
   */
  cliSandbox?: ClaudeSandboxMode;
  /**
   * CLIを低い優先度（`nice -n 10`）で起動する（Issue #1807）。対話中のウィンドウとCPUを同じ条件で
   * 取り合わないため、オーケストレータモードの工程セッションだけが渡す。Claude側（`claudeChatView.ts`）
   * だけが読む。Codex側はapp-serverを他のタブと共有していて工程専用のプロセスが無いため無視する。
   */
  lowPriority?: boolean;
  /**
   * タスク間メッセージング（design.md §16.21）専用のMCPサーバへの接続先。runner.tsが
   * runごとに立てたサーバ（`messaging.ts`の`startHttpMcpTransport`）から、タスクごとに
   * 発行したURLを渡す。`undefined`なら（メッセージングが無効、またはこのタスクには
   * 発行されていない）通信なしで走らせる（design.md「見えていなければ...通信なしで
   * 走らせる」と同じ扱い）。
   *
   * `TaskSessionHost`の具象実装（`ChatViewManager` / `ClaudeChatViewManager`。
   * `src/view/chatView.ts` / `claudeChatView.ts`）がこの値を実際のCLI起動設定へ反映する
   * （Issue #123）。CodexとClaude Codeで渡し方が異なる（実測。最終報告に記載）:
   * Codexは`thread/start`の`config.mcp_servers.<name>`（スレッド限定・`config.toml`には
   * 永続化されない）、Claude Codeは`claude`起動時の`--mcp-config`引数（JSON）。
   * どちらもサーバ名には`messaging.ts`の`MESSAGING_MCP_SERVER_NAME`を使う。
   */
  mcp?: { url: string };
  /**
   * このセッションではMCPサーバを一切使わない（Issue #944）。
   *
   * 単発ターンのセッション（セカンドオピニオン・その要約）は、渡した材料を読んで答えるだけで
   * MCPのツールを必要としない。それでも既定では利用者の`config.toml`に書かれたサーバと、
   * Codex組み込みの`codex_apps`が起動し、ツール定義がそのままターンへ載る（実測:
   * codex-cli 0.148.0、4サーバ・計224ツール）。起動待ちとツール定義の分だけ遅くなる。
   *
   * タスク間メッセージング用の{@link mcp}とは別物で、両方指定された場合は`mcp`を優先し
   * こちらを無視する（メッセージングが黙って壊れる形を作らない）。
   * `mcp`が無いときは、名指しで切れないプラグインのサーバも止めるため、プラグインごと切る
   * （Issue #2880）。
   *
   * Claude側（`claudeChatView.ts`）は無視する。この指定を使う経路（セカンドオピニオン）は
   * 常にCodexのセッションを開くため、Claude側の配線は要らない。
   */
  disableMcpServers?: boolean;
  /**
   * このセッションにはskillを提示しない（Issue #1061）。
   *
   * Codex CLIは利用可能なskillの一覧をシステムプロンプトへ自動で載せ、使うと決めたら
   * `SKILL.md` を読むよう指示する。セカンドオピニオンのAdvisorは「この作業ディレクトリの外を
   * 読みに行かない」という固定指示の下で走るが、この提示があると1つ目のコマンドで
   * `~/.codex/skills/<name>/SKILL.md` を読みに行く（Issue #1047 のprobeで実測）。材料を
   * 隔離ディレクトリに限るという前提が崩れ、費用の測定にも材料と無関係な読み取りが混ざる。
   *
   * Claude側（`claudeChatView.ts`）は無視する。この指定を使う経路（セカンドオピニオン）は
   * 常にCodexのセッションを開くため、Claude側の配線は要らない。
   */
  disableSkills?: boolean;
  /**
   * 調べるだけの会話にする（Issue #2622）。ファイルの変更を通さず、Web検索は使える。
   *
   * - Codex: sandboxを`read-only`、承認を`never`に固定し、組み込みのWeb検索を有効にする
   * - Claude Code: 起動引数で設定ファイルとMCPサーバーを読ませず、使えるツールを読み取りとWeb検索に
   *   絞る（`RESEARCH_ONLY_CLAUDE_ARGS`）。設定に許可の規則があると、承認の要求がこの拡張へ
   *   届かないまま変更が通るため、承認の処理だけでは止められない。承認方法の切り替えも受け付けない
   *
   * 承認の要求への答えは呼び出し側が{@link TaskSession.setApprovalHandler}で決める。
   */
  researchOnly?: boolean;
  /**
   * `researchOnly`の会話で、Claude CodeにBashも持たせない（Issue #2923）。`manual`でも
   * 読み取り専用と判定されたコマンドは承認なしで走るため、差分や会話の写しを読ませる
   * セカンドオピニオンと要約では使う。Codexは読み取り専用のsandboxで動くので見ない。
   */
  noShell?: boolean;
  /** タブの名前（Issue #2622）。渡すと、役割や識別子から組み立てる名前の代わりに使う。 */
  tabTitle?: string;
  /**
   * このセッションが同じタスクの何代目か（Issue #1273）。分割（`onContextLow: split`）で
   * 開き直したときだけ2以上が入る。通常の起動は省略（＝1代目）。
   *
   * `role` / `taskId` と同じく**タブ名を分ける用途だけに使う**（権限の決定には使わない）。
   * 渡さないと、分割のたびに同じタブ名（`#1200 実装`）が並び、どれが続きなのか画面から
   * 判らなくなる。印の付け方はチャットの自動引き継ぎ（Issue #1145・#1255 の `(続きN)`）に
   * 揃える（`view/sessionTitle.ts`）。
   */
  generation?: number;
  /**
   * オーケストレータモードのrunの表示名（Issue #1562）。Orchestratorのタブ名に添え、同じフォルダで
   * 並行して動くrunの進行役を見分けられるようにする。`role`と同じく**タブ名を分ける用途だけに
   * 使う**（権限の決定には使わない）。
   */
  runLabel?: string;
  /**
   * タブの入力欄を閉じる（Issue #1465 分割案6b）。ロードマップ実行のIssueセッションだけが
   * `true`を渡す。ユーザーはIssueセッションと直接会話せず、タブからできるのは閲覧・
   * Orchestrator経由の指示・即時停止だけになる（押された操作は`onLockedAction`で届く）。
   *
   * 画面で隠すだけでなく、host側でもwebviewからの送信・中断・設定変更などを捨てる。
   * 承認や質問カードへの応答は、捨てるとセッションが止まったままになるため通す。
   */
  inputLock?: boolean;
  /**
   * 自動引き継ぎ（`agent.autoHandoff`）を発火させない（Issue #1465 分割案8b）。現在`true`を渡す
   * 呼び出し元は無い（ロードマップ実行のOrchestratorもIssue #1555から自動引き継ぎを使う）。
   */
  disableAutoHandoff?: boolean;
  /**
   * 自動引き継ぎ（`agent.autoHandoff.enabled`）を、グローバル設定がOFFでもこのセッションでは
   * ONにする（Issue #1505 仕様6）。オーケストレータモードの工程セッションだけが`true`を渡す。
   * `disableAutoHandoff`と両方指定したときは`disableAutoHandoff`が勝つ。
   */
  forceAutoHandoff?: boolean;
  /**
   * 会話を開くClaudeのプロファイルID（Issue #2427）。runが持つ値をそのまま渡す。Claude Codeのホストだけが
   * 読む。解決できない・ログインしていないときは、既定のアカウントへ落とさず開くのを失敗させる。
   */
  claudeProfileId?: string;
  /**
   * 自動引き継ぎの自動承認（`agent.autoHandoff.autoApprove`）を、グローバル設定によらず
   * このセッションではONにする（Issue #1505 仕様6）。手動の引き継ぎボタンにも効く（Issue #1510）。
   */
  autoHandoffAutoApprove?: boolean;
  /**
   * 環境変数`SKILL_RETRO_DISABLE=1`を渡し、pluginのStop hook（skill使用後に振り返りを促して停止を
   * 止める）が工程を邪魔しないようにする。判断の審査hook用の`DECISION_GATE_DISABLE=1`も一緒に
   * 渡す（Issue #2238）。工程セッションだけが`true`を渡す（Issue #2087）。
   */
  suppressSkillRetro?: boolean;
  /**
   * Reflexモード（`agent.chat.reflex.enabled`）の親スイッチを、このセッションだけ上書きする
   * （Issue #1505 仕様6）。省略時はグローバル設定に従う。個別の機能のON/OFF
   * （`agent.chat.loopDoneCheck.enabled`など）と閾値はグローバル設定のまま使う。
   */
  reflex?: boolean;
  /**
   * 自動引き継ぎで新しいセッションを開く処理を呼び出し側へ委ねる（Issue #1505 仕様6）。
   *
   * 渡すと、引き継ぎの発火判定・引き継ぎ文書の作成・引き継ぎ先のModel/Effortの選択まではホストが
   * 行い、新しいセッションはホストが開かずにこの関数を呼ぶ。呼び出し側は`openTaskSession`で
   * 入力欄のロック・MCP・承認の扱いを保ったまま開き直し、同じ工程の新しい実行回として紐付ける。
   * 引き継ぎ元のセッションの後始末も呼び出し側が行う（ホストは停止の確認を出さない）。
   * 渡さないときは従来どおりホストが通常のタブを開く。
   */
  handoffDelegate?: TaskHandoffDelegate;
  /**
   * 引き継ぎを始める前に、委譲先が受けるかを確かめる（Issue #1580）。`false`を返すと、ホストは
   * 引き継ぎ文書を作らずに見送る。`handoffDelegate`を渡したときだけ見る。省略時は常に始める。
   */
  handoffPrecheck?: (trigger: TaskHandoffRequest['trigger']) => boolean;
  /**
   * 一時停止した工程の再開（Issue #1629）。新しい会話を始めず、このセッションIDの会話を開き直す
   * （claudeは`-r`、codexは`thread/resume`）。
   */
  resume?: { sessionId: string };
  /**
   * ウィンドウの開き直しで表示専用に戻したタブのうち、このセッションが引き取ってよい会話の
   * セッションID（Issue #1775。Orchestratorの前の世代、同じ工程の過去の実行回）。当たるタブが
   * あれば新しいタブを作らずそのタブで開く。後ろほど新しい会話として優先する。`resume`の
   * 会話のタブは指定しなくても引き取る。
   */
  adoptPanelOf?: readonly string[];
}

/** `TaskSessionInput.handoffDelegate`へ渡す引き継ぎの依頼。 */
export interface TaskHandoffRequest {
  /** ホストが選んだ引き継ぎ先のModel/Effort。空文字は既定値。 */
  model: string;
  effort: string;
  /** 引き継ぎ先へ最初に送る本文（引き継ぎ文書へのポインタ、または引き継ぎ元が書いたプロンプト）。 */
  prompt: string;
  /** 発火の契機。手動のボタン操作なら`manual`。 */
  trigger: 'manual' | 'auto';
}

/**
 * 自動引き継ぎの委譲先。新しいセッションへ乗り換えたら`true`、乗り換えなかったら`false`を返す。
 * `false`のとき、引き継ぎ元のセッションはそのまま続く。
 */
export type TaskHandoffDelegate = (request: TaskHandoffRequest) => Promise<boolean>;

/** 入力欄を閉じたタブ（`TaskSessionInput.inputLock`）で押された操作。 */
export type LockedTabAction = { kind: 'instruct'; text: string } | { kind: 'stop' };

/**
 * 再開する会話の記録が無いために`openTaskSession`が失敗した（Issue #2225）。別のタブで開かれている
 * などの他の失敗と違い、会話が失われているので、新しい会話で始め直してよい。
 */
export class SessionRecordMissingError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'SessionRecordMissingError';
  }
}

export interface TaskSessionHost {
  /** タスク用のセッションを開く。cwdとタスク単位の設定を渡せる。 */
  openTaskSession(input: TaskSessionInput): Promise<TaskSession>;
  /**
   * 再読み込みで復元され、表示専用で預かっている会話のタブのうち、`sessionIds`のものを閉じる
   * （Issue #2225）。操作できるタブは閉じない。
   */
  closeHeldTaskPanels?(sessionIds: readonly string[]): void;
}

export interface TaskSession {
  readonly sessionId: string;
  /** 管理対象の作業が完了したターンの末尾にだけ終了案内を出す。 */
  setCloseHint?(turnSeq: number | undefined): void;
  /** 終了条件つきの繰り返しを始める（LoopControllerをそのまま使う）。 */
  runLoop(plan: LoopPlan): void;
  /**
   * 本文を1回だけ送る（design.md §16.23）。ループは使わない。
   *
   * オーケストレーターセッション（人と話す1つのセッション）は「話しかけられたら1ターン
   * 返す」形で、終了条件つきの繰り返しではない。`maxIterations: 1` の `runLoop` を発話の
   * たびに呼ぶ案は採らない。`LoopController` の状態（`iteration` / `stopReason` / 終了条件の
   * 判定）がそのたびにリセットされ、チャット画面の「ループ中」表示とも噛み合わないため。
   *
   * `runLoop` 経由の送信と違い `setPromptTransform` の変換は通さず、作業記録
   * （design.md §16.12）にも本文を残さない（§16.23「信頼境界」）。
   */
  send(text: string): void;
  /**
   * 実際に送信する直前に本文を変換する。テンプレート展開（design.md §16.4）専用の差し込み口。
   *
   * design.mdのTaskSession定義には無い。`runLoop`へ渡す`LoopPlan`の本文は
   * `{{T1.result}}`のようなテンプレート未展開のまま持たせ（作業記録へはこちらを残す。
   * design.md §16.12「展開前の文面を記録する」）、実際にCLIへ送る内容だけをここで
   * 展開する。分離しないと「送る本文（展開済み）」と「記録する本文（展開前）」を
   * 作り分けられない。未設定なら本文をそのまま送る（既存の呼び出しは全て既定値で動く）。
   */
  setPromptTransform(transform: (text: string) => string): void;
  /** 停止理由が決まったら1度だけ呼ばれる。 */
  onFinished(listener: (reason: LoopStopReason, state: ChatState) => void): void;
  /** 状態が変わるたびに呼ばれる。Viewの進捗表示と応答の1行要約に使う。 */
  onStateChanged(listener: (state: ChatState) => void): void;
  /** 承認要求の判定を差し込む。 */
  setApprovalHandler(handler: ApprovalHandler): void;
  /**
   * MCPのelicitation（ツール呼び出し前の確認）を自動許可するための任意の差し込み口。
   * 未実装のプロバイダは従来どおり人へ問い合わせる。
   */
  setMcpElicitationHandler?(handler: McpElicitationHandler): void;
  /**
   * `setApprovalHandler` が `ask` を返した要求（＝従来通り承認カードへ委ねた要求）が
   * 実際に解決された（人が承認カードのボタンを押した）ときに呼ばれる。
   *
   * design.mdのTaskSession定義には無い。人の決定はチャット画面側（承認カードの
   * `approve` メッセージ）で完結しており、runner.ts側からは見えない。`waitingApproval`
   * から`running`へ戻す・拒否を`markApprovalRejected`へ回す（design.md §16.5「承認拒否は
   * 専用の経路で扱う」）ために、この決定をrunner.tsへ伝える口が要る。
   */
  onApprovalResolved(listener: (outcome: ApprovalOutcome) => void): void;
  /**
   * 進行中のターンだけ止める。タスクのループは続く。
   *
   * 画面の「中断」ボタンは `loop.noteUserAction()` を呼んでループごと止めるため、
   * その経路は使えない。`session.interrupt()` だけを呼ぶ別の口として持つ。
   */
  interrupt(): Promise<void>;
  /**
   * このタブで効くReflexモードの親スイッチ。タブ単位の上書き（`TaskSessionInput.reflex`・
   * タブのReflexボタン）があればそれを、無ければグローバル設定を返す（Issue #1727）。
   * 省略した実装はグローバル設定に従う扱いにする。
   */
  reflexEnabled?(): boolean;
  /**
   * `LoopController`を一時停止する（design.md §16.21「waitingReplyへの遷移」）。
   * `runLoop` / `interrupt` と並ぶ新しい口。既存の呼び出しはこれを一度も呼ばなければ
   * 従来どおり動く。
   *
   * 進行中のターンには割り込まない。**そのターンが完了した時点で** `continuePrompt` を
   * 送らずに止める（design.md「自分のターンを終えたあと...次の指示を受け取らない」）。
   * ループが走っていなければ何もしない。
   */
  pauseLoop(): void;
  /**
   * `pauseLoop`で止めたループを再開し、直ちに次の`continuePrompt`を送る
   * （design.md「返信が届いたらrunningへ戻し、返信の本文を添えて次の指示を送る」。
   * 本文を添える処理自体は`setPromptTransform`で差し込んだ変換が担う）。
   *
   * 一時停止中でなければ何もしない。
   */
  resumeLoop(): void;
  /**
   * MCPツール（タスク間メッセージング。design.md §16.21）が実際にエージェントから
   * 見えているかを確かめる。`openTaskSession`の`input.mcp`が`undefined`だった場合
   * （メッセージングが無効、またはこのタスクには発行されていない）は確認自体が
   * 不要なため常に`true`を返す。
   *
   * Codexは`mcpServer/startupStatus/updated`通知が`thread/start`の後にしか届かない
   * （design.md §16.21、実測）ため、この確認は`openTaskSession`が解決した後に呼ぶこと。
   * 見えないと判った場合、呼び出し側（runner.ts）は警告を出すだけでrunは止めない。
   */
  checkMessagingToolVisible(): Promise<boolean>;
  /**
   * ワークフローViewの「タスク停止」操作（design.md §16.8）専用。ループそのものを止める。
   *
   * `LoopStopReason: 'taskStopped'` で `onFinished` が呼ばれ、`runner.ts` はこれを
   * `manual`/`interrupted`（人がそのタスクの画面へ直接介入した状態。タスク自身は変えない）
   * とは別に扱い、そのタスクだけを `failed`（手動停止）に確定させる（design.md §16.5）。
   *
   * **戻り値は「実際にループを止められたか」（issue #514）。** 既に止まっている
   * ループへ呼んでも`false`。`WorkflowRunner.stopTask`はこの戻り値だけを成功の根拠にする。
   */
  stopLoop(): boolean;
  /**
   * `waitingApproval` の要求を、チャット画面のタブを開かずに直接解決する
   * （design.md §16.8「承認」操作用）。従来の承認カード（webview内の`approve`メッセージ）と
   * 同じ決定経路（`ChatSession.decide` / `ClaudeStreamSession.decide`）を通すため、
   * `onApprovalResolved` のリスナーにも同じ通知が届く。
   */
  decideApproval(requestId: number | string, decision: ApprovalDecision): void;
  /**
   * 会話を要約して圧縮する（Issue #1273、design.md §14.9）。
   *
   * 画面の圧縮ボタンと同じ経路（Codexは `thread/compact/start`、Claudeは `/compact` の
   * 発言）を通すが、**人への確認は行わない**。無人実行では誰も答えられないため、
   * 呼ぶかどうかの判断は `contextLow.ts` の `decideContextLow` が済ませてある。
   *
   * 画面の圧縮ボタンと違い `loop.noteUserAction()` は呼ばない。あれは「人が割り込んだ」
   * 印でループごと止めるためのもので、ここは止めずに圧縮だけを挟みたい。
   *
   * 会話の内容を不可逆に変える。失敗したら例外を投げ、呼び出し側（runner.ts）が
   * 警告として残す（runは止めない）。
   */
  compact(): Promise<void>;
  /**
   * 拡張機能側で起きたことを会話の中へ1行残す（Issue #1273）。
   *
   * CLIとのやり取り（transcript）には乗らない画面だけの記録
   * （`ChatSession.noteLocalEvent` / `ClaudeStreamSession.noteLocalEvent`）。圧縮・分割は
   * 黙って起きると「なぜ会話が短くなったのか」が人に判らなくなるため、警告欄
   * （`live.warnings`）と会話の両方へ事実を残す。
   *
   * `id` は同じ事象を二重に積まないための鍵。
   */
  note(id: string, text: string): void;
  /**
   * 入力欄を閉じたタブ（`TaskSessionInput.inputLock`）で、指示の送信・即時停止が押されたときに
   * 呼ばれる。本文の入力と停止の確認は画面側で済ませてから届く。入力欄を閉じていない
   * セッションでは呼ばれない。
   */
  onLockedAction?(listener: (action: LockedTabAction) => void): void;
  /**
   * 自動引き継ぎをもう一度発火できるようにする（Issue #1580）。ホストは自動引き継ぎを始めた時点で
   * そのタブでは二度と発火させないため、委譲先（`TaskSessionInput.handoffDelegate`）が`true`を
   * 返した後で乗り換えを諦めたときに呼ぶ。
   */
  rearmAutoHandoff?(): void;
  /**
   * 資源の計測（Issue #1629）に使う、このセッションを動かしているプロセス。`shared`は他の
   * セッションと共有しているか（codexのapp-serverは全スレッドで1つ）。まだ起動していない・
   * 終了したなら`undefined`。
   */
  processInfo?(): { pid: number; shared: boolean } | undefined;
  /**
   * 一時停止（Issue #1629）のためにセッションを閉じる。会話は捨てず、`TaskSessionInput.resume`で
   * 開き直せる形で残す。claudeはCLIとその子プロセスを終わらせる（メモリが空く）。codexは
   * app-serverを全スレッドで共有するため、スレッドの購読を外すだけでメモリは空かない
   * （`memoryFreed: false`）。呼んだ後のセッションは`dispose`済みとして扱う。
   */
  releaseForPause?(): Promise<{ memoryFreed: boolean }>;
  /**
   * 引き継ぎで前の世代を止める（Issue #2146）。進行中のターンを中断し、CLIとその子孫の終了を
   * 待つ。タブと会話は残す（表示の問題として分け、プロセスは止める）。`graceMs`の間に終わらず
   * シグナルで止めたら`forced`を`true`で返す。止めるプロセスが無ければ`undefined`。
   * claudeだけが実装する（codexのapp-serverは全スレッドで共有しており、止められない）。
   */
  haltProcess?(options: { graceMs: number }): Promise<{ forced: boolean } | undefined>;
  /** タブを前面に出す。閉じられていれば作り直し、それまでの会話を復元する。 */
  reveal(): void;
  /**
   * タブを背面で用意する。開始時に呼ぶ。`viewColumn`（`vscode.ViewColumn`の値）を渡すとその列へ開く（Issue #1465 分割案8b。
   * ロードマップ実行ではKanbanを左、Orchestratorを右に置く）。既に開いているタブは動かさない。
   */
  open(options: { preserveFocus: boolean; viewColumn?: number }): void;
  dispose(): void;
  /** 会話が閉じられたか（Issue #2622）。 */
  isDisposed?(): boolean;
}
