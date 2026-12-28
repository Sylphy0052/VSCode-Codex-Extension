import { completionEvidenceStyles } from './completionEvidenceScript';
import { reducedMotionStyles } from './reducedMotion';
import { sharedStyles } from './sharedStyles';

/**
 * チャット画面のスタイル。
 *
 * テンプレートリテラルの中身なので型検査もlintも効かない。`hidden` を付けたのに
 * display指定に負けて出しっぱなしになる事故が続いたため、`webviewStyles.test.ts`
 * で打ち消し規則の有無と構文を確かめている。
 */
export function chatStyles(): string {
  return `
${sharedStyles()}
${completionEvidenceStyles()}
  .modelInput { display: flex; flex-wrap: wrap; gap: 4px; max-width: 100%; }
  .modelInput input {
    flex: 1 1 12em;
    min-width: 0;
    padding: 3px 4px;
    color: var(--vscode-input-foreground);
    background-color: var(--vscode-input-background);
    border: 1px solid var(--vscode-input-border, transparent);
    border-radius: var(--agent-radius-sm);
    font: inherit;
  }
  .modelInput input:focus { outline: 1px solid var(--vscode-focusBorder); }

  html, body { height: 100%; margin: 0; }
  body {
    display: flex;
    flex-direction: column;
    font-family: var(--vscode-font-family);
    font-size: var(--vscode-font-size);
    color: var(--vscode-foreground);
    /* 本文1行の上限（issue #713）。値を使う側は下の「行長」の節を参照 */
    --chat-measure: 84ch;
    /*
     * 表示密度（issue #718、設定 agent.chat.density）。ここが comfortable の値で、
     * 設定を書いていない利用者の見た目はこれ。compact は下の body.density-compact が
     * この5つだけを上書きする。
     *
     * 寸法を各規則へ直接書くと、密度を足したときに片方だけ直し漏れる。使う側は
     * 必ず var() 越しに参照すること。
     */
    --chat-turn-gap: 22px;
    --chat-item-gap: 12px;
    --chat-sub-gap: 6px;
    --chat-body-padding: 8px 10px;
    --chat-line-height: 1.6;
  }
  body.density-compact {
    --chat-turn-gap: 12px;
    --chat-item-gap: 6px;
    --chat-sub-gap: 2px;
    --chat-body-padding: 4px 8px;
    --chat-line-height: 1.4;
  }
  /*
   * 応答中かどうかを画面の外周で示す（issue #701）。ログ本文を読んでいる最中でも
   * 視界の端で状態が分かるようにするため、bodyの内側に固定位置の枠を1本重ねる。
   * position: fixed の擬似要素にすることで、既存のflexレイアウトの高さ計算に
   * 影響を与えず、pointer-events: none で下の要素の操作も妨げない。
   */
  body::after {
    content: '';
    position: fixed;
    inset: 0;
    pointer-events: none;
    /* #logより前面に出れば足りる。浮き出すメニュー類（z-index: 10）には譲る */
    z-index: 1;
    /* 待機中は青。#2561で中立色・応答中=青へ変えたが、青を待機と覚えた利用者が実行中を止まっていると読んだため戻した（Issue #2567） */
    border: 2px solid var(--vscode-charts-blue);
  }
  /* バックグラウンド実行だけが残る間は黄。応答中の赤を後置して優先する */
  body.background-running::after { border-color: var(--vscode-charts-yellow); }
  /* 応答中は赤。busyクラスの付け外しは chatScript.ts の apply() が行う */
  body.busy::after { border-color: var(--vscode-charts-red); }
  /* 引き継ぎか分岐で始まった会話の上部の帯（Issue #2742） */
  #lineageBanner {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    padding: 4px 16px;
    border-bottom: 1px solid var(--vscode-panel-border, var(--vscode-widget-border));
    color: var(--vscode-descriptionForeground);
    font-size: 0.85em;
  }
  #lineageBanner[hidden] { display: none; }
  #lineageParentTitle {
    flex: 0 1 auto;
    min-width: 0;
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--vscode-foreground);
  }
  #lineageParentTitle[hidden] { display: none; }
  #logWrap { position: relative; flex: 1; min-height: 0; display: flex; flex-direction: column; }
  #deferredRestore {
    margin: auto;
    max-width: 36rem;
    padding: 16px;
    border: 1px solid var(--vscode-widget-border);
    border-radius: var(--agent-radius-md);
    display: flex;
    flex-direction: column;
    gap: 12px;
    align-items: flex-start;
  }
  #log { flex: 1; overflow-y: auto; padding: 12px 16px; }
  /* クリックで受けるfocusは選択を保つためだけのもの。枠は出さない（Issue #2012） */
  #log:focus { outline: none; }
  #conversationNavigation {
    position: absolute;
    right: 20px;
    bottom: 12px;
    z-index: 10;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  #conversationNavigation button {
    width: 30px;
    height: 30px;
    padding: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    border-radius: 50%;
    border: 1px solid var(--agent-border);
    background: var(--vscode-button-secondaryBackground);
    color: var(--vscode-button-secondaryForeground);
    cursor: pointer;
    box-shadow: 0 1px 4px rgba(0, 0, 0, 0.3);
  }
  #conversationNavigation button:hover { background: var(--vscode-button-secondaryHoverBackground); }
  /*
   * 発言の種別ごとに余白を変えて、ターンの切れ目を余白の広さでも示す（issue #712）。
   * 自分の発言の手前を広く空け、同じターンの中に連なる思考・ツール出力は詰める。
   * #log は通常のブロック整形なので、隣り合う項目の上下marginは相殺され広いほうが残る。
   */
  .item { margin-bottom: var(--chat-item-gap); }
  .item.user { margin-top: var(--chat-turn-gap); }
  .item.reasoning, .item.tool { margin-bottom: var(--chat-sub-gap); }
  /*
   * 画面外の会話項目も検索対象に残し、描画を表示直前まで省く（Issue #2277）。
   * 初回の高さは推定値を使い、描画後は実際の高さを覚えてスクロールのずれを抑える。
   */
  #log > .item {
    content-visibility: auto;
    contain-intrinsic-block-size: auto 120px;
  }
  #log > .item.tool { contain-intrinsic-block-size: auto 54px; }
  /* 末尾に追従している間は、追記の高さが確定しても末尾をスクロールアンカーにする。 */
  #logWrap:has(#scrollToBottom[hidden]) #log > .item { overflow-anchor: none; }
  #sessionCloseHint { color: var(--vscode-descriptionForeground); }
  #logEnd { height: 1px; }
  /* 会話の先頭が不自然に落ちないよう、最初の項目だけは上を空けない */
  #log > .item:first-child { margin-top: 0; }
  /*
   * 見出しはスクロールしても項目の上端に残す（issue #716）。応答が長いと見出しが
   * 画面外へ流れ、いま読んでいるのが誰の発言か・何のログかが分からなくなる。
   *
   * 貼り付く範囲は親の .item の中だけなので、次の項目へ進むと見出しが入れ替わる。
   *
   * 背景を塗るのは必須。body に背景指定が無くエディタの背景が透けるため、塗らないと
   * 本文が見出しの下を通り抜けて文字が重なる。この画面は createWebviewPanel で
   * エディタ領域に出す（chatView.ts）ので、背景色は editor のものを使う。
   *
   * z-index は 1。.body（位置指定なし）より前へ出れば足りる。応答中の外枠
   * （body::after、issue #701）も 1 だが、body の生成内容は #logWrap より後ろの
   * ツリー順になるため外枠が上に残る。浮き出すメニュー類（z-index: 10）にも譲る。
   */
  .item .head {
    position: sticky;
    top: 0;
    z-index: 1;
    background-color: var(--vscode-editor-background, var(--vscode-editorWidget-background));
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 8px;
    /* 貼り付いたときに本文と接して見えないよう、帯の上下に少しだけ余白を持たせる */
    padding: 3px 0;
    color: var(--vscode-descriptionForeground);
    font-size: 0.85em;
  }
  /*
   * 種別のアイコン（issue #714）。色は .head からそのまま継ぐので、状態の色分け
   * （issue #715）にも自動で追随する。
   *
   * アイコンを足すと見出しの子が3つになり、justify-content: space-between だけでは
   * ラベルが中央へ寄る。ラベル側を伸ばして、操作ボタンを右端へ押し付ける。
   */
  .item .head .head-icon {
    flex: none;
    display: inline-flex;
    /* 4px は文字とアイコンの間隔。gap: 8px は広すぎて種別と文言が離れて見える */
    margin-right: -4px;
  }
  .item .head .head-label { flex: 1; min-width: 0; }
  /*
   * 発言をカードにする（issue #719）。1件ずつを枠・角丸・背景で囲み、どこからどこまでが
   * 1つの発言かを形で示す。
   *
   * この画面はツール実行のログが多く並ぶため、全部をカードにすると1画面あたりの件数が
   * 減る。採否は実機での見比べで決める前提の変更（issue #719 の進め方）。
   */
  .item {
    border: 1px solid var(--agent-border);
    border-radius: var(--agent-radius-lg);
    padding: 2px 10px 6px;
    background-color: var(--vscode-editorWidget-background);
  }
  /*
   * 貼り付いた見出し（issue #716）の背景をカードに合わせる。エディタの背景のままだと、
   * カードの中に色の違う帯が浮く。
   */
  .item .head {
    background-color: var(--vscode-editorWidget-background);
  }
  /*
   * 入れ子の枠を落とす。カードの内側でさらに枠を持つと、二重・三重の線になる。
   *
   * 落とすのは「囲い」だけで、意味を持つ線は残す:
   * - 応答の弱い縁取り（issue #712）はカードの枠と役割が重なるので外す
   * - 自分の発言の textLink 色の線と背景（誰の発言かの区別）は残す
   * - 実行中の progressBar 色の線（issue #712）は .item.running が同じ詳細度で
   *   後ろに来るため残る。動いている項目の合図を消さない
   */
  .item.agent .body { border-left: none; }
  .item .body-fold { border: none; border-radius: 0; }
  .body {
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    padding: var(--chat-body-padding);
    border-radius: var(--agent-radius-md);
    /* 詰まって見えるのを解く（issue #713）。等幅で出す領域は個別に 1.45 を持つ */
    line-height: var(--chat-line-height);
  }
  .user .body {
    background-color: var(--vscode-textBlockQuote-background);
    border-left: 2px solid var(--vscode-textLink-foreground);
  }
  /*
   * 指示の書き直し（issue #1073）。本文と同じ位置・同じ枠で出し、直している対象が
   * どの発言かを見失わないようにする。入力欄は中身の行数に合わせて伸びる（growEditInput）。
   */
  .edit-box {
    padding: var(--chat-body-padding);
    border-radius: var(--agent-radius-md);
    background-color: var(--vscode-textBlockQuote-background);
    border-left: 2px solid var(--vscode-textLink-foreground);
  }
  .edit-input {
    display: block;
    width: 100%;
    box-sizing: border-box;
    resize: vertical;
    padding: 6px 8px;
    color: var(--vscode-input-foreground);
    background-color: var(--vscode-input-background);
    border: 1px solid var(--vscode-input-border, transparent);
    border-radius: var(--agent-radius-sm);
    font-family: inherit;
    font-size: inherit;
    line-height: var(--chat-line-height);
  }
  .edit-input:focus { outline: 1px solid var(--vscode-focusBorder); }
  .edit-actions { display: flex; gap: 6px; justify-content: flex-end; margin-top: 6px; }
  /*
   * エージェントの応答にも縁取りを付ける（issue #712）。ここに何も無いと、応答が長い
   * ときにターンの切れ目が本文の途切れ方でしか分からない。自分の発言（textLink色の線と
   * 背景）より弱い線にして、どちらが自分の発言かは引き続き見分けられるようにする。
   * 応答中は下の .item.running が progressBar 色でこの線を上書きする（詳細度で勝つ）。
   * 変更前の padding-left: 0 は外し、.body の左余白（10px）へ戻す。線と本文が詰まる。
   */
  .agent .body {
    border-left: 2px solid var(--agent-border);
  }
  .reasoning .body-content { color: var(--vscode-descriptionForeground); font-style: italic; }
  /* 会話に出す画像。既定はサムネイル、クリックで原寸まで広げる */
  .images { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 6px; }
  .image img {
    max-height: 160px;
    max-width: 100%;
    border-radius: var(--agent-radius-md);
    border: 1px solid var(--vscode-panel-border);
    cursor: zoom-in;
  }
  .image.zoom img { max-height: none; cursor: zoom-out; }
  .image-note {
    padding: 6px 8px;
    border-radius: var(--agent-radius-md);
    background-color: var(--vscode-textCodeBlock-background);
    color: var(--vscode-descriptionForeground);
    font-size: 0.85em;
  }
  /* 実行中のコマンド。完了したものと見分けが付くようにする */
  .item.running .body,
  .item.running .body-fold {
    border-left: 2px solid var(--vscode-charts-red);
  }
  .item.running .head { color: var(--vscode-foreground); }
  /*
   * 成否を見出しの色で示す（issue #715）。ツール出力は既定で畳まれている（issue #679）
   * ため、閉じたまま何行も並ぶと失敗を1件ずつ開いて探すことになる。
   *
   * 色だけに情報を載せない。状態の日本語（STATUS_LABEL の「失敗」「拒否」など）は
   * 従来どおり見出しに出しており、色を見分けられなくても読める。
   *
   * 上の .item.running .head より後に置いて上書きする。実行中の見出しは進行中の色
   * （本文の左borderと同じ progressBar）へ寄せたほうが、どの項目が動いているかが揃う。
   */
  .item.status-running .head { color: var(--vscode-charts-red); }
  .item.status-failed .head { color: var(--vscode-charts-purple); }
  .approval {
    margin: 10px 0;
    padding: 10px 12px;
    border: 1px solid var(--vscode-inputValidation-warningBorder, var(--vscode-focusBorder));
    border-radius: var(--agent-radius-md);
    background-color: var(--vscode-inputValidation-warningBackground, transparent);
  }
  .approval h3 { margin: 0 0 6px; font-size: 1em; }
  /* ユーザーへの問い合わせ。承認カードと同じ場所・同じ系統の見た目にする */
  .prompt {
    margin: 10px 0;
    padding: 10px 12px;
    border: 1px solid var(--vscode-focusBorder);
    border-radius: var(--agent-radius-md);
    background-color: var(--vscode-editorWidget-background);
  }
  .prompt h3 { margin: 0 0 6px; font-size: 1em; }
  .prompt .source {
    margin: 0 0 6px;
    color: var(--vscode-descriptionForeground);
    font-size: 0.85em;
  }
  .prompt .message { margin: 0 0 8px; white-space: pre-wrap; }
  .prompt .note { margin: 0 0 8px; color: var(--vscode-descriptionForeground); font-size: 0.85em; }
  .prompt-url {
    margin: 0 0 8px;
    padding: 6px 8px;
    overflow-x: auto;
    background-color: var(--vscode-textCodeBlock-background);
    font-family: var(--vscode-editor-font-family);
    font-size: 0.85em;
  }
  /*
   * AskUserQuestion（issue #1085）の質問タブ。4問ぶんを縦に並べるとカードだけで
   * ビューが埋まるので、1問ずつ切り替え、質問本体にも高さの上限を置く
   */
  .approval .question-tabs {
    display: flex;
    gap: 4px;
    flex-wrap: wrap;
    margin-bottom: 8px;
    border-bottom: 1px solid var(--vscode-panel-border, transparent);
  }
  .approval .question-tab {
    padding: 3px 10px;
    max-width: 14em;
    overflow: hidden;
    color: var(--vscode-descriptionForeground);
    background-color: transparent;
    border: none;
    border-bottom: 1px solid transparent;
    border-radius: 0;
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  .approval .question-tab:hover { color: var(--vscode-foreground); background-color: transparent; }
  .approval .question-tab.active {
    color: var(--vscode-foreground);
    border-bottom-color: var(--vscode-focusBorder);
  }
  .approval .question-tab.unanswered { color: var(--vscode-errorForeground); }
  /* 見出し行と折りたたみボタン（issue #1348）。畳むとこの行だけが残る */
  .approval .question-head {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-bottom: 6px;
  }
  .approval .question-head h3 { flex: 1; margin: 0; min-width: 0; }
  .approval.collapsed .question-head { margin-bottom: 0; }
  .approval .question-collapsed-note {
    color: var(--vscode-descriptionForeground);
    font-size: 0.85em;
    white-space: nowrap;
  }
  .approval .question-toggle { padding: 2px 8px; font-size: 0.85em; }
  .approval .question-body {
    max-height: 40vh;
    overflow-y: auto;
    overflow-wrap: anywhere;
  }
  .approval .question-warning {
    margin: 4px 0 8px;
    color: var(--vscode-errorForeground);
    font-size: 0.85em;
  }
  /* .approvalはAskUserQuestion（issue #685）の選択UIがここを使う */
  .prompt .field, .approval .field { margin-bottom: 10px; }
  .prompt .field-label, .approval .field-label {
    margin-bottom: 2px;
    font-weight: 600;
    font-size: 0.9em;
  }
  .prompt .field-desc, .approval .field-desc {
    margin-bottom: 4px;
    color: var(--vscode-descriptionForeground);
    font-size: 0.85em;
    white-space: pre-wrap;
  }
  .prompt .field-error {
    margin-top: 3px;
    color: var(--vscode-inputValidation-errorForeground, var(--vscode-errorForeground));
    font-size: 0.85em;
  }
  .prompt .option, .approval .option {
    display: flex;
    align-items: center;
    gap: 6px;
    margin-bottom: 3px;
  }
  .prompt input[type='text'], .prompt input[type='password'], .prompt input[type='number'],
  .approval input[type='text'] {
    padding: 3px 6px;
    color: var(--vscode-input-foreground);
    background-color: var(--vscode-input-background);
    border: 1px solid var(--vscode-input-border, transparent);
    border-radius: var(--agent-radius-sm);
    font-family: inherit;
    font-size: inherit;
  }
  .prompt .other, .approval .other { flex: 1; }
  .approval pre {
    margin: 0 0 8px;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    font-family: var(--vscode-editor-font-family);
    font-size: 0.9em;
  }
  .actions { display: flex; gap: 6px; flex-wrap: wrap; }
  button {
    padding: 4px 10px;
    color: var(--vscode-button-foreground);
    background-color: var(--vscode-button-background);
    border: 1px solid var(--vscode-button-border, transparent);
    border-radius: var(--agent-radius-sm);
    cursor: pointer;
    font-family: inherit;
    font-size: 0.9em;
  }
  button.secondary {
    color: var(--vscode-button-secondaryForeground);
    background-color: var(--vscode-button-secondaryBackground);
  }
  /* 押しっぱなしのトグル。入っているかどうかが一目で分かるようにする */
  button.toggled {
    color: var(--vscode-button-foreground);
    background-color: var(--vscode-button-background);
    border-color: var(--vscode-focusBorder);
    font-weight: 600;
  }
  button:hover { background-color: var(--vscode-button-hoverBackground); }
  button:focus { outline: 1px solid var(--vscode-focusBorder); outline-offset: 2px; }
  /* 送信前の添付画像。入力欄のすぐ上に並べ、送る前に取り消せるようにする */
  #attachments {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    padding: 8px 16px 0;
  }
  .attachment {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 4px 6px;
    border: 1px solid var(--agent-border);
    border-radius: var(--agent-radius-md);
    background-color: var(--vscode-editorWidget-background);
    font-size: 0.85em;
  }
  .attachment img {
    width: 40px;
    height: 40px;
    object-fit: cover;
    border-radius: var(--agent-radius-sm);
  }
  .attachment .name {
    max-width: 220px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--vscode-descriptionForeground);
  }
  .attachment .note { color: var(--vscode-descriptionForeground); }
  /* 添付画像の範囲の選択（Issue #2341）。会話の上へ重ねる */
  #imageSelect {
    position: fixed;
    inset: 0;
    z-index: 100;
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 16px;
    overflow: auto;
    background-color: var(--vscode-editor-background);
  }
  #imageSelect canvas {
    max-width: 100%;
    max-height: 60vh;
    align-self: flex-start;
    cursor: crosshair;
    touch-action: none;
  }
  .image-select-fields, .image-select-actions { display: flex; flex-wrap: wrap; gap: 8px; }
  .image-select-fields label { display: flex; align-items: center; gap: 4px; }
  .image-select-fields input { width: 6em; }
  .image-select-fields input, .image-select-fields select {
    background-color: var(--vscode-input-background);
    color: var(--vscode-input-foreground);
    border: 1px solid var(--vscode-input-border, var(--agent-border));
  }
  /*
   * 下部を3段に固定する（issue #234）。1段目（#composerInputRow）は入力欄と送信/中断、
   * 2段目（#composerIconRow）はアイコン列、3段目は#settings（モデル・Effort等の
   * ドロップダウン群）。#composerをflex-direction: columnにして段を縦に積み、折り返しは
   * 各行の中だけで起こす。こうすることで幅が狭くなっても、アイコンが1段目へ回り込んだり
   * 入力欄が潰れたりしない。
   */
  #composer {
    position: relative;
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 10px 16px 14px;
    border-top: 1px solid var(--agent-border);
  }
  /*
   * 入力を閉じたタブ（ロードマップ実行のIssueセッション。issue #1465）。入力欄・設定・
   * ループ停止を隠し、閲覧・指示・停止の操作列だけを出す。
   */
  body.inputLocked #composer,
  body.inputLocked #settingsBox,
  body.inputLocked #loopStop {
    display: none !important;
  }
  #lockedTabBar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    padding: 10px 16px 14px;
    border-top: 1px solid var(--agent-border);
  }
  #lockedTabBar .lockedTabNote {
    flex: 1 1 100%;
    opacity: 0.8;
  }
  #composerSendRow:not([hidden]) {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
  }
  #composerSendStatus { color: var(--vscode-descriptionForeground); }
  #composerInputRow {
    display: flex;
    gap: 8px;
  }
  /*
   * アイコン列は常に1段に保つ（issue #1086）。折り返しを許すと幅が狭いパネルで2段・3段に
   * 伸びて会話の領域を食う。入りきらないボタンはchatScript.tsのreflowComposerIcons()が
   * 実行時に「…」メニューへ移す。overflowは指定しない——ここを隠すと、この行の中から
   * 上へ開く「…」メニュー（絶対配置）まで切り取られてしまうため。溢れているかどうかは
   * スクリプト側が各ボタンの右端で判定する。
   */
  #composerIconRow {
    display: flex;
    flex-wrap: nowrap;
    gap: 8px;
  }
  /*
   * ボタンのラベルは「…」メニューにあるときだけ見せる。表にある間はアイコンのみ
   * （issue #226）を保つ。
   */
  #composerIconRow > button > .composerOverflowLabel { display: none; }
  /*
   * 送信以外のボタンはアイコンのみ（issue #226）。幅が足りないときに全部を細く潰すと
   * どれも読めなくなるため、縮めずに1つずつ「…」メニューへ送る（issue #1086）。
   */
  #composer button {
    white-space: nowrap;
    flex-shrink: 0;
  }
  #composer button:not(#send) {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    padding: 4px 6px;
  }
  #composer button:not(#send) svg { display: block; }
  /*
   * アイコン列の「…」メニュー（issue #296）。位置の基準にするため入れ物
   * （#composerOverflow）だけ相対配置にし、メニュー本体（#composerOverflowMenu）は
   * トグルボタンの上に絶対配置で開く。入力欄は画面下部にあるため、下へ開くと画面外へ
   * 出やすい。高さに上限を設け、項目が多い場合はメニュー内だけをスクロールさせる。
   */
  #composerOverflow { position: relative; display: inline-flex; }
  #composerOverflowMenu {
    position: absolute;
    right: 0;
    bottom: 100%;
    margin-bottom: 4px;
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: 4px;
    min-width: 180px;
    max-height: calc(100vh - 24px);
    overflow-y: auto;
    border: 1px solid var(--agent-border);
    border-radius: var(--agent-radius-md);
    background-color: var(--vscode-editorSuggestWidget-background, var(--vscode-editorWidget-background));
    box-shadow: 0 2px 8px rgba(0, 0, 0, 0.3);
    z-index: 10;
  }
  /*
   * メニュー項目はアイコンのみだった元のボタンにラベル文字列を添えて出す
   * （renderComposerButtonのmenu variant）。「tooltipを読むまで区別できない」という
   * 課題の発端を畳んだ先で繰り返さないため、ここだけは左寄せ・横幅いっぱいにする
   * （#composer button:not(#send)の中央寄せ・詰め padding を上書き。同じ詳細度なので
   * 後発のこの規則が勝つ）。
   */
  #composerOverflowMenu button:not(#send) {
    justify-content: flex-start;
    gap: 8px;
    width: 100%;
    padding: 5px 8px;
  }
  .composerOverflowLabel { white-space: nowrap; }
  #composerInputRow textarea {
    /*
     * 複数タブでパネルが狭くなったときも、送信ボタンを画面外へ押し出さない。
     * flex項目の既定の最小幅では内容幅より小さくならないため、残り幅まで縮小を許可する。
     */
    min-width: 0;
  }
  textarea {
    flex: 1;
    min-height: 54px;
    max-height: 200px;
    resize: vertical;
    padding: 6px 8px;
    color: var(--vscode-input-foreground);
    background-color: var(--vscode-input-background);
    border: 1px solid var(--vscode-input-border, transparent);
    border-radius: var(--agent-radius-sm);
    font-family: inherit;
    font-size: inherit;
  }
  textarea:focus { outline: 1px solid var(--vscode-focusBorder); outline-offset: -1px; }
  #approvals { padding: 0 16px; }
  /* 画面には出さず読み上げだけに使う（Issue #2338） */
  #chatStatus { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
  #commands {
    position: absolute;
    left: 16px;
    right: 16px;
    bottom: 100%;
    max-height: 240px;
    overflow-y: auto;
    margin-bottom: 4px;
    padding: 4px 0;
    border: 1px solid var(--agent-border);
    border-radius: var(--agent-radius-md);
    background-color: var(--vscode-editorSuggestWidget-background, var(--vscode-editorWidget-background));
    box-shadow: 0 2px 8px rgba(0, 0, 0, 0.3);
    z-index: 10;
  }
  #commands .row {
    display: flex;
    gap: 10px;
    align-items: baseline;
    padding: 3px 10px;
    cursor: pointer;
  }
  #commands .row.active {
    background-color: var(--vscode-editorSuggestWidget-selectedBackground, var(--vscode-list-activeSelectionBackground));
    color: var(--vscode-list-activeSelectionForeground);
  }
  #commands .name { font-weight: 600; white-space: nowrap; }
  #commands .desc {
    flex: 1;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--vscode-descriptionForeground);
    font-size: 0.9em;
  }
  #commands .row.active .desc { color: inherit; }
  /* 引数の書き方。名前と別の色で添える（issue #9） */
  #commands .hint {
    white-space: nowrap;
    color: var(--vscode-descriptionForeground);
    font-family: var(--vscode-editor-font-family);
    font-size: 0.9em;
  }
  #commands .row.active .hint { color: inherit; }
  /* 候補を確定した後も書き方が見えるよう、入力欄の上に残す */
  #argumentHint {
    margin: 0 16px 4px;
    color: var(--vscode-descriptionForeground);
    font-family: var(--vscode-editor-font-family);
    font-size: 0.9em;
  }
  /* 行頭の ! で何が起きるかを送信前に見せる（issue #5、Claude Code画面のみ） */
  #inputModeHint {
    margin: 0 16px 4px;
    color: var(--vscode-editorWarning-foreground, var(--vscode-descriptionForeground));
    font-family: var(--vscode-editor-font-family);
    font-size: 0.9em;
  }
  #requestInstructionsHint {
    margin: 0 16px 4px;
    color: var(--vscode-descriptionForeground);
    font-size: 0.9em;
  }
  #queue {
    margin: 0 16px 8px;
    padding: 8px 10px;
    border: 1px solid var(--agent-border);
    border-radius: var(--agent-radius-md);
    background-color: var(--vscode-editorWidget-background);
    font-size: 0.9em;
  }
  #queue .head {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 8px;
    margin-bottom: 4px;
    color: var(--vscode-descriptionForeground);
  }
  #queue ol { margin: 0; padding-left: 1.4em; }
  #queue li {
    display: flex;
    align-items: baseline;
    gap: 6px;
    margin: 2px 0;
  }
  #queue li span {
    flex: 1;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  /* 今すぐ送り、CLIの取り込みを待っている指示（Issue #2022） */
  #queue li.held { color: var(--vscode-descriptionForeground); }
  #queue li.held small { white-space: nowrap; }
  #limitAutoResumeStatus,
  #lowResourceStatus,
  #autoReplyActivity,
  #autoHandoffWait,
  #processSuspension {
    margin: 0 16px 6px;
    padding: 6px 8px;
    border-left: 3px solid var(--vscode-charts-blue, var(--vscode-focusBorder));
    color: var(--vscode-foreground);
    background: var(--vscode-textBlockQuote-background, var(--vscode-editor-inactiveSelectionBackground));
    font-size: 0.85em;
  }
  /*
   * 実行状態・使用量の行（issue #1086）。幅が狭いと「承認 / 応答中 / コンテキスト /
   * コスト / 追加クレジット」が何行にも折り返して会話の領域を食うため、detailsで畳める
   * ようにする。開閉状態はwebviewのstateへ保存する（chatScript.tsのstatusBox）。
   */
  #statusBox { padding: 0 16px 6px; color: var(--vscode-descriptionForeground); font-size: 0.85em; }
  #statusBox > summary {
    cursor: pointer;
    /* display:flexにすると開閉の三角が消えるため、既定のlist-itemのままにする */
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  #statusBox > summary:focus-visible {
    outline: 1px solid var(--vscode-focusBorder);
    outline-offset: 2px;
  }
  #statusBox > summary .label { font-weight: 600; }
  #statusSummary { margin-left: 8px; }
  #status { padding: 2px 0 0; }
  /* コンテキストの残りが少ないとき。見落とすと突然の圧縮に驚かされる */
  #status .warn {
    color: var(--vscode-inputValidation-warningForeground, var(--vscode-editorWarning-foreground));
    font-weight: 600;
  }
  /* 追加クレジットの要求ボタン（issue #204）。フッターの文言に混ぜて出すため小さく揃える */
  #status button {
    padding: 1px 8px;
    font-size: 1em;
    vertical-align: baseline;
  }
  /*
   * TODO一覧（Claude CodeのTodoWrite）。入力欄の上、ループ・コンテキスト表示と同じ並びに置く。
   * 会話には積まず、ここだけが書き変わる。
   */
  #todos {
    margin: 0 16px 8px;
    padding: 8px 10px;
    border: 1px solid var(--agent-border);
    border-radius: var(--agent-radius-md);
    background-color: var(--vscode-editorWidget-background);
    font-size: 0.9em;
  }
  #todos .head { color: var(--vscode-descriptionForeground); margin-bottom: 4px; }
  #todos ul { margin: 0; padding: 0; list-style: none; }
  #todos li { display: flex; align-items: baseline; gap: 6px; margin: 2px 0; }
  #todos li .mark {
    flex: none;
    font-family: var(--vscode-editor-font-family, monospace);
    color: var(--vscode-descriptionForeground);
  }
  /* 完了は取り消し線、進行中は太字にして一覧の中でも状態が見分けられるようにする */
  #todos li.completed { color: var(--vscode-descriptionForeground); text-decoration: line-through; }
  #todos li.in_progress { font-weight: 600; }
  /*
   * バックグラウンドで実行中のプロセス一覧（issue #33、design.md 14.23、Codexの/ps相当）。
   * TODO一覧と同じ並びに置く。既定は折りたたみ（issue #678）。#settingsBoxと同じ
   * details/summaryパターンで、閉じていても件数だけは分かるようにする。
   */
  #backgroundTerminals {
    margin: 0 16px 8px;
    padding: 8px 10px;
    border: 1px solid var(--agent-border);
    border-radius: var(--agent-radius-md);
    background-color: var(--vscode-editorWidget-background);
    font-size: 0.9em;
  }
  #backgroundTerminals > summary {
    cursor: pointer;
    color: var(--vscode-descriptionForeground);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  #backgroundTerminals > summary:focus-visible {
    outline: 1px solid var(--vscode-focusBorder);
    outline-offset: 2px;
  }
  #backgroundTerminals > summary .label { font-weight: 600; }
  #backgroundTerminalsSummary { margin-left: 8px; }
  #backgroundTerminals ul { margin: 4px 0 0; padding: 0; list-style: none; }
  #backgroundTerminals li {
    display: flex;
    align-items: baseline;
    gap: 6px;
    margin: 2px 0;
  }
  #backgroundTerminals li .command {
    flex: 1;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-family: var(--vscode-editor-font-family, monospace);
  }
  #backgroundTerminals li .note {
    flex: none;
    color: var(--vscode-descriptionForeground);
    font-size: 0.85em;
  }
  .item .head .actions { display: flex; gap: 6px; flex: none; }
  .item .head .actions button { padding: 1px 8px; font-size: 0.85em; }
  /* 本文は選択してコピーできるようにする */
  .body, .body-content { user-select: text; cursor: text; }
  /*
   * 設定は既定で折りたたむ（issue #266）。開いたままだとドロップダウン群と但し書きで
   * 下部が6行前後を占め、会話の見える量を削ってしまう。閉じているときは現在値の
   * 1行サマリだけを見せ、何で動いているかは分かるようにする。
   */
  #settingsBox {
    padding: 0 16px 10px;
    color: var(--vscode-descriptionForeground);
    font-size: 0.85em;
  }
  #settingsBox > summary {
    cursor: pointer;
    /* display:flexにすると開閉の三角が消えるため、既定のlist-itemのままにする */
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  #settingsBox > summary:focus-visible {
    outline: 1px solid var(--vscode-focusBorder);
    outline-offset: 2px;
  }
  #settingsBox > summary .label { font-weight: 600; }
  #settingsSummary { margin-left: 8px; }
  #settings {
    display: flex;
    flex-wrap: wrap;
    gap: 6px 14px;
    padding: 8px 0 2px;
  }
  #settings label {
    display: flex;
    align-items: center;
    gap: 4px;
  }
  #settings select {
    padding: 2px 4px;
    color: var(--vscode-dropdown-foreground);
    background-color: var(--vscode-dropdown-background);
    border: 1px solid var(--vscode-dropdown-border);
    border-radius: var(--agent-radius-sm);
    font-family: inherit;
    font-size: inherit;
  }
  #settings select:focus { outline: 1px solid var(--vscode-focusBorder); outline-offset: -1px; }
  /* 「承認の詳細」。承認は3段階のセレクタを主にし、生の値はここへ畳む。行を折り返して
     全幅に置き、開いたときの中身は他の設定と同じ横並びにする */
  #approvalDetails { flex-basis: 100%; }
  #approvalDetails > summary {
    cursor: pointer;
    white-space: nowrap;
  }
  #approvalDetails > summary:focus-visible {
    outline: 1px solid var(--vscode-focusBorder);
    outline-offset: 2px;
  }
  #approvalDetails .detailBody {
    display: flex;
    flex-wrap: wrap;
    gap: 6px 14px;
    padding: 6px 0 2px;
  }
  /* 変更がいつから効くかの但し書き。行を折り返して全幅に置く */
  #settings .note {
    flex-basis: 100%;
    margin: 0;
    font-size: 0.95em;
  }
  #loop {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 10px 16px;
    border-top: 1px solid var(--agent-border);
  }
  #loop label {
    display: flex;
    flex-direction: column;
    gap: 3px;
    color: var(--vscode-descriptionForeground);
    font-size: 0.85em;
  }
  #loop textarea { flex: none; min-height: 40px; }
  #loop input {
    padding: 4px 6px;
    color: var(--vscode-input-foreground);
    background-color: var(--vscode-input-background);
    border: 1px solid var(--vscode-input-border, transparent);
    border-radius: var(--agent-radius-sm);
    font-family: inherit;
    font-size: inherit;
  }
  #loop input:focus { outline: 1px solid var(--vscode-focusBorder); outline-offset: -1px; }
  #loop .line { display: flex; gap: 12px; align-items: flex-end; }
  #loop .line label.grow { flex: 1; }
  #loop .line input[type='number'] { width: 72px; }
  #loopGoalBox { margin-top: 8px; }
  #loopGoalBox > summary { cursor: pointer; opacity: 0.9; }
  #loopGoalBox > label { margin-top: 6px; }
  #loop .loopGoalNote { margin: 6px 0 0; opacity: 0.75; font-size: 0.9em; }
  #loopBar {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 0 16px 6px;
    color: var(--vscode-descriptionForeground);
    font-size: 0.85em;
  }
  #loopEvidence { padding: 0 16px 6px; font-size: 0.85em; }
  .diffs { display: flex; flex-direction: column; gap: 4px; margin-top: 6px; }
  .ask-chatgpt { margin-top: 6px; }
  .diff {
    border: 1px solid var(--agent-border);
    border-radius: var(--agent-radius-md);
  }
  .diff > summary {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 4px 8px;
    color: var(--vscode-descriptionForeground);
    font-size: 0.85em;
    cursor: pointer;
    user-select: none;
  }
  .diff[open] > summary {
    border-bottom: 1px solid var(--agent-border);
  }
  .diff-label { overflow-wrap: anywhere; }
  /* 差分の見出し行の操作ボタン（issue #291）。コードブロックのmd-code-actionsと揃える */
  .diff-actions { display: flex; flex-shrink: 0; gap: 4px; flex-wrap: wrap; }
  .diff-actions button { padding: 1px 8px; font-size: 0.85em; }
  .diff-body {
    /* 長い差分でも会話全体が伸びきらないようにする */
    max-height: 420px;
    margin: 0;
    padding: 6px 8px;
    overflow: auto;
    font-family: var(--vscode-editor-font-family, monospace);
    font-size: 0.85em;
    line-height: 1.45;
    white-space: pre;
  }
  .diff-body span { display: block; }
  .diff-add {
    background-color: var(--vscode-diffEditor-insertedTextBackground, rgba(80, 200, 120, 0.16));
    color: var(--vscode-gitDecoration-addedResourceForeground, inherit);
  }
  .diff-del {
    background-color: var(--vscode-diffEditor-removedTextBackground, rgba(220, 90, 90, 0.16));
    color: var(--vscode-gitDecoration-deletedResourceForeground, inherit);
  }
  .diff-hunk { color: var(--vscode-descriptionForeground); }
  /* Web検索結果（issue #18）。URLは全部見せる。クリックで外部ブラウザへ */
  .search-results { display: flex; flex-direction: column; gap: 4px; margin-top: 6px; }
  .search-result {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 2px;
    padding: 6px 8px;
    color: inherit;
    background-color: var(--vscode-textCodeBlock-background);
    border: 1px solid var(--agent-border);
    border-radius: var(--agent-radius-md);
    cursor: pointer;
    font-family: inherit;
    font-size: 0.9em;
    text-align: left;
  }
  .search-result:hover { background-color: var(--vscode-list-hoverBackground); }
  .search-result-title { color: var(--vscode-textLink-foreground); }
  .search-result-url {
    overflow-wrap: anywhere;
    color: var(--vscode-descriptionForeground);
    font-size: 0.85em;
  }
  .search-results-fold > summary {
    padding: 4px 0;
    color: var(--vscode-descriptionForeground);
    font-size: 0.85em;
    cursor: pointer;
    user-select: none;
  }
  .search-results-fold[open] > summary { margin-bottom: 4px; }
  .search-results-fold .search-result { margin-bottom: 4px; }

  /* ツール出力系（コマンド実行・思考・MCP呼び出し等）の既定折りたたみ（issue #679）。
     diffと同じ体裁に揃える */
  .body-fold {
    border: 1px solid var(--agent-border);
    border-radius: var(--agent-radius-md);
  }
  .body-fold > summary {
    padding: 4px 8px;
    color: var(--vscode-descriptionForeground);
    font-size: 0.85em;
    cursor: pointer;
    user-select: none;
  }
  .body-fold[open] > summary {
    border-bottom: 1px solid var(--agent-border);
  }
  .body-content {
    max-height: 420px;
    margin: 0;
    padding: 6px 8px;
    overflow: auto;
    background-color: var(--vscode-textCodeBlock-background);
    font-family: var(--vscode-editor-font-family, monospace);
    font-size: 0.85em;
    line-height: 1.45;
    white-space: pre-wrap;
    word-break: break-word;
  }

  /*
   * 応答本文のMarkdown描画（issue #290）。'.body' 直下だけに効かせる（'.tool .body'
   * などコマンド出力・思考は従来どおり生テキストのままのため、ここには来ない）。
   */
  /*
   * 行長（issue #713）。ウィンドウを広げると1行が100文字を超え、折り返したときに
   * 次の行の先頭を見失う。
   *
   * 上限は '.body' 直下の文章要素にだけ掛ける。'.body' 自身へ掛けると、その中の表と
   * コードブロックまで同じ箱に閉じ込められて横へ伸びられなくなる（表は
   * '.md-table-wrap' の横スクロールで見せる設計。§14.60）。'.md-table-wrap' と
   * '.md-code' をここへ並べていないのは、上限を持たせないため。
   *
   * 'hr' は文章ではないが並べる。区切り線だけが本文より長いと、幅が揃わず段落の
   * 区切りに見えなくなる。
   */
  .body > p,
  .body > ul,
  .body > ol,
  .body > h1,
  .body > h2,
  .body > h3,
  .body > h4,
  .body > h5,
  .body > h6,
  .body > blockquote,
  .body > hr {
    max-width: var(--chat-measure);
  }
  /*
   * Markdownを描画しない設定（agent.chat.renderMarkdown: false）のときは '.body' 自身が
   * 本文を持ち、上の子セレクタが当たらない。この場合は表もコードも生テキストなので
   * '.body' へ直接掛けてよい。'plain' の付け外しは chatScript.ts の renderBody が行う。
   */
  .body.plain {
    max-width: var(--chat-measure);
  }
  .body > *:first-child { margin-top: 0; }
  .body > *:last-child { margin-bottom: 0; }
  .body p { margin: 0 0 10px; }
  .body h1, .body h2, .body h3, .body h4, .body h5, .body h6 {
    margin: 14px 0 6px;
    line-height: 1.3;
    font-weight: 600;
  }
  .body h1 { font-size: 1.3em; }
  .body h2 { font-size: 1.2em; }
  .body h3 { font-size: 1.1em; }
  .body h4, .body h5, .body h6 { font-size: 1em; }
  .body ul, .body ol { margin: 4px 0 8px; padding-left: 1.4em; }
  .body ul ul, .body ul ol, .body ol ul, .body ol ol { margin: 2px 0; }
  .body li { margin: 2px 0; }
  .body strong { font-weight: 600; }
  .body em { font-style: italic; }
  .body s { color: var(--vscode-descriptionForeground); }
  .body a { color: var(--vscode-textLink-foreground); cursor: pointer; text-decoration: none; }
  .body a:hover { text-decoration: underline; }
  .body hr {
    margin: 10px 0;
    border: none;
    border-top: 1px solid var(--agent-border);
  }
  /* タスクリスト（issue #332）。チェックボックスは表示専用（クリック不可）で操作は伴わない */
  .md-task-item { list-style: none; margin-left: -1.4em; }
  .md-task-item input[type="checkbox"] { margin-right: 4px; vertical-align: middle; }
  .body blockquote.md-quote {
    margin: 6px 0 10px;
    padding: 2px 10px;
    border-left: 3px solid var(--agent-border);
    color: var(--vscode-descriptionForeground);
  }
  /* 表（issue #332）。列が多いと画面幅を超えるため、ラップ要素だけを横スクロールさせる */
  .md-table-wrap { margin: 6px 0 10px; overflow-x: auto; }
  .md-table { border-collapse: collapse; width: max-content; min-width: 100%; }
  .md-table th, .md-table td {
    padding: 4px 10px;
    border: 1px solid var(--agent-border);
    text-align: left;
  }
  .md-table th { background-color: var(--vscode-editorWidget-background); font-weight: 600; }
  .md-table .md-align-left { text-align: left; }
  .md-table .md-align-center { text-align: center; }
  .md-table .md-align-right { text-align: right; }
  /* インラインコード。コードブロック内（.md-code pre code）は下で上書きする */
  .body code {
    padding: 1px 4px;
    border-radius: var(--agent-radius-md);
    background-color: var(--vscode-textCodeBlock-background);
    font-family: var(--vscode-editor-font-family);
    font-size: 0.9em;
  }
  .md-code {
    margin: 6px 0;
    border: 1px solid var(--agent-border);
    border-radius: var(--agent-radius-md);
    overflow: hidden;
  }
  .md-code-head {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 8px;
    padding: 3px 8px;
    background-color: var(--vscode-editorWidget-background);
    color: var(--vscode-descriptionForeground);
    font-size: 0.8em;
  }
  .md-code-lang { font-family: var(--vscode-editor-font-family); }
  .md-code-actions { display: flex; gap: 4px; flex-wrap: wrap; }
  .md-code-actions button { padding: 1px 8px; font-size: 0.85em; }
  .md-code pre {
    margin: 0;
    padding: 8px 10px;
    overflow: auto;
    font-family: var(--vscode-editor-font-family);
    font-size: 0.9em;
    line-height: 1.45;
  }
  .md-code pre code {
    padding: 0;
    background-color: transparent;
    font-family: inherit;
    font-size: inherit;
  }
  /*
   * 構文強調のトークン色（issue #717）。分類は highlight.ts の CODE_TOKEN_TYPES と
   * 対応する（plain は地の文なので色を持たない）。
   *
   * webviewにはエディタのトークン色（テーマのtokenColors）は渡ってこないため、
   * 意味の近いワークベンチ色で代用する。symbolIcon.* は補完一覧やアウトラインで
   * 種別を示すのに使われる色で、どのテーマでも本文の上に置いて読める前提の値が入る。
   * 取れない場合に備えて、より基本的な変数を代替に置く。
   */
  .md-code .tok-comment { color: var(--vscode-descriptionForeground); }
  .md-code .tok-string {
    color: var(--vscode-symbolIcon-stringForeground, var(--vscode-charts-orange));
  }
  .md-code .tok-keyword {
    color: var(--vscode-symbolIcon-keywordForeground, var(--vscode-textLink-foreground));
  }
  .md-code .tok-number {
    color: var(--vscode-symbolIcon-numberForeground, var(--vscode-charts-green));
  }
  /*
   * ここから下はサイバー外装（issue #1249、設定 agent.chat.skin = cyber、既定）。
   *
   * 規則はすべて body.skin-cyber の配下に置く。plain を選んだときに従来と1pxも
   * 変わらないことを、この構造だけで担保するため。ここより上の規則は外装に関わらず
   * 効く地の見た目で、外装を足すときも触らない。
   *
   * 守っている線引きは2つ:
   *
   * - 可読性: 本文の文字色・背景色・行長（--chat-measure）・密度（--chat-turn-gap 他）・
   *   行間は変えない。本文テキストに text-shadow を掛けない（にじみは可読性を直接下げる）。
   *   発光は枠・左のバー・見出しといった装飾側にだけ載せる。
   * - 軽さ: filter / backdrop-filter は使わない（合成が重く、項目が多いこの画面では効く）。
   *   無限に回るアニメーションは応答中の走査線1本だけで、停止中は動くものが無い。
   *   常時掛かる box-shadow は .item の1層まで。それ以上はホバーとフォーカスのときだけ。
   *   アニメーションの対象は transform と opacity に限る（レイアウトと塗りを再計算させない）。
   *
   * 色は独自に持つ。sharedStyles.ts が色をテーマ変数から取る方針なのは、テーマへの追随を
   * こちらの更新漏れで止めないため。ネオンはテーマ変数から作れない（どのテーマもこの彩度の
   * 色を持たない）ので、外装を選んだときだけ効く独自色として、ここに閉じ込める。地の色
   * （本文・背景）は従来どおりテーマ変数のままで、独自色は装飾にしか使わない。
   */
  body.skin-cyber {
    /* シアン: 自分の発言と、いま動いているもの */
    --agent-neon-1: #4fe3ff;
    /* 紫: エージェントの応答 */
    --agent-neon-2: #b388ff;
    /* マゼンタ: 対応を待っているもの（承認カード） */
    --agent-neon-3: #ff5c8a;
    /* 枠線。地の枠（--agent-border）へシアンを混ぜて、線の存在感だけ上げる */
    --agent-neon-edge: color-mix(in srgb, var(--agent-neon-1) 28%, var(--agent-border));
    /* 発光。box-shadow の色にだけ使う */
    --agent-neon-glow: color-mix(in srgb, var(--agent-neon-1) 45%, transparent);
    /*
     * 外枠の状態の光（応答中=赤、裏で実行中=黄）の濃さ。色は状態ごとに直接混ぜるので、
     * テーマごとの調整はこの値で行う（Issue #2588）
     */
    --agent-status-glow-mix: 55%;
    /* 背景の方眼。1枚の背景画像で出すので要素は増えない */
    --agent-grid-line: color-mix(in srgb, var(--agent-neon-1) 7%, transparent);
    --agent-grid-step: 48px;
    /* カードの地。本文の背景そのものなので、混ぜるのはごく薄く */
    --agent-card-bg: color-mix(
      in srgb,
      var(--agent-neon-1) 4%,
      var(--vscode-editorWidget-background)
    );
    /* カード右上の切り欠き。0px にすると角が戻る（高コントラストテーマで使う） */
    --agent-notch: 10px;
    /* 見出しの書体と字間。端末の表示に寄せる */
    --agent-head-font: var(--vscode-editor-font-family, var(--vscode-font-family));
    --agent-head-tracking: 0.06em;
    /* 走査線の濃さ */
    --agent-scan-opacity: 0.5;
    /* 項目ごとの左のバー。種別ごとに下で差し替える */
    --agent-item-accent: var(--agent-neon-edge);
  }
  /*
   * lightテーマでは彩度と発光を落とす。暗い背景で成立する明るいネオンは、白地では
   * 浮いて本文より目立ってしまう。
   */
  body.skin-cyber.vscode-light {
    --agent-neon-1: #0f7f9c;
    --agent-neon-2: #6b3fd4;
    --agent-neon-3: #c2185b;
    --agent-grid-line: color-mix(in srgb, var(--agent-neon-1) 5%, transparent);
    --agent-neon-glow: color-mix(in srgb, var(--agent-neon-1) 25%, transparent);
    --agent-status-glow-mix: 25%;
    --agent-card-bg: color-mix(
      in srgb,
      var(--agent-neon-1) 2%,
      var(--vscode-editorWidget-background)
    );
    --agent-scan-opacity: 0.35;
  }
  /*
   * 高コントラストテーマでは装飾を無効化する。コントラストを意図して上げているテーマの
   * 前提を、こちらの飾りで崩さない。
   *
   * 個々の規則を打ち消すのではなく、装飾が参照している変数を無色・無寸法へ倒す。規則を
   * 1つずつ名指しで消す形にすると、後から足した装飾が漏れる。
   */
  body.skin-cyber.vscode-high-contrast,
  body.skin-cyber.vscode-high-contrast-light {
    --agent-neon-1: var(--vscode-contrastActiveBorder, var(--vscode-focusBorder));
    --agent-neon-2: var(--vscode-contrastActiveBorder, var(--vscode-focusBorder));
    --agent-neon-3: var(--vscode-inputValidation-warningBorder, var(--vscode-focusBorder));
    --agent-neon-edge: var(--agent-border);
    --agent-neon-glow: transparent;
    --agent-status-glow-mix: 0%;
    --agent-grid-line: transparent;
    --agent-card-bg: var(--vscode-editorWidget-background);
    --agent-notch: 0px;
    --agent-head-font: var(--vscode-font-family);
    --agent-head-tracking: normal;
    --agent-item-accent: transparent;
  }
  /* 背景の方眼。background-attachment: local で本文と一緒にスクロールする */
  body.skin-cyber #log {
    background-image:
      repeating-linear-gradient(
        to right,
        var(--agent-grid-line) 0 1px,
        transparent 1px var(--agent-grid-step)
      ),
      repeating-linear-gradient(
        to bottom,
        var(--agent-grid-line) 0 1px,
        transparent 1px var(--agent-grid-step)
      );
    background-attachment: local;
  }
  /*
   * 発言のカード。右上の角を落として、四角い箱ではなく切り出したパネルに見せる。
   * 左端のバーは inset の box-shadow で出す（要素も余白も増やさずに済む）。
   *
   * clip-path は外側へ出る box-shadow を切り落とすため、発光は必ず inset で書く。
   */
  body.skin-cyber .item {
    border-color: var(--agent-neon-edge);
    background-color: var(--agent-card-bg);
    box-shadow: inset 2px 0 0 var(--agent-item-accent);
    clip-path: polygon(
      0 0,
      calc(100% - var(--agent-notch)) 0,
      100% var(--agent-notch),
      100% 100%,
      0 100%
    );
  }
  /* 貼り付く見出し（issue #716）の背景をカードの地に合わせる。ずれると帯が浮く */
  body.skin-cyber .item .head {
    background-color: var(--agent-card-bg);
    font-family: var(--agent-head-font);
    letter-spacing: var(--agent-head-tracking);
  }
  /* 種別ごとの左のバー。誰の発言か・何のログかを色でも示す */
  body.skin-cyber .item.user { --agent-item-accent: var(--agent-neon-1); }
  body.skin-cyber .item.agent { --agent-item-accent: var(--agent-neon-2); }
  body.skin-cyber .item.reasoning {
    --agent-item-accent: color-mix(in srgb, var(--agent-neon-2) 45%, transparent);
  }
  body.skin-cyber .item.tool {
    --agent-item-accent: color-mix(in srgb, var(--agent-neon-1) 40%, transparent);
  }
  /* 動いている項目は、実行中=赤の役割（外枠・進捗パネルと同じ）にそろえる。ネオンの水色は待機に見える */
  body.skin-cyber .item.running,
  body.skin-cyber .item.status-running {
    --agent-item-accent: var(--vscode-charts-red);
  }
  body.skin-cyber .item.status-running .head { color: var(--vscode-charts-red); }
  /* 失敗した項目は、異常=紫の役割に左のバーもそろえる。見出しだけ紫だと水色のバーで成功と並ぶ（Issue #2583） */
  body.skin-cyber .item.status-failed {
    --agent-item-accent: var(--vscode-charts-purple);
  }
  /*
   * ホバーしたカードだけ枠を起こして薄く光らせる。常時ではなくホバー時にするのは、
   * 項目数に比例して増える描画を避けるため。左のバーは box-shadow ごと上書きされるので、
   * ここでも同じ inset を書き直す。
   */
  body.skin-cyber .item:hover {
    border-color: color-mix(in srgb, var(--agent-neon-1) 55%, var(--agent-border));
    box-shadow:
      inset 2px 0 0 var(--agent-item-accent),
      inset 0 0 18px -10px var(--agent-neon-glow);
  }
  /* 自分の発言。地の textBlockQuote へシアンをごく薄く混ぜ、線をネオンにする */
  body.skin-cyber .item.user .body {
    border-left-color: var(--agent-neon-1);
    background-color: color-mix(
      in srgb,
      var(--agent-neon-1) 7%,
      var(--vscode-textBlockQuote-background)
    );
  }
  /* 応答。カード化で border-left: none にした線を、外装のときだけ紫で戻す */
  body.skin-cyber .item.agent .body {
    border-left: 2px solid color-mix(in srgb, var(--agent-neon-2) 55%, transparent);
  }
  /* 対応を待っている承認カード。役割の色（警告）は変えず、発光だけ足す */
  body.skin-cyber .approval {
    border-color: var(--agent-neon-3);
    box-shadow: inset 0 0 20px -12px var(--agent-neon-3);
  }
  /*
   * 応答中かどうかを示す外枠（issue #701）に発光を足す。線の色の役割（待機=青 /
   * バックグラウンド=黄 / 応答中=赤）は上の規則のままで、光もその色にそろえる。
   * 待機中はネオンの光のまま。裏で実行中も水色が残ると、黄の線が待機に寄って見える（Issue #2588）。
   * 濃さは --agent-status-glow-mix で持ち、高コントラストでは 0% にして光を消す。
   */
  body.skin-cyber::after { box-shadow: inset 0 0 14px -4px var(--agent-neon-glow); }
  /* 応答中の赤より前に置く。今は !busy の時しか付かないが、重なった時は赤を優先する */
  body.skin-cyber.background-running::after {
    box-shadow: inset 0 0 20px -4px
      color-mix(in srgb, var(--vscode-charts-yellow) var(--agent-status-glow-mix), transparent);
  }
  body.skin-cyber.busy::after {
    box-shadow: inset 0 0 20px -4px
      color-mix(in srgb, var(--vscode-charts-red) var(--agent-status-glow-mix), transparent);
  }
  /*
   * 応答中だけ走査線を1本流す。この画面で無限に回るアニメーションはこれだけで、応答が
   * 止まると要素ごと消える（body の busy クラスが外れる）。動かすのは transform だけ。
   *
   * prefers-reduced-motion のときは reducedMotionStyles() が全称セレクタで極短時間へ
   * 潰すため、ここでの個別対応は要らない。
   */
  body.skin-cyber.busy::before {
    content: '';
    position: fixed;
    left: 0;
    right: 0;
    top: 0;
    height: 2px;
    pointer-events: none;
    /* 外枠（body::after）と同じ層。本文より前、浮き出すメニュー（10）には譲る */
    z-index: 1;
    background-image: linear-gradient(to right, transparent, var(--vscode-charts-red), transparent);
    opacity: var(--agent-scan-opacity);
    animation: agent-scanline 3.2s linear infinite;
  }
  /* 高コントラストテーマでは走査線そのものを出さない（動きごと止める） */
  body.skin-cyber.vscode-high-contrast.busy::before,
  body.skin-cyber.vscode-high-contrast-light.busy::before {
    content: none;
  }
  @keyframes agent-scanline {
    from { transform: translateY(0); }
    to { transform: translateY(100vh); }
  }
  /* 入力欄。境界をネオンにし、書いている間はリングで囲う */
  body.skin-cyber #composer { border-top-color: var(--agent-neon-edge); }
  body.skin-cyber #composerInputRow textarea:focus {
    outline-color: var(--agent-neon-1);
    box-shadow:
      0 0 0 1px var(--agent-neon-1),
      0 0 12px -4px var(--agent-neon-glow);
  }
  /* 会話内の移動ボタンも同じ線でそろえる */
  body.skin-cyber #conversationNavigation button { border-color: var(--agent-neon-edge); }
  body.skin-cyber #conversationNavigation button:hover {
    border-color: var(--agent-neon-1);
    box-shadow: 0 0 10px -3px var(--agent-neon-glow);
  }
  /* コードブロックの枠も線だけそろえる（中身の色は構文強調のままにする） */
  body.skin-cyber .md-code { border-color: var(--agent-neon-edge); }
${reducedMotionStyles()}
`;
}
