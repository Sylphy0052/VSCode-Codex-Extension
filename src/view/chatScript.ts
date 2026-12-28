import { CHAT_INPUT_FOCUS_SOURCE } from './chatInputFocusScript';
import type { ProviderId } from '../provider/id';
import { COMPLETION_EVIDENCE_SOURCE } from './completionEvidenceScript';
import { HIGHLIGHT_SOURCE } from './highlight';
import { IMAGE_SELECT_SOURCE } from './imageSelectScript';
import { MARKDOWN_PARSE_SOURCE } from './markdown';
import { SEND_KEY_SOURCE, type SendOnMode } from './sendKey';
import { MERGE_ITEMS_SOURCE } from './stateDelta';

/**
 * レビューボタンの動作。
 *
 * `quickPick`: 対象とdeliveryをQuickPickで選ばせてから `review/start` を呼ぶ（Codexのみ）。
 * ボタンは常に出す（app-serverの標準機能のため一覧を待つ必要が無い）。
 *
 * `command`: コマンド一覧に `commandName` があるときだけボタンを出し、押したら
 * そのままスラッシュコマンドとして発言に送る（Claude Codeのみ）。
 */
export type ReviewButtonConfig = { mode: 'quickPick' } | { mode: 'command'; commandName: string };

/**
 * チャット画面のWebviewで動くスクリプト。
 *
 * テンプレートリテラルの中身なので型検査もlintも効かない。壊れると画面全体が黙って
 * 動かなくなるため、`webviewScript.test.ts` で構文だけは機械的に確かめている。
 * 文字列リテラルに改行を書くときは `\\n` と二重にエスケープすること（`\n` は
 * テンプレートリテラルの時点で実際の改行に展開され、リテラルが分断される）。
 */
export function chatScript(
  agentLabel: string,
  review: ReviewButtonConfig,
  showRewind = false,
  approvalCycle: readonly string[] = [],
  showInputModeHints = false,
  renderMarkdown = true,
  sendOn: SendOnMode = 'ctrlEnter',
  /**
   * 承認レベル（3段階）の表示情報。`approvalLevelMeta()` をJSON化した文字列。
   * webviewのJSは型検査が効かないため、表示名の定義を持ち込まずここへ注入する。
   */
  approvalLevelMetaJson = '{}',
  /** この画面のプロバイダ。レベルの実効値（Codexは2軸、Claudeは1軸）の出し分けに使う。 */
  approvalProvider: ProviderId = 'codex',
  /**
   * 「ここから分岐」ボタンの対象を、発言自身のid（Claude Code画面）にするか
   * （issue #333、design.md §14.61）。falseの既定はCodex画面の従来どおり
   * （対象は直前の発言のturnId）。`chatShared.ts` の `ChatShellOptions.showTurnFork` 参照。
   */
  showTurnFork = false,
  restoreHiddenView = false,
): string {
  return `
  const vscode = acquireVsCodeApi();
  ${CHAT_INPUT_FOCUS_SOURCE}
  const el = (id) => document.getElementById(id);
  const RESTORE_HIDDEN_VIEW = ${restoreHiddenView};
  function saveComposerDraft() {
    vscode.postMessage({ type: 'saveComposerDraft', text: el('input').value });
    renderComposerSend();
  }
  let chatFormDrafts;
  function restoreChatForm(key, card) {
    if (!RESTORE_HIDDEN_VIEW) return;
    // 伏せ字の回答は画面にだけ保持し、下書きとしてホストへ送らない。
    const fields = [...card.querySelectorAll('input:not([type=password]), select, textarea')];
    const values = chatFormDrafts?.[key];
    const isChoice = (field) => field.type === 'radio' || field.type === 'checkbox';
    if (Array.isArray(values)) {
      delete chatFormDrafts[key];
      fields.forEach((field, index) => {
        const value = values[index];
        if (isChoice(field) && typeof value === 'boolean') field.checked = value;
        else if (!isChoice(field) && typeof value === 'string') field.value = value;
      });
    }
    const save = (event) => {
      if (!fields.includes(event.target)) return;
      const values = fields.map((field) => isChoice(field) ? field.checked : field.value);
      vscode.postMessage({ type: 'saveChatForm', key, values });
    };
    card.addEventListener('input', save);
    card.addEventListener('change', save);
  }
  /**
   * webviewのstateを部分更新する。stateはスレッドIDと設定の開閉を相乗りさせているため、
   * setStateで丸ごと置き換えると片方が消える。
   */
  function patchState(patch) {
    const prev = vscode.getState() || {};
    vscode.setState(Object.assign({}, prev, patch));
  }
  /** この会話で自分が送った発言。古い順。入力欄の履歴に使う。 */
  let sentTexts = [];
  /** 入力欄でスラッシュを打ったときに出す候補。 */
  let commands = [];
  let matched = [];
  let activeIndex = 0;
  // 出している候補の種類。'command' はスラッシュコマンド、'file' は @ のファイル参照
  let menuMode = '';
  /** 最後に描いた項目。画像が遅れて届いたときに描き直すため保つ。 */
  let lastItems = undefined;
  /** 待ち行列。入力欄でのEsc（末尾を書き戻す）に使うため保つ。 */
  let queuedMessages = [];
  /**
   * 相談を続けられるセカンドオピニオンの項目id（Issue #929）。
   *
   * 拡張機能側が secondOpinionAdvisor メッセージで知らせる。undefined のときは
   * どの項目にも「追加で相談」「相談を終了」を出さない（相談相手が閉じている）。
   */
  let advisorItemId;
  /**
   * 承認待ちの指示の下書きがあるか（Issue #929）。
   *
   * 下書きの中身は拡張機能側が持つ。ここが持つのは「承認のボタンを出すか」だけで、
   * 送る文をwebviewとの間で往復させない。
   */
  let advisorHasDraft = false;
  /**
   * 相談の材料を最新へ更新できるか（Issue #975）。
   *
   * 更新できるのは、資料に作業ツリーの変更を選んだ相談だけである。それ以外では押しても
   * 断られるだけなので、ボタン自体を出さない。
   */
  let advisorCanUpdateMaterial = false;
  /** 直近の状態でバックグラウンドターミナルが残っているか（枠色の計算に使う）。 */
  let hasBackgroundTerminals = false;
  /**
   * 拡張機能から差し分で届く会話項目を積む先（issue #262）。
   * 全項目を毎回受け取ると、会話が長いほど1回の受信が重くなる。
   */
  let mergedItems = [];
  /** 承認レベルをShift+Tabで回すときの並び（issue #13。制限が強い側から緩い側へ）。 */
  const APPROVAL_CYCLE = ${JSON.stringify(approvalCycle)};
  /** いま効いている承認レベル。循環の起点にする。どのレベルとも一致しなければ空文字。 */
  let currentApproval = '';
  /** 承認が固定の会話か（自動で動かす会話と、そこから開いた会話）。欄とShift+Tabを無効にする（Issue #2797）。 */
  let approvalLocked = false;
  const APPROVAL_LOCKED_TITLE = 'この会話の承認は、起動時の設定で固定されています';
  /**
   * 承認レベル（3段階）の表示名・説明・プロバイダごとの実効値。
   * 定義元は拡張機能側の src/provider/approvalLevel.ts で、ここへは組み立て済みの値が入る。
   */
  const APPROVAL_LEVEL_META = ${approvalLevelMetaJson};
  /** この画面のプロバイダ（レベルの実効値の出し分けに使う）。 */
  const APPROVAL_PROVIDER = ${JSON.stringify(approvalProvider)};
  /**
   * ワークスペースフォルダの絶対パス一覧（issue #291）。差分の見出し行の操作
   * （エディタで開く・差分を開く・戻す）をボタンとして出すかどうかの目安に使う。
   * 権威ある判定はホスト側（handleOpenDiffFile等、chatView.ts）が改めて行うため、
   * ここでの判定はUXのためのヒントに過ぎない
   */
  let workspaceRoots = [];

  const KIND_LABEL = {
    userMessage: 'あなた',
    agentMessage: '${agentLabel}',
    reasoning: '思考',
    commandExecution: 'コマンド',
    fileChange: 'ファイル変更',
    mcpToolCall: 'ツール',
    webSearch: 'Web検索',
    plan: '計画',
    contextCompaction: '会話を圧縮しました',
    // 圧縮の開始（issue #893）。Claude Codeの status: "compacting" から作る。
    // 完了の contextCompaction とは別項目にし、始まったことをその場で見せる
    contextCompactionStarted: '会話を圧縮しています',
    settingsChanged: '設定',
    // CLIが利用者側の行として足した文（Issue #2833）。利用者の発言と見分けられるようにする
    hookFeedback: 'hookの差し戻し',
    peerMessage: '別のセッションからの連絡',
    imageView: '画像',
    imageGeneration: '画像の生成',
    enteredReviewMode: 'レビュー開始',
    exitedReviewMode: 'レビュー終了',
    subAgentActivity: 'サブエージェント',
    collabAgentToolCall: 'サブエージェント操作',
    autoApprovalReview: '自動承認レビュー',
    sideQuestion: '脇道の質問',
    // セカンドオピニオン（Issue #894）。脇道の質問と違い、この会話の内容は渡さずに
    // 独立したセッションへ依頼した結果なので、種類を分けて見分けられるようにする
    secondOpinion: 'セカンドオピニオン',
    // 要約エージェント（issue #1473）。別のAIがターンの終わりに作った要約
    endSummary: '要約エージェント',
    // Claude CodeのReadツール。describeTool（claude/transcript.ts）が作る種類で、
    // Codex側には対応する項目種別が無い
    fileRead: 'ファイル読み取り',
    // Claude CodeのAskUserQuestion（issue #685）。承認カード解決後、会話ログに
    // 質問と回答を1項目として残すための種類
    askUserQuestion: '質問',
    // Skill起動時にCLIが注入するSKILL.md全文（issue #691）。会話には描画しない（HIDDEN_KINDS）が、
    // transcriptMarkdown.tsのKIND_TITLEと語彙を揃えるため残す
    skillContext: 'Skill',
  };

  /** ホスト側から渡されたレビューボタンの動作。 */
  const REVIEW = ${JSON.stringify(review)};

  /**
   * 発言ごとに「ここまで戻す」ボタンを出すか（Claude Code画面のみ）。
   * Codexは会話の途中から分岐する導線（「ここから分岐」）を使う。巻き戻しは実装しない
   * （design.md「Claude Codeの巻き戻し」参照）。
   */
  const SHOW_REWIND = ${JSON.stringify(showRewind)};

  /**
   * 「ここから分岐」ボタンの対象を、発言自身のid（Claude Code画面）にするか
   * （issue #333、design.md §14.61）。turnForkTarget 関数を参照。
   */
  const SHOW_TURN_FORK = ${JSON.stringify(showTurnFork)};

  /**
   * 入力欄の下に !/# 始まりの案内を出すか（Claude Code画面のみ、issue #5/#6、
   * design.md §14.29）。CodexのTUIにこの挙動は無い。
   */
  const SHOW_INPUT_MODE_HINTS = ${JSON.stringify(showInputModeHints)};

  /**
   * 応答本文をMarkdownとして描画するか（設定 agent.chat.renderMarkdown、既定true、issue #290）。
   * falseなら従来どおりtextContentのみで出す。commandExecutionとreasoningは
   * このフラグに関わらず常に生テキストのまま（renderBody参照）。
   */
  const RENDER_MARKDOWN = ${JSON.stringify(renderMarkdown)};

  /**
   * 送信キーの設定（設定 agent.chat.sendOn、既定'ctrlEnter'、issue #288）。
   * 'enter'ならEnterで送信・Shift+Enterで改行、'ctrlEnter'なら従来どおりEnterは改行の
   * まま（Ctrl/Cmd+Enterはどちらのモードでも送信を維持する。decideSendKeyAction参照）。
   */
  const SEND_ON = ${JSON.stringify(sendOn)};

  /** 残りがこの割合を下回ったら警告として見せる。 */
  const LOW_CONTEXT_PERCENT = 20;

  /**
   * 本文を既定で畳んで表示するkind。クリックで開くまで中身を隠す（issue #679）。
   * diff・Web検索結果と同じ<details>/<summary>方式に揃える。
   */
  const FOLD_KINDS = new Set([
    'commandExecution',
    'reasoning',
    'mcpToolCall',
    'subAgentActivity',
    'collabAgentToolCall',
    'autoApprovalReview',
    'fileRead',
  ]);

  /** 会話に描画しない種類（issue #1968）。 */
  const HIDDEN_KINDS = new Set(['skillContext']);

  /** 閉じたコマンド実行カードの見出しに出す、コマンド先頭の文字数。 */
  const COMMAND_PREVIEW_LENGTH = 48;

  /** Web検索結果を畳まずに出す件数（issue #18）。超えた分は開くまで隠す。 */
  const MAX_VISIBLE_SEARCH_RESULTS = 5;

  /** app-serverが返すコマンドの状態。そのまま出すと英語のままになる。 */
  const STATUS_LABEL = {
    inProgress: '実行中',
    running: '実行中',
    completed: '完了',
    failed: '失敗',
    // 利用者が止めたセカンドオピニオン（Issue #940）。失敗とは分ける——止めたのは本人で
    // あって、機能が失敗したわけではない
    cancelled: '停止',
    declined: '拒否',
    // subAgentActivity（issue #34）のkindがそのままstatusへ入る（SubAgentActivityKind）
    started: '開始',
    interacted: '応答',
    interrupted: '中断',
    // Claude Codeのバックグラウンド実行。起動しただけで結果は未確定（issue #1385）
    background: 'バックグラウンド実行中',
    // 承認要求の自動レビュー（GuardianApprovalReviewStatus）
    approved: '承認',
    denied: '拒否',
    timedOut: '時間切れ',
    aborted: '中止',
    // ループのAdvisor（issue #957）の深刻度。secondOpinion の項目として差し込まれるため、
    // ここへ足さないと英語の識別子がそのまま見出しに出る（issue #1009）
    blocker: '重大な指摘',
    concern: '指摘',
    note: '参考',
  };

  /**
   * 状態ごとの見出しの色分け（issue #715）。ツール出力は既定で畳まれているため
   * （issue #679）、開かずに失敗を見つけられるようにする。STATUS_LABEL の真下に置くのは、
   * ラベルを足したときに色の割り当て漏れに気付けるようにするため（対応は
   * webviewScript.test.ts が突き合わせている）。
   *
   * 完了（completed / approved）に色を当てていない。ほとんどの出力は完了で終わるため、
   * 色を付けると画面が一色に埋まり、目立たせたい失敗のほうが埋もれる。
   * interacted は subAgentActivity の種類であって成否ではないので、ここには入れない。
   * note（Advisorの参考）も同じ理由で色を当てない——指摘の無かった周も note で出るため、
   * 色を付けるとAdvisorを呼んだ周がすべて着色され、blocker が埋もれる（issue #1009）。
   */
  const STATUS_CLASS = {
    inProgress: 'status-running',
    running: 'status-running',
    background: 'status-running',
    started: 'status-running',
    failed: 'status-failed',
    declined: 'status-failed',
    denied: 'status-failed',
    interrupted: 'status-failed',
    timedOut: 'status-failed',
    aborted: 'status-failed',
    // Advisorの blocker はループを止めた側の合図なので、失敗と同じ扱いで目に入れる。
    // concern は「続けてよいが見直してほしい」であり、進行中と同じ色に留める（issue #1009）
    blocker: 'status-failed',
    concern: 'status-running',
    // Claude Codeの失敗したツールのうち、終了コードの読めないもの（Issue #2583）
    'エラー': 'status-failed',
  };

  /**
   * 状態から見出しの色のクラスを決める。表に無い「exit N」は終了コードで判定する
   * （Issue #2583）。Codexは成否によらず終了コードがあれば exit N になり、Claude Codeは
   * 失敗したBashだけが exit N になる。状態の値はゴール駆動ループが終了コードの証拠として
   * 読むため変えず、ここで色だけを割り当てる。exit 0 は成功なので色を付けない。
   */
  function statusClassOf(status) {
    if (!status) return undefined;
    const fixed = STATUS_CLASS[status];
    if (fixed) return fixed;
    const exit = /^exit (-?\\d+)$/.exec(status);
    if (exit && Number(exit[1]) !== 0) return 'status-failed';
    return undefined;
  }

  /** 付け外しの対象。どれか1つだけが付く。 */
  const STATUS_CLASS_NAMES = ['status-running', 'status-failed'];

  const CLASS_OF = {
    userMessage: 'user',
    agentMessage: 'agent',
    reasoning: 'reasoning',
    commandExecution: 'tool',
    fileChange: 'tool',
    mcpToolCall: 'tool',
    subAgentActivity: 'tool',
    collabAgentToolCall: 'tool',
    autoApprovalReview: 'tool',
  };

  /**
   * 見出しの先頭に出す種別アイコン（issue #714）。CLASS_OF が返す4種に1つずつ
   * 対応させる。図案は自分の発言＝人、応答＝吹き出し、思考＝電球、ツール＝ターミナル。
   *
   * 入力欄のアイコン（chatShared.ts の COMPOSER_ICONS）は文字列のまま埋め込めるが、
   * ここは webview 側で組み立てるため同じ手が使えない。HTML文字列を流し込む経路を
   * 増やさない方針（エージェントの出力を扱う画面のため）に合わせ、パスだけを持って
   * createElementNS で組む。webviewScript.test.ts はソース文字列に対して検査するため、
   * 禁じられているプロパティ名はコメントにも書けない。
   */
  const KIND_ICON_PATHS = {
    user: [
      'M8 8.2a2.6 2.6 0 1 0 0-5.2 2.6 2.6 0 0 0 0 5.2z',
      'M3.2 13.6c0-2.4 2.2-3.9 4.8-3.9s4.8 1.5 4.8 3.9',
    ],
    agent: ['M4 3.5h8a1.5 1.5 0 0 1 1.5 1.5v4.5a1.5 1.5 0 0 1-1.5 1.5H7.5l-3 2.4V11H4a1.5 1.5 0 0 1-1.5-1.5V5A1.5 1.5 0 0 1 4 3.5z'],
    reasoning: ['M8 2.2a3.6 3.6 0 0 0-2.1 6.5v1.6h4.2V8.7A3.6 3.6 0 0 0 8 2.2z', 'M6.6 12.2h2.8', 'M7.1 13.8h1.8'],
    tool: ['M3.5 3h9a1.5 1.5 0 0 1 1.5 1.5v7a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 10.5v-7A1.5 1.5 0 0 1 3.5 3z', 'M4.8 6.4 6.6 8l-1.8 1.6', 'M8.4 9.8h2.8'],
  };

  const SVG_NS = 'http://www.w3.org/2000/svg';

  /** 種別アイコンを作る。対応する図案が無ければ何も出さない（undefined を返す）。 */
  function createKindIcon(kindClass) {
    const paths = KIND_ICON_PATHS[kindClass];
    if (!paths) return undefined;
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('width', '13');
    svg.setAttribute('height', '13');
    // 見出しの文言が種別を表しているので、読み上げからは外す
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    svg.setAttribute('fill', 'none');
    // 色は見出しの色をそのまま継ぐ。状態の色分け（issue #715）にも自動で追随する
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.3');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    for (const d of paths) {
      const path = document.createElementNS(SVG_NS, 'path');
      path.setAttribute('d', d);
      svg.appendChild(path);
    }
    return svg;
  }

  // 全体を作り直すと選択中のテキストが消えてコピーできないため、要素を使い回す
  const nodes = new Map();
  const repeatedAnswers = new Map();

  // 承認カードは毎回作り直す設計（下のrequestId→要素の対応）だが、AskUserQuestionだけは
  // 選択中のradio/checkboxの状態を持つため、他のツールの再描画（stateが変わるたびに
  // 呼ばれる）に巻き込まれて選択が消えないよう要素を使い回す（issue #685）
  const askUserQuestionNodes = new Map();

  function createNode(item) {
    const wrap = document.createElement('div');
    const kindClass = CLASS_OF[item.kind] || '';
    wrap.className = 'item ' + kindClass;
    if (RESTORE_HIDDEN_VIEW) wrap.dataset.chatItemId = item.id;

    const head = document.createElement('div');
    head.className = 'head';
    // 種別のアイコン（issue #714）。文字を読まなくても誰の発言かが分かるようにする
    const icon = createKindIcon(kindClass);
    if (icon) {
      const iconWrap = document.createElement('span');
      iconWrap.className = 'head-icon';
      iconWrap.appendChild(icon);
      head.appendChild(iconWrap);
    }
    const label = document.createElement('span');
    label.className = 'head-label';
    head.appendChild(label);

    const actions = document.createElement('span');
    actions.className = 'actions';

    const copy = document.createElement('button');
    copy.className = 'secondary';
    copy.textContent = 'コピー';
    copy.hidden = true;
    copy.addEventListener('click', () => {
      // 畳んでいても全文をコピーする（見えている末尾だけにしない）
      const text = node.fullText || '';
      navigator.clipboard.writeText(text).then(
        () => {
          copy.textContent = 'コピーしました';
          setTimeout(() => (copy.textContent = 'コピー'), 1200);
        },
        () => (copy.textContent = 'コピーできません'),
      );
    });
    actions.appendChild(copy);

    // 退避したツール出力の全文を開く（issue #1325）。総量の上限を超えた古い出力は
    // ディスクへ移してあり、この画面が持っているのは末尾のプレビューだけ。全文は
    // webviewへ送り返さず、ホスト側が新しいエディタタブへ出す
    const openOutput = document.createElement('button');
    openOutput.className = 'secondary';
    openOutput.textContent = '全文を開く';
    openOutput.hidden = true;
    openOutput.addEventListener('click', () => {
      if (!node.outputTarget) return;
      vscode.postMessage({ type: 'openItemOutput', itemId: node.outputTarget });
    });
    actions.appendChild(openOutput);

    // 送った指示を書き直して送り直す（issue #1073）。押すと本文の表示がその場で入力欄に
    // 変わる。入力欄（画面下の #input）へ移さないのは、どの指示を直しているのかを
    // 見失わないため。送るまでは会話・ファイル・タブのいずれも変えない
    const edit = document.createElement('button');
    edit.className = 'secondary';
    edit.textContent = '修正';
    edit.hidden = true;
    edit.addEventListener('click', () => startEdit(node));
    actions.appendChild(edit);

    const fork = document.createElement('button');
    fork.className = 'secondary';
    fork.textContent = 'ここから分岐';
    fork.hidden = true;
    fork.addEventListener('click', () => {
      if (!node.forkTarget) return;
      fork.disabled = true;
      vscode.postMessage({ type: 'fork', turnId: node.forkTarget });
    });
    actions.appendChild(fork);

    // ファイルだけを戻す（Claude Code画面のみ）。会話には触れない。確認は拡張機能側の
    // モーダルダイアログが持つため、ここでは要求を送るだけ
    const rewind = document.createElement('button');
    rewind.className = 'secondary';
    rewind.textContent = 'ここまで戻す';
    rewind.hidden = true;
    rewind.addEventListener('click', () => {
      if (!node.rewindTarget) return;
      vscode.postMessage({ type: 'rewind', messageId: node.rewindTarget });
    });
    actions.appendChild(rewind);

    // 実行中のセカンドオピニオンを止める（Issue #940）。既定ではタブが開かないため、
    // 会話のこの項目が唯一の掛かりどころになる。押した後は無効にする——停止は1回で足り、
    // 押し直しても同じ要求が増えるだけ。表示の更新は拡張機能側が行う
    const stop = document.createElement('button');
    stop.className = 'secondary';
    stop.textContent = '停止';
    stop.hidden = true;
    stop.addEventListener('click', () => {
      if (!node.stopTarget) return;
      node.stopRequested = true;
      stop.disabled = true;
      vscode.postMessage({ type: 'secondOpinionStop', itemId: node.stopTarget });
    });
    actions.appendChild(stop);

    // 相談を続ける（Issue #929）。押すと拡張機能側が質問の入力欄を出す。ここは
    // 要求を送るだけで、作業中のAIへは何も届かない
    const consult = document.createElement('button');
    consult.className = 'secondary';
    consult.textContent = '追加で相談';
    consult.hidden = true;
    consult.addEventListener('click', () => {
      vscode.postMessage({ type: 'secondOpinionContinue' });
    });
    actions.appendChild(consult);

    // Advisorの見る材料を、いまの作業ツリーの状態へ更新する（Issue #975）。押したときだけ
    // 更新する。自動で入れ替えると、利用者の知らないうちにAdvisorの前提が変わる
    const updateMaterial = document.createElement('button');
    updateMaterial.className = 'secondary';
    updateMaterial.textContent = '材料を最新にする';
    updateMaterial.hidden = true;
    updateMaterial.addEventListener('click', () => {
      vscode.postMessage({ type: 'secondOpinionUpdateMaterial' });
    });
    actions.appendChild(updateMaterial);

    // 相談の結論をメインAIへの指示の下書きにする（Issue #929）。作るだけで送信はしない。
    // 送るかどうかは下書きを読んだ後に別の操作で決める
    const draft = document.createElement('button');
    draft.className = 'secondary';
    draft.textContent = 'メインAIへの指示を作る';
    draft.hidden = true;
    draft.addEventListener('click', () => {
      vscode.postMessage({ type: 'secondOpinionDraft' });
    });
    actions.appendChild(draft);

    // 下書きを読んで承認し、作業中のAIへ送る（Issue #929）。押しても即座には送らず、
    // 拡張機能側が全文をエディタで開き、そこでの確認を経てから送る
    const approve = document.createElement('button');
    approve.className = 'secondary';
    approve.textContent = '指示を確認して送る';
    approve.hidden = true;
    approve.addEventListener('click', () => {
      vscode.postMessage({ type: 'secondOpinionApprove' });
    });
    actions.appendChild(approve);

    // 相談相手のセッションを閉じる（Issue #929）。閉じた後は拡張機能側が
    // secondOpinionAdvisor で undefined を送り返し、この2つのボタンが消える
    const endConsult = document.createElement('button');
    endConsult.className = 'secondary';
    endConsult.textContent = '相談を終了';
    endConsult.hidden = true;
    endConsult.addEventListener('click', () => {
      endConsult.disabled = true;
      vscode.postMessage({ type: 'secondOpinionEnd' });
    });
    actions.appendChild(endConsult);

    head.appendChild(actions);
    wrap.appendChild(head);

    // ツール出力系は既定で閉じ、クリックで開くまで中身を隠す（issue #679）。
    // diff・Web検索結果と同じ<details>/<summary>方式。それ以外は従来どおり単一div
    const foldBody = FOLD_KINDS.has(item.kind);
    let body, bodyContent, bodySummary;
    if (foldBody) {
      body = document.createElement('details');
      body.className = 'body-fold';
      bodySummary = document.createElement('summary');
      body.appendChild(bodySummary);
      bodyContent = document.createElement('pre');
      bodyContent.className = 'body-content';
      body.appendChild(bodyContent);
    } else {
      body = document.createElement('div');
      body.className = 'body';
      bodyContent = body;
    }
    wrap.appendChild(body);

    // 応答の「推奨: model=... / effort=...」行から出す切り替えボタン（Issue #2056）。
    // 押したときだけ拡張機能側へ要求を送る。応答が出ただけでは何も変えない
    const recommend = document.createElement('div');
    recommend.className = 'recommend';
    recommend.hidden = true;
    const recommendButton = document.createElement('button');
    recommendButton.className = 'secondary';
    recommendButton.addEventListener('click', () => {
      if (!node.recommendTarget) return;
      recommendButton.disabled = true;
      const label = recommendButton.textContent;
      vscode.postMessage({ type: 'applyProfileRecommendation', itemId: node.recommendTarget });
      recommendButton.textContent = '切り替えを依頼しました';
      // 応答の途中で断られた場合に押し直せるよう、少し後に戻す（切り替えは何度送っても同じ結果）
      setTimeout(() => {
        recommendButton.disabled = false;
        recommendButton.textContent = label;
      }, 3000);
    });
    recommend.appendChild(recommendButton);
    wrap.appendChild(recommend);

    // 指示の書き直し（issue #1073）。本文と同じ場所に出し、編集中は本文を隠す。
    // userMessage以外では常に隠れたまま
    const editBox = document.createElement('div');
    editBox.className = 'edit-box';
    editBox.hidden = true;
    const editInput = document.createElement('textarea');
    editInput.className = 'edit-input';
    editInput.addEventListener('input', () => growEditInput(editInput));
    editInput.addEventListener('keydown', (e) => {
      // Escで取り消す。会話全体のEsc（中断）へは渡さない
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        endEdit(node);
        return;
      }
      if (e.key !== 'Enter') return;
      // 送信キーは入力欄と同じ設定に従う（issue #288）。変換確定のEnterでは送らない
      const action = decideSendKeyAction(
        {
          key: e.key,
          ctrlKey: e.ctrlKey,
          metaKey: e.metaKey,
          shiftKey: e.shiftKey,
          isComposing: e.isComposing === true,
        },
        SEND_ON,
      );
      if (action === 'send') {
        e.preventDefault();
        e.stopPropagation();
        submitEdit(node);
      }
    });
    editBox.appendChild(editInput);
    const editRestore = document.createElement('input');
    editRestore.type = 'checkbox';
    const editRestoreLabel = document.createElement('label');
    editRestoreLabel.appendChild(editRestore);
    editRestoreLabel.appendChild(document.createTextNode('ファイルも戻す'));
    editBox.appendChild(editRestoreLabel);
    const editActions = document.createElement('div');
    editActions.className = 'edit-actions';
    const editCancel = document.createElement('button');
    editCancel.className = 'secondary';
    editCancel.textContent = 'キャンセルする';
    editCancel.addEventListener('click', () => endEdit(node));
    editActions.appendChild(editCancel);
    const editSend = document.createElement('button');
    editSend.textContent = '送信する';
    editSend.addEventListener('click', () => submitEdit(node));
    editActions.appendChild(editSend);
    editBox.appendChild(editActions);
    wrap.appendChild(editBox);

    // Web検索の結果（issue #18）。URLとタイトルの一覧を出す。webSearch以外では常に空
    const searchResults = document.createElement('div');
    searchResults.className = 'search-results';
    searchResults.hidden = true;
    wrap.appendChild(searchResults);

    const images = document.createElement('div');
    images.className = 'images';
    images.hidden = true;
    wrap.appendChild(images);

    const diffs = document.createElement('div');
    diffs.className = 'diffs';
    diffs.hidden = true;
    wrap.appendChild(diffs);

    // ask-chatgptの質問ファイルを作ったときだけ出す、ChatGPTで議論するボタン（Issue #2057）
    const askBox = document.createElement('div');
    askBox.className = 'ask-chatgpt';
    askBox.hidden = true;
    wrap.appendChild(askBox);

    const node = {
      wrap,
      label,
      body,
      bodyContent,
      bodySummary,
      foldBody,
      searchResults,
      searchResultsKey: '',
      images,
      imageKey: '',
      diffs,
      diffKey: '',
      askBox,
      askKey: '',
      copy,
      openOutput,
      // 退避したツール出力を開く対象（issue #1325）。退避していない項目では undefined
      outputTarget: undefined,
      edit,
      editBox,
      editInput,
      editSend,
      editRestore,
      // 書き直したあとの送り先（issue #1073）。forkTargetと同じ値を使う。
      // Codex画面で最初の発言だけは手前のターンが無いため undefined のままになり、
      // その場合は分岐ではなく新しい会話として送り直す（editFromStart）
      editTarget: undefined,
      editFromStart: false,
      editing: false,
      recommend,
      recommendButton,
      recommendTarget: undefined,
      recommendKey: '',
      fork,
      forkTarget: undefined,
      rewind,
      rewindTarget: undefined,
      stop,
      stopTarget: undefined,
      stopRequested: false,
      consult,
      updateMaterial,
      draft,
      approve,
      endConsult,
      fullText: '',
      lastItem: undefined,
      // Markdown描画のキャッシュ（issue #290）。'text' はtextContentのみ、
      // 'markdown' はrenderMarkdownIntoで組み立てたDOM。どちらも直前と同じキーなら
      // 作り直さない（選択中のテキストが消える事故を防ぐ、他のキャッシュと同じ考え方）
      bodyMode: 'text',
      bodyKey: undefined,
    };
    return node;
  }

  /**
   * Markdownのパース（issue #290）。実装は markdown.ts に置き、ここへ差し込む
   * （両側へ書くと片方だけ直したときに黙ってずれる。stateDelta.ts の
   * MERGE_ITEMS_SOURCE と同じ流儀）。ここでは parseMarkdown(text) だけを使う。
   */
  ${MARKDOWN_PARSE_SOURCE}

  /*
   * コードブロックの構文強調（issue #717）。実装は highlight.ts に置き、ここへ差し込む。
   * ここでは highlightCode(lang, code) だけを使う。
   */
  ${HIGHLIGHT_SOURCE}

  /* 添付画像の範囲の選択（Issue #2341）。実装は imageSelectScript.ts に置き、ここへ差し込む。 */
  ${IMAGE_SELECT_SOURCE}

  /**
   * インライントークン列をDOMへ差し込む。HTML文字列を組み立ててDOMへ流し込むAPIは
   * 使わない。すべて createElement / createTextNode で作り、エージェントの出力が
   * HTMLとして評価されることはない（issue #290の受入基準）。
   */
  function appendInline(parent, tokens) {
    for (const token of tokens) {
      if (token.type === 'text') {
        parent.appendChild(document.createTextNode(token.value));
        continue;
      }
      if (token.type === 'bold') {
        const strong = document.createElement('strong');
        strong.textContent = token.value;
        parent.appendChild(strong);
        continue;
      }
      if (token.type === 'italic') {
        const em = document.createElement('em');
        em.textContent = token.value;
        parent.appendChild(em);
        continue;
      }
      if (token.type === 'code') {
        const code = document.createElement('code');
        code.textContent = token.value;
        parent.appendChild(code);
        continue;
      }
      if (token.type === 'strike') {
        const s = document.createElement('s');
        s.textContent = token.value;
        parent.appendChild(s);
        continue;
      }
      if (token.type === 'link') {
        const a = document.createElement('a');
        a.href = '#';
        a.textContent = token.value;
        a.title = token.url + ' （Ctrl/Cmd+クリックで開く。ローカルHTMLのソースはAlt+クリック）';
        // リンクの種類と開き先はホスト側で判定する。通常クリックは本文選択に使う。
        a.addEventListener('click', (e) => {
          e.preventDefault();
          if (!e.altKey && !e.ctrlKey && !e.metaKey) return;
          vscode.postMessage({ type: 'openUrl', url: token.url, openAsSource: e.altKey });
        });
        parent.appendChild(a);
      }
    }
  }

  /**
   * 表のセル配置（align）をクラス名へ変換する。undefinedは既定（左寄せ）のまま
   * クラスを付けない。
   */
  function alignClass(align) {
    if (align === 'center') return 'md-align-center';
    if (align === 'right') return 'md-align-right';
    if (align === 'left') return 'md-align-left';
    return '';
  }

  /** 表1つ。列が多いと横に伸びるため、ラップ要素をoverflow-xさせる（chatStyles.ts側）。 */
  function createTable(token) {
    const wrap = document.createElement('div');
    wrap.className = 'md-table-wrap';
    const table = document.createElement('table');
    table.className = 'md-table';

    const thead = document.createElement('thead');
    const headRow = document.createElement('tr');
    token.header.forEach((cellTokens, idx) => {
      const th = document.createElement('th');
      const cls = alignClass(token.align[idx]);
      if (cls) th.className = cls;
      appendInline(th, cellTokens);
      headRow.appendChild(th);
    });
    thead.appendChild(headRow);
    table.appendChild(thead);

    const tbody = document.createElement('tbody');
    token.rows.forEach((row) => {
      const tr = document.createElement('tr');
      row.forEach((cellTokens, idx) => {
        const td = document.createElement('td');
        const cls = alignClass(token.align[idx]);
        if (cls) td.className = cls;
        appendInline(td, cellTokens);
        tr.appendChild(td);
      });
      tbody.appendChild(tr);
    });
    table.appendChild(tbody);

    wrap.appendChild(table);
    return wrap;
  }

  /** 引用1つ。複数行は段落と同じくbrで改行を保つ。 */
  function createQuote(token) {
    const bq = document.createElement('blockquote');
    bq.className = 'md-quote';
    token.lines.forEach((lineTokens, index) => {
      if (index > 0) bq.appendChild(document.createElement('br'));
      appendInline(bq, lineTokens);
    });
    return bq;
  }

  /**
   * 箇条書き1つ。itemのdepthに沿って親liの中へul/olを入れ子にする。
   * parseMarkdown側でdepthは1段ずつしか増えない前提（親のdepth+1を超えない）ため、
   * 深さが増える側は常に直前のitemの下へ潜ればよい。減る側は該当階層まで戻す。
   */
  function createList(token) {
    const tag = token.ordered ? 'ol' : 'ul';
    const root = document.createElement(tag);
    const stack = [{ depth: 0, list: root }];

    for (const item of token.items) {
      while (stack.length > 1 && stack[stack.length - 1].depth > item.depth) {
        stack.pop();
      }
      let top = stack[stack.length - 1];
      if (item.depth > top.depth) {
        const parentLi = top.list.lastElementChild || document.createElement('li');
        if (!parentLi.parentNode) top.list.appendChild(parentLi);
        const nested = document.createElement(tag);
        parentLi.appendChild(nested);
        top = { depth: item.depth, list: nested };
        stack.push(top);
      }

      const li = document.createElement('li');
      if (item.checked !== undefined) {
        li.className = 'md-task-item';
        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.checked = item.checked;
        checkbox.disabled = true;
        li.appendChild(checkbox);
      }
      appendInline(li, item.inline);
      top.list.appendChild(li);
    }
    return root;
  }

  /** コードブロック1つ。コピー・エディタへ挿入・新規ファイルで開くの3操作を付ける。 */
  function createCodeBlock(token) {
    const wrap = document.createElement('div');
    wrap.className = 'md-code';

    const head = document.createElement('div');
    head.className = 'md-code-head';
    const lang = document.createElement('span');
    lang.className = 'md-code-lang';
    lang.textContent = token.lang || 'text';
    head.appendChild(lang);

    const actions = document.createElement('span');
    actions.className = 'md-code-actions';

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'secondary';
    copyBtn.textContent = 'コピー';
    copyBtn.addEventListener('click', () => {
      navigator.clipboard.writeText(token.code).then(
        () => {
          copyBtn.textContent = 'コピーしました';
          setTimeout(() => (copyBtn.textContent = 'コピー'), 1200);
        },
        () => (copyBtn.textContent = 'コピーできません'),
      );
    });
    actions.appendChild(copyBtn);

    // どちらもWebviewからは実行できない操作。ホスト側（chatView.ts / claudeChatView.ts の
    // handleMessage）へ要求を送るだけにする（openUrl・requestImageと同じ往復の形）
    const insertBtn = document.createElement('button');
    insertBtn.type = 'button';
    insertBtn.className = 'secondary';
    insertBtn.textContent = 'エディタへ挿入';
    insertBtn.addEventListener('click', () => {
      vscode.postMessage({ type: 'insertCode', code: token.code, lang: token.lang });
    });
    actions.appendChild(insertBtn);

    const openBtn = document.createElement('button');
    openBtn.type = 'button';
    openBtn.className = 'secondary';
    openBtn.textContent = '新規ファイルで開く';
    openBtn.addEventListener('click', () => {
      vscode.postMessage({ type: 'openCodeFile', code: token.code, lang: token.lang });
    });
    actions.appendChild(openBtn);

    head.appendChild(actions);
    wrap.appendChild(head);

    const pre = document.createElement('pre');
    const code = document.createElement('code');
    /*
     * 構文強調（issue #717）。着色は表示だけに効かせる。コピー・エディタへ挿入・
     * 新規ファイルで開くはいずれも上で token.code をそのまま渡しており、着色の影響を
     * 受けない。断片の value をつなぐと元のコードに戻るので、textContent を辿っても
     * 同じ文字列が得られる。
     */
    const pieces = highlightCode(token.lang, token.code);
    for (const piece of pieces) {
      if (piece.type === 'plain') {
        code.appendChild(document.createTextNode(piece.value));
        continue;
      }
      const span = document.createElement('span');
      span.className = 'tok-' + piece.type;
      span.textContent = piece.value;
      code.appendChild(span);
    }
    pre.appendChild(code);
    wrap.appendChild(pre);
    return wrap;
  }

  /**
   * 本文コンテナへMarkdownを組み立てて差し込む。呼ぶたびに中身を作り直す
   * （renderBody側でテキストが変わったときだけ呼ぶよう間引いている）。
   */
  function renderMarkdownInto(container, text) {
    container.replaceChildren();
    const tokens = parseMarkdown(text);
    for (const token of tokens) {
      if (token.type === 'heading') {
        const level = Math.min(6, Math.max(1, token.level));
        const heading = document.createElement('h' + level);
        appendInline(heading, token.inline);
        container.appendChild(heading);
        continue;
      }
      if (token.type === 'paragraph') {
        const p = document.createElement('p');
        token.lines.forEach((lineTokens, index) => {
          if (index > 0) p.appendChild(document.createElement('br'));
          appendInline(p, lineTokens);
        });
        container.appendChild(p);
        continue;
      }
      if (token.type === 'list') {
        container.appendChild(createList(token));
        continue;
      }
      if (token.type === 'table') {
        container.appendChild(createTable(token));
        continue;
      }
      if (token.type === 'quote') {
        container.appendChild(createQuote(token));
        continue;
      }
      if (token.type === 'hr') {
        container.appendChild(document.createElement('hr'));
        continue;
      }
      if (token.type === 'codeblock') {
        container.appendChild(createCodeBlock(token));
      }
    }
  }

  /**
   * 本文を描く。
   *
   * ツール出力系（FOLD_KINDS）はdiff・Web検索結果と同じ<details>/<summary>で既定折りたたみ
   * にする（issue #679）。summary文言だけを見せ、開くまで全文は隠す。
   *
   * 思考（reasoning）はsummary文言の作り方だけ他と違う。Codexは要約(text)と全文
   * (reasoningFull)が別に届くことがあり、その場合は要約をsummary文言として常に見せ、
   * 開けば全文に切り替わる（コマンド出力のような行数カウントではなく丸ごと入れ替える）。
   * 全文が無い・要約と同じときは、他のツール出力と同じ行数ベースのsummary文言に落ちる
   * （Claude Codeの思考は要約を持たずここに該当する。issue #19）。
   */
  function renderBody(node, item) {
    if (!item) return;
    node.lastItem = item;
    const text = item.text || '';
    const full = item.kind === 'reasoning' ? item.reasoningFull || '' : '';
    const hasSummaryAndFull = full !== '' && text !== '' && full !== text;
    let primary = hasSummaryAndFull ? full : text !== '' ? text : full;
    // 閉じた見出しでは先頭だけを見せるため、開いたときは実行コマンドも全文を確認できる
    // ように出力の先頭へ含める。Codex/Claude CodeともcommandExecutionを使う。
    if (item.kind === 'commandExecution' && item.detail) {
      primary =
        'コマンド: ' +
        item.detail +
        (primary ? String.fromCharCode(10, 10) + '出力:' + String.fromCharCode(10) + primary : '');
    }
    node.fullText = primary;

    if (node.foldBody) {
      let summaryLabel;
      if (hasSummaryAndFull) {
        summaryLabel = text;
      } else {
        const lineCount = primary.split('\\n').length;
        summaryLabel = lineCount > 1 ? '出力を表示（' + lineCount + '行）' : '出力を表示';
      }
      const key = summaryLabel + '\\n' + primary;
      if (node.bodyKey !== key) {
        node.bodyKey = key;
        if (node.bodySummary.textContent !== summaryLabel) node.bodySummary.textContent = summaryLabel;
        node.bodyContent.textContent = primary;
      }
      // 通常分岐と揃える。userMessage は今のところ折りたたみ対象にならないが、
      // 対象が広がっても書き直し中の入力欄と本文が二重に出ないようにする（issue #1073）
      node.body.hidden = primary === '' || node.editing;
      node.copy.hidden = primary === '' || node.editing;
      return;
    }

    // Markdownとして解釈するのは通常の発言・応答（userMessage/agentMessage）と
    // 脇道の質問（sideQuestion、issue #334。質問と応答を1本文にまとめており、応答部分は
    // 普通の発言と同じ体裁で見せたい）。それ以外は従来どおり生テキストのまま（issue #290）
    const useMarkdown =
      RENDER_MARKDOWN &&
      (item.kind === 'userMessage' ||
        item.kind === 'agentMessage' ||
        item.kind === 'sideQuestion' ||
        item.kind === 'secondOpinion' ||
        item.kind === 'endSummary');
    const bodyMode = useMarkdown ? 'markdown' : 'text';
    if (node.bodyMode !== bodyMode || node.bodyKey !== primary) {
      node.bodyMode = bodyMode;
      node.bodyKey = primary;
      // 生テキストのときは本文が '.body' 自身に載る。行長の上限をどちらへ掛けるかが
      // 変わるため、CSSから見分けられるようにしておく（issue #713、chatStyles.ts参照）
      node.body.classList.toggle('plain', !useMarkdown);
      if (useMarkdown) {
        renderMarkdownInto(node.body, primary);
      } else {
        node.body.replaceChildren();
        node.body.textContent = primary;
      }
    }
    // 書き直し中は本文の代わりに入力欄を出している（issue #1073）。状態の更新が届いても
    // 本文を出し直さない（編集中の内容の上に元の本文が重なって見えるのを防ぐ）
    node.body.hidden = primary === '' || node.editing;
    node.copy.hidden = primary === '' || node.editing;
  }

  /**
   * パスで届いた画像の中身。ホスト側が読んで返したデータURLを覚える。
   *
   * Webviewから直接ファイルを読むことはできない（CSPは img-src data: のみ）。
   * 値は 'data:...' か、読めなかった理由の文字列。
   */
  const imageData = new Map();
  /** 要求済みのパス。同じ画像を何度も頼まない。 */
  const imageAsked = new Set();

  function requestImage(path) {
    if (imageAsked.has(path)) return;
    imageAsked.add(path);
    vscode.postMessage({ type: 'requestImage', path });
  }

  /** 画像1枚。クリックで原寸表示へ切り替える。 */
  function createImage(image) {
    const wrap = document.createElement('div');
    wrap.className = 'image';

    const src = image.dataUrl || (image.path ? imageData.get(image.path) : undefined);
    if (src && src.slice(0, 5) === 'data:') {
      const img = document.createElement('img');
      img.src = src;
      img.alt = image.alt || '';
      img.title = image.alt || '';
      img.addEventListener('click', () => wrap.classList.toggle('zoom'));
      wrap.appendChild(img);
      return wrap;
    }

    // まだ読めていない・読めなかった。黙って空白を残さず理由を出す
    const note = document.createElement('div');
    note.className = 'image-note';
    if (image.path) {
      requestImage(image.path);
      note.textContent = src ? src + ': ' + image.path : '読み込み中… ' + image.path;
    } else {
      note.textContent = image.alt || '画像を表示できません';
    }
    wrap.appendChild(note);
    return wrap;
  }

  function renderImages(container, images) {
    container.replaceChildren();
    for (const image of images) container.appendChild(createImage(image));
    container.hidden = images.length === 0;
  }

  /**
   * Web検索結果1件（issue #18）。URLは全部見せ、自動では開かない。
   * クリックしたら拡張機能側へ要求を送り、host側でvscode.env.openExternalを使って開く
   * （Webviewから直接は開けないため）。押す＝行き先を見た上での明示の意思表示なので、
   * ここでの追加確認はしない（design.mdの問い合わせカードのurlモードと同じ考え方）。
   */
  function createSearchResult(result) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'search-result';

    const title = document.createElement('span');
    title.className = 'search-result-title';
    title.textContent = result.title;
    button.appendChild(title);

    const url = document.createElement('span');
    url.className = 'search-result-url';
    url.textContent = result.url;
    button.appendChild(url);

    button.addEventListener('click', () => {
      vscode.postMessage({ type: 'openUrl', url: result.url });
    });
    return button;
  }

  /** 件数が多いときは折りたたむ。開いた状態は要素と一緒に保つ（issue #17/#19と同じやり方）。 */
  function renderSearchResults(container, results) {
    container.replaceChildren();
    if (results.length === 0) {
      container.hidden = true;
      return;
    }
    container.hidden = false;

    if (results.length <= MAX_VISIBLE_SEARCH_RESULTS) {
      for (const result of results) container.appendChild(createSearchResult(result));
      return;
    }

    const details = document.createElement('details');
    details.className = 'search-results-fold';
    const summary = document.createElement('summary');
    summary.textContent = 'Web検索結果（' + results.length + '件）';
    details.appendChild(summary);
    for (const result of results) details.appendChild(createSearchResult(result));
    container.appendChild(details);
  }

  /** パス文字列が..セグメントを含むか。含めばどう解決してもワークスペース外扱いにする。 */
  function containsParentSegment(p) {
    return p.split(/[\\\\/]/).some((seg) => seg === '..');
  }

  /**
   * パスがワークスペース内へ解決できそうかの簡易判定（issue #291）。
   *
   * 文字列だけで判定するUX用のヒント。相対パスはホスト側でワークスペースルートへ
   * 結合されるためここでは通すが、..を含む場合と、ワークスペース外を指す絶対パスは
   * ここで弾く。権威ある判定・シンボリックリンクの確認はホスト側
   * （resolveDiffFileForAction、chatView.ts）が行う
   */
  function withinWorkspace(p) {
    if (!p || containsParentSegment(p)) return false;
    if (workspaceRoots.length === 0) return false;
    const isAbsolute = /^([a-zA-Z]:[\\\\/]|[\\\\/])/.test(p);
    if (!isAbsolute) return true;
    return workspaceRoots.some((root) => {
      const norm = root.replace(/[\\\\/]+$/, '');
      return p === norm || p.indexOf(norm + '/') === 0 || p.indexOf(norm + '\\\\') === 0;
    });
  }

  /**
   * 作業フォルダ直下のdocs/chatgpt/ask-<slug>.mdか（Issue #2057）。ボタンを出すかの
   * 簡易判定で、パスの確認・本文の読み込み・字数の判定はホスト側が行う。
   */
  function isAskQuestionPath(p) {
    if (!p || containsParentSegment(p)) return false;
    const pattern = /^docs[/]chatgpt[/]ask-[A-Za-z0-9][A-Za-z0-9-]*\\.md$/;
    return workspaceRoots.some((root) => {
      const norm = root.replace(/[\\/]+$/, '');
      return p.indexOf(norm + '/') === 0 && pattern.test(p.slice(norm.length + 1));
    });
  }

  /** 質問ファイルをWriteで作った項目の下に、議論を始めるボタンを出す。押すまで送らない。 */
  function renderAskChatGptButton(node, item) {
    const created = item.kind === 'fileChange'
      ? (item.diffs || []).find((d) => d.kind === 'add' && isAskQuestionPath(d.path))
      : undefined;
    const key = created ? item.id : '';
    if (node.askKey === key) return;
    node.askKey = key;
    node.askBox.replaceChildren();
    node.askBox.hidden = !created;
    if (!created) return;
    const button = document.createElement('button');
    button.className = 'secondary';
    button.type = 'button';
    button.textContent = 'この質問をChatGPTで議論する';
    button.title = '質問ファイルの本文を議題にします。会話URLと送信上限を確認するまで送信しません';
    button.addEventListener('click', () =>
      vscode.postMessage({ type: 'askChatGptDiscuss', itemId: item.id }),
    );
    node.askBox.appendChild(button);
  }

  /**
   * 差分の見出し行に足す操作ボタン（issue #291）。「エディタで開く」「差分を開く」
   * 「この変更を戻す」を、種類とパスから出し分ける。実際の復元可否（ハンクの解析等）は
   * ここでは見ない（Webview側は文字列のパース器を持たないため）。ホスト側が
   * planDiffActions（src/util/diffRestore.ts）で改めて判定し、出せない操作は
   * 理由を添えて断る
   */
  function buildDiffActions(diff, itemId, index) {
    const targetPath = diff.movePath || diff.path;
    if (!withinWorkspace(targetPath)) return null;

    const offerOpenEditor = diff.kind !== 'delete';
    const offerOpenDiff = diff.kind === 'add' || diff.kind === 'delete' || diff.kind === 'update';
    // 新規作成と確認できていない追加（Claude CodeのWrite由来、issue #1176）は
    // 戻すと削除になる。上書きだった場合に既存ファイルを消すため出さない
    const unverifiedAdd = diff.kind === 'add' && diff.createUnverified === true;
    const offerRevert = offerOpenDiff && !diff.movePath && !unverifiedAdd;
    if (!offerOpenEditor && !offerOpenDiff && !offerRevert) return null;

    const wrap = document.createElement('span');
    wrap.className = 'diff-actions';

    function addButton(label, messageType) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'secondary';
      button.textContent = label;
      button.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        vscode.postMessage({ type: messageType, itemId: itemId, diffIndex: index });
      });
      wrap.appendChild(button);
    }

    if (offerOpenEditor) addButton('エディタで開く', 'openDiffFile');
    if (offerOpenDiff) addButton('差分を開く', 'openDiffEditor');
    if (offerRevert) addButton('この変更を戻す', 'revertDiff');

    return wrap;
  }

  /**
   * 1ファイル分の差分。既定は畳んでおき、開いた状態は要素を使い回して保つ。
   *
   * interactiveが真のときだけ操作ボタンを出す（issue #291）。承認カードのプレビュー
   * （renderApproval）は、まだ適用されていない変更の見込みを見せているだけで、
   * 開く・戻すが指す実体が無いため操作を出さない
   */
  function createDiff(diff, itemId, index, interactive) {
    const details = document.createElement('details');
    details.className = 'diff';

    const summary = document.createElement('summary');
    const kindLabel = { add: '追加', delete: '削除', update: '変更' }[diff.kind] || diff.kind;
    const label = document.createElement('span');
    label.className = 'diff-label';
    const displayPath = abbreviateDiffPath(diff.path);
    const displayMovePath = diff.movePath ? abbreviateDiffPath(diff.movePath) : '';
    const fullLabel = diff.path + (diff.movePath ? ' → ' + diff.movePath : '');
    const displayLabel = displayPath + (displayMovePath ? ' → ' + displayMovePath : '');
    label.textContent = displayLabel + ' ・ ' + kindLabel;
    if (displayLabel !== fullLabel) {
      label.title = fullLabel;
    }
    summary.appendChild(label);

    if (interactive) {
      const actions = buildDiffActions(diff, itemId, index);
      if (actions) summary.appendChild(actions);
    }
    details.appendChild(summary);

    const pre = document.createElement('pre');
    pre.className = 'diff-body';
    // 行ごとに色を付ける。行頭の記号がそのまま意味を持つ
    for (const line of (diff.diff || '').split('\\n')) {
      const row = document.createElement('span');
      const head = line.charAt(0);
      row.className =
        head === '+' ? 'diff-add' : head === '-' ? 'diff-del' : head === '@' ? 'diff-hunk' : '';
      row.textContent = line + '\\n';
      pre.appendChild(row);
    }
    details.appendChild(pre);
    return details;
  }

  // チャット領域を長い絶対パスで占有しないよう、末尾を残して表示を省略する。
  // 操作に渡すdiff.path / movePathはこの関数を通さず、元の値を使い続ける。
  const MAX_DIFF_PATH_DISPLAY_LENGTH = 96;
  function abbreviateDiffPath(value) {
    if (value.length <= MAX_DIFF_PATH_DISPLAY_LENGTH) return value;
    return '…' + value.slice(-(MAX_DIFF_PATH_DISPLAY_LENGTH - 1));
  }

  function renderDiffs(container, diffs, itemId, interactive) {
    container.replaceChildren();
    for (let i = 0; i < diffs.length; i++) {
      container.appendChild(createDiff(diffs[i], itemId, i, !!interactive));
    }
    container.hidden = diffs.length === 0;
  }

  /**
   * 送った指示の書き直しを始める（issue #1073）。
   *
   * 本文の表示をその場でtextareaへ差し替える。画面下の入力欄へ本文を移す形にしないのは、
   * どの指示を直しているのかが視線から外れるため。ここでは表示を変えるだけで、
   * 会話・ファイル・タブのいずれにも触れない（送信するまで何も起きない）。
   */
  function startEdit(node) {
    if (node.editing) return;
    node.editing = true;
    node.editInput.value = node.fullText || '';
    node.editRestore.checked = false;
    node.editBox.hidden = false;
    node.body.hidden = true;
    node.edit.hidden = true;
    node.editSend.disabled = false;
    growEditInput(node.editInput);
    node.editInput.focus();
    node.editInput.selectionStart = node.editInput.selectionEnd = node.editInput.value.length;
  }

  /** 書き直しをやめて表示を元へ戻す。取り消しでは何も送らない（issue #1073）。 */
  function endEdit(node) {
    if (!node.editing) return;
    node.editing = false;
    node.editBox.hidden = true;
    // 本文の出し分け（Markdown・折りたたみ）ごとやり直して、隠していた表示を戻す
    if (node.lastItem) renderBody(node, node.lastItem);
    node.edit.hidden = node.editTarget === undefined && !node.editFromStart;
  }

  /** 送り直しの結果を待っている書き直し欄。届いた editResendResult で閉じるか戻す。 */
  let editSubmitting;

  /**
   * 書き直した内容で送り直す（issue #1073）。ここは要求を送るだけで、どこまで戻すか・
   * どの会話へ送るかは拡張機能側（chatView.ts / claudeChatView.ts）が決める。
   * 送り先は新しいタブになるため、この会話の表示は送れた時点で元へ戻す。
   * 送った時点では閉じず、拡張機能が editResendResult で送れたと返したときだけ閉じる。
   * 止めた・失敗したときは本文入りのまま残す（Issue #2210）
   */
  function submitEdit(node) {
    const text = node.editInput.value;
    if (text.trim() === '') return;
    if (editSubmitting !== undefined) return;
    node.editSend.disabled = true;
    editSubmitting = node;
    vscode.postMessage({
      type: 'editResend',
      messageId: node.rewindTarget,
      restoreFiles: node.editRestore.checked,
      turnId: node.editTarget,
      fromStart: node.editFromStart === true,
      text,
    });
  }

  /** 送り直しの結果を書き直し欄へ反映する（Issue #2210）。 */
  function finishEditSubmit(ok) {
    const node = editSubmitting;
    editSubmitting = undefined;
    if (node === undefined) return;
    if (ok) {
      endEdit(node);
      return;
    }
    node.editSend.disabled = false;
  }

  /** 書き直し欄の高さを中身に合わせる。長い指示を数行しか見せないと直しづらい。 */
  function growEditInput(input) {
    input.style.height = 'auto';
    input.style.height = Math.min(input.scrollHeight, 480) + 'px';
  }

  // 「ここから分岐」ボタンの対象を決める（issue #333、design.md §14.61）。
  //
  // Codex画面（既定）: 対象は押した発言**自身**のturnId。thread/forkへは beforeTurnId
  // （そのターンとそれ以降を除外する指定）として渡す（Issue #1161）。会話の最初の
  // ターンでは除外すると何も残らないのでボタンを出さない。以前は「直前の発言のturnId」を
  // lastTurnId（引き継ぐ最後のターン＝含める指定）として渡していたが、同じターンへ
  // 割り込んで送った指示から分岐すると、実行中のターン自身を指してCLIに拒否され、
  // 完了後は消したかった指示自身が分岐先に残っていた。
  //
  // Claude Code画面（SHOW_TURN_FORK）: 対象は押した発言自身のid。拡張機能が元のtranscriptで
  // その発言の親を引き、分岐先をそこで切り詰めて起動する（--resume-session-at、Issue #2210）。
  // Claude Codeの発言idは常に持っているため、最初の発言でもボタンを出す（最初の発言は
  // 新しい会話として開き、compactより前の発言は押した時点で理由を出して止める）。
  function turnForkTarget(item, previousTurnId) {
    if (item.kind !== 'userMessage') return undefined;
    if (SHOW_TURN_FORK) return item.id;
    // 最初のターン（手前に完了したターンが無い）と、turnIdを持たない項目には出さない
    if (!item.turnId || previousTurnId === undefined) return undefined;
    return item.turnId;
  }

  function updateNode(node, item, forkTarget, isFirstTurn) {
    const bits = [KIND_LABEL[item.kind] || item.kind];
    if (item.detail) {
      const detail =
        item.kind === 'commandExecution' && item.detail.length > COMMAND_PREVIEW_LENGTH
          ? item.detail.slice(0, COMMAND_PREVIEW_LENGTH) + '…'
          : item.detail;
      bits.push(detail);
    }
    if (item.status) bits.push(STATUS_LABEL[item.status] || item.status);
    // 上限を超えて先頭を捨てた分は本文に印を混ぜず、ここで断る。本文ごとディスクへ
    // 退避した項目（issue #1325）は、捨てたのではなく別の場所にあると伝える
    if (item.outputOffloaded) {
      bits.push(
        item.outputChars ? '本文を退避（全文' + item.outputChars + '文字）' : '本文を退避',
      );
    } else if (item.truncated) bits.push('先頭は省略');
    node.outputTarget = item.outputOffloaded ? item.id : undefined;
    node.openOutput.hidden = !item.outputOffloaded;
    // 中断しても子プロセスは残る。止まって見えるだけかもしれないと断る（issue #246）
    if (item.interruptedWhileRunning) bits.push('中断後も継続中の可能性');
    const label = bits.join(' ・ ');
    if (node.label.textContent !== label) node.label.textContent = label;

    // 実行中のコマンドは見た目でも区別する（Codexは inProgress、Claude Codeは running。
    // Claude Codeのバックグラウンド実行 background も結果が出ていないため含める。issue #1385）
    const running =
      item.kind === 'commandExecution' &&
      (item.status === 'inProgress' || item.status === 'running' || item.status === 'background');
    node.wrap.classList.toggle('running', running);

    // 成否を見出しの色で示す（issue #715）。畳んだままでも失敗が見つかるようにする
    const statusClass = statusClassOf(item.status);
    for (const name of STATUS_CLASS_NAMES) {
      node.wrap.classList.toggle(name, name === statusClass);
    }

    renderBody(node, item);

    // 中身が同じなら作り直さない。折りたたみを開いた状態が勝手に戻るのを防ぐ
    const searchResults = item.searchResults || [];
    const searchResultsKey = JSON.stringify(searchResults);
    if (node.searchResultsKey !== searchResultsKey) {
      node.searchResultsKey = searchResultsKey;
      renderSearchResults(node.searchResults, searchResults);
    }

    // 中身が同じなら作り直さない。拡大した画像が勝手に戻るのを防ぐ
    const images = item.images || [];
    const imageKey = JSON.stringify(images) + '|' + images.map((i) => imageData.get(i.path) || '').join(',');
    if (node.imageKey !== imageKey) {
      node.imageKey = imageKey;
      renderImages(node.images, images);
    }

    // 中身が同じなら作り直さない。開いた差分が勝手に閉じるのを防ぐ
    const diffs = item.diffs || [];
    const diffKey = JSON.stringify(diffs);
    if (node.diffKey !== diffKey) {
      node.diffKey = diffKey;
      // 適用済みの実変更なので操作ボタンを出す（issue #291）
      renderDiffs(node.diffs, diffs, item.id, true);
    }
    renderAskChatGptButton(node, item);

    // 分岐は「この指示の手前まで」。押した指示からやり直せるようにする
    node.forkTarget = forkTarget;
    node.fork.hidden = !(item.kind === 'userMessage' && forkTarget);

    // 書き直しの送り先は分岐と同じ（issue #1073）。Codex画面で会話の最初の発言だけは
    // 分岐先が空になるため、分岐ではなく新しい会話として送り直す（editFromStart）。
    // 「最初かどうか」は forkTarget の有無ではなく isFirstTurn で判定する（Issue #1161）。
    // turnIdを持たない項目でも forkTarget は undefined になるため、それを先頭と取り違えると
    // 会話の途中の書き直しが先頭からのやり直しへ倒れる。Claude Code画面は発言自身のidを
    // 常に持ち forkTarget が埋まるので、ここは従来どおり常にfalse
    const editable = item.kind === 'userMessage';
    node.editTarget = editable ? forkTarget : undefined;
    node.editFromStart = editable && forkTarget === undefined && isFirstTurn === true;
    node.edit.hidden = !editable || node.editing;
    // 別の発言として作り直された枠に、前の発言の編集状態を持ち越さない
    if (!editable && node.editing) endEdit(node);

    // 巻き戻しは発言自身のidを渡す（対象は「この発言を送る前」）。turnIdと違い、
    // どの発言でも常に持っている値なので、直前の発言の有無を待つ必要が無い
    node.rewindTarget = item.kind === 'userMessage' ? item.id : undefined;
    node.rewind.hidden = !(SHOW_REWIND && item.kind === 'userMessage');

    // 推奨行のボタン（Issue #2056）。確定した応答（profileRecommendationを持つ項目）にだけ出す。
    const rec = item.kind === 'agentMessage' ? item.profileRecommendation : undefined;
    if (rec) {
      const key = rec.model + '/' + rec.effort;
      if (node.recommendKey !== key) {
        node.recommendKey = key;
        node.recommendButton.disabled = false;
        node.recommendButton.textContent = 'model=' + rec.model + ' / effort=' + rec.effort + ' に切り替える';
      }
      node.recommendTarget = item.id;
      node.recommend.hidden = false;
    } else {
      node.recommendTarget = undefined;
      node.recommendKey = '';
      node.recommend.hidden = true;
    }

    // 停止は実行中のセカンドオピニオンにだけ出す（Issue #940）。項目のidがそのまま
    // 実行の識別子になる。終わった実行の項目に押せるボタンを残さない
    const stoppable = item.kind === 'secondOpinion' && item.status === 'inProgress';
    node.stopTarget = stoppable ? item.id : undefined;
    node.stop.hidden = !stoppable;
    // 押した後に実行が終われば、次に同じ枠を別の実行が使うことはある（ノードはidごとに
    // 使い回す）。実行中でなくなった時点で押せる状態へ戻しておく
    if (!stoppable) {
      node.stopRequested = false;
    }
    node.stop.disabled = node.stopRequested;

    // 相談の続き（Issue #929）は、相談相手を保持している項目にだけ出す。実行中の項目には
    // 出さない（同じ会話で2本目の問い合わせは始められないため、押せても断られるだけ）
    applyAdvisorButtons(node, item.id);
  }

  /**
   * 「追加で相談」「相談を終了」の表示を1項目ぶん決める（Issue #929）。
   *
   * 項目の描画からも、advisorItemId が届いた瞬間からも呼ぶ。状態の更新を待たずに
   * ボタンが出入りする必要があるため、判定をここ1箇所へ置く。
   */
  function applyAdvisorButtons(node, itemId) {
    const active = advisorItemId !== undefined && advisorItemId === itemId;
    node.consult.hidden = !active;
    // 材料の更新（Issue #975）は、更新できる相談のときだけ出す
    node.updateMaterial.hidden = !(active && advisorCanUpdateMaterial);
    node.draft.hidden = !active;
    // 承認は下書きができているときだけ。追加の相談をすると下書きは無効になり、消える
    node.approve.hidden = !(active && advisorHasDraft);
    node.endConsult.hidden = !active;
    if (active) {
      node.endConsult.disabled = false;
    }
  }

  function syncItems(items) {
    const log = el('log');
    const end = el('sessionCloseHint');
    const seen = new Set();
    let previousTurnId;
    repeatedAnswers.clear();
    const asyncQuestionsByTurn = new Map();

    for (const item of items) {
      // Skill起動時にCLIが注入するSKILL.md全文は会話に出さない（issue #1968）。
      // 起動したことはSkillツールのカードや /名前 の発言で判る。項目自体はhandoffの検出が使うため残す
      if (HIDDEN_KINDS.has(item.kind)) continue;
      // Codexが質問を同じターンの最終応答でも繰り返した場合は質問の表示を残す。
      if (
        item.codexMessageKind &&
        item.turnId &&
        !item.truncated &&
        !item.outputOffloaded &&
        item.text.trim() !== ''
      ) {
        const questions = asyncQuestionsByTurn.get(item.turnId);
        if (item.codexMessageKind === 'asyncQuestion') {
          if (questions) questions.set(item.text, item.id);
          else asyncQuestionsByTurn.set(item.turnId, new Map([[item.text, item.id]]));
        } else if (item.codexMessageKind === 'finalAnswer' && questions?.has(item.text)) {
          repeatedAnswers.set(item.id, questions.get(item.text));
          continue;
        }
      }
      seen.add(item.id);
      let node = nodes.get(item.id);
      if (!node) {
        node = createNode(item);
        nodes.set(item.id, node);
        log.insertBefore(node.wrap, end);
      }
      updateNode(node, item, turnForkTarget(item, previousTurnId), previousTurnId === undefined);
      if (item.kind === 'userMessage' && item.turnId) previousTurnId = item.turnId;
    }

    for (const [id, node] of nodes) {
      if (!seen.has(id)) {
        node.wrap.remove();
        nodes.delete(id);
      }
    }
  }

  // 読み上げ用の欄は、状態が変わったときだけ書き換える（Issue #2338）
  let restoreHadFocus = false;
  let announced = { restore: undefined, waiting: new Set(), busy: false };

  function announceState(state) {
    const restore = state.restore && state.restore.state;
    const waiting = new Set([
      ...state.approvals.map((a) => 'approval:' + a.requestId),
      ...(state.prompts || []).map((p) => 'prompt:' + p.requestId),
    ]);
    const busy = !!state.busy;
    // nullは書き換えない。空文字は前の文を消し、次に同じ文を書いたときも読み上げさせる
    let text = null;
    if (restore !== announced.restore) {
      if (restore === 'loading') text = '会話を読み込んでいます';
      else if (restore === 'failed') text = el('deferredRestoreMessage').textContent;
      else if (restore === undefined) text = '会話を読み込みました';
    }
    if ([...waiting].some((id) => !announced.waiting.has(id))) {
      text = '承認または回答の待ちが' + waiting.size + '件あります';
    } else if (announced.busy && !busy) {
      text = '応答が終了しました';
    } else if (waiting.size < announced.waiting.size) {
      text = waiting.size === 0 ? '' : '承認または回答の待ちは残り' + waiting.size + '件です';
    } else if (!announced.busy && busy && text === null) {
      text = '';
    }
    announced = { restore, waiting, busy };
    if (text === null) return;
    const status = el('chatStatus');
    // 待ちが同じ件数で入れ替わると同じ文になり、読み上げられないことがある。末尾の空白で違う文にする
    status.textContent = text !== '' && text === status.textContent ? text + '\\u00a0' : text;
  }

  // エディタなど別の場所で入力している間にフォーカスを移すと、続けて打った文字やEnterが承認や送信に
  // なる。その間は移さずに覚えておき、この画面へ戻ってきたときに移す（Issue #2338）
  let focusOnReturn = null;

  function focusWhenActive(target) {
    if (document.hasFocus()) {
      target()?.focus();
      return;
    }
    focusOnReturn = { target, from: document.activeElement };
  }

  window.addEventListener('focus', () => {
    const pending = focusOnReturn;
    focusOnReturn = null;
    if (!pending) return;
    const active = document.activeElement;
    // 戻るときに他の場所を選んでいれば奪わない
    if (active !== document.body && active !== pending.from) return;
    // クリックで戻ったときに押す先がずれないよう、スクロールはさせない
    pending.target()?.focus({ preventScroll: true });
  });

  // 承認欄は状態が届くたびに作り直す。キーボードの現在位置を保つ（Issue #2338）
  const APPROVAL_FOCUSABLE = 'button, input, textarea, select, summary, a[href], [tabindex]';

  function rememberApprovalFocus(approvals) {
    const node = document.activeElement;
    const card = node && node.closest('[data-request-id]');
    if (!card || !approvals.contains(card)) return null;
    const index = Array.from(card.querySelectorAll(APPROVAL_FOCUSABLE)).indexOf(node);
    return { node, requestId: card.dataset.requestId, index, content: card.textContent };
  }

  /** 描き直した承認欄で、フォーカスを戻す先。 */
  function approvalFocusTarget(approvals, focused) {
    // 質問カードは同じ要素を使い回すので、そのまま戻せる
    if (approvals.contains(focused.node)) return focused.node;
    const card = Array.from(approvals.children).find(
      (child) => child.dataset.requestId === focused.requestId,
    );
    // 番号が同じでも中身が変わっていれば別の承認かもしれないので、ボタンへは戻さない
    const next =
      card &&
      card.textContent === focused.content &&
      card.querySelectorAll(APPROVAL_FOCUSABLE)[focused.index];
    // 操作中のカードが消えたか変わった。続けてEnterを押しても別の承認にならないよう、欄そのものへ移す
    return next || approvalsRegion();
  }

  function approvalsRegion() {
    const approvals = el('approvals');
    approvals.tabIndex = -1;
    return approvals;
  }

  // 答えたボタンは二重に押せないよう無効になり、フォーカスが外れる。キーで押したとき（detailが0）は
  // 承認欄へ移し、続きをTabでたどれるようにする
  el('approvals').addEventListener('click', (event) => {
    if (event.detail === 0 && event.target.disabled) approvalsRegion().focus();
  });

  function renderApproval(approval, items) {
    // AskUserQuestion（issue #685）は選択UIが要る特殊な承認カードなので、通常の
    // 許可/拒否ボタンとは別の描画に分ける。選択中の状態を保つため要素を使い回す
    if (approval.kind === 'askUserQuestion') {
      const key = String(approval.requestId);
      const existing = askUserQuestionNodes.get(key);
      if (existing) return existing;
      const node = renderAskUserQuestion(approval);
      restoreChatForm('approval:' + key, node);
      askUserQuestionNodes.set(key, node);
      return node;
    }

    const wrap = document.createElement('div');
    wrap.className = 'approval';

    const title = document.createElement('h3');
    title.textContent = approval.title;
    wrap.appendChild(title);

    if (approval.detail) {
      const pre = document.createElement('pre');
      pre.textContent = approval.detail;
      wrap.appendChild(pre);
    }

    // ファイル変更の要求は差分を持たない。同じidの項目から引いて、承認する前に読めるようにする
    const target = approval.itemId ? items.find((i) => i.id === approval.itemId) : undefined;
    const diffs = (target && target.diffs) || [];
    if (diffs.length > 0) {
      const box = document.createElement('div');
      box.className = 'diffs';
      // まだ適用されていない見込みの表示なので操作ボタンは出さない（issue #291）
      renderDiffs(box, diffs, undefined, false);
      wrap.appendChild(box);
    }

    const actions = document.createElement('div');
    actions.className = 'actions';
    // 「この会話では常に許可」は、会話単位の許可を実際に送れるプロバイダにだけ出す
    // （issue #1194）。Claude Codeのcan_use_tool応答には単発の許可しか無く、
    // 押しても次の同じ要求でまた承認カードが出る。押せるのに効かないボタンは出さない。
    // 対応する側を列挙する（除外側を書くと、プロバイダが増えたとき既定で出てしまう）
    const forSession = APPROVAL_PROVIDER === 'codex';
    for (const [label, decision, secondary] of [
      ['許可', 'accept', false],
      ...(forSession ? [['この会話では常に許可', 'acceptForSession', true]] : []),
      ['拒否', 'decline', true],
    ]) {
      const button = document.createElement('button');
      button.textContent = label;
      if (secondary) button.className = 'secondary';
      button.addEventListener('click', () => {
        actions.querySelectorAll('button').forEach((b) => (b.disabled = true));
        vscode.postMessage({ type: 'approve', requestId: approval.requestId, decision });
      });
      actions.appendChild(button);
    }
    wrap.appendChild(actions);
    return wrap;
  }

  /**
   * AskUserQuestion（issue #685）の選択UI。「送信」/「拒否」の2ボタンに絞る
   * （選ばずに常時許可という概念が成立しないため、常時許可ボタンは出さない）。
   * 1〜4問を質問ごとに区切り、multiSelect指定に応じてradio/checkboxを出す
   * （見た目はbuildOptions＝requestUserInput/elicitation用と似せているが、
   * 型（questions/options）が違うため呼び出しは共有できず別実装にしてある）。
   *
   * 質問が2問以上のときは1問ずつタブで切り替える（issue #1085）。全部を縦に
   * 並べるとカードだけで画面が埋まり、回答の判断材料である会話が見えなくなる。
   * 非表示の質問も入力要素はDOMに残すので、タブを行き来しても選択は消えない。
   */
  function renderAskUserQuestion(approval) {
    const wrap = document.createElement('div');
    wrap.className = 'approval';

    // 見出し行。折りたたみボタンを置き、畳んでもこの行だけは残す（issue #1348）。
    // 回答の判断材料である会話を読み返したいとき、拒否以外にカードを退ける手段が
    // 無かったため。畳んだ状態は要素の使い回し（askUserQuestionNodes）で保たれる
    const head = document.createElement('div');
    head.className = 'question-head';
    wrap.appendChild(head);

    const title = document.createElement('h3');
    title.textContent = approval.title;
    head.appendChild(title);

    const collapsedNote = document.createElement('span');
    collapsedNote.className = 'question-collapsed-note';
    collapsedNote.hidden = true;
    head.appendChild(collapsedNote);

    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'secondary question-toggle';
    head.appendChild(toggle);

    // 畳むときに隠す部分（タブ・質問本体・警告・送信/拒否）
    const content = document.createElement('div');
    content.className = 'question-content';
    wrap.appendChild(content);

    const readers = [];
    const questions = approval.questions || [];

    const tabBar = document.createElement('div');
    tabBar.className = 'question-tabs';
    tabBar.setAttribute('role', 'tablist');
    // 1問しかないならタブは情報を増やさないので出さない
    if (questions.length > 1) content.appendChild(tabBar);

    const body = document.createElement('div');
    body.className = 'question-body';
    content.appendChild(body);

    const tabs = [];
    const panels = [];
    const showQuestion = (active) => {
      panels.forEach((panel, i) => (panel.hidden = i !== active));
      tabs.forEach((tab, i) => {
        tab.classList.toggle('active', i === active);
        tab.setAttribute('aria-selected', i === active ? 'true' : 'false');
      });
      body.scrollTop = 0;
    };

    questions.forEach((question, index) => {
      const panel = buildAskUserQuestionField(approval.requestId, question, index, readers);
      panels.push(panel);
      body.appendChild(panel);

      const tab = document.createElement('button');
      tab.type = 'button';
      tab.className = 'question-tab';
      tab.setAttribute('role', 'tab');
      tab.textContent = askUserQuestionTabLabel(question, index);
      tab.addEventListener('click', () => showQuestion(index));
      tabs.push(tab);
      tabBar.appendChild(tab);
    });
    showQuestion(0);

    // 未回答で送信が止まった理由。止まった質問が隠れたタブ側にあると画面上の
    // 変化が何も無く、押しても反応しないように見えてしまう
    const warning = document.createElement('div');
    warning.className = 'question-warning';
    warning.hidden = true;
    content.appendChild(warning);

    // 未回答のタブに印を付け、最初の未回答の位置を返す（全部答えていれば-1）
    const markUnanswered = (answers) => {
      let first = -1;
      questions.forEach((question, i) => {
        const empty = (answers[question.question] || []).length === 0;
        tabs[i].classList.toggle('unanswered', empty);
        if (empty && first < 0) first = i;
      });
      return first;
    };
    // 回答したら印と文言をその場で取り下げる。直したのに赤いままだと、まだ何か
    // 足りないのか送信を試すまで分からない
    const refreshUnanswered = () => {
      const answers = {};
      for (const read of readers) read(answers);
      if (markUnanswered(answers) < 0) warning.hidden = true;
    };
    body.addEventListener('change', refreshUnanswered);
    body.addEventListener('input', refreshUnanswered);

    const actions = document.createElement('div');
    actions.className = 'actions';

    const submit = document.createElement('button');
    submit.textContent = '送信';
    submit.addEventListener('click', () => {
      const answers = {};
      for (const read of readers) read(answers);
      // 選択必須。未回答の質問があれば送信しない（multiSelect:falseはradioで自然に
      // 1つへ強制されるが、選び忘れ自体は防げないため両方とも件数で確認する）
      const firstUnanswered = markUnanswered(answers);
      if (firstUnanswered >= 0) {
        showQuestion(firstUnanswered);
        warning.textContent = '未回答の質問があります。すべての質問に回答してください。';
        warning.hidden = false;
        return;
      }
      warning.hidden = true;
      actions.querySelectorAll('button').forEach((b) => (b.disabled = true));
      vscode.postMessage({ type: 'answerAskUserQuestion', requestId: approval.requestId, answers });
    });
    actions.appendChild(submit);

    const decline = document.createElement('button');
    decline.textContent = '拒否';
    decline.className = 'secondary';
    decline.addEventListener('click', () => {
      actions.querySelectorAll('button').forEach((b) => (b.disabled = true));
      vscode.postMessage({ type: 'approve', requestId: approval.requestId, decision: 'decline' });
    });
    actions.appendChild(decline);

    content.appendChild(actions);

    // 畳んだ見出しには未回答数を出す。見出しだけだと回答待ちなのか読み取れない
    const setCollapsed = (collapsed) => {
      content.hidden = collapsed;
      wrap.classList.toggle('collapsed', collapsed);
      toggle.textContent = collapsed ? '開く' : '畳む';
      toggle.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
      if (collapsed) {
        const answers = {};
        for (const read of readers) read(answers);
        const unanswered = questions.filter((q) => (answers[q.question] || []).length === 0).length;
        collapsedNote.textContent =
          unanswered > 0 ? '未回答 ' + String(unanswered) + '問' : '回答済み（未送信）';
      }
      collapsedNote.hidden = !collapsed;
    };
    toggle.addEventListener('click', () => setCollapsed(!content.hidden));
    setCollapsed(false);

    return wrap;
  }

  /**
   * タブの見出し。headerは短い札として書かれるのでそのまま使い、無いときだけ
   * 質問文を切り詰める（タブが折り返して縦に伸びるのを防ぐ）。
   */
  function askUserQuestionTabLabel(question, index) {
    const header = (question.header || '').trim();
    if (header !== '') return header;
    const text = (question.question || '').trim();
    if (text === '') return '質問 ' + String(index + 1);
    return text.length > 20 ? text.slice(0, 19) + '…' : text;
  }

  /** 1問分の見出し・本文・選択肢。 */
  function buildAskUserQuestionField(requestId, question, index, readers) {
    const box = document.createElement('div');
    box.className = 'field';

    const label = document.createElement('div');
    label.className = 'field-label';
    label.textContent = question.header || question.question;
    box.appendChild(label);

    if (question.header && question.header !== question.question) {
      const desc = document.createElement('div');
      desc.className = 'field-desc';
      desc.textContent = question.question;
      box.appendChild(desc);
    }

    // requestIdでscopeする。複数のAskUserQuestion承認カードが同時に並ぶとき、
    // name（radio/checkboxのグループ化キー）が衝突するとブラウザが別カード同士を
    // 同一グループとして扱い、片方の選択がもう片方を解除してしまう
    const name = 'askUserQuestion-' + String(requestId) + '-' + index;
    const inputs = [];
    for (const option of question.options || []) {
      const row = document.createElement('label');
      row.className = 'option';

      const input = document.createElement('input');
      input.type = question.multiSelect ? 'checkbox' : 'radio';
      input.name = name;
      input.value = option.label;
      row.appendChild(input);
      inputs.push(input);

      const text = document.createElement('span');
      text.textContent = option.label + (option.description ? ' ・ ' + option.description : '');
      row.appendChild(text);
      box.appendChild(row);
    }

    // 公式仕様どおり、選択肢に加えて自由記述（その他）を常に出す。書き始めたら選ばれた
    // 扱いにして、選び忘れで入力内容が捨てられるのを防ぐ（buildOptionsと同じ作り）
    const otherRow = document.createElement('label');
    otherRow.className = 'option';

    const otherPick = document.createElement('input');
    otherPick.type = question.multiSelect ? 'checkbox' : 'radio';
    otherPick.name = name;
    otherPick.value = '';
    otherRow.appendChild(otherPick);
    inputs.push(otherPick);

    const otherLabel = document.createElement('span');
    otherLabel.textContent = 'その他';
    otherRow.appendChild(otherLabel);

    const other = document.createElement('input');
    other.type = 'text';
    other.className = 'other';
    otherRow.appendChild(other);
    box.appendChild(otherRow);

    other.addEventListener('input', () => {
      if (other.value.trim() !== '') otherPick.checked = true;
    });

    readers.push((values) => {
      const picked = [];
      for (const input of inputs) {
        if (!input.checked) continue;
        // 「その他」は空欄（空白のみを含む）なら回答に数えない（未回答として送信が止まる）
        if (input === otherPick) {
          const free = other.value.trim();
          if (free !== '') picked.push(free);
        } else {
          picked.push(input.value);
        }
      }
      values[question.question] = picked;
    });

    return box;
  }

  /**
   * ユーザーへの問い合わせ。ツールの質問（requestUserInput）とMCPサーバのフォーム
   * （elicitation）を同じ形で出す。
   *
   * 入力欄の中身は画面が持ち、送信のときにまとめて集める。状態の再描画で入力中の
   * 値が消えないよう、カードはrequestIdごとに作り、以後は使い回す（renderPrompts）。
   */
  function renderPrompt(prompt) {
    const wrap = document.createElement('div');
    wrap.className = 'prompt';

    const title = document.createElement('h3');
    title.textContent = prompt.title;
    wrap.appendChild(title);

    // 誰が聞いているか。外部のプログラムからの要求なので必ず出す
    if (prompt.source) {
      const source = document.createElement('p');
      source.className = 'source';
      source.textContent = prompt.source + ' からの要求';
      wrap.appendChild(source);
    }

    if (prompt.message) {
      const message = document.createElement('p');
      message.className = 'message';
      message.textContent = prompt.message;
      wrap.appendChild(message);
    }

    // 行き先は全部見せる。押すだけで外部へ飛ぶ導線は作らない
    if (prompt.url) {
      const url = document.createElement('pre');
      url.className = 'prompt-url';
      url.textContent = prompt.url;
      wrap.appendChild(url);
    }

    if (!prompt.blocking && prompt.kind === 'userInput') {
      const note = document.createElement('p');
      note.className = 'note';
      note.textContent = '答えなくても応答は進みます';
      wrap.appendChild(note);
    }

    const readers = [];
    // 項目名が __proto__ でも壊れないようMapで持つ
    const errorSetters = new Map();
    for (const field of prompt.fields || []) {
      wrap.appendChild(buildField(prompt.requestId, field, readers, errorSetters));
    }

    const actions = document.createElement('div');
    actions.className = 'actions';
    const buttons = [['送信', 'submit', false]];
    buttons.push(['拒否', 'decline', true]);
    if (prompt.kind === 'elicitation') buttons.push(['取り消す', 'cancel', true]);

    // ホスト側が差し戻した理由を、カードを作り直さずに反映する。作り直すと入力が消える
    const applyErrors = (errors) => {
      const map = errors || {};
      errorSetters.forEach((show, id) => show(Object.hasOwn(map, id) ? map[id] : ''));
      // 差し戻されたら押せる状態へ戻す。戻さないとタブを開き直すまで送り直せない
      if (Object.keys(map).length > 0) {
        actions.querySelectorAll('button').forEach((b) => (b.disabled = false));
      }
    };
    wrap.applyPromptErrors = applyErrors;

    for (const [label, action, secondary] of buttons) {
      const button = document.createElement('button');
      button.textContent = label;
      if (secondary) button.className = 'secondary';
      button.addEventListener('click', () => {
        // 項目名はMCPサーバが決める。素のオブジェクトだと __proto__ の回答が消える
        const values = Object.create(null);
        if (action === 'submit') {
          for (const read of readers) read(values);
          // 制約に反する回答は送らない。送ってしまうとカードが消え、同じフォームで直せない
          const errors = promptErrors(prompt.fields || [], values);
          if (Object.keys(errors).length > 0) {
            applyErrors(errors);
            return;
          }
        }
        applyErrors({});
        actions.querySelectorAll('button').forEach((b) => (b.disabled = true));
        vscode.postMessage({
          type: 'prompt',
          requestId: prompt.requestId,
          submission: { action, values },
        });
      });
      actions.appendChild(button);
    }
    wrap.appendChild(actions);
    return wrap;
  }

  /**
   * 送信前の検査。ホスト側の validatePromptSubmission と同じ規則で、必須・数値・
   * 整数・範囲を見る。Webviewのスクリプトは拡張のモジュールを読み込めないため、
   * 規則をここへ写している。最終判断はホスト側。
   */
  function promptErrors(fields, values) {
    const errors = [];
    for (const field of fields) {
      const given = Object.hasOwn(values, field.id) ? values[field.id] : [];
      const message = promptFieldError(field, Array.isArray(given) ? given : []);
      if (message !== '') errors.push([field.id, message]);
    }
    // 項目名はMCPサーバが決める。素のオブジェクトへ代入すると __proto__ という名前で
    // 握り潰され、理由が1件も無い（＝検証を通った）ことになる
    return Object.fromEntries(errors);
  }

  function promptFieldError(field, given) {
    const picked = given.filter((v) => String(v).trim() !== '');
    if (picked.length === 0) return field.required ? '必須項目です' : '';
    if (field.input !== 'number') return '';
    for (const raw of picked) {
      const value = Number(raw);
      if (!Number.isFinite(value)) return '数値を入力してください';
      if (field.integer && !Number.isInteger(value)) return '整数を入力してください';
      if (typeof field.minimum === 'number' && value < field.minimum)
        return field.minimum + ' 以上の値を入力してください';
      if (typeof field.maximum === 'number' && value > field.maximum)
        return field.maximum + ' 以下の値を入力してください';
    }
    return '';
  }

  /** 1つの入力欄。集め方は readers へ、止めた理由の出し口は errorSetters へ積む。 */
  function buildField(requestId, field, readers, errorSetters) {
    const box = document.createElement('div');
    box.className = 'field';

    const label = document.createElement('div');
    label.className = 'field-label';
    label.textContent = field.label + (field.required ? ' *' : '');
    box.appendChild(label);

    if (field.description) {
      const desc = document.createElement('div');
      desc.className = 'field-desc';
      desc.textContent = field.description;
      box.appendChild(desc);
    }

    const options = field.options || [];
    if (field.input === 'boolean') {
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.checked = field.defaultValue === 'true';
      box.appendChild(input);
      readers.push((values) => {
        values[field.id] = [input.checked ? 'true' : 'false'];
      });
    } else if (options.length > 0) {
      buildOptions(requestId, box, field, options, readers);
    } else {
      box.appendChild(buildFreeInput(field, readers));
    }

    // 理由は入力欄の下に出す。星印だけでは何が足りないか判らない
    const error = document.createElement('div');
    error.className = 'field-error';
    error.hidden = true;
    box.appendChild(error);
    errorSetters.set(field.id, (message) => {
      error.textContent = message;
      error.hidden = message === '';
    });
    return box;
  }

  function buildOptions(requestId, box, field, options, readers) {
    // 同じカードに複数の質問が並ぶためフィールドidで分け、さらにrequestIdでscopeする。
    // 別カードが同じfield.id（MCPフォームのenvironmentなど）を持つとき、nameが衝突すると
    // ブラウザが両カードを同一グループとして扱い、片方の選択がもう片方を解除してしまう
    const name = 'prompt-' + String(requestId) + '-' + field.id;
    const inputs = [];
    for (const option of options) {
      const row = document.createElement('label');
      row.className = 'option';

      const input = document.createElement('input');
      input.type = field.multiple ? 'checkbox' : 'radio';
      input.name = name;
      input.value = option.value;
      if (option.value === field.defaultValue) input.checked = true;
      row.appendChild(input);
      inputs.push(input);

      const text = document.createElement('span');
      text.textContent = option.label + (option.description ? ' ・ ' + option.description : '');
      row.appendChild(text);
      box.appendChild(row);
    }

    let other;
    if (field.allowOther) {
      const row = document.createElement('label');
      row.className = 'option';
      const pick = document.createElement('input');
      pick.type = field.multiple ? 'checkbox' : 'radio';
      pick.name = name;
      pick.value = '';
      row.appendChild(pick);
      const text = document.createElement('span');
      text.textContent = 'その他';
      row.appendChild(text);
      other = document.createElement('input');
      other.type = 'text';
      other.className = 'other';
      row.appendChild(other);
      box.appendChild(row);
      inputs.push(pick);
      // 書き始めたら選ばれている扱いにする。選び忘れで消えるのを防ぐ
      other.addEventListener('input', () => {
        if (other.value) pick.checked = true;
      });
    }

    readers.push((values) => {
      const picked = [];
      for (const input of inputs) {
        if (!input.checked) continue;
        if (input.value === '' && other) picked.push(other.value);
        else picked.push(input.value);
      }
      values[field.id] = picked;
    });
  }

  function buildFreeInput(field, readers) {
    const input = document.createElement('input');
    // 伏せ字の指定は画面でも守る
    input.type = field.secret ? 'password' : field.input === 'number' ? 'number' : 'text';
    if (input.type === 'number') {
      // スピナーと矢印キーを制約どおりに動かす。素通りする入力は送信時に止める
      if (field.integer) input.step = '1';
      if (typeof field.minimum === 'number') input.min = String(field.minimum);
      if (typeof field.maximum === 'number') input.max = String(field.maximum);
    }
    input.value = field.defaultValue || '';
    readers.push((values) => {
      values[field.id] = [input.value];
    });
    return input;
  }

  /**
   * 質問カードの一覧。回答前の入力はDOMだけが持つため、一覧が変わっても既存カードは
   * 作り直さず、増えた分だけ作って消えた分だけ取り除く。全部作り直すと、質問が1件
   * 増減しただけで残る質問の未送信の本文・選択まで失われる。
   *
   * 位置合わせも、ずれているカードだけを動かす。並べ直しのために付け替えると、
   * 入力中の欄からフォーカスが外れる。
   */
  function renderPrompts(prompts) {
    const box = el('prompts');
    const list = prompts || [];

    const existing = new Map();
    for (const card of Array.from(box.children)) {
      if (card.dataset.requestId !== undefined) existing.set(card.dataset.requestId, card);
    }

    const next = [];
    for (const prompt of list) {
      const id = String(prompt.requestId);
      const card = existing.get(id);
      if (card) {
        existing.delete(id);
        // 差し戻された理由はカードを作り直さずに載せ替える
        if (card.applyPromptErrors) card.applyPromptErrors(prompt.errors);
        next.push(card);
        continue;
      }
      const created = renderPrompt(prompt);
      restoreChatForm('prompt:' + id, created);
      created.dataset.requestId = id;
      if (created.applyPromptErrors) created.applyPromptErrors(prompt.errors);
      next.push(created);
    }

    // 一覧から消えた要求（回答・拒否・取り消し済み）のカードだけを外す
    for (const card of existing.values()) card.remove();

    next.forEach((card, index) => {
      if (box.children[index] !== card) box.insertBefore(card, box.children[index] || null);
    });
  }

  function defaultLabel(value) {
    return value ? '既定: ' + value : '既定';
  }

  function fillSelect(select, values, current, defaultText, labelOf) {
    select.replaceChildren();
    const def = document.createElement('option');
    def.value = '';
    def.textContent = defaultText;
    select.appendChild(def);
    for (const v of values) {
      const o = document.createElement('option');
      o.value = v;
      o.textContent = labelOf ? labelOf(v) : v;
      select.appendChild(o);
    }
    if (current !== '' && !values.includes(current)) {
      const o = document.createElement('option');
      o.value = current;
      o.textContent = current + ' (一覧外)';
      select.appendChild(o);
    }
    select.value = current;
  }

  const SETTING_KEYS = ['model', 'reasoningEffort', 'approvalMode', 'sandbox', 'agent'];

  function applySettings(s, planning) {
    if (!s) return;
    const nameOf = (slug) => {
      const m = s.models.find((x) => x.slug === slug);
      return m ? m.displayName : slug;
    };
    const d = s.defaults || {};
    fillSelect(
      el('model'),
      s.models.map((m) => m.slug),
      s.model,
      defaultLabel(d.model ? nameOf(d.model) : ''),
      nameOf,
    );
    fillSelect(el('reasoningEffort'), s.efforts, s.reasoningEffort, defaultLabel(d.reasoningEffort));
    // effortを持たないモデル（Claude Codeのhaikuなど）では選ばせない
    const selected = s.models.find((m) => m.slug === s.model);
    const noEffort = !!selected && selected.supportsEffort === false;
    el('reasoningEffort').disabled = noEffort;
    el('reasoningEffort').title = noEffort ? 'このモデルはeffortを選べません' : '';
    const approvalDefault = el('approvalMode').querySelector('option[value=""]');
    if (approvalDefault) approvalDefault.textContent = defaultLabel(d.approvalMode);
    el('approvalMode').value = s.approvalMode;
    // 承認レベル（3段階）。詳細で個別に指定した状態のときだけ「カスタム」を足す
    currentApproval = s.approvalLevel || '';
    // 拡張機能が自動で動かす会話は承認の設定が固定（Issue #2797）
    approvalLocked = !!s.approvalLocked;
    el('approvalMode').disabled = approvalLocked;
    el('approvalMode').title = approvalLocked ? APPROVAL_LOCKED_TITLE : '';
    const level = el('approvalLevel');
    if (level) {
      const custom = level.querySelector('option[value=""]');
      if (currentApproval) {
        if (custom) custom.remove();
      } else if (!custom) {
        const opt = document.createElement('option');
        opt.value = '';
        opt.textContent = 'カスタム（詳細で個別に指定）';
        level.insertBefore(opt, level.firstChild);
      }
      level.value = currentApproval;
      level.disabled = approvalLocked;
      const meta = currentApproval ? APPROVAL_LEVEL_META[currentApproval] : undefined;
      level.title = approvalLocked ? APPROVAL_LOCKED_TITLE : meta
        ? meta.description + '（' + meta.effective[APPROVAL_PROVIDER] + '）'
        : '承認の詳細で個別に指定されています';
    }

    // サンドボックスはCodex画面にしか無い（Claude Codeは承認方法に集約されている）
    const sandbox = el('sandbox');
    if (sandbox) {
      const sandboxDefault = sandbox.querySelector('option[value=""]');
      if (sandboxDefault) sandboxDefault.textContent = defaultLabel(d.sandbox);
      sandbox.value = s.sandbox || '';
      // 計画モード中は読み取り専用が優先される。選ばせても効かないので止める
      sandbox.disabled = !!planning || approvalLocked;
      sandbox.title = approvalLocked ? APPROVAL_LOCKED_TITLE : planning
        ? '計画モード中は読み取り専用が優先されます'
        : '次の発言から効きます';
    }

    // エージェントはClaude Code画面にしか無い。起動引数でのみ決まり、実行中は
    // 切り替えられないため、選んでも「次のセッションから」になる（下の但し書きで補足）
    const agent = el('agent');
    if (agent) {
      const agents = s.agents || [];
      fillSelect(
        agent,
        agents.map((a) => a.name),
        s.agent || '',
        defaultLabel(d.agent),
      );
      const selectedAgent = agents.find((a) => a.name === s.agent);
      agent.title =
        selectedAgent && selectedAgent.description
          ? selectedAgent.description
          : '次のセッションから効きます';
    }

    updateSettingsSummary();
  }

  /**
   * 折りたたんだ設定の1行サマリ（issue #266）。閉じていても、いまどのモデル・承認で
   * 動くのかは分かるようにする。既定のままの項目（valueが空）は並べても情報が増えない
   * ため省き、全部が既定なら「既定のまま」とだけ出す。
   */
  function updateSettingsSummary() {
    const box = el('settingsSummary');
    if (!box) return;
    const parts = [];
    // 承認は3段階の表示名で出す。詳細で個別に指定した状態（レベルが空）のときだけ、
    // 中身が分かるよう生の値（承認方法・サンドボックス）を並べる
    const keys = currentApproval
      ? ['model', 'reasoningEffort', 'approvalLevel', 'agent']
      : SETTING_KEYS;
    for (const key of keys) {
      const select = el(key);
      if (!select || !select.value) continue;
      const option = select.options[select.selectedIndex];
      const text = option ? option.textContent : '';
      if (text) parts.push(text);
    }
    box.textContent = parts.length === 0 ? '既定のまま' : parts.join(' / ');
  }

  // 承認レベルは1つ選ぶと複数の設定項目へ展開される。空文字（カスタム）は選ばせない
  const approvalLevelSelect = el('approvalLevel');
  if (approvalLevelSelect) {
    approvalLevelSelect.addEventListener('change', (e) => {
      if (!e.target.value) return;
      vscode.postMessage({ type: 'approvalLevel', level: e.target.value });
    });
  }

  function addModelInput(id, type) {
    const select = el(id);
    if (!select) return;
    const box = document.createElement('div');
    box.className = 'modelInput';
    const input = document.createElement('input');
    input.type = 'text';
    input.placeholder = '一覧外のモデルID';
    input.setAttribute('aria-label', '一覧外のモデルID');
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = 'モデルIDを適用';
    button.addEventListener('click', () => {
      const value = input.value.trim();
      if (value) vscode.postMessage({ type, key: 'model', value });
    });
    box.append(input, button);
    const anchor = select.closest('label') || select;
    anchor.after(box);
  }

  addModelInput('model', 'config');

  for (const key of SETTING_KEYS) {
    const select = el(key);
    if (!select) continue;
    select.addEventListener('change', (e) => {
      vscode.postMessage({ type: 'config', key, value: e.target.value });
    });
  }

  // 設定の開閉はリロードをまたいで覚える（issue #266）。既定は閉じた状態
  const settingsBox = el('settingsBox');
  if (settingsBox) {
    const saved = vscode.getState() || {};
    settingsBox.open = saved.settingsOpen === true;
    settingsBox.addEventListener('toggle', () => {
      patchState({ settingsOpen: settingsBox.open });
    });
  }

  // 状態行（承認・応答中・コンテキスト・コスト等）の開閉も覚える（issue #1086）。
  // 幅が狭いと何行にも折り返して会話の領域を食うため畳めるようにした。従来どおり
  // 見えている方を既定にし、畳んだ選択だけを覚える
  const statusBox = el('statusBox');
  if (statusBox) {
    const saved = vscode.getState() || {};
    statusBox.open = saved.statusOpen !== false;
    statusBox.addEventListener('toggle', () => {
      patchState({ statusOpen: statusBox.open });
    });
  }

  // バックグラウンド実行中一覧の開閉もリロードをまたいで覚える（issue #678）。既定は閉じた状態
  const backgroundTerminalsBox = el('backgroundTerminals');
  if (backgroundTerminalsBox) {
    const saved = vscode.getState() || {};
    backgroundTerminalsBox.open = saved.backgroundTerminalsOpen === true;
    backgroundTerminalsBox.addEventListener('toggle', () => {
      patchState({ backgroundTerminalsOpen: backgroundTerminalsBox.open });
    });
  }

  // TODOの進み具合の記号。計画（Codexの plan）と同じ記号を使う。絵文字は使わない
  const TODO_MARK = { pending: '[ ]', in_progress: '[~]', completed: '[x]' };

  /**
   * TODO一覧（Claude CodeのTodoWrite）。会話には積まず、ここだけが書き変わる。
   * 使っていないセッションでは要素ごと隠す。
   */
  function renderTodos(todos) {
    const box = el('todos');
    const list = el('todosList');
    const items = todos || [];
    box.hidden = items.length === 0;
    list.replaceChildren();
    for (const todo of items) {
      const li = document.createElement('li');
      li.className = todo.status || '';

      const mark = document.createElement('span');
      mark.className = 'mark';
      mark.textContent = TODO_MARK[todo.status] || '[' + todo.status + ']';
      li.appendChild(mark);

      const label = document.createElement('span');
      // 進行中は「Aを準備中」のような進行形（activeForm）で見せる
      label.textContent = todo.status === 'in_progress' && todo.activeForm ? todo.activeForm : todo.content;
      li.appendChild(label);

      list.appendChild(li);
    }
  }

  // バックグラウンドで実行中のプロセス一覧（issue #33、design.md 14.23、Codexの/ps相当）。
  // stoppableが立っている項目（Claude Codeのみ、実測でstop_taskが機能することを
  // 確認した）にだけ停止ボタンを出す。Codexは確定した停止経路が無いため、その旨を注記して
  // ボタンは出さない（design.md 14.23。「黙って何も起きない状態を作らない」ため）。
  function renderBackgroundTerminals(terminals) {
    const box = el('backgroundTerminals');
    const list = el('backgroundTerminalsList');
    const summary = el('backgroundTerminalsSummary');
    const items = terminals || [];
    box.hidden = items.length === 0;
    if (summary) {
      summary.textContent = items.length > 0 ? '(' + items.length + ')' : '';
    }
    list.replaceChildren();
    for (const t of items) {
      const li = document.createElement('li');

      const command = document.createElement('span');
      command.className = 'command';
      command.textContent = t.command || t.id;
      command.title = t.command || t.id;
      li.appendChild(command);

      if (t.stoppable) {
        const stop = document.createElement('button');
        stop.className = 'secondary';
        stop.textContent = '停止';
        stop.addEventListener('click', () => {
          vscode.postMessage({ type: 'stopBackgroundTask', id: t.id, command: t.command });
        });
        li.appendChild(stop);
      } else {
        const note = document.createElement('span');
        note.className = 'note';
        note.textContent = 'この画面から停止する経路はありません';
        li.appendChild(note);
      }

      list.appendChild(li);
    }
  }

  function renderQueue(queued, held) {
    const box = el('queue');
    const list = el('queueList');
    queued = queued || [];
    held = held || [];
    if (queued.length === 0 && held.length === 0) {
      box.hidden = true;
      list.replaceChildren();
      return;
    }

    box.hidden = false;
    // 応答中に送った指示は既定で待ち行列に積む。今すぐ送るには「今すぐ送る」ボタンを使う
    const bits = [];
    if (queued.length > 0) bits.push('順番待ちです（' + queued.length + '件）');
    // 今すぐ送った指示は、CLIが取り込むまで消さずに出す（Issue #2022）
    if (held.length > 0) bits.push('取り込み待ち（' + held.length + '件）');
    el('queueLabel').textContent = bits.join(' / ');
    el('flushQueue').hidden = queued.length === 0;
    list.replaceChildren();
    held.forEach((message) => {
      const li = document.createElement('li');
      li.className = 'held';
      const label = document.createElement('span');
      const count = (message.attachments || []).length;
      const text = message.text + (count > 0 ? '（画像' + count + '枚）' : '');
      label.textContent = text;
      label.title = text;
      li.appendChild(label);
      const note = document.createElement('small');
      note.textContent = '送信済み・ツールの実行後に届きます';
      li.appendChild(note);
      list.appendChild(li);
    });
    queued.forEach((message, index) => {
      const li = document.createElement('li');
      const label = document.createElement('span');
      const count = (message.attachments || []).length;
      // 添えた画像も一緒に待っている。件数を出して、消えていないことを示す
      const text = message.text + (count > 0 ? '（画像' + count + '枚）' : '');
      label.textContent = text;
      label.title = text;
      li.appendChild(label);

      const send = document.createElement('button');
      send.className = 'secondary';
      send.textContent = '送る';
      send.addEventListener('click', () => {
        vscode.postMessage({ type: 'sendQueued', index });
      });
      li.appendChild(send);

      const cancel = document.createElement('button');
      cancel.className = 'secondary';
      cancel.textContent = '取り消す';
      cancel.addEventListener('click', () => {
        vscode.postMessage({ type: 'cancelQueued', index });
      });
      li.appendChild(cancel);
      list.appendChild(li);
    });
  }

  // ログの最下部近くにいるかどうか。40pxの余白は指でのスクロールのブレを吸収するため
  function isLogNearBottom(log) {
    return log.scrollHeight - log.scrollTop - log.clientHeight < 40;
  }

  let positionToRestore;
  let positionLayoutRetry;
  let savedPosition;
  function isLogAtBottom(log) {
    return log.scrollHeight - log.scrollTop - log.clientHeight <= 1;
  }

  function saveChatPosition(log) {
    if (!RESTORE_HIDDEN_VIEW || positionToRestore || positionLayoutRetry || !nodes.size || !log.clientHeight) return;
    // 末尾へ追従する際の余裕幅を、保存する位置の丸めには使わない。
    const atBottom = isLogAtBottom(log);
    const position = { top: atBottom ? 0 : log.scrollTop, atBottom };
    if (!atBottom) {
      // 最初に見える発言を基準にする。再描画で発言の高さが変わっても同じ箇所に戻れる。
      const viewportTop = log.getBoundingClientRect().top;
      const children = log.children;
      let first = 0;
      let end = children.length;
      while (first < end) {
        const middle = Math.floor((first + end) / 2);
        if (children[middle].getBoundingClientRect().bottom <= viewportTop) first = middle + 1;
        else end = middle;
      }
      const anchor = children[first];
      if (anchor?.dataset.chatItemId !== undefined) {
        position.anchor = anchor.dataset.chatItemId;
        position.offset = viewportTop - anchor.getBoundingClientRect().top;
      }
    }
    if (JSON.stringify(position) === savedPosition) return;
    savedPosition = JSON.stringify(position);
    vscode.postMessage(Object.assign({ type: 'saveChatPosition' }, position));
  }

  function restoreChatPosition(log, position, waitForLayout = true) {
    if (position.atBottom) {
      log.scrollTop = log.scrollHeight;
      return;
    }
    const anchor = nodes.get(position.anchor)?.wrap;
    const top = anchor
      ? log.scrollTop + anchor.getBoundingClientRect().top - log.getBoundingClientRect().top + position.offset
      : position.top;
    log.scrollTop = top;
    if (waitForLayout && anchor && log.scrollTop + 1 < top) {
      // 画面外の発言が仮の高さだと末尾で丸められる。表示範囲の描画後にもう一度合わせる。
      positionLayoutRetry = position;
      requestAnimationFrame(() => requestAnimationFrame(() => {
        if (positionLayoutRetry !== position) return;
        positionLayoutRetry = undefined;
        if (isLogAtBottom(log)) restoreChatPosition(log, position, false);
        updateScrollNavigation();
      }));
    }
  }

  // 一番下から離れているときだけ「一番下へ」ボタンを出す
  function updateScrollToBottomVisibility() {
    el('scrollToBottom').hidden = isLogNearBottom(el('log'));
  }

  // 自分の発言だけを移動対象にする。会話項目の種類は増えても、表示用のuserクラスが
  // 付く要素だけを見るので、ツール出力や承認カードを誤って飛び越え先にしない。
  function userMessageNodes() {
    return Array.from(el('log').querySelectorAll('.item.user'));
  }

  function userMessageTarget(direction) {
    const top = el('log').scrollTop;
    const nodes = userMessageNodes();
    if (direction === 'previous') {
      for (let i = nodes.length - 1; i >= 0; i--) {
        if (nodes[i].offsetTop < top - 1) return nodes[i];
      }
      return undefined;
    }
    return nodes.find((node) => node.offsetTop > top + 1);
  }

  // 各方向に移動先があるときだけ出す。項目追加・ユーザー自身のスクロールのどちらでも
  // 再計算するため、先頭/末尾で押しても何も起きないボタンを残さない。
  function updateUserMessageNavigation() {
    el('previousUserMessage').hidden = userMessageTarget('previous') === undefined;
    el('nextUserMessage').hidden = userMessageTarget('next') === undefined;
  }

  function scrollToUserMessage(direction) {
    const target = userMessageTarget(direction);
    if (!target) return;
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    el('log').scrollTo({ top: target.offsetTop, behavior: reducedMotion ? 'auto' : 'smooth' });
  }

  /**
   * 外周の枠を黄色（バックグラウンド実行中）にするかを決める（Issue #905）。
   *
   * バックグラウンドターミナルが残っていれば黄。ただし応答中（赤）は優先で、
   * そのときは黄を付けない。
   *
   * セカンドオピニオンの実行中は条件に含めない（Issue #1244）。統括ページの
   * backgroundRunning列は拡張側のChatState（backgroundTerminalsのみ）から
   * 判定しており、webviewだけが知るセカンドオピニオンの実行状態を含められないため、
   * ここも合わせてバックグラウンドターミナルだけを条件にする。
   */
  function applyBackgroundRunning(busy) {
    document.body.classList.toggle('background-running', !busy && hasBackgroundTerminals);
  }

  function apply(state) {
    // リロード後にVSCodeがパネルを復元したとき、どのスレッドかを思い出すために保持する
    if (state.threadId) {
      patchState({
        threadId: state.threadId,
        limitAutoResumeId: state.limitAutoResumeStatus?.id,
      });
    }
    // 届かない・配列でない回（未知の状態）では前回の値を保つ（issue #291）
    if (Array.isArray(state.workspaceRoots)) {
      workspaceRoots = state.workspaceRoots;
    }
    sentTexts = state.items
      .filter((i) => i.kind === 'userMessage' && i.text.trim() !== '')
      .map((i) => i.text);
    applySettings(state.settings, state.planMode);
    const log = el('log');
    const restore = state.restore;
    const deferredRestore = el('deferredRestore');
    const loadDeferredRestore = el('loadDeferredRestore');
    const deferredRestoreMessage = el('deferredRestoreMessage');
    const restoreVisible = restore !== undefined;
    deferredRestore.hidden = !restoreVisible;
    if (restoreVisible) {
      const loading = restore.state === 'loading';
      // 無効にした瞬間にフォーカスが外れるので、その前に覚えておく（Issue #2338）
      if (loading && document.activeElement === loadDeferredRestore) restoreHadFocus = true;
      loadDeferredRestore.disabled = loading;
      loadDeferredRestore.textContent = loading
        ? '読み込み中…'
        : restore.state === 'failed'
          ? '会話を読み込む（再試行）'
          : '会話を読み込む';
      deferredRestoreMessage.textContent =
        restore.state === 'failed'
          ? '会話を読み込めませんでした: ' + (restore.message || '不明なエラー')
          : '会話はまだ読み込まれていません。必要なときに読み込んでください。';
    }
    const atBottom = isLogNearBottom(log);
    lastItems = state.items;
    syncItems(state.items);
    el('sessionCloseHint').hidden = state.showCloseHint !== true;
    // 承認カードは一時的なので作り直してよい（会話本文の選択は壊れない）。
    // ただしAskUserQuestionの選択状態はaskUserQuestionNodes（renderApproval）側で
    // 要素ごと使い回すため、解決済み（一覧から消えた）分だけここで掃除する
    const approvals = el('approvals');
    const pendingRequestIds = new Set(state.approvals.map((a) => String(a.requestId)));
    for (const key of [...askUserQuestionNodes.keys()]) {
      if (!pendingRequestIds.has(key)) askUserQuestionNodes.delete(key);
    }
    const approvalFocus = rememberApprovalFocus(approvals);
    approvals.replaceChildren();
    for (const approval of state.approvals) {
      const card = renderApproval(approval, state.items || []);
      card.dataset.requestId = String(approval.requestId);
      approvals.appendChild(card);
    }
    if (approvalFocus) focusWhenActive(() => approvalFocusTarget(approvals, approvalFocus));
    renderPrompts(state.prompts);

    renderTodos(state.todos);
    renderBackgroundTerminals(state.backgroundTerminals);
    queuedMessages = state.queued || [];
    renderQueue(queuedMessages, state.held);
    renderLimitAutoResumeStatus(state.limitAutoResumeStatus);
    renderAutoReplyActivity(state.autoReplyActivity);
    renderAutoHandoffWait(state.autoHandoffBackgroundWait);
    renderProcessSuspension(state.processSuspension);
    // 外周の枠色で状態を示す。赤=応答中、黄=応答終了後もバックグラウンド実行中、青=待機中
    document.body.classList.toggle('busy', !!state.busy);
    hasBackgroundTerminals = (state.backgroundTerminals || []).length > 0;
    applyBackgroundRunning(!!state.busy);
    el('stop').hidden = !state.busy;
    // 応答中でも送れる。既定では待ち行列に積むだけで応答は止まらない
    el('send').disabled = restoreVisible;
    el('input').disabled = restoreVisible;
    announceState(state);
    // 圧縮は新しいターンを起こす。応答中に重ねると割り込みになるため止める
    el('compact').disabled = !!state.busy;
    // インポートの確認要求も新しいターンを起こす（Claude Code画面のみ、issue #200）
    el('claudeImport').disabled = !!state.busy;
    // 要約も新しいターンを起こす（Claude Code画面のみ、issue #203）
    el('recap').disabled = !!state.busy;
    // 自動圧縮の確認・変更も新しいターンを起こす（Claude Code画面のみ、issue #201）
    const autocompactApplyButton = el('autocompactApply');
    if (autocompactApplyButton) autocompactApplyButton.disabled = !!state.busy;
    // /debugでの診断も新しいターンを起こす（Claude Code画面のみ、issue #205）。
    // 「デバッグログを開く」はCLIへ何も送らないローカル操作のため、応答中でも押せてよい
    const sendDebugCommandButton = el('sendDebugCommand');
    if (sendDebugCommandButton) sendDebugCommandButton.disabled = !!state.busy;
    applyPlanMode(state.planMode);
    applyAutoHandoff(state.autoHandoff);
    applyAutoHandoffAutoApprove(state.autoHandoffAutoApprove);
    applyAutoReply(state.autoReply);
    applyFastMode(state);
    renderAttachments(state.attachments);
    if (restoreHadFocus && (!restoreVisible || restore.state === 'failed')) {
      restoreHadFocus = false;
      const active = document.activeElement;
      if (active === document.body || active === loadDeferredRestore) {
        focusWhenActive(() => {
          if (!deferredRestore.hidden) return loadDeferredRestore;
          // 下書きか添付があるときに入力欄へ移すと、続けて押したEnterで送ってしまう
          const hasDraft = el('input').value !== '' || el('attachments').childElementCount > 0;
          return hasDraft ? log : el('input');
        });
      }
    }
    composerSend = state.composerSend;
    applyRequestInstructions(state.requestInstructions);
    renderComposerSend();
    applyLoop(state.loop);
    renderStatus(state);
    // todos/queue/backgroundTerminals等、#logと高さを取り合う兄弟要素の描画が
    // 全部済んでからでないと、#logの実際の最下部（clientHeight）が確定しない
    if (positionToRestore && nodes.size > 0) {
      restoreChatPosition(log, positionToRestore);
      positionToRestore = undefined;
    } else if (atBottom) {
      log.scrollTop = log.scrollHeight;
    }
    updateScrollToBottomVisibility();
    updateUserMessageNavigation();
    showUnread();
  }

  // 背面で解放されたタブでは、ready直後に会話の再描画を待つ。
  let unreadRequest;
  function showUnread() {
    if (!unreadRequest || document.hidden) return;
    if (Date.now() > unreadRequest.expires) {
      unreadRequest = undefined;
      return;
    }
    const { requestId, row } = unreadRequest;
    const node = row.kind === 'item' ? nodes.get(repeatedAnswers.get(row.id) ?? row.id)?.wrap :
      Array.from(el(row.kind === 'approval' ? 'approvals' : 'prompts').children)
        .find(card => card.dataset.requestId === row.id);
    if (!node || !node.getClientRects().length) return;
    node.scrollIntoView({ block: 'center' });
    unreadRequest = undefined;
    vscode.postMessage({ type: 'unreadShown', requestId });
  }

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) unreadRequest = undefined;
    else showUnread();
  });

  el('loadDeferredRestore').addEventListener('click', () => {
    vscode.postMessage({ type: 'resume' });
  });

  // いま添えている枚数。本文が空でも送れるかの判定に使う
  let attachmentCount = 0;
  let composerSend;
  /** 送る前にskillかモデルを選んでいる間か。この間は取り消せる。 */
  function isChoosingBeforeSend() {
    return composerSend?.phase === 'checkingSkill' || composerSend?.phase === 'choosingModel';
  }
  function renderComposerSend() {
    const phase = composerSend?.phase;
    const label = {
      checkingSkill: 'skillを選んでいます…',
      choosingModel: 'モデルを選んでいます…',
      sending: '送信中…',
      sent: '送信済み',
      cancelled: '取消済み（未送信）',
      failed: '送信を確認できませんでした',
    }[phase];
    const parts = label ? [label] : [];
    const choosing = isChoosingBeforeSend();
    if ((choosing || phase === 'sending') && composerSend.attachmentCount > 0) {
      parts.push('送信予定の添付 ' + composerSend.attachmentCount + '件');
    }
    if (el('input').value !== '') parts.push('下書きあり');
    if (attachmentCount > 0) parts.push('下書きの添付 ' + attachmentCount + '件');
    el('composerSendRow').hidden = parts.length === 0;
    const cancel = el('cancelSkillSelection');
    cancel.hidden = !choosing;
    cancel.textContent = phase === 'choosingModel' ? 'モデル選択を取り消す' : 'skill選択を取り消す';
    const status = el('composerSendStatus');
    const text = parts.join(' · ');
    if (status.textContent !== text) status.textContent = text;
  }

  /** 読み込めず範囲を選べなかった画像。状態を描き直しても理由が消えないよう控える。 */
  const unreadableImages = new Set();
  const UNREADABLE_IMAGE_NOTE = '読み込めないため範囲を選べません。全体を原寸で送る';

  /**
   * 送信前の添付。サムネイルを並べ、送る前に個別に取り消せるようにする。
   * 上限の判定は拡張機能側が持つ（両方に書くと片方だけ直したとき食い違う）。
   */
  function renderAttachments(list) {
    const box = el('attachments');
    const items = list || [];
    attachmentCount = items.length;
    box.hidden = items.length === 0;
    box.replaceChildren();

    for (const item of items) {
      const cell = document.createElement('div');
      cell.className = 'attachment';

      const image = document.createElement('img');
      image.src = item.dataUrl;
      image.alt = item.name;
      cell.appendChild(image);

      const label = document.createElement('span');
      label.className = 'name';
      label.textContent = item.name + ' ・ ' + item.size;
      label.title = item.name;
      cell.appendChild(label);

      // 何を送り、何を送らないかを常に出す（Issue #2341）
      const note = document.createElement('span');
      note.className = 'note';
      note.textContent = unreadableImages.has(item.dataUrl)
        ? UNREADABLE_IMAGE_NOTE
        : item.note || '全体を原寸で送る';
      cell.appendChild(note);

      const select = document.createElement('button');
      select.className = 'secondary';
      if (item.note) {
        select.textContent = '全体に戻す';
        select.addEventListener('click', () => {
          vscode.postMessage({ type: 'resetAttachment', id: item.id });
        });
      } else {
        select.textContent = '範囲を選ぶ';
        select.addEventListener('click', () => {
          openImageSelector(
            item,
            (message) => vscode.postMessage(message),
            () => {
              unreadableImages.add(item.dataUrl);
              note.setAttribute('role', 'alert');
              note.textContent = UNREADABLE_IMAGE_NOTE;
            },
          );
        });
      }
      cell.appendChild(select);

      const remove = document.createElement('button');
      remove.className = 'secondary';
      remove.textContent = '取り消す';
      remove.addEventListener('click', () => {
        vscode.postMessage({ type: 'removeAttachment', id: item.id });
      });
      cell.appendChild(remove);
      box.appendChild(cell);
    }
  }

  /** 画像を読み込んで拡張機能側へ渡す。形式と大きさの判定は向こうがやる。 */
  function offerFile(file) {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      vscode.postMessage({ type: 'attach', name: file.name || '', dataUrl: reader.result });
    };
    reader.readAsDataURL(file);
  }

  function offerFiles(files) {
    for (const file of files || []) {
      if (file && String(file.type).indexOf('image/') === 0) offerFile(file);
    }
  }

  /**
   * ドロップされたものを添付にする（issue #241）。
   *
   * 画像を1枚も取れなかったときは理由をホストへ渡す。黙って何も起きない状態にすると
   * 「ドロップがWebviewまで届いていない」のか「届いたが受け付けられなかった」のかを
   * 見分けられない。
   */
  function offerDropped(dataTransfer) {
    const files = (dataTransfer && dataTransfer.files) || [];
    let took = false;
    for (const file of files) {
      if (file && String(file.type).indexOf('image/') === 0) {
        offerFile(file);
        took = true;
      }
    }
    if (took) return;

    // 実体のあるファイルはfilesに入る。VS Codeのエクスプローラーなど画面内からの
    // ドラッグはパスだけをtext/uri-listに載せてくるため、両者を分けて理由にする
    const types = (dataTransfer && dataTransfer.types) || [];
    const hasUriList = Array.prototype.indexOf.call(types, 'text/uri-list') !== -1;
    const kind = files.length > 0 ? 'notImage' : hasUriList ? 'pathOnly' : 'empty';
    vscode.postMessage({ type: 'dropRejected', kind: kind });
  }

  // いまPlan modeか。押したときに反転させるため覚えておく
  let planMode = false;

  /** 計画ボタンの見た目。押されているかが常に分かるようにする。 */
  function applyPlanMode(on) {
    planMode = !!on;
    const button = el('planToggle');
    button.setAttribute('aria-pressed', planMode ? 'true' : 'false');
    button.className = planMode ? 'toggled' : 'secondary';
  }

  // いま自動引き継ぎがONか（Issue #1079）。押したときに反転させるため覚えておく
  let autoHandoff = false;

  /** 自動引き継ぎボタンの見た目。計画ボタンと同じく、押されているかが常に分かるようにする。 */
  function applyAutoHandoff(on) {
    autoHandoff = !!on;
    const button = el('autoHandoffToggle');
    if (!button) return;
    button.setAttribute('aria-pressed', autoHandoff ? 'true' : 'false');
    button.className = autoHandoff ? 'toggled' : 'secondary';
  }

  // いま自動引き継ぎの自動承認がONか（Issue #1350）。自動発火の引き継ぎだけが対象
  let autoHandoffAutoApprove = false;

  /** 自動承認ボタンの見た目。自動引き継ぎボタンと同じ流儀。 */
  function applyAutoHandoffAutoApprove(on) {
    autoHandoffAutoApprove = !!on;
    const button = el('autoHandoffAutoApproveToggle');
    if (!button) return;
    button.setAttribute('aria-pressed', autoHandoffAutoApprove ? 'true' : 'false');
    button.className = autoHandoffAutoApprove ? 'toggled' : 'secondary';
  }

  // いま自動返信がONか（Issue #1353）。押したときに反転させるため覚えておく
  let autoReply = false;

  /** 自動返信ボタンの見た目。自動引き継ぎボタンと同じく、押されているかが常に分かるようにする。 */
  function applyAutoReply(on) {
    autoReply = !!on;
    const button = el('autoReplyToggle');
    if (!button) return;
    button.setAttribute('aria-pressed', autoReply ? 'true' : 'false');
    button.className = autoReply ? 'toggled' : 'secondary';
  }

  // いまFast modeか（Claude Codeのみ）。押したときに反転させるため覚えておく
  let fastMode = false;

  /**
   * 高速ボタン（Fast mode）の見た目（issue #198）。
   *
   * state.fastMode が undefined のときはボタンごと隠す。Codex画面にはこの概念が無く、
   * Claude Code側でも initialize が fast_mode_state を返さない版があるため、
   * 「対応しない」と「オフ」を見た目でも区別する。
   */
  function applyFastMode(state) {
    const button = el('fastToggle');
    if (!button) return;
    const supported = state.fastMode !== undefined && state.fastMode !== null;
    button.hidden = !supported;
    if (!supported) return;

    fastMode = !!state.fastMode;
    button.setAttribute('aria-pressed', fastMode ? 'true' : 'false');
    button.className = fastMode ? 'toggled' : 'secondary';

    // 選んでいるモデルがFast modeを持たない場合は押させない（effortのセレクタと同じ扱い）
    const s = state.settings;
    const selected = s && s.models ? s.models.find((m) => m.slug === s.model) : undefined;
    const unsupportedModel = !!selected && selected.supportsFastMode === false;
    button.disabled = unsupportedModel;
    button.title = unsupportedModel
      ? 'このモデルはFast modeに対応していません'
      : '応答を速くします（Fast mode）';
  }

  // 自動返信が処理中の間だけ出す1行（Issue #1602）。文言はホスト側が決める
  function renderAutoReplyActivity(activity) {
    const node = el('autoReplyActivity');
    if (!node) return;
    const text = typeof activity === 'string' ? activity : '';
    node.hidden = text === '';
    node.textContent = text === '' ? '' : '自動返信: ' + text;
  }

  // 自動引き継ぎがバックグラウンド処理の終了だけを待っている間の1行（Issue #2004）。
  // 文言はHTML側に持つ。自動引き継ぎがOFFのときはホスト側が立てない
  function renderAutoHandoffWait(waiting) {
    const node = el('autoHandoffWait');
    if (!node) return;
    node.hidden = waiting !== true;
  }

  // 使っていないタブのCLIを終了している間の1行（Issue #1808）。Claude Codeのタブだけが送る
  const PROCESS_SUSPENSION_LABELS = {
    stopping: '使っていないためCLIを終了しています',
    suspended: '休止中（次の送信で再開）',
    resuming: 'CLIを再開しています',
    resumeFailed: '再開に失敗しました（新しい会話として始めるかを通知から選べます）',
  };
  function renderProcessSuspension(suspension) {
    const node = el('processSuspension');
    if (!node) return;
    const label =
      typeof suspension === 'string' && Object.prototype.hasOwnProperty.call(PROCESS_SUSPENSION_LABELS, suspension)
        ? PROCESS_SUSPENSION_LABELS[suspension]
        : '';
    node.hidden = label === '';
    node.textContent = label;
  }

  function renderLimitAutoResumeStatus(status) {
    const node = el('limitAutoResumeStatus');
    if (!node) return;
    const enabled = !!(status && status.enabled);
    node.hidden = !enabled;
    if (!enabled) return;
    if (status.suppressed) {
      // 設定はONのまま止まっている状態（Issue #1202）。待っているように見せない
      node.textContent =
        '上限解除後の自動続行: 中断したため停止中です。次に自分で送信すると再び有効になります';
      return;
    }
    if (status.awaitingResult) {
      node.textContent = '上限解除後の自動続行: 「続けて」を送信しました。上限状態を確認しています';
      return;
    }
    if (typeof status.scheduledAt === 'number') {
      const scheduledAt = new Date(status.scheduledAt).toLocaleString('ja-JP', {
        month: 'numeric',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      });
      node.textContent =
        '上限解除後の自動続行: 上限を検知しました。' + scheduledAt + 'に「続けて」を送信します';
      return;
    }
    node.textContent = '上限解除後の自動続行: ON（上限検知待ち）';
  }

  /**
   * 入力欄の下の一行。レート制限の消費率とコンテキスト残量は別物なので、
   * どちらの数字か分かる言葉を付けて並べる。
   */
  function renderStatus(state) {
    const status = el('status');
    status.replaceChildren();

    const bits = [];
    // 承認は常に見えるようにする（Shift+Tabで回すため。issue #13）。3段階のどれかに
    // 当てはまるならその表示名を、当てはまらないなら生の値をそのまま出す
    const settings = state.settings || {};
    const levelMeta = settings.approvalLevel ? APPROVAL_LEVEL_META[settings.approvalLevel] : undefined;
    const approval = levelMeta ? levelMeta.label : settings.approvalMode;
    bits.push('承認 ' + (approval ? approval : '既定'));
    if (state.planMode) bits.push('計画モード（ファイルは変更されません）');
    if (state.reviewing) bits.push('レビュー中は割り込めません');
    if (state.busy) bits.push('応答中…');
    const usageText = formatUsage(state.usage);
    if (usageText !== '') bits.push(usageText);
    const profileUsageText = formatProfileUsage(settings.profileUsage);
    if (profileUsageText !== '') bits.push(profileUsageText);
    if (bits.length > 0) status.appendChild(document.createTextNode(bits.join(' ・ ')));

    // CLIが通知した、実際に使っているmodel/effort（Issue #2016）。選択欄は設定値なので、
    // 実測値はここに並べる。設定値と違えば警告色にする
    const observed = settings.observed;
    if (observed && (observed.model || observed.effort)) {
      if (status.childNodes.length > 0) status.appendChild(document.createTextNode(' ・ '));
      const observedSpan = document.createElement('span');
      if (observed.mismatch) observedSpan.className = 'warn';
      observedSpan.textContent =
        '実測 ' +
        [observed.model, observed.effort].filter(Boolean).join(' / ') +
        (observed.mismatch ? '（設定と違います）' : '');
      observedSpan.title = 'CLIが通知した、実際に使っているmodel/effort';
      status.appendChild(observedSpan);
    }

    const context = formatContext(state.context);
    if (context) {
      if (status.childNodes.length > 0) status.appendChild(document.createTextNode(' ・ '));
      const span = document.createElement('span');
      if (context.low) span.className = 'warn';
      span.textContent = context.text;
      status.appendChild(span);
    }

    const cost = formatSessionCost(state.sessionCost);
    if (cost) {
      if (status.childNodes.length > 0) status.appendChild(document.createTextNode(' ・ '));
      const costSpan = document.createElement('span');
      costSpan.textContent = cost.text;
      costSpan.title = cost.title;
      status.appendChild(costSpan);
    }

    // セッション累計のトークン数（Codexのみ、issue #294）。Claude Codeのコストと同じ場所に
    // 並べるが、値が届いていない間は枠ごと出さない（0や-で「取れていない」と「本当に0」を
    // 混同させないため）
    const sessionTokens = formatSessionTokens(state.sessionTokens);
    if (sessionTokens) {
      if (status.childNodes.length > 0) status.appendChild(document.createTextNode(' ・ '));
      const tokensSpan = document.createElement('span');
      tokensSpan.textContent = sessionTokens.text;
      tokensSpan.title = sessionTokens.title;
      status.appendChild(tokensSpan);
    }

    // 自動圧縮の窓サイズ（issue #201）。まだ問い合わせていない間は state.autocompactWindow
    // 自体が無いため何も出さない（「自動」だと決め付けない）。コンテキスト残量のすぐ隣に
    // 置く（issue本文の置き場指定）
    const autocompact = formatAutocompactWindow(state.autocompactWindow);
    if (autocompact !== '') {
      if (status.childNodes.length > 0) status.appendChild(document.createTextNode(' ・ '));
      status.appendChild(document.createTextNode(autocompact));
    }

    // 追加クレジット（issue #204）。状態が取れているときは常に一言添える（受入基準
    // 「追加クレジットの状態が画面から分かる」）。基本のusage（レート制限の消費率）とは
    // 別の数字なので見出しを分ける
    const extraUsageText = formatExtraUsage(state.extraUsage);
    if (extraUsageText !== '') {
      if (status.childNodes.length > 0) status.appendChild(document.createTextNode(' ・ '));
      status.appendChild(document.createTextNode(extraUsageText));
    }

    // 上限に達している状態のときだけ、追加クレジットを要求する導線を出す（issue #204の
    // スコープ「フッターの使用量表示から導線を出す」）。extraUsage自体が取れなくても、
    // 既存のレート制限（state.usage.limited）が立っていれば導線だけは出す（受入基準
    // 「取れない場合は根拠を残し、コマンド送信の導線だけを提供する」）
    if (usageCreditsLimited(state)) {
      if (status.childNodes.length > 0) status.appendChild(document.createTextNode(' ・ '));
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'secondary';
      button.textContent = '追加クレジットを要求';
      button.title = '上限に達しています。/usage-creditsを送って設定・管理者への要求ができます';
      button.disabled = !!state.busy;
      button.addEventListener('click', () => vscode.postMessage({ type: 'usageCreditsRequest' }));
      status.appendChild(button);
    }

    // 畳んでいる間も状況が分かるよう、見出しには要点だけを添える（issue #1086）
    const statusSummary = el('statusSummary');
    if (statusSummary) {
      const brief = [];
      if (state.busy) brief.push('応答中…');
      if (context) brief.push(context.text);
      if (cost) brief.push(cost.text);
      // 上限だけは畳んでいても気づけるようにする。要求ボタン自体は開かないと押せない
      if (usageCreditsLimited(state)) brief.push('上限に達しています');
      statusSummary.textContent = brief.join(' ・ ');
    }
    // 出すものが何も無いときは見出しごと消す。畳める代わりに空の行が増えては本末転倒
    const statusBox = el('statusBox');
    if (statusBox) statusBox.hidden = status.childNodes.length === 0;
  }

  /**
   * 自動圧縮の窓サイズの表記（issue #201）。formatTokensはコンテキスト残量と同じ
   * 丸め方（k/M単位）を使い、見え方をそろえる。
   */
  function formatAutocompactWindow(win) {
    if (!win) return '';
    if (win.mode === 'auto') return '自動圧縮 自動';
    if (typeof win.tokens === 'number') return '自動圧縮 ' + formatTokens(win.tokens);
    return '';
  }

  // 追加クレジット（usage credits）の表記（issue #204）。CLIが返すdisabled_reasonの
  // うち、実測で確認できたものだけ日本語を当てる。未知の値はそのまま出す（増えても
  // 表示が消えないようにするため）
  const EXTRA_USAGE_DISABLED_REASON_LABEL = {
    out_of_credits: 'クレジット切れ',
  };

  function formatExtraUsage(extraUsage) {
    if (!extraUsage) return '';
    if (extraUsage.isEnabled) {
      return typeof extraUsage.utilization === 'number'
        ? '追加クレジット ' + Math.round(extraUsage.utilization) + '%'
        : '追加クレジット 有効';
    }
    const reason = extraUsage.disabledReason
      ? EXTRA_USAGE_DISABLED_REASON_LABEL[extraUsage.disabledReason] || extraUsage.disabledReason
      : '';
    return '追加クレジット 無効' + (reason ? '（' + reason + '）' : '');
  }

  // フッターから追加クレジットの要求導線を出す条件（issue #204のスコープ「上限に達し
  // ている状態のとき」）。基本プランのレート制限（five_hour/seven_day）到達か、追加
  // クレジット自体の月次上限到達のどちらか。extraUsageが取れていなくても、既存の
  // レート制限が立っていれば導線を出す（状態が取れない場合でも導線だけは残す）
  function usageCreditsLimited(state) {
    const rateLimited = !!(state.usage && state.usage.limited);
    const spendLimitReached = !!(state.extraUsage && state.extraUsage.spendLimitReached);
    return rateLimited || spendLimitReached;
  }

  // セッションのコスト（issue #37、/cost相当）。レート制限の消費率（usage）とも
  // コンテキスト残量（context）とも別の数字なので、見出しを分けて並べる。Claude Codeの
  // セッションでのみ値が届く（Codexでは常にundefinedのまま）。
  function formatSessionCost(cost) {
    if (!cost || typeof cost.totalCostUsd !== 'number') return undefined;
    const amount = cost.totalCostUsd.toFixed(4);
    const titleBits = ['見積りコスト（現在のセッション、USD）: $' + amount];
    if (cost.subscriptionType) {
      titleBits.push(
        'サブスクリプション(' + cost.subscriptionType +
          ')のため、実際の請求額ではなくAPI料金換算の見積もりです',
      );
    }
    if (cost.totalLinesAdded || cost.totalLinesRemoved) {
      titleBits.push('コード変更: +' + cost.totalLinesAdded + ' / -' + cost.totalLinesRemoved + ' 行');
    }
    if (typeof cost.capturedAt === 'number') {
      titleBits.push('取得時刻: ' + new Date(cost.capturedAt).toLocaleString('ja-JP'));
    }
    return { text: 'コスト $' + amount, title: titleBits.join(' / ') };
  }

  // セッション累計のトークン数（issue #294）。Codexには金額（コスト）を取得する経路が無い
  // ため、formatSessionCostに相当する表示としてトークン数を出す。値が数値で届いていない間は
  // undefinedを返し、呼び出し側で枠ごと出さない（0や-を出すと「取れていない」のか
  // 「本当に0」なのか区別できなくなるため）。
  function formatSessionTokens(tokens) {
    if (typeof tokens !== 'number') return undefined;
    const titleBits = [
      'このセッションの累計トークン数: ' + tokens.toLocaleString('ja-JP'),
      'Codexには金額（コスト）を取得する経路が無いため、代わりにトークン数を表示しています',
    ];
    return { text: '累計トークン ' + formatTokens(tokens), title: titleBits.join(' / ') };
  }

  /**
   * コンテキストの使用量。上限が判らないときは割合を出さない（作った数字を出さない）。
   * 値そのものが無ければ何も返さず、表示ごと消す。
   */
  function formatContext(context) {
    if (!context) return undefined;
    const used = formatTokens(context.usedTokens);
    if (context.remainingPercent === undefined) {
      return { text: 'コンテキスト ' + used, low: false };
    }
    return {
      text:
        'コンテキスト ' + used + '/' + formatTokens(context.contextWindow) +
        // 分母がauto-compactの上限なら、残量はauto-compactまでの残り（Issue #1747）
        (context.autoCompact ? '（自動圧縮まで残り' : '（残り') + context.remainingPercent + '%）',
      low: context.remainingPercent <= LOW_CONTEXT_PERCENT,
    };
  }

  function formatTokens(count) {
    if (typeof count !== 'number') return '?';
    if (count >= 1000000) return (count / 1000000).toFixed(1) + 'M';
    if (count >= 1000) return Math.round(count / 1000) + 'k';
    return String(count);
  }

  // ループが止まった理由の説明。止まったことに気付けるよう、次を始めるまで残す。
  const LOOP_STOP_LABEL = {
    done: '条件が成立しました',
    maxReached: '指定した回数を送り終えました',
    failed: '応答が失敗したため止めました',
    manual: '停止しました',
    interrupted: '手動の操作が入ったため止めました',
    // design.md §16.27、Issue #336。同じ応答が繰り返され進捗が無いまま停止した
    stalled: '同じ応答が繰り返されたため止めました',
    // design.md §16.8。ワークフローViewの「タスク停止」による停止。manual（この画面の
    // 停止ボタン）とは別の操作なので、LoopStopReason側で区別されている
    taskStopped: 'ワークフローから停止されました',
    // issue #891。エージェント自身が行き詰まりを申告した（応答の最終行が合図と完全一致）
    escalated: '解決できないと申告があったため止めました',
    // issue #957。Advisorが blocker を返した。escalated（評価役・Worker自身の申告）とは
    // 別の理由なので、文面でも言い分ける
    advised: 'Advisorから重大な指摘があったため止めました',
    conflicted: 'Advisorの重大な指摘と評価役の達成判定が食い違ったため止めました',
    // issue #891。時間上限に達した。判定はターンの完了時に行うため、実際に止まるのは上限を
    // 超えた直後のターン境界になる
    timedOut: '時間上限に達したため止めました',
  };

  ${COMPLETION_EVIDENCE_SOURCE}

  // ループ終了時の完了根拠（Issue #1380）。停止理由の文言（評価役などAIの判定を含む）とは
  // 別の欄に出す。拡張機能側が停止時と再確認の要求時に導き直して loopEvidence で送る。
  let loopEvidence = null;
  let loopEvidenceOpen = false;
  let loopStoppedShown = false;

  function renderLoopEvidence() {
    const box = el('loopEvidence');
    box.replaceChildren();
    if (!loopStoppedShown || !loopEvidence) {
      box.hidden = true;
      return;
    }
    box.hidden = false;
    box.appendChild(
      renderCompletionEvidence(loopEvidence, {
        open: loopEvidenceOpen,
        onToggle: (open) => {
          loopEvidenceOpen = open;
        },
        onRefresh: () => vscode.postMessage({ type: 'refreshLoopEvidence' }),
        onDraftFailure: APPROVAL_PROVIDER === 'codex' && el('input') ? draftVerificationFailure : undefined,
      }),
    );
  }

  function draftVerificationFailure(entry) {
    if (el('input').disabled) return;
    const lines = [
      '検証に失敗しました。失敗の原因を確認してください。',
      'コマンド: ' + entry.command,
    ];
    if (entry.criterionIds?.length) lines.push('受入基準: ' + entry.criterionIds.join(', '));
    if (entry.sourceHead) lines.push('検証対象SHA: ' + entry.sourceHead);
    if (entry.sourceDirtyStateId) lines.push('差分ID: ' + entry.sourceDirtyStateId);
    if (entry.failureLocations?.length) lines.push('失敗箇所: ' + entry.failureLocations.join(', '));
    if (entry.sourceMatch === 'mismatch' || entry.sourceMatch === 'changedDuringRun') {
      lines.push('検証時のソースと一致しないため再検証が必要です。');
    }
    if (entry.exitCode !== null) lines.push('終了コード: ' + entry.exitCode);
    if (entry.outputTail) lines.push('検証出力の末尾（参考情報）:', entry.outputTail);
    insertComposerText(lines.join('\\n'));
  }

  function insertComposerText(text) {
    const input = el('input');
    if (!input) return;
    const needsNewline = input.value.length > 0 && !input.value.endsWith('\\n');
    input.value = input.value + (needsNewline ? '\\n' : '') + text;
    saveComposerDraft();
    input.selectionStart = input.selectionEnd = input.value.length;
    input.focus();
  }

  function applyLoop(loop) {
    el('loopStart').disabled = !!(loop && loop.running) || goalDraftRequest !== undefined;
    const bar = el('loopBar');
    const stoppedShown = !!(loop && !loop.running && loop.stopReason);
    if (loopStoppedShown !== stoppedShown) {
      loopStoppedShown = stoppedShown;
      // 次のループを始めたら前のループの根拠は消す（停止時に改めて届く）
      if (!stoppedShown) {
        loopEvidence = null;
        loopEvidenceOpen = false;
      }
      renderLoopEvidence();
    }
    if (!loop || (!loop.running && !loop.stopReason)) {
      bar.hidden = true;
      el('loopStop').hidden = true;
      return;
    }

    bar.hidden = false;
    el('loopStop').hidden = !loop.running;
    const count = loop.iteration + '/' + loop.maxIterations + '回目';
    if (loop.running) {
      const bits = ['ループ ' + count];
      if (loop.condition) bits.push('条件: ' + loop.condition);
      el('loopProgress').textContent = bits.join(' ・ ');
      return;
    }
    el('loopProgress').textContent =
      'ループ終了（' + count + '）・' + (LOOP_STOP_LABEL[loop.stopReason] || loop.stopReason);
  }

  el('loopToggle').addEventListener('click', () => {
    const panel = el('loop');
    panel.hidden = !panel.hidden;
    if (!panel.hidden) el('loopContinue').focus();
    saveLoopDraftView();
  });

  el('loopStart').addEventListener('click', () => {
    const plan = {
      initialPrompt: el('loopInitial').value,
      continuePrompt: el('loopContinue').value,
      maxIterations: el('loopMax').value,
      // 時間上限（分、issue #891）。空なら拡張機能側で「時間では止めない」に丸められる
      maxDurationMinutes: el('loopMaxDuration').value,
      condition: el('loopCondition').value,
      // ゴール駆動ループ（issue #892）。目的と受入基準が両方揃っているときだけ、
      // 拡張機能側がゴール駆動として扱う
      goal: {
        purpose: el('loopGoalPurpose').value,
        acceptanceCriteria: el('loopGoalCriteria').value,
        constraints: el('loopGoalConstraints').value,
      },
    };
    const goalDriven = Boolean(
      plan.goal.purpose.trim() && plan.goal.acceptanceCriteria.trim(),
    );
    // ゴール駆動では2回目以降の指示文をEvaluatorの判定から組み立てるため、継続指示は要らない
    if (!goalDriven && !plan.continuePrompt.trim()) {
      // 一文からゴールを組み立てる（issue #958）。走らせるのは**ゴールの3欄も継続指示も
      // 空**のとき、つまり従来なら入力を促して止まっていた場合だけなので、既存のループの
      // 挙動は変わらない。1回目の指示が空なら材料が無いので、これまでどおり入力を促す。
      // 制約だけを書いた場合も走らせない。「1文字でも書いていたら自動生成しない」を
      // 一貫した契約にする——下書きは3欄すべてを入れ替えるため、片方だけ見て発動を
      // 決めると、見ていない欄に書かれた文が黙って消える（issue #961）
      const goalEmpty = goalFieldsEmpty(plan.goal);
      const canDraft =
        autoGoalEnabled && goalEmpty && plan.initialPrompt.trim() && goalDraftRequest === undefined;
      if (canDraft) {
        requestGoalDraft(plan.initialPrompt);
        return;
      }
      el('loopContinue').focus();
      return;
    }
    el('loop').hidden = true;
    saveLoopDraftView();
    vscode.postMessage({ type: 'loop/start', plan });
  });

  el('loopStop').addEventListener('click', () => vscode.postMessage({ type: 'loop/stop' }));

  /**
   * 組み立て中の下書き要求（issue #958、#961）。要求していないときは undefined。
   *
   * idと、要求した時点の入力の写しを持つ。二重に頼まないための札を兼ねるが、札だけでは
   * 足りない——待っている間に利用者が書いた文を、届いた下書きが黙って上書きしてしまう。
   */
  let goalDraftRequest = undefined;
  /** 要求ごとの通し番号。古い応答を捨てるために使う（issue #961）。 */
  let goalDraftSeq = 0;
  /** 準備ターンを使うか。拡張機能側の設定（agent.chat.loop.autoGoal.enabled）を反映する。 */
  let autoGoalEnabled = true;

  const loopDraftFields = [
    'loopInitial', 'loopContinue', 'loopMax', 'loopMaxDuration', 'loopCondition',
    'loopGoalPurpose', 'loopGoalCriteria', 'loopGoalConstraints',
  ];
  function saveLoopDraftView() {
    if (!RESTORE_HIDDEN_VIEW) return;
    const notice = el('loopGoalNotice');
    vscode.postMessage({
      type: 'saveLoopDraftView',
      values: loopDraftFields.map((id) => el(id).value),
      hidden: el('loop').hidden,
      goalOpen: el('loopGoalBox').open,
      request: goalDraftRequest,
      sequence: goalDraftSeq,
      notice: notice.hidden ? undefined : notice.textContent,
    });
  }
  function restoreLoopDraftView(view) {
    if (!view) return;
    loopDraftFields.forEach((id, index) => { el(id).value = view.values[index]; });
    el('loop').hidden = view.hidden;
    el('loopGoalBox').open = view.goalOpen;
    goalDraftRequest = view.request;
    goalDraftSeq = view.sequence;
    el('loopStart').disabled = goalDraftRequest !== undefined;
    if (view.notice !== undefined) showGoalNotice(view.notice);
  }
  el('loop').addEventListener('input', saveLoopDraftView);
  el('loopGoalBox').addEventListener('toggle', saveLoopDraftView);

  /** ゴールの3欄が全て空か（issue #961）。 */
  function goalFieldsEmpty(goal) {
    return !goal.purpose.trim() && !goal.acceptanceCriteria.trim() && !goal.constraints.trim();
  }

  /** 下書きの適用可否を決めるために比べる入力の写しを取る（issue #961）。 */
  function goalDraftSnapshot() {
    return {
      initialPrompt: el('loopInitial').value,
      purpose: el('loopGoalPurpose').value,
      acceptanceCriteria: el('loopGoalCriteria').value,
      constraints: el('loopGoalConstraints').value,
    };
  }

  /** 下書きの組み立てを頼む。押せるのは3欄が空のときだけなので、写しはその状態を指す。 */
  function requestGoalDraft(initialPrompt) {
    goalDraftSeq += 1;
    goalDraftRequest = { id: goalDraftSeq, before: goalDraftSnapshot() };
    el('loopStart').disabled = true;
    showGoalNotice('ゴールの下書きを組み立てています…');
    saveLoopDraftView();
    vscode.postMessage({ type: 'loop/planGoal', text: initialPrompt, id: goalDraftSeq });
  }

  function showGoalNotice(text) {
    el('loopGoalNotice').hidden = false;
    el('loopGoalNotice').textContent = text;
  }

  /** 要求した時点から入力が変わっていないか（issue #961）。 */
  function goalDraftInputUnchanged(before) {
    const now = goalDraftSnapshot();
    return (
      now.initialPrompt === before.initialPrompt &&
      now.purpose === before.purpose &&
      now.acceptanceCriteria === before.acceptanceCriteria &&
      now.constraints === before.constraints
    );
  }

  // Issue本文を材料にした下書きは自動開始しない（issue #962）。なぜ待たされるのかが
  // 分からないと、利用者は設定が効いていないと受け取る
  function goalDraftNotice(data) {
    if (data.start) {
      return 'ゴールの下書きでループを始めます';
    }
    if (data.provenance === 'external-issue') {
      return 'Issue本文を材料にしたため、内容を確認してから「開始」を押してください';
    }
    return 'ゴールの下書きを入れました。確認・修正して「開始」を押してください';
  }

  /**
   * 組み立てた下書きを3欄へ流し込む。**ここではループを始めない**（issue #958）。
   *
   * ゴールはループ全体の判定基準であり、外れたまま始めると最大200周ぶん外れる。人が読んで
   * 直してから開始ボタンを押す。確認を省く設定のときだけ、拡張機能側が start: true を付ける。
   *
   * 待っている間の編集を尊重する（issue #961）。3欄は組み立て中も編集でき、1回目の指示も
   * 変えられる。届いた下書きを無条件に入れると、利用者が自分で書いたゴールが消え、
   * confirm を切っているときは古い一文から作ったゴールでそのまま走り出す。入力が変わって
   * いたら**適用しない**。捨てる方を既定にするのは、下書きは作り直せるが、利用者が書いた
   * 文は復元できないため
   */
  function applyGoalDraft(data) {
    const request = goalDraftRequest;
    // 別の要求の応答、または要求していないのに届いた応答は捨てる。パネルを作り直した
    // 直後などに、前の要求の応答が遅れて届くことがある
    if (request === undefined || data.id !== request.id) {
      return;
    }
    goalDraftRequest = undefined;
    el('loopStart').disabled = false;
    if (!data.ok) {
      showGoalNotice(data.message || 'ゴールの下書きを作れませんでした');
      saveLoopDraftView();
      el('loopGoalPurpose').focus();
      return;
    }
    if (!goalDraftInputUnchanged(request.before)) {
      showGoalNotice('入力が変わったため、組み立てた下書きは反映しませんでした');
      saveLoopDraftView();
      return;
    }
    el('loopGoalPurpose').value = data.goal.purpose || '';
    el('loopGoalCriteria').value = data.goal.acceptanceCriteria || '';
    el('loopGoalConstraints').value = data.goal.constraints || '';
    showGoalNotice(goalDraftNotice(data));
    saveLoopDraftView();
    if (data.start) {
      el('loopStart').click();
      return;
    }
    el('loopGoalPurpose').focus();
  }

  // 1回のスクロールで、最下部への移動と発言間の移動の両方を更新する。
  // 個別のリスナーに分けると、高頻度のscrollイベントごとにDOM探索が重複する。
  function updateScrollNavigation() {
    updateScrollToBottomVisibility();
    updateUserMessageNavigation();
    saveChatPosition(el('log'));
  }
  el('log').addEventListener('scroll', updateScrollNavigation);
  el('previousUserMessage').addEventListener('click', () => scrollToUserMessage('previous'));
  el('nextUserMessage').addEventListener('click', () => scrollToUserMessage('next'));
  el('scrollToBottom').addEventListener('click', () => {
    const log = el('log');
    log.scrollTop = log.scrollHeight;
    updateScrollToBottomVisibility();
  });

  // 使用量の表記。Codexは消費率、Claude Codeは制限の種類とリセットまでの時間で示す。
  function formatUsage(usage) {
    if (!usage) return '';
    if (usage.usedPercent !== undefined) return '使用量 ' + Math.round(usage.usedPercent) + '%';

    const bits = [];
    if (usage.limitLabel) bits.push(usage.limitLabel + '制限');
    if (usage.limited) bits.push('到達');
    const resets = formatResetsIn(usage.resetsAt);
    if (resets !== '') bits.push('リセット ' + resets);
    return bits.join(' ');
  }

  // プロファイルの会話だけ。そのプロファイルの使用率（Issue #2427）。名前はホスト側で無害化済み
  function formatProfileUsage(view) {
    if (!view) return '';
    const label = 'プロファイル「' + view.name + '」';
    if (view.status === 'loginRequired') return label + ' 要ログイン';
    if (view.status === 'deleted') return label + ' 削除済み';
    if (view.status === 'failed') return label + ' 使用率を取得できません';
    if (view.status !== 'ok') return label + ' 使用率を取得中';
    const parts = [];
    if (typeof view.fiveHourPct === 'number') parts.push('5時間' + Math.round(view.fiveHourPct) + '%');
    if (typeof view.weeklyPct === 'number') parts.push('週' + Math.round(view.weeklyPct) + '%');
    if (parts.length === 0) return label + ' 使用率を取得中';
    let age = '';
    if (typeof view.readAt === 'number') {
      const minutes = Math.max(0, Math.round((Date.now() - view.readAt) / 60000));
      age = '（' + (minutes < 1 ? 'いま' : minutes + '分前') + '）';
    }
    return label + ' ' + parts.join('・') + age;
  }

  function formatResetsIn(resetsAtEpochSeconds) {
    if (typeof resetsAtEpochSeconds !== 'number') return '';
    const minutes = Math.round((resetsAtEpochSeconds * 1000 - Date.now()) / 60000);
    if (minutes <= 0) return 'まもなく';
    if (minutes < 60) return minutes + '分後';
    const hours = Math.round(minutes / 60);
    if (hours < 24) return hours + '時間後';
    return Math.round(hours / 24) + '日後';
  }

  // スラッシュで始まる行を書いている間だけ候補を出す。行の途中では邪魔しない
  function commandQuery(input) {
    const upto = input.value.slice(0, input.selectionStart);
    const line = upto.slice(upto.lastIndexOf('\\n') + 1);
    const m = /^\\/([\\w-]*)$/.exec(line);
    return m ? m[1] : undefined;
  }

  // @ で始まる語を書いている間だけファイル候補を出す。メールアドレスなどを邪魔しないよう、
  // 直前が行頭か空白のものだけを拾う
  function mentionQuery(input) {
    const upto = input.value.slice(0, input.selectionStart);
    const m = /(?:^|\\s)@([^\\s@]*)$/.exec(upto);
    return m ? m[1] : undefined;
  }

  function menuOpen() {
    return !el('commands').hidden;
  }

  function showCommands(query) {
    menuMode = 'command';
    matched = filterCommands(commands, query);
    renderMenu();
  }

  /** ファイル候補はホスト側で絞ってから届く。絞り込みの規則を2か所に持たないため */
  function showFiles(list) {
    menuMode = 'file';
    matched = list;
    renderMenu();
  }

  function renderMenu() {
    const box = el('commands');
    if (matched.length === 0) {
      box.hidden = true;
      return;
    }

    if (activeIndex >= matched.length) activeIndex = 0;
    box.hidden = false;
    box.replaceChildren();
    matched.forEach((item, index) => {
      const row = document.createElement('div');
      row.className = 'row' + (index === activeIndex ? ' active' : '');

      const name = document.createElement('span');
      name.className = 'name';
      const desc = document.createElement('span');
      desc.className = 'desc';

      if (menuMode === 'file') {
        // ファイル名を主、置き場所を従にする。同名のファイルを見分けられるように
        const path = String(item);
        const cut = path.lastIndexOf('/');
        name.textContent = cut < 0 ? path : path.slice(cut + 1);
        desc.textContent = cut < 0 ? '' : path.slice(0, cut);
      } else {
        name.textContent = '/' + item.name;
        desc.textContent = item.description || '';
      }

      row.appendChild(name);
      // 引数の書き方は名前と別の色で添える（issue #9）。無いコマンドでは要素ごと出さない
      if (menuMode !== 'file' && item.argumentHint) {
        const hint = document.createElement('span');
        hint.className = 'hint';
        hint.textContent = item.argumentHint;
        row.appendChild(hint);
      }
      row.appendChild(desc);
      row.addEventListener('mousedown', (e) => {
        e.preventDefault();
        acceptItem(index);
      });
      box.appendChild(row);
    });
    const active = box.querySelector('.row.active');
    if (active) active.scrollIntoView({ block: 'nearest' });
  }

  /**
   * いま打っているコマンドの引数ヒントを入力欄の下に出す（issue #9）。
   *
   * 候補一覧にもヒントは出るが、確定すると一覧が閉じる。書き方が要るのはむしろ
   * その後なので、打っている間ずっと見えるようにする。
   * 判定の規則はホスト側の hintForInput（src/provider/slashCommands.ts）と同じ。
   * テンプレートリテラルの中からは関数を呼べないため書き直している。両方を揃えること。
   */
  function renderArgumentHint() {
    const box = el('argumentHint');
    if (!box) return;
    const text = el('input').value;
    const line = text.slice(text.lastIndexOf('\\n') + 1);
    const space = line.indexOf(' ');
    let found;
    if (line.slice(0, 1) === '/' && space !== -1) {
      const name = line.slice(1, space);
      found = commands.find((c) => c.name === name && c.argumentHint);
    }
    box.hidden = !found;
    box.textContent = found ? '/' + found.name + ' ' + found.argumentHint : '';
  }

  /**
   * 行頭の ! を送信前に案内する（issue #5、Claude Code画面のみ）。
   *
   * 判定の規則はホスト側の routeInputMode（src/provider/inputModes.ts）と同じ。
   * テンプレートリテラルの中からは関数を呼べないため書き直している。両方を揃えること。
   */
  function renderInputModeHint() {
    const box = el('inputModeHint');
    if (!box || !SHOW_INPUT_MODE_HINTS) return;
    const line = el('input').value.trim();
    let text = '';
    if (line.indexOf('\\n') === -1) {
      if (line.slice(0, 1) === '!' && line.slice(1).trim() !== '') {
        text = 'シェルコマンドとしてターミナルへ入力します: ' + line.slice(1).trim();
      }
    }
    box.hidden = text === '';
    box.textContent = text;
  }

  function filterCommands(list, query) {
    const needle = String(query).toLowerCase();
    if (needle === '') return list.slice();
    const prefix = [];
    const partial = [];
    for (const command of list) {
      const name = command.name.toLowerCase();
      if (name.startsWith(needle)) prefix.push(command);
      else if (name.includes(needle)) partial.push(command);
    }
    return prefix.concat(partial);
  }

  function closeMenu() {
    el('commands').hidden = true;
    activeIndex = 0;
    menuMode = '';
  }

  /** 候補を確定して入力欄へ入れる。送信まではしない（引数を書き足せるように） */
  function acceptItem(index) {
    const item = matched[index];
    if (!item) return;
    const input = el('input');
    const upto = input.value.slice(0, input.selectionStart);
    const rest = input.value.slice(input.selectionStart);

    if (menuMode === 'file') {
      // @ は候補を出す引き金なので消す。CLIへはただの相対パスとして渡す
      const at = upto.lastIndexOf('@');
      if (at < 0) return;
      const inserted = String(item) + ' ';
      input.value = input.value.slice(0, at) + inserted + rest;
      input.selectionStart = input.selectionEnd = at + inserted.length;
    } else {
      const lineStart = upto.lastIndexOf('\\n') + 1;
      const inserted = '/' + item.name + ' ';
      input.value = input.value.slice(0, lineStart) + inserted + rest;
      input.selectionStart = input.selectionEnd = lineStart + inserted.length;
    }

    saveComposerDraft();
    closeMenu();
    // 候補が閉じた後こそ書き方が要る。確定した時点でヒントへ切り替える（issue #9）
    renderArgumentHint();
    input.focus();
  }

  function send() {
    const input = el('input');
    const text = input.value;
    // 画像だけ送るのも許す。本文が無くても添付があれば送る意味がある
    if (!text.trim() && attachmentCount === 0) return;
    input.value = '';
    saveComposerDraft();
    renderArgumentHint();
    renderInputModeHint();
    resetHistory();
    el('sessionCloseHint').hidden = true;
    vscode.postMessage({ type: 'send', text });
  }

  // 入力欄の履歴。この会話の自分の発言を新しい順にたどる。
  // -1 は「履歴に入っていない（編集中）」状態。
  let historyIndex = -1;
  let draft = '';

  // 直前の操作が履歴移動そのものだったか（issue #698）。連続で上下を押している間は
  // キャレットが末尾にあっても履歴をたどり続ける。文字入力やクリックが挟まると降りる。
  let historyNavigating = false;

  function resetHistory() {
    historyIndex = -1;
    draft = '';
    historyNavigating = false;
  }

  function historyEntries() {
    return sentTexts.slice().reverse();
  }

  /**
   * キャレットが入力全体の先頭にあるか（issue #698）。行頭ではなく全体の先頭で判定する。
   * 1行目の途中で上を押したときは既定動作に任せ、キャレットが先頭へ寄るだけにする。
   * 折り返された長い行でも視覚行ではなくキャレット位置で決まるため、途中で履歴へ飛ばない。
   */
  function atInputStart(input) {
    return input.selectionStart === 0 && input.selectionEnd === 0;
  }

  /** キャレットが入力全体の末尾にあるか（issue #698）。atInputStartの対称。 */
  function atInputEnd(input) {
    const end = input.value.length;
    return input.selectionStart === end && input.selectionEnd === end;
  }

  function applyHistory(input, index) {
    historyIndex = index;
    const entries = historyEntries();
    input.value = index === -1 ? draft : entries[index];
    saveComposerDraft();
    // 呼び出した直後に続きを書けるよう末尾へ置く
    input.selectionStart = input.selectionEnd = input.value.length;
  }

  function stepHistory(input, direction) {
    const entries = historyEntries();
    if (entries.length === 0) return false;

    if (direction < 0) {
      if (historyIndex === -1) draft = input.value;
      if (historyIndex + 1 >= entries.length) return false;
      applyHistory(input, historyIndex + 1);
      historyNavigating = true;
      return true;
    }

    if (historyIndex === -1) return false;
    applyHistory(input, historyIndex - 1);
    historyNavigating = true;
    return true;
  }

  el('send').addEventListener('click', send);
  // 確認は拡張機能側で出す。会話の内容を不可逆に変えるため、押しただけでは実行しない
  el('compact').addEventListener('click', () => vscode.postMessage({ type: 'compact' }));
  // 他エージェントからの設定インポート（issue #200）。確認は拡張機能側で出す
  el('claudeImport').addEventListener('click', () =>
    vscode.postMessage({ type: 'claudeImport' }),
  );
  // 会話の1行要約（issue #203）。壊れる操作ではないため確認は無く、押すとそのまま送る
  el('recap').addEventListener('click', () => vscode.postMessage({ type: 'recap' }));
  // 自動圧縮の窓サイズ（issue #201）。Codex画面には要素ごと無い（showAutocompactが
  // falseだと設定行に描画されない）ため、Fast modeと同じくnullを許して素通しする。
  // 入力欄が空欄なら現在値の問い合わせ、値があれば変更として拡張機能側で分岐する
  // （streamSession.tsのsetAutocompactWindow参照）。壊れる操作ではないため確認は無い
  const autocompactApplyButton = el('autocompactApply');
  if (autocompactApplyButton) {
    autocompactApplyButton.addEventListener('click', () => {
      const input = el('autocompactInput');
      vscode.postMessage({ type: 'autocompactWindow', window: input ? input.value : '' });
    });
  }
  // CLI側のデバッグログ（issue #205）。Codex画面には要素ごと無い（showDebugがfalseだと
  // 設定行に描画されない）ため、自動圧縮と同じくnullを許して素通しする。
  // 「デバッグログを開く」はCLIへ何も送らないため確認は無く、押すとそのまま拡張機能側へ
  // 依頼する（実際にファイルを開けるかは拡張機能側で判定する）。「/debugで診断」は実モデルが
  // 動き課金されるため、拡張機能側で確認してから送る
  const openDebugLogButton = el('openDebugLog');
  if (openDebugLogButton) {
    openDebugLogButton.addEventListener('click', () =>
      vscode.postMessage({ type: 'openDebugLog' }),
    );
  }
  const sendDebugCommandButton = el('sendDebugCommand');
  if (sendDebugCommandButton) {
    sendDebugCommandButton.addEventListener('click', () =>
      vscode.postMessage({ type: 'debugCommand' }),
    );
  }
  // 見た目は状態が返ってきてから変える。押した瞬間に変えると、失敗したとき嘘になる
  el('planToggle').addEventListener('click', () =>
    vscode.postMessage({ type: 'planMode', on: !planMode }),
  );
  // Fast mode（issue #198）。計画ボタンと同じく、見た目は状態が返ってきてから変える
  el('fastToggle').addEventListener('click', () =>
    vscode.postMessage({ type: 'fastMode', on: !fastMode }),
  );
  // 自動引き継ぎ（Issue #1079）。これも見た目は状態が返ってきてから変える
  const autoHandoffButton = el('autoHandoffToggle');
  if (autoHandoffButton) {
    autoHandoffButton.addEventListener('click', () =>
      vscode.postMessage({ type: 'autoHandoff', on: !autoHandoff }),
    );
  }
  // 自動引き継ぎの自動承認（Issue #1350）。自動発火のときだけ確認を省く設定
  const autoHandoffAutoApproveButton = el('autoHandoffAutoApproveToggle');
  if (autoHandoffAutoApproveButton) {
    autoHandoffAutoApproveButton.addEventListener('click', () =>
      vscode.postMessage({ type: 'autoHandoffAutoApprove', on: !autoHandoffAutoApprove }),
    );
  }

  // 自動返信（Issue #1353）。これも見た目は状態が返ってきてから変える
  const autoReplyButton = el('autoReplyToggle');
  if (autoReplyButton) {
    autoReplyButton.addEventListener('click', () =>
      vscode.postMessage({ type: 'autoReply', on: !autoReply }),
    );
  }

  // 引き継ぎのコスト方針（Issue #1214）。トグルではなくホスト側のQuickPickを開くだけなので、
  // ここでは見た目を持たない
  const handoffPresetButton = el('handoffPresetPicker');
  if (handoffPresetButton) {
    handoffPresetButton.addEventListener('click', () =>
      vscode.postMessage({ type: 'handoffCostPreset' }),
    );
  }

  // Codexは対象をQuickPickで選ばせるためホストへ委ねる。Claude Codeはコマンドとして
  // そのまま送る（CLI側が対話で対象を聞く）
  el('localReview').addEventListener('click', () => vscode.postMessage({ type: 'localReview' }));

  el('review').addEventListener('click', () => {
    if (REVIEW.mode === 'command') {
      // 書きかけの依頼のために置いた指定（issue #2340）を、ボタンの送信で使わない
      vscode.postMessage({ type: 'send', text: '/' + REVIEW.commandName, fromButton: true });
      return;
    }
    vscode.postMessage({ type: 'review' });
  });

  // 会話全体の取り出し（issue #25）。Markdownの組み立て・コピー・保存・生テキスト表示は
  // すべて拡張機能側で行う（巨大な会話でもWebviewの描画スレッドを固まらせないため）
  el('exportTranscript').addEventListener('click', () =>
    vscode.postMessage({ type: 'exportTranscript' }),
  );

  // ワークフローの導線（issue #250）。この会話とは独立した全体の操作なので、
  // 応答中でも押せるまま（送信中に無効化する要素の一覧には入れない）にしてある
  el('workflowMenu').addEventListener('click', () =>
    vscode.postMessage({ type: 'workflowMenu' }),
  );
  el('teamWorkflow').addEventListener('click', () =>
    vscode.postMessage({ type: 'teamWorkflow' }),
  );
  el('workflowView').addEventListener('click', () =>
    vscode.postMessage({ type: 'workflowView' }),
  );
  el('missionControl').addEventListener('click', () =>
    vscode.postMessage({ type: 'missionControl' }),
  );
  el('forgeHub').addEventListener('click', () =>
    vscode.postMessage({ type: 'forgeHub' }),
  );
  el('orchestratorMode').addEventListener('click', () =>
    vscode.postMessage({ type: 'orchestratorMode' }),
  );
  el('openProgress').addEventListener('click', () =>
    vscode.postMessage({ type: 'openProgress' }),
  );
  el('handoffToNewSession').addEventListener('click', () =>
    vscode.postMessage({ type: 'handoffToNewSession' }),
  );
  el('secondOpinion').addEventListener('click', () =>
    vscode.postMessage({ type: 'secondOpinion' }),
  );
  el('debate').addEventListener('click', () =>
    vscode.postMessage({ type: 'debate', text: el('input').value }),
  );
  el('docReview').addEventListener('click', () => vscode.postMessage({ type: 'docReview' }));
  el('reconsider').addEventListener('click', () => vscode.postMessage({ type: 'reconsider' }));
  el('webGptDiscussion').addEventListener('click', () =>
    vscode.postMessage({ type: 'webGptDiscussion' }),
  );
  el('turnSummaryToggle').addEventListener('click', () =>
    vscode.postMessage({ type: 'toggleTurnSummary' }),
  );

  function applyTurnSummaryEnabled(enabled) {
    const button = el('turnSummaryToggle');
    const action = enabled ? '無効にする' : '有効にする';
    button.setAttribute('aria-pressed', String(enabled));
    button.setAttribute('aria-label', 'ターン要約を' + action);
    button.querySelector('.composerOverflowLabel').textContent = 'ターン要約を' + action;
  }

  el('prosConsToggle').addEventListener('click', () =>
    vscode.postMessage({ type: 'toggleProsCons' }),
  );

  // メリデメ説明（issue #1474）。ターン要約と同じ形のトグル
  function applyProsConsEnabled(enabled) {
    const button = el('prosConsToggle');
    const action = enabled ? '無効にする' : '有効にする';
    button.setAttribute('aria-pressed', String(enabled));
    button.setAttribute('aria-label', 'メリデメ説明を' + action);
    button.querySelector('.composerOverflowLabel').textContent = 'メリデメ説明を' + action;
  }

  // 任意指示の依頼単位の指定（issue #2340）。文言と、押したときに置く値はホストが組み立てる
  const requestInstructionButtons = { prosCons: 'requestProsCons', turnSummary: 'requestTurnSummary' };
  let requestInstructions;
  for (const key of Object.keys(requestInstructionButtons)) {
    el(requestInstructionButtons[key]).addEventListener('click', () => {
      if (!requestInstructions) return;
      const value = requestInstructions.actions[key].value;
      vscode.postMessage({ type: 'setRequestInstruction', key, value });
    });
  }

  function applyRequestInstructions(view) {
    if (!view) return;
    requestInstructions = view;
    const hint = el('requestInstructionsHint');
    hint.textContent = view.hint;
    hint.hidden = view.hint === '';
    for (const key of Object.keys(requestInstructionButtons)) {
      const button = el(requestInstructionButtons[key]);
      const label = view.actions[key].label;
      button.setAttribute('aria-label', label);
      button.querySelector('.composerOverflowLabel').textContent = label;
    }
  }

  el('endSummaryToggle').addEventListener('click', () =>
    vscode.postMessage({ type: 'toggleEndSummary' }),
  );

  // 要約エージェント（issue #1473）。ターン要約と同じ形のトグル
  function applyEndSummaryEnabled(enabled) {
    const button = el('endSummaryToggle');
    const action = enabled ? '無効にする' : '有効にする';
    button.setAttribute('aria-pressed', String(enabled));
    button.setAttribute('aria-label', '要約エージェントを' + action);
    button.querySelector('.composerOverflowLabel').textContent = '要約エージェントを' + action;
  }

  el('loopEngineeringToggle').addEventListener('click', () =>
    vscode.postMessage({ type: 'toggleLoopEngineering' }),
  );

  // ループエンジニアリングモード（issue #891）。ターン要約と同じ形のトグルだが、
  // 効く相手は手動で送る発言ではなくループが送る指示
  function applyLoopEngineeringEnabled(enabled) {
    const button = el('loopEngineeringToggle');
    const action = enabled ? '無効にする' : '有効にする';
    button.setAttribute('aria-pressed', String(enabled));
    button.setAttribute('aria-label', 'ループエンジニアリングを' + action);
    button.querySelector('.composerOverflowLabel').textContent = 'ループエンジニアリングを' + action;
  }

  el('loopAdvisorToggle').addEventListener('click', () =>
    vscode.postMessage({ type: 'toggleLoopAdvisor' }),
  );

  // ループのAdvisor（issue #957）の有効・無効。ループエンジニアリングと同じ形のトグルだが、
  // 切り替えるのは送信テキストではなく、毎ターン別のAIを呼ぶかどうか（issue #994）
  function applyLoopAdvisorEnabled(enabled) {
    const button = el('loopAdvisorToggle');
    const action = enabled ? '無効にする' : '有効にする';
    button.setAttribute('aria-pressed', String(enabled));
    button.setAttribute('aria-label', 'ループAdvisorを' + action);
    button.querySelector('.composerOverflowLabel').textContent = 'ループAdvisorを' + action;
  }

  const limitAutoResumeToggle = el('limitAutoResumeToggle');
  if (limitAutoResumeToggle) {
    limitAutoResumeToggle.addEventListener('click', () =>
      vscode.postMessage({ type: 'toggleLimitAutoResume' }),
    );
  }

  function applyLimitAutoResumeEnabled(enabled) {
    const button = el('limitAutoResumeToggle');
    if (!button) return;
    const action = enabled ? '無効にする' : '有効にする';
    button.setAttribute('aria-pressed', String(enabled));
    button.setAttribute('aria-label', '上限解除後に自動続行を' + action);
    button.querySelector('.composerOverflowLabel').textContent = '上限解除後に自動続行を' + action;
    renderLimitAutoResumeStatus({ enabled: enabled });
  }

  // アカウントの自動切り替え。Claude Code画面だけにあるボタンで、ユーザー設定を共有する
  const claudeAutoSwitchToggle = el('claudeAutoSwitchToggle');
  if (claudeAutoSwitchToggle) {
    claudeAutoSwitchToggle.addEventListener('click', () =>
      vscode.postMessage({ type: 'toggleClaudeAutoSwitch' }),
    );
  }

  function applyClaudeAutoSwitchEnabled(enabled) {
    const button = el('claudeAutoSwitchToggle');
    if (!button) return;
    const action = enabled ? '無効にする' : '有効にする';
    button.setAttribute('aria-pressed', String(enabled));
    button.setAttribute('aria-label', 'アカウント自動切り替えを' + action);
    button.querySelector('.composerOverflowLabel').textContent = 'アカウント自動切り替えを' + action;
  }

  // Reflexモード（issue #1455）の親スイッチ。共通の設定なので、表示はホストが読み直した
  // 実効値で揃える（押した会話以外のタブにも届く）
  el('reflexToggle').addEventListener('click', () =>
    vscode.postMessage({ type: 'toggleReflex' }),
  );

  // 作業の変わり目でのmodelとeffortの切り替え（Issue #2844）
  el('taskProfileToggle').addEventListener('click', () =>
    vscode.postMessage({
      type: 'setTaskProfile',
      enabled: el('taskProfileToggle').getAttribute('aria-checked') !== 'true',
    }),
  );

  // この会話だけ任意の補助処理を止める（Issue #2337）
  el('lowResourceToggle').addEventListener('click', () =>
    vscode.postMessage({
      type: 'setLowResource',
      enabled: el('lowResourceToggle').getAttribute('aria-checked') !== 'true',
    }),
  );

  el('skillConfirmToggle').addEventListener('click', () =>
    vscode.postMessage({
      type: 'setSkillConfirmBeforeSend',
      enabled: el('skillConfirmToggle').getAttribute('aria-checked') !== 'true',
    }),
  );

  function applyReflexEnabled(enabled) {
    const button = el('reflexToggle');
    const action = enabled ? '無効にする' : '有効にする';
    button.setAttribute('aria-pressed', String(enabled));
    button.setAttribute('aria-label', 'Reflexモードを' + action);
    button.querySelector('.composerOverflowLabel').textContent = 'Reflexモードを' + action;
  }

  el('favoriteToggle').addEventListener('click', () =>
    vscode.postMessage({ type: 'toggleFavorite' }),
  );

  // 前のセッションがある会話の帯（Issue #2742）。世代番号は、最初の会話まで確かめられたときだけ届く
  function applyLineageOrigin(origin) {
    const known = origin !== null && typeof origin === 'object';
    el('lineageBanner').hidden = !known;
    if (!known) return;
    const label = origin.kind === 'fork' ? '分岐した会話' : '引き継いだ会話';
    el('lineageGeneration').textContent =
      typeof origin.generation === 'number' ? origin.generation + '世代目（' + label + '）' : label;
    // 前の会話の題名（Issue #2810）。長ければCSSで切り、全文はツールチップに出す
    const title = typeof origin.parentTitle === 'string' ? origin.parentTitle : '';
    const parent = el('lineageParentTitle');
    parent.hidden = title === '';
    parent.textContent = title === '' ? '' : '前の会話: ' + title;
    parent.title = title;
  }
  el('lineageParent').addEventListener('click', () =>
    vscode.postMessage({ type: 'openLineage', focus: 'parent' }),
  );
  el('lineageAll').addEventListener('click', () =>
    vscode.postMessage({ type: 'openLineage', focus: 'current' }),
  );

  // お気に入り（Issue #1366）。スレッドがまだ始まっていない間は拡張側から
  // favorite: nullが届き、ボタン自体を隠す。以後は真偽値で表示・ラベルを切り替える
  function applyFavorite(favorite) {
    const button = el('favoriteToggle');
    if (favorite === null) {
      button.hidden = true;
      return;
    }
    button.hidden = false;
    const label = favorite ? '後で実施から外す' : '後で実施に追加';
    button.setAttribute('aria-pressed', String(favorite));
    button.setAttribute('aria-label', label);
    button.querySelector('.composerOverflowLabel').textContent = label;
  }

  /**
   * アイコン列の「…」メニューの開閉（issue #296）。畳んだボタンはcomposerIconRowの
   * 中に実体をそのまま置いてあり、hidden属性で表と行き来させているだけなので、
   * 応答中のdisabled切替・state更新によるhidden切替（fastToggle等、applyFastMode
   * 参照）はこのブロックを触らずとも既存のコードのままどちら側でも効く。
   */
  const composerOverflow = el('composerOverflow');
  const composerOverflowToggle = el('composerOverflowToggle');
  const composerOverflowMenu = el('composerOverflowMenu');

  /** 隠していない（=いま押せる）メニュー項目だけを、DOM順のまま返す。 */
  function overflowMenuItems() {
    return Array.prototype.filter.call(composerOverflowMenu.querySelectorAll('button'), (b) => !b.hidden);
  }

  function closeOverflowMenu(focusToggle) {
    if (composerOverflowMenu.hidden) return;
    composerOverflowMenu.hidden = true;
    composerOverflowToggle.setAttribute('aria-expanded', 'false');
    if (focusToggle) composerOverflowToggle.focus();
    // 開いている間は見送っていた測り直しを、閉じたこの時点で反映する（issue #1086）
    scheduleComposerIconsReflow();
  }

  /**
   * 「…」の上下でより広い側へ開き、表示可能な高さだけをメニューのスクロール領域にする。
   * 入力欄が画面下部にあっても、項目数が増えて画面外へ伸びないようにする。
   */
  function positionOverflowMenu() {
    const rect = composerOverflowToggle.getBoundingClientRect();
    const gap = 8;
    const above = Math.max(0, rect.top - gap);
    const below = Math.max(0, window.innerHeight - rect.bottom - gap);
    const openUpward = above >= below;

    composerOverflowMenu.style.top = openUpward ? 'auto' : '100%';
    composerOverflowMenu.style.bottom = openUpward ? '100%' : 'auto';
    composerOverflowMenu.style.marginTop = openUpward ? '0' : '4px';
    composerOverflowMenu.style.marginBottom = openUpward ? '4px' : '0';
    composerOverflowMenu.style.maxHeight = Math.max(0, openUpward ? above : below) + 'px';
  }

  function openOverflowMenu() {
    positionOverflowMenu();
    composerOverflowMenu.hidden = false;
    composerOverflowToggle.setAttribute('aria-expanded', 'true');
    const items = overflowMenuItems();
    if (items.length > 0) items[0].focus();
  }

  composerOverflowToggle.addEventListener('click', () => {
    if (composerOverflowMenu.hidden) {
      openOverflowMenu();
    } else {
      closeOverflowMenu(false);
    }
  });

  // メニュー内はTab/矢印キーで移動し、端で折り返す（フォーカスがメニュー外へ逃げない）。
  // Escapeは閉じてトグルボタンへフォーカスを戻す
  composerOverflowMenu.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      closeOverflowMenu(true);
      return;
    }
    const items = overflowMenuItems();
    if (items.length === 0) return;
    const index = items.indexOf(document.activeElement);
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      items[(index + 1 + items.length) % items.length].focus();
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      items[(index - 1 + items.length) % items.length].focus();
      return;
    }
    if (e.key === 'Tab') {
      // 最後の項目でTab・最初の項目でShift+Tabを押されたら折り返す。それ以外は
      // ブラウザ標準のTab移動に任せてよい（項目同士の間はメニュー内にとどまる）
      if (e.shiftKey && index <= 0) {
        e.preventDefault();
        items[items.length - 1].focus();
      } else if (!e.shiftKey && index >= items.length - 1) {
        e.preventDefault();
        items[0].focus();
      }
    }
  });

  // 項目を押したら閉じる（トグル系も含め、他の操作に進めるよう他のメニューUIと揃える）
  composerOverflowMenu.addEventListener('click', (e) => {
    if (e.target.closest('button')) closeOverflowMenu(false);
  });

  // メニュー外クリックで閉じる
  document.addEventListener('click', (e) => {
    if (!composerOverflowMenu.hidden && !composerOverflow.contains(e.target)) {
      closeOverflowMenu(false);
    }
  });

  window.addEventListener('resize', () => {
    if (!composerOverflowMenu.hidden) positionOverflowMenu();
  });

  /**
   * アイコン列の自動オーバーフロー（issue #1086）。#composerIconRowは折り返さない
   * 1段に固定してあるため、幅が足りなくなった分は実行時に「…」メニューへ移す。移すのは
   * ボタン要素そのもの（複製しない）なので、idもイベント配線も、応答中のdisabled切替や
   * hiddenの出し入れもそのまま効く。表へ返す対象は描画時に表にあったボタン
   * （composerIconRowOrder）だけで、設定で初めからメニューに置いたボタンは動かさない。
   */
  const composerIconRow = el('composerIconRow');

  /** 描画時点の並び。表へ戻すときはこの順に置き直す。 */
  const composerIconRowOrder = composerIconRow
    ? Array.prototype.filter.call(
        composerIconRow.children,
        (node) => node.tagName === 'BUTTON' && node !== composerOverflowToggle,
      )
    : [];

  let reflowingComposerIcons = false;
  let composerIconsReflowQueued = false;

  /**
   * アイコン列が幅からはみ出しているか。行にoverflowを指定すると「…」メニューまで
   * 切り取られてしまうため、CSSのスクロール量ではなく各要素の右端で判定する。
   */
  function composerIconRowOverflowing() {
    const rowRight = composerIconRow.getBoundingClientRect().right;
    let maxRight = 0;
    for (const node of composerIconRow.children) {
      if (node.hidden) continue;
      const rect = node.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) continue;
      if (rect.right > maxRight) maxRight = rect.right;
    }
    return maxRight > rowRight + 1;
  }

  /**
   * 「…」メニューへ移したボタンを、描画時の並びの位置へ戻す。自分より後ろで表に残って
   * いる最初のボタンの前へ入れれば、並びは元のままになる（誰も残っていなければ「…」の前）。
   */
  function restoreComposerIcon(button) {
    const index = composerIconRowOrder.indexOf(button);
    let anchor = composerOverflow;
    for (let i = index + 1; i < composerIconRowOrder.length; i++) {
      const next = composerIconRowOrder[i];
      if (next.parentNode === composerIconRow) {
        anchor = next;
        break;
      }
    }
    button.removeAttribute('role');
    composerIconRow.insertBefore(button, anchor);
  }

  function reflowComposerIcons() {
    if (!composerIconRow || reflowingComposerIcons) return;
    // 開いている間に項目が動くと押し間違える。閉じたときに測り直す
    if (!composerOverflowMenu.hidden) return;
    reflowingComposerIcons = true;
    // DOMから外して入れ直すとフォーカスは外れる。測り直しのたびにフォーカスが飛ぶと
    // キーボード操作の最中に行き先を見失うため、動かしたあとに戻せるなら戻す
    const focused = document.activeElement;
    try {
      composerOverflow.hidden = false;
      // いったん全部を元の並びで表へ戻し、そのうえで入りきらない分を測り直す。
      // 動かすのは実際にメニューにあるボタンだけにして、表に留まる分は触らない
      for (const button of composerIconRowOrder) {
        if (button.parentNode !== composerIconRow) restoreComposerIcon(button);
      }
      let guard = composerIconRowOrder.length;
      while (composerIconRowOverflowing() && guard-- > 0) {
        const rest = composerIconRowOrder.filter(
          (button) => !button.hidden && button.parentNode === composerIconRow,
        );
        if (rest.length === 0) break;
        const button = rest[rest.length - 1];
        button.setAttribute('role', 'menuitem');
        composerOverflowMenu.insertBefore(button, composerOverflowMenu.firstChild);
      }
      // 畳んだ項目が1つも無いなら「…」自体を出さない
      composerOverflow.hidden = overflowMenuItems().length === 0;
    } finally {
      reflowingComposerIcons = false;
    }
    // 「…」メニューへ移ったボタンは畳まれていて focus できないため、見えている場合だけ戻す
    if (
      focused &&
      focused !== document.activeElement &&
      focused.isConnected &&
      focused.offsetParent !== null
    ) {
      focused.focus();
    }
  }

  /** 測り直しは次の描画フレームまでまとめる（幅の変化もhiddenの変化も連続して届く）。 */
  function scheduleComposerIconsReflow() {
    if (composerIconsReflowQueued) return;
    composerIconsReflowQueued = true;
    requestAnimationFrame(() => {
      composerIconsReflowQueued = false;
      reflowComposerIcons();
    });
  }

  if (composerIconRow) {
    // 最初の1回だけは描画を待たずに測る。1フレームでも溢れたままだと、行の外へ出た
    // ボタンで横スクロールバーが出てしまう（この行はoverflowを指定できない）
    reflowComposerIcons();
    if (typeof ResizeObserver === 'function') {
      new ResizeObserver(() => scheduleComposerIconsReflow()).observe(composerIconRow);
    } else {
      window.addEventListener('resize', scheduleComposerIconsReflow);
    }
    // ボタンの出し入れ（レビュー中・計画モード・取り込みの有無など）でも必要な幅が変わる。
    // 監視するのはhiddenだけにして、この関数自身が触るrole属性では発火させない
    if (typeof MutationObserver === 'function') {
      const observer = new MutationObserver(() => {
        if (!reflowingComposerIcons) scheduleComposerIconsReflow();
      });
      for (const button of composerIconRowOrder) {
        observer.observe(button, { attributes: true, attributeFilter: ['hidden'] });
      }
    }
  }

  el('attach').addEventListener('click', () => el('filePicker').click());
  el('filePicker').addEventListener('change', (e) => {
    offerFiles(e.target.files);
    // 同じファイルを続けて選べるようにする
    e.target.value = '';
  });

  // 貼り付け。スクリーンショットを見せながら指示する使い方の本命
  el('input').addEventListener('paste', (e) => {
    const items = (e.clipboardData && e.clipboardData.items) || [];
    let took = false;
    for (const item of items) {
      if (item.kind !== 'file') continue;
      const file = item.getAsFile();
      if (file && String(file.type).indexOf('image/') === 0) {
        offerFile(file);
        took = true;
      }
    }
    // 画像を取ったときだけ既定の貼り付けを止める。テキストの貼り付けは邪魔しない
    if (took) e.preventDefault();
  });

  // ドラッグ&ドロップ。既定の動作（画像を開く）を止めないと画面が置き換わる。
  // dragenterも止める（issue #241）。HTML5のD&Dは、ドロップ先として認められるために
  // dragenterとdragoverの両方で既定動作を打ち消すことを求める。dragoverだけだと
  // 入った時点で「ここは受け取らない」と判断され、VS Code本体がファイルを開く側へ回る
  for (const name of ['dragenter', 'dragover', 'drop']) {
    document.addEventListener(name, (e) => {
      e.preventDefault();
      // 外側（VS Codeのワークベンチ）へ渡さない。渡るとエディタでファイルが開く
      e.stopPropagation();
      if (name === 'drop') offerDropped(e.dataTransfer);
    });
  }
  el('flushQueue').addEventListener('click', () => vscode.postMessage({ type: 'flushQueue' }));
  el('stop').addEventListener('click', () => vscode.postMessage({ type: 'interrupt' }));
  el('cancelSkillSelection').addEventListener('click', () => {
    vscode.postMessage({ type: 'cancelSkillSelection' });
  });
  // 入力を閉じたタブの操作列（issue #1465）。通常のタブには無い
  const lockedTabActions = [
    ['lockedInspect', 'openProgress'],
    ['lockedInstruct', 'lockedInstruct'],
    ['lockedStop', 'lockedStop'],
  ];
  for (const [id, type] of lockedTabActions) {
    const button = document.getElementById(id);
    if (button) button.addEventListener('click', () => vscode.postMessage({ type }));
  }
  // 応答中のEscで中断する。画面のどこにフォーカスがあっても効くようにする
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (isChoosingBeforeSend()) {
      e.preventDefault();
      vscode.postMessage({ type: 'cancelSkillSelection' });
      return;
    }
    if (el('stop').hidden) return;
    e.preventDefault();
    vscode.postMessage({ type: 'interrupt' });
  });

  el('input').addEventListener('input', (e) => {
    saveComposerDraft();
    // 文字を打った時点で履歴の連続移動は終わり（issue #698）
    historyNavigating = false;
    renderArgumentHint();
    renderInputModeHint();
    const command = commandQuery(e.target);
    if (command !== undefined) {
      showCommands(command);
      return;
    }
    const mention = mentionQuery(e.target);
    if (mention !== undefined) {
      // 一覧はホストが持つ。走査し直すかどうかもホスト側で間引く
      menuMode = 'file';
      vscode.postMessage({ type: 'requestFiles', query: mention });
      return;
    }
    closeMenu();
  });

  el('input').addEventListener('blur', closeMenu);
  // クリックでキャレットを動かしたら履歴の連続移動は終わり（issue #698）
  el('input').addEventListener('mouseup', () => {
    historyNavigating = false;
  });

  /**
   * IME変換中かどうかの追跡（issue #288）。keydownのe.isComposingだけに頼ると
   * ブラウザ差で取りこぼすことがあるため、compositionstart/compositionendでも
   * 二重に追う（decideSendKeyAction呼び出し側でどちらか一方の真を採用する）。
   */
  let imeComposing = false;
  el('input').addEventListener('compositionstart', () => {
    imeComposing = true;
  });
  el('input').addEventListener('compositionend', () => {
    imeComposing = false;
  });

  /**
   * 送信キー判定の実装（issue #288）。vscodeに依存しない純粋関数として
   * src/view/sendKey.tsに書き、ここへソースとして差し込む（mergeItemsと同じ流儀。
   * sendKey.tsのSEND_KEY_SOURCEのJSDoc参照）。
   */
  ${SEND_KEY_SOURCE}

  el('input').addEventListener('keydown', (e) => {
    if (menuOpen()) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        activeIndex = (activeIndex + 1) % matched.length;
        renderMenu();
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        activeIndex = (activeIndex - 1 + matched.length) % matched.length;
        renderMenu();
        return;
      }
      if (e.key === 'Tab' || (e.key === 'Enter' && !e.ctrlKey && !e.metaKey)) {
        e.preventDefault();
        acceptItem(activeIndex);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        closeMenu();
        return;
      }
    }

    // skill選択中のEscはグローバルハンドラに任せる。それ以外は応答の中断より先に
    // 待ち行列の末尾を入力欄へ戻す（Codex CLI本家のEsc相当）。書きかけの文章を
    // 消さないよう、入力欄が空のときだけ戻す。取り出しは拡張側の最新stateに対して
    // 行う（ここで持つqueuedMessagesは直近のapply()時点のスナップショットでしかなく、
    // ターン完了時の自動デキューと競合すると別の指示を取り消しかねないため）
    if (
      e.key === 'Escape' &&
      !isChoosingBeforeSend() &&
      !menuOpen() &&
      queuedMessages.length > 0 &&
      e.target.value.trim() === ''
    ) {
      e.preventDefault();
      e.stopPropagation();
      vscode.postMessage({ type: 'popLastQueuedForInput' });
      return;
    }

    // Shift+Tab で承認レベルを回す（TUIと同じ操作。入力欄にいるときだけ効かせる）。
    // 「全承認」は循環に入っていないため、連打で保護が外れることはない。逆に全承認から
    // 押したときは何もしない。選び直しの手間を伴う全承認を、誤操作1回で全確認へ落とさない
    // ため（Issue #1888）。下げたいときは選択欄から選ぶ
    if (e.key === 'Tab' && e.shiftKey && APPROVAL_CYCLE.length > 0) {
      e.preventDefault();
      if (currentApproval === 'full' || approvalLocked) return;
      const index = APPROVAL_CYCLE.indexOf(currentApproval);
      const next = index === -1 ? APPROVAL_CYCLE[0] : APPROVAL_CYCLE[(index + 1) % APPROVAL_CYCLE.length];
      currentApproval = next;
      const level = el('approvalLevel');
      if (level) level.value = next;
      vscode.postMessage({ type: 'approvalLevel', level: next });
      return;
    }

    if (e.key === 'Enter') {
      const composing = imeComposing || e.isComposing === true;
      const action = decideSendKeyAction(
        {
          key: e.key,
          ctrlKey: e.ctrlKey,
          metaKey: e.metaKey,
          shiftKey: e.shiftKey,
          isComposing: composing,
        },
        SEND_ON,
      );
      if (action === 'send') {
        e.preventDefault();
        send();
      }
      return;
    }

    const input = e.target;
    // 端に着いた状態でもう一度押したときだけ履歴へ移る。途中なら既定の行移動に任せる
    const navigable = historyNavigating;
    historyNavigating = false;
    if (e.key === 'ArrowUp' && !e.altKey && (navigable || atInputStart(input)) && stepHistory(input, -1)) {
      e.preventDefault();
      return;
    }
    if (e.key === 'ArrowDown' && !e.altKey && (navigable || atInputEnd(input)) && stepHistory(input, 1)) {
      e.preventDefault();
    }
  });

  /**
   * 差し分で届いた会話項目を積み直す（issue #262）。実装は stateDelta.ts に置き、
   * ここへ差し込む（両側へ書くと片方だけ直したときに黙ってずれる）。
   */
  ${MERGE_ITEMS_SOURCE}

  window.addEventListener('message', (event) => {
    const data = event.data;
    if (!data) return;
    if (data.type === 'showUnread') {
      unreadRequest = { ...data, expires: Date.now() + 5000 };
      showUnread();
      return;
    }
    if (data.type === 'restoreChatView' && RESTORE_HIDDEN_VIEW) {
      positionToRestore = data.position;
      chatFormDrafts = data.forms;
      restoreLoopDraftView(data.loopDraft);
      if (typeof data.draft === 'string') {
        const input = el('input');
        input.value = data.draft;
        input.selectionStart = input.selectionEnd = input.value.length;
        renderComposerSend();
        renderArgumentHint();
        renderInputModeHint();
      }
      return;
    }
    if (data.type === 'state') {
      // items（差し分）を送ってこない送信元は state.items を全量としてそのまま使う
      if (!data.items) {
        apply(data.state);
        return;
      }
      const items = mergeItems(mergedItems, data.items);
      if (items === undefined) {
        // 取りこぼしか並びのずれ。古い会話を出したままにせず、全量を送り直してもらう
        vscode.postMessage({ type: 'stateFull' });
        return;
      }
      mergedItems = items;
      apply(Object.assign({}, data.state, { items: items }));
    }
    if (data.type === 'loopEvidence') {
      loopEvidence = data.evidence || null;
      renderLoopEvidence();
      return;
    }
    if (data.type === 'commands') {
      commands = data.commands || [];
      // コマンド一覧に無ければボタンを出さない（押しても何も起きない状態を作らない）
      if (REVIEW.mode === 'command') {
        el('review').hidden = !commands.some((c) => c.name === REVIEW.commandName);
      }
    }
    if (data.type === 'requestInstructions') {
      applyRequestInstructions(data.view);
      return;
    }
    if (data.type === 'turnSummary' && typeof data.enabled === 'boolean') {
      applyTurnSummaryEnabled(data.enabled);
    }
    if (data.type === 'prosCons' && typeof data.enabled === 'boolean') {
      applyProsConsEnabled(data.enabled);
    }
    if (data.type === 'endSummary' && typeof data.enabled === 'boolean') {
      applyEndSummaryEnabled(data.enabled);
    }
    if (data.type === 'loopEngineering' && typeof data.enabled === 'boolean') {
      applyLoopEngineeringEnabled(data.enabled);
    }
    if (data.type === 'loopAdvisor' && typeof data.enabled === 'boolean') {
      applyLoopAdvisorEnabled(data.enabled);
    }
    if (data.type === 'limitAutoResume' && typeof data.enabled === 'boolean') {
      applyLimitAutoResumeEnabled(data.enabled);
    }
    if (data.type === 'claudeAutoSwitch' && typeof data.enabled === 'boolean') {
      applyClaudeAutoSwitchEnabled(data.enabled);
    }
    if (data.type === 'taskProfile' && typeof data.enabled === 'boolean') {
      el('taskProfileToggle').setAttribute('aria-checked', String(data.enabled));
      el('taskProfileStatus').textContent = data.enabled ? 'オン' : 'オフ';
    }
    if (data.type === 'lowResource' && typeof data.enabled === 'boolean') {
      el('lowResourceToggle').setAttribute('aria-checked', String(data.enabled));
      el('lowResourceToggleStatus').textContent = data.enabled ? 'オン' : 'オフ';
      el('lowResourceStatus').textContent = typeof data.text === 'string' ? data.text : '';
      el('lowResourceStatus').hidden = !data.enabled;
    }
    if (data.type === 'skillConfirmBeforeSend' && typeof data.enabled === 'boolean') {
      el('skillConfirmToggle').setAttribute('aria-checked', String(data.enabled));
      el('skillConfirmStatus').textContent = data.enabled ? 'オン' : 'オフ';
    }
    if (data.type === 'reflex' && typeof data.enabled === 'boolean') {
      applyReflexEnabled(data.enabled);
    }
    if (data.type === 'favorite' && (data.favorite === null || typeof data.favorite === 'boolean')) {
      applyFavorite(data.favorite);
    }
    if (data.type === 'lineageOrigin') {
      applyLineageOrigin(data.origin);
    }
    if (data.type === 'loopAutoGoal' && typeof data.enabled === 'boolean') {
      autoGoalEnabled = data.enabled;
    }
    if (data.type === 'loop/goalDraft') {
      applyGoalDraft(data);
    }
    if (data.type === 'files') {
      // 打っている途中に古い応答が届くことがある。今の語と一致するものだけ出す
      if (menuMode !== 'file') return;
      if (mentionQuery(el('input')) !== data.query) return;
      showFiles(data.files || []);
    }
    if (data.type === 'imageData' && data.path) {
      imageData.set(data.path, data.dataUrl || data.error || '画像を読み込めませんでした');
      // 届いた画像を反映する。差分がある項目だけ描き直される
      if (lastItems) syncItems(lastItems);
    }
    if (data.type === 'forkFailed' && typeof data.turnId === 'string') {
      // 分岐が失敗した。押した時点で無効化したボタンを押せる状態へ戻す（Issue #1156）。
      // 再描画は同じDOMを使い回すため、ここで戻さないとタブを開き直すまで再試行できない。
      // 対象は forkTarget が一致するものだけ（別の発言から進行中の分岐は止めない）
      for (const node of nodes.values()) {
        if (node.forkTarget === data.turnId) node.fork.disabled = false;
      }
    }
    if (data.type === 'editResendResult') {
      finishEditSubmit(data.ok === true);
    }
    if (data.type === 'restoreQueuedText' && typeof data.text === 'string') {
      // Escで戻した待ち行列の末尾。拡張側で既にキューから取り除き済みなので、
      // 入力欄へそのまま書き戻すだけでよい
      const input = el('input');
      input.value = data.text;
      renderComposerSend();
      renderArgumentHint();
      renderInputModeHint();
      input.selectionStart = input.selectionEnd = input.value.length;
      input.focus();
    }
    if (data.type === 'secondOpinionRunning' && typeof data.running === 'boolean') {
      // セカンドオピニオン（Issue #894）は親セッションごとに1本だけ。走っている間は
      // セカンドオピニオンのボタンだけを押せなくする。入力欄と送信は止めない（別視点の
      // 待ち時間で本流の作業を止めない、という受入基準7のため）
      const secondOpinionButton = el('secondOpinion');
      secondOpinionButton.disabled = data.running;
      secondOpinionButton.setAttribute('aria-disabled', String(data.running));
      // 再考も同じ実行枠（SecondOpinionRegistry）を使うので、同じ間は押せなくする
      const reconsiderButton = el('reconsider');
      reconsiderButton.disabled = data.running;
      reconsiderButton.setAttribute('aria-disabled', String(data.running));
    }
    if (data.type === 'secondOpinionHandoff') {
      // 承認待ちの下書きの有無が変わった（Issue #929）
      advisorHasDraft = data.hasDraft === true;
      for (const [id, node] of nodes) {
        applyAdvisorButtons(node, id);
      }
    }
    if (data.type === 'secondOpinionAdvisor') {
      // 相談を続けられる項目が変わった（Issue #929）。状態の更新を待たずに反映する
      advisorItemId = typeof data.itemId === 'string' ? data.itemId : undefined;
      // 相談相手が変われば下書きも別物になる。前の相談の承認ボタンを残さない
      advisorHasDraft = false;
      // 材料を更新できるかは相談ごとに決まる（Issue #975）
      advisorCanUpdateMaterial = data.canUpdateMaterial === true;
      for (const [id, node] of nodes) {
        applyAdvisorButtons(node, id);
      }
    }
    if (data.type === 'insertComposerText' && typeof data.text === 'string') {
      // エディタの選択範囲を入力欄へ挿す（issue #292）。ホスト側（chatView.ts /
      // claudeChatView.ts）が挿す先のタブと本文を決め、ここは受け取って反映するだけ。
      // 既に入力中の内容は壊さず末尾へ追記する（空でも改行を余分に挟まないよう分ける）。
      // 送信はしない（人が指示を書き足してから自分で送る）
      insertComposerText(data.text);
    }
  });

  vscode.postMessage({ type: 'ready' });
  // 開き直した画面でも、直前のループの完了根拠を出し直す（Issue #1380）
  vscode.postMessage({ type: 'refreshLoopEvidence' });
`;
}
