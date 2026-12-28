/**
 * Mission Control（Issue #2136）の見た目。
 *
 * 色はVS Codeのテーマ変数（`--vscode-*`）だけで決める。ピルの文字色は常に前景色にし、
 * 状態の色は枠と薄い背景にだけ使う（ライト・ダークのどちらでも文字が背景に沈まない）。
 * ハイコントラストでは背景の色を消し、`--vscode-contrastBorder`の枠で区切る。
 */
export const MISSION_CONTROL_STYLES = `
* { box-sizing: border-box; }
.document-preview { max-height: 45vh; overflow: auto; overflow-wrap: anywhere; padding: 8px; }
.document-preview pre { white-space: pre-wrap; }
.document-map { border-left: 2px solid var(--vscode-textLink-foreground); margin: 6px; }
.document-node { display: flex; align-items: center; gap: 6px; padding: 4px 0; }
.document-node > span { font-size: 20px; color: var(--vscode-textLink-foreground); }
.document-node > div { border: 1px solid var(--vscode-panel-border); border-radius: 4px; padding: 6px; min-width: 0; }
html, body { height: 100%; }
body { margin: 0; padding: 0; color: var(--vscode-foreground); background: var(--vscode-editor-background); font-family: var(--vscode-font-family); font-size: var(--vscode-font-size, 13px); }
button, input, textarea, select { font: inherit; }
:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 1px; }
.mc { display: grid; grid-template-columns: minmax(160px, 220px) minmax(0, 1fr) minmax(260px, 38%); grid-template-rows: auto minmax(0, 1fr); height: 100vh; }
.mc-header { grid-column: 1 / -1; display: flex; flex-wrap: wrap; align-items: center; gap: 4px 12px; padding: 3px 10px; border-bottom: 1px solid var(--vscode-panel-border); }
.mc-header-usage { display: flex; flex-wrap: wrap; gap: 4px 12px; padding: 0; color: inherit; background: none; border: 0; cursor: pointer; text-align: left; }
.mc-header-filter { margin-left: auto; }
.mc-summary { position: relative; display: flex; gap: 4px 10px; }
.mc-summary-section { padding: 0 4px; color: inherit; background: none; border: 1px solid transparent; border-radius: 3px; cursor: pointer; }
.mc-summary-section:hover, .mc-summary-section[aria-expanded="true"] { border-color: var(--vscode-panel-border); background: var(--vscode-list-hoverBackground); }
.mc-summary-section.alert { color: var(--vscode-editorWarning-foreground, var(--vscode-foreground)); font-weight: 700; }
.mc-summary-pop { position: absolute; top: calc(100% + 4px); left: 0; z-index: 30; min-width: 320px; max-width: min(560px, 90vw); max-height: 60vh; overflow: auto; padding: 6px; background: var(--vscode-editorWidget-background, var(--vscode-editor-background)); border: 1px solid var(--vscode-widget-border, var(--vscode-panel-border)); border-radius: 4px; box-shadow: 0 2px 8px var(--vscode-widget-shadow, transparent); }
.mc-summary-pop h3 { margin: 6px 4px 2px; font-size: 11px; color: var(--vscode-descriptionForeground); }
.mc-summary-pop ul { margin: 0; padding: 0; list-style: none; }
.mc-summary-pop p { margin: 4px; }
.mc-summary-item { display: block; width: 100%; padding: 3px 6px; color: inherit; background: none; border: 0; border-radius: 3px; text-align: left; cursor: pointer; }
.mc-summary-item:hover, .mc-summary-item:focus-visible { background: var(--vscode-list-hoverBackground); }
.mc-summary-item.static { display: inline; cursor: default; }
.mc-header-item.limited, .help-box li.limited { color: var(--vscode-errorForeground); }
.pane { min-width: 0; min-height: 0; overflow: auto; border-right: 1px solid var(--vscode-panel-border); }
.pane:last-child { border-right: 0; }
.pane-title { margin: 0; padding: 8px 10px; font-size: 11px; font-weight: 700; letter-spacing: .06em; text-transform: uppercase; color: var(--vscode-descriptionForeground); }
.rail-item { display: flex; align-items: center; gap: 6px; width: 100%; padding: 4px 10px; color: inherit; background: none; border: 0; border-left: 2px solid transparent; text-align: left; cursor: pointer; }
.rail-item:hover { background: var(--vscode-list-hoverBackground); }
.rail-item.active { background: var(--vscode-list-activeSelectionBackground); color: var(--vscode-list-activeSelectionForeground); border-left-color: var(--vscode-focusBorder); }
.rail-label { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.count { color: inherit; opacity: .8; font-variant-numeric: tabular-nums; }
.badge { min-width: 18px; padding: 0 5px; border-radius: 9px; text-align: center; font-size: 11px; font-weight: 700; color: var(--vscode-badge-foreground); background: var(--vscode-badge-background); }
.filters { display: grid; gap: 6px; padding: 8px 10px; border-top: 1px solid var(--vscode-panel-border); }
.seg { display: flex; gap: 2px; }
.seg button { flex: 1 1 0; padding: 2px 4px; color: var(--vscode-button-secondaryForeground, var(--vscode-foreground)); background: var(--vscode-button-secondaryBackground, transparent); border: 1px solid var(--vscode-panel-border); border-radius: 3px; cursor: pointer; }
.seg button[aria-pressed="true"] { color: var(--vscode-button-foreground); background: var(--vscode-button-background); border-color: var(--vscode-button-background); }
.check { display: flex; align-items: center; gap: 6px; cursor: pointer; color: var(--vscode-descriptionForeground); }
.center { display: grid; grid-template-columns: minmax(0, 1fr); grid-template-rows: fit-content(30%) fit-content(30%) fit-content(30%) minmax(96px, 1fr); }
.toolbar { min-height: 0; overflow: auto; display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding: 6px 10px; border-bottom: 1px solid var(--vscode-panel-border); }
.toolbar .seg button { white-space: nowrap; }
.search { flex: 1 1 auto; min-width: 0; padding: 3px 6px; color: var(--vscode-input-foreground); background: var(--vscode-input-background); border: 1px solid var(--vscode-input-border, var(--vscode-panel-border)); border-radius: 3px; }
.btn { padding: 3px 10px; color: var(--vscode-button-secondaryForeground, var(--vscode-foreground)); background: var(--vscode-button-secondaryBackground, transparent); border: 1px solid var(--vscode-button-border, var(--vscode-panel-border)); border-radius: 3px; cursor: pointer; white-space: nowrap; }
.btn:hover:not(:disabled) { background: var(--vscode-button-secondaryHoverBackground, var(--vscode-list-hoverBackground)); }
.btn.primary { color: var(--vscode-button-foreground); background: var(--vscode-button-background); border-color: var(--vscode-button-border, var(--vscode-button-background)); }
.btn.primary:hover:not(:disabled) { background: var(--vscode-button-hoverBackground); }
.btn:disabled, .btn[aria-disabled='true'] { opacity: .5; cursor: default; }
.btn kbd, .choice kbd { margin-right: 4px; opacity: .75; font-family: var(--vscode-editor-font-family, monospace); font-size: 11px; }
.section { min-height: 0; overflow: auto; }
.section + .section { border-top: 1px solid var(--vscode-panel-border); }
.row { display: grid; grid-template-columns: 18px minmax(0, 1fr) auto; align-items: center; gap: 2px 8px; padding: 5px 10px; border-left: 2px solid transparent; cursor: pointer; }
.row:hover { background: var(--vscode-list-hoverBackground); }
.row.selected { background: var(--vscode-list-inactiveSelectionBackground); border-left-color: var(--vscode-focusBorder); }
.row.sent { opacity: .55; }
.row-title { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 600; }
.row-sub { grid-column: 2 / 4; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--vscode-descriptionForeground); font-size: 12px; }
.row-sub.row-git { display: flex; flex-wrap: wrap; gap: 2px 8px; align-items: baseline; white-space: normal; cursor: auto; }
.row-git button { cursor: pointer; padding: 0; background: transparent; color: var(--vscode-textLink-foreground); text-decoration: underline; border: none; }
.git-list { flex: 1 0 100%; min-width: 0; max-height: 12em; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; font-family: var(--vscode-editor-font-family); }
.row-meta { color: var(--vscode-descriptionForeground); font-size: 12px; white-space: nowrap; font-variant-numeric: tabular-nums; }
.icon { width: 16px; height: 16px; fill: none; stroke: currentColor; stroke-width: 1.5; stroke-linecap: round; stroke-linejoin: round; }
.group-title { position: sticky; top: 0; z-index: 1; display: flex; gap: 6px; align-items: center; margin: 0; padding: 4px 10px; font-size: 12px; font-weight: 700; color: var(--vscode-descriptionForeground); background: var(--vscode-editor-background); border-bottom: 1px solid var(--vscode-panel-border); }
.grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(200px, 1fr)); gap: 8px; padding: 8px 10px; }
.grid .row { grid-template-columns: 18px minmax(0, 1fr); border: 1px solid var(--vscode-panel-border); border-radius: 6px; }
.grid .row-meta, .grid .row-sub { grid-column: 1 / 3; }
.pill { --pill: var(--vscode-descriptionForeground); display: inline-block; padding: 0 7px; border: 1px solid var(--pill); border-radius: 9px; font-size: 11px; line-height: 16px; white-space: nowrap; color: var(--vscode-foreground); background: color-mix(in srgb, var(--pill) 18%, transparent); }
/* 状態の色はチャットの外枠（待機=青・応答中=赤・裏で実行中=黄）にそろえる（Issue 2569） */
.pill.approvalPending { --pill: var(--vscode-charts-orange); }
.pill.handoffPending { --pill: var(--vscode-charts-green); }
.pill.running { --pill: var(--vscode-charts-red); }
.pill.backgroundRunning { --pill: var(--vscode-charts-yellow); }
.pill.idle { --pill: var(--vscode-descriptionForeground); }
.pill.error { --pill: var(--vscode-charts-purple); }
body.vscode-high-contrast .pill, body.vscode-high-contrast-light .pill { background: transparent; border-color: var(--vscode-contrastBorder, var(--pill)); }
body.vscode-high-contrast .row.selected, body.vscode-high-contrast-light .row.selected { outline: 1px dashed var(--vscode-contrastActiveBorder, var(--vscode-focusBorder)); }
.empty { padding: 10px; color: var(--vscode-descriptionForeground); }
.detail { padding: 10px; display: grid; gap: 10px; align-content: start; }
.detail-main, .detail-group { display: grid; grid-template-columns: minmax(0, 1fr); gap: 10px; align-content: start; }
.detail-main { gap: 8px; }
.detail-main .conversation-log { max-height: var(--mc-log-max, 60vh); }
.detail-head { display: flex; align-items: start; justify-content: space-between; gap: 8px; }
.detail-head h2 { flex: 1 1 auto; min-width: 0; }
.detail-head .btn { flex: none; }
.detail h2 { margin: 0; font-size: 14px; overflow-wrap: anywhere; }
.detail h3 { margin: 0 0 4px; font-size: 12px; color: var(--vscode-descriptionForeground); }
.git-panel { min-width: 0; max-height: 65vh; overflow: auto; overflow-wrap: anywhere; border: 1px solid var(--vscode-panel-border); padding: 0 8px 8px; }
.mc:has(.center details[open] .git-panel) .mc-header { padding-right: max(260px, 38vw); }
.center:has(details[open] .git-panel) + [data-pane="detail"] { visibility: hidden; }
.center .git-panel { position: fixed; inset: 0 0 0 auto; width: max(260px, 38%); max-height: none; z-index: 2; background: var(--vscode-editor-background); }
.git-panel header { position: sticky; top: 0; background: var(--vscode-editor-background); padding: 6px 0; }
.git-panel .btn, .git-panel input, .git-panel select { max-width: calc(100% - 6px); margin: 3px; white-space: normal; }
.git-panel span { color: var(--vscode-descriptionForeground); margin-right: 0.7em; }
.git-panel .git-file { display: block; text-align: left; white-space: pre-wrap; }
.git-panel pre { overflow: auto; max-height: 32vh; font-family: var(--vscode-editor-font-family); }
.report-view { margin: 4px 0; }
.report-frame { display: block; width: 100%; height: 70vh; margin-top: 4px; border: 1px solid var(--vscode-panel-border); border-radius: 3px; background: var(--vscode-editor-background); }
.diff-view { margin: 4px 0; padding: 4px 0; overflow: auto; max-height: 50vh; white-space: pre; font-family: var(--vscode-editor-font-family, monospace); font-size: 12px; border: 1px solid var(--vscode-panel-border); border-radius: 3px; }
.diff-line { display: block; padding: 0 6px; min-width: max-content; }
.diff-add { background: var(--vscode-diffEditor-insertedLineBackground); }
.diff-del { background: var(--vscode-diffEditor-removedLineBackground); }
.diff-hunk { color: var(--vscode-textLink-foreground); }
.diff-meta { color: var(--vscode-descriptionForeground); }
body.vscode-high-contrast .diff-add, body.vscode-high-contrast-light .diff-add { background: transparent; outline: 1px solid var(--vscode-diffEditor-insertedTextBorder, var(--vscode-contrastBorder)); outline-offset: -1px; }
body.vscode-high-contrast .diff-del, body.vscode-high-contrast-light .diff-del { background: transparent; outline: 1px dashed var(--vscode-diffEditor-removedTextBorder, var(--vscode-contrastBorder)); outline-offset: -1px; }
.pre { margin: 0; padding: 6px 8px; white-space: pre-wrap; overflow-wrap: anywhere; font-family: var(--vscode-editor-font-family, monospace); font-size: 12px; background: var(--vscode-textCodeBlock-background, transparent); border: 1px solid var(--vscode-panel-border); border-radius: 3px; max-height: 260px; overflow: auto; }
.actions { display: flex; flex-wrap: wrap; gap: 6px; }
.choices { display: grid; gap: 4px; }
.choice { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 0 6px; padding: 4px 8px; text-align: left; color: inherit; background: none; border: 1px solid var(--vscode-panel-border); border-radius: 3px; cursor: pointer; }
.choice:hover { background: var(--vscode-list-hoverBackground); }
.choice[aria-pressed="true"] { border-color: var(--vscode-focusBorder); background: var(--vscode-list-inactiveSelectionBackground); }
.choice-desc { grid-column: 2; color: var(--vscode-descriptionForeground); font-size: 12px; }
.question { display: grid; gap: 6px; padding: 6px; border-left: 2px solid transparent; }
.question.active { border-left-color: var(--vscode-focusBorder); }
.text-input { width: 100%; padding: 4px 6px; color: var(--vscode-input-foreground); background: var(--vscode-input-background); border: 1px solid var(--vscode-input-border, var(--vscode-panel-border)); border-radius: 3px; resize: vertical; }
.error { color: var(--vscode-errorForeground); }
.notice { color: var(--vscode-descriptionForeground); }
.turn { border-left: 2px solid var(--vscode-panel-border); padding-left: 8px; }
.turn.user { border-left-color: var(--vscode-charts-blue); }
.turn-role { margin: 0; font-size: 11px; font-weight: 700; color: var(--vscode-descriptionForeground); }
.turn-text { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; font-size: 12px; }
.conversation { display: grid; gap: 6px; min-width: 0; }
.turn-search { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.turn-search-input { flex: 1 1 160px; min-width: 0; padding: 2px 6px; color: var(--vscode-input-foreground); background: var(--vscode-input-background); border: 1px solid var(--vscode-input-border, var(--vscode-panel-border)); }
.turn-search-count { font-size: 11px; }
.turn-log { display: grid; gap: 8px; align-content: start; max-height: 60vh; overflow-y: auto; padding-right: 4px; }
.turn-older { margin: 0; text-align: center; font-size: 11px; }
.turn.agent { border-left-color: var(--vscode-charts-green, var(--vscode-panel-border)); }
.turn.tool, .turn.diff { border-left-style: dashed; }
.turn-fold { display: flex; gap: 4px; align-items: baseline; width: 100%; padding: 0; text-align: left; color: inherit; background: none; border: none; cursor: pointer; font-size: 12px; min-width: 0; }
.turn-fold:focus-visible { outline: 1px solid var(--vscode-focusBorder); }
.turn-fold .turn-role { flex: none; }
.turn-title { font-family: var(--vscode-editor-font-family, monospace); overflow-wrap: anywhere; color: var(--vscode-descriptionForeground); }
.turn-output { margin: 4px 0 0; max-height: 40vh; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; font-size: 11px; font-family: var(--vscode-editor-font-family, monospace); background: var(--vscode-textCodeBlock-background, transparent); padding: 4px 6px; }
.turn-quote { margin: 4px 0 0; font-size: 11px; }
.quote-preview { margin: 6px 0; padding: 6px 8px; border: 1px solid var(--vscode-focusBorder, var(--vscode-panel-border)); border-radius: 4px; }
.quote-preview .quote-source { margin: 0 0 4px; font-size: 12px; overflow-wrap: anywhere; }
.quote-preview .quote-question { display: flex; gap: 6px; align-items: center; font-size: 12px; }
.quote-preview .quote-question input { flex: 1; min-width: 0; }
.quote-excerpt { margin: 6px 0; max-height: 30vh; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; font-size: 11px; font-family: var(--vscode-editor-font-family, monospace); background: var(--vscode-textCodeBlock-background, transparent); padding: 4px 6px; }
.quote-actions { display: flex; gap: 6px; }
.turn-hidden-match { font-size: 11px; }
.turn-timing { flex: none; margin-left: auto; padding-left: 8px; font-size: 11px; color: var(--vscode-descriptionForeground); white-space: nowrap; }
.turn-timing.partial { color: var(--vscode-editorWarning-foreground, var(--vscode-descriptionForeground)); }
.turn-checkpoint { flex: none; margin-left: auto; padding-left: 8px; font-size: 11px; color: var(--vscode-descriptionForeground); white-space: nowrap; }
.turn-timing + .turn-checkpoint { margin-left: 0; }
.turn-checkpoint.partial { color: var(--vscode-editorWarning-foreground, var(--vscode-descriptionForeground)); }
.turn-checkpoint-detail { margin: 2px 0 2px 20px; padding: 0; list-style: none; font-size: 11px; color: var(--vscode-descriptionForeground); overflow-wrap: anywhere; }
.tool-timing-summary { display: grid; gap: 2px; }
.tool-timing-total, .tool-timing-unrecorded { margin: 0; font-size: 11px; }
.tool-timing-longest { margin: 0; padding-left: 20px; font-size: 11px; }
.tool-timing-jump { padding: 0; color: var(--vscode-textLink-foreground); background: none; border: none; cursor: pointer; text-align: left; font-size: 11px; }
.tool-timing-jump:hover { text-decoration: underline; }
.tool-timing-jump:focus-visible { outline: 1px solid var(--vscode-focusBorder); }
.child-activity { display: grid; gap: 4px; margin: 4px 0; }
.child-activity-title { margin: 0; font-size: 11px; }
.child-activity-list { border-collapse: collapse; font-size: 11px; }
.child-activity-list th, .child-activity-list td { text-align: left; padding: 1px 8px 1px 0; }
.child-activity-id { word-break: break-all; opacity: 0.8; }
.child-activity-events { margin: 0; padding-left: 20px; font-size: 11px; }
.child-activity-open, .child-activity-jump { padding: 0; color: var(--vscode-textLink-foreground); background: none; border: none; cursor: pointer; text-align: left; font-size: 11px; }
.child-history-box { box-sizing: border-box; min-width: 0; width: min(900px, 96vw); max-height: 86vh; display: flex; flex-direction: column; gap: 6px; overflow-y: auto; outline: none; }
.child-history-box > h2, .child-history-box > p { margin: 0; flex: none; }
.child-history-box > .actions { flex: none; position: sticky; bottom: 0; background: inherit; }
.child-history-list { flex: 0 1 auto; min-height: 80px; max-height: none; margin: 0; padding: 0 4px 0 0; list-style: none; }
.child-history-origin { font-size: 11px; padding: 0 4px; border: 1px solid var(--vscode-panel-border); border-radius: 3px; }
.child-history-truncated { font-size: 11px; margin-left: 6px; color: var(--vscode-editorWarning-foreground, var(--vscode-descriptionForeground)); }
.child-history-open { margin: 2px 0; }
.child-activity-open:hover, .child-activity-jump:hover { text-decoration: underline; }
.child-activity-open:focus-visible, .child-activity-jump:focus-visible { outline: 1px solid var(--vscode-focusBorder); }
.turn-match { color: inherit; background: var(--vscode-editor-findMatchHighlightBackground, var(--vscode-editor-selectionHighlightBackground)); }
.turn-match.current { background: var(--vscode-editor-findMatchBackground, var(--vscode-editor-selectionBackground)); outline: 1px solid var(--vscode-editor-findMatchBorder, var(--vscode-focusBorder)); }
.help { position: fixed; inset: 0; z-index: 40; display: grid; place-items: center; background: color-mix(in srgb, var(--vscode-editor-background) 70%, transparent); }
.help-box { min-width: 280px; padding: 12px 16px; background: var(--vscode-editorWidget-background, var(--vscode-editor-background)); border: 1px solid var(--vscode-editorWidget-border, var(--vscode-panel-border)); border-radius: 6px; }
.help-box table { border-collapse: collapse; }
.help-box td { padding: 2px 10px 2px 0; }
.help-box.usage-detail { box-sizing: border-box; min-width: 0; width: min(1060px, 96vw); max-height: 86vh; overflow: auto; }
.chat-usage-table { overflow-x: auto; }
.chat-usage-table table { width: 100%; font-variant-numeric: tabular-nums; }
.chat-usage-table th, .chat-usage-table td { padding: 4px 8px; text-align: right; white-space: nowrap; border-bottom: 1px solid var(--vscode-panel-border); }
.chat-usage-table th[scope="row"], .chat-usage-table th:first-child { text-align: left; }
.usage-forecast-table th, .usage-forecast-table td { text-align: left; vertical-align: top; white-space: normal; }
.help-box.usage-history { width: min(960px, 96vw); max-height: 86vh; overflow-y: auto; }
.token-history-form { display: flex; flex-wrap: wrap; gap: 8px 16px; margin: 4px 0 8px; }
.token-history-form label { display: flex; flex-direction: column; gap: 2px; font-size: 12px; }
.usage-history-series { margin: 4px 0 12px; }
.usage-history-series h4 { margin: 6px 0 2px; }
.usage-chart { display: block; width: 100%; max-width: 520px; height: auto; }
.usage-chart-grid { stroke: var(--vscode-panel-border, var(--vscode-descriptionForeground)); stroke-width: 1; }
.usage-chart-line { fill: none; stroke: var(--vscode-charts-blue, var(--vscode-foreground)); stroke-width: 1.5; }
.usage-chart-dot { fill: var(--vscode-charts-blue, var(--vscode-foreground)); }
.usage-chart-bar { fill: var(--vscode-charts-green, var(--vscode-charts-blue)); }
.usage-chart-text { fill: var(--vscode-descriptionForeground); font-size: 9px; }
.help-box kbd { font-family: var(--vscode-editor-font-family, monospace); }
.toast { position: fixed; right: 12px; bottom: 12px; padding: 6px 10px; border-radius: 4px; color: var(--vscode-notifications-foreground, var(--vscode-foreground)); background: var(--vscode-notifications-background, var(--vscode-editorWidget-background)); border: 1px solid var(--vscode-notifications-border, var(--vscode-panel-border)); }
.toast:empty { display: none; }
.selection-announcer { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
.pill.stalled { --pill: var(--vscode-charts-purple); }
.row-out { grid-column: 2 / 4; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: var(--vscode-editor-font-family, monospace); font-size: 11px; color: var(--vscode-descriptionForeground); }
.grid .row-out { grid-column: 1 / 3; }
.composer { display: grid; gap: 4px; margin-top: 8px; }
/* 指示欄の添付・候補・送信キュー（Issue 2158） */
.composer-field { position: relative; }
.composer-attachments { display: flex; flex-wrap: wrap; gap: 4px; }
.composer-attachment { display: inline-flex; align-items: center; gap: 4px; padding: 1px 6px; border: 1px solid var(--vscode-panel-border); border-radius: 3px; font-size: 11px; }
.composer-attachment img { width: 24px; height: 24px; object-fit: cover; }
.composer-candidates { list-style: none; margin: 2px 0 0; padding: 2px; max-height: 30vh; overflow: auto; border: 1px solid var(--vscode-focusBorder); border-radius: 3px; background: var(--vscode-editorWidget-background, var(--vscode-editor-background)); }
.composer-candidate { display: flex; justify-content: space-between; gap: 12px; padding: 2px 6px; border-radius: 3px; cursor: pointer; font-family: var(--vscode-editor-font-family, monospace); font-size: 12px; }
.composer-candidate.selected { background: var(--vscode-list-activeSelectionBackground); color: var(--vscode-list-activeSelectionForeground); }
.composer-candidate .desc { opacity: .75; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: inherit; }
.composer-queue { list-style: none; margin: 0; padding: 0; display: grid; gap: 2px; }
.composer-queue button { width: 100%; text-align: left; white-space: pre-wrap; word-break: break-word; }
.warn { color: var(--vscode-editorWarning-foreground, var(--vscode-charts-yellow)); }
.help-box.launch-box { box-sizing: border-box; width: min(560px, 92vw); max-height: 96vh; overflow-y: auto; display: grid; gap: 8px; }
.launch-box label { display: grid; gap: 2px; }
.capabilities-columns { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 26em), 1fr)); gap: 8px; }
.capabilities-table { width: 100%; border-collapse: collapse; margin-bottom: 8px; font-size: 0.92em; }
.capabilities-table caption { text-align: left; font-weight: 600; padding: 2px 0; }
.capabilities-table th, .capabilities-table td { text-align: left; padding: 2px 4px; border-bottom: 1px solid var(--vscode-panel-border, transparent); overflow-wrap: anywhere; }
.capabilities-table tr[data-capability-state='failed'] td { color: var(--vscode-errorForeground, inherit); }
.capabilities-table tr[data-capability-state='disabled'] td,
.capabilities-table tr[data-capability-state='unsupported'] td { opacity: 0.6; }
.launch-row { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
.launch-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 6px 8px; }
.launch-grid label { display: grid; gap: 2px; }
.row.marked { box-shadow: inset 3px 0 var(--vscode-charts-blue, var(--vscode-focusBorder)); }
.mark { color: var(--vscode-charts-blue, var(--vscode-focusBorder)); font-weight: 700; text-align: center; }
.mark-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; padding: 4px 10px; margin-bottom: 4px; background: var(--vscode-editorWidget-background, transparent); border: 1px solid var(--vscode-panel-border); border-radius: 4px; }
.runs-pane { display: grid; grid-template-rows: auto auto minmax(0, 1fr); }
.run-task { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 2px 8px; padding: 3px 0; border-bottom: 1px solid var(--vscode-panel-border); }
.run-task.done { opacity: .55; }
.run-task { cursor: pointer; border-left: 2px solid transparent; padding-left: 4px; }
.run-task.selected { background: var(--vscode-list-inactiveSelectionBackground); border-left-color: var(--vscode-focusBorder); }
.requirements { display: grid; gap: 6px; overflow-wrap: anywhere; }
.requirements article { padding: 6px; border-left: 2px solid var(--vscode-panel-border); }
.requirements article:focus { border-color: var(--vscode-focusBorder); background: var(--vscode-list-inactiveSelectionBackground); }
.requirements .actions { margin-top: 4px; align-items: center; }
.requirements summary { cursor: pointer; }
.run-task-actions { grid-column: 1 / -1; display: flex; flex-wrap: wrap; gap: 6px; }
.run-task .pill { margin-right: 4px; }
.issue-box { width: min(640px, 94vw); }
/* 箱には.history-boxも付くので、後にある.history-boxの幅に負けないよう.help-boxを重ねる。
   gridの列はminmax(0, 1fr)にして、nowrapの題名で列が広がり本文ボタンが枠の外へ出るのを防ぐ（Issue 2590） */
.help-box.forge-box { width: min(880px, 96vw); max-height: 88vh; overflow-y: auto; grid-template-columns: minmax(0, 1fr); }
.forge-box h3 { margin: 8px 0 4px; font-size: 1em; }
.forge-controls { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.forge-list { list-style: none; margin: 0; padding: 0; display: grid; grid-template-columns: minmax(0, 1fr); gap: 2px; }
.forge-row { display: flex; gap: 8px; align-items: center; min-width: 0; }
.forge-row .row-title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.forge-state { flex: none; min-width: 4em; text-align: center; padding: 0 4px; border-radius: 3px; border: 1px solid var(--vscode-panel-border); font-size: 0.9em; }
.forge-open { border-color: var(--vscode-charts-green, var(--vscode-panel-border)); }
.forge-merged { border-color: var(--vscode-charts-purple, var(--vscode-panel-border)); }
.forge-closed { opacity: 0.7; }
.forge-order { margin: 2px 0 4px; padding-left: 2.4em; }
.forge-order .sent { opacity: 0.6; }
.forge-body { margin: 4px 0; padding: 6px 8px; max-height: 50vh; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; border: 1px solid var(--vscode-panel-border); border-radius: 3px; background: var(--vscode-editor-background); }
.history-box { width: min(720px, 94vw); display: grid; gap: 8px; }
.roundtable-box { max-height: 88vh; overflow-y: auto; }
.roundtable-participants { display: grid; gap: 4px; border: 1px solid var(--vscode-panel-border); }
.roundtable-box textarea { width: 100%; box-sizing: border-box; }
.takeover label { display: block; margin-top: 8px; }
.takeover textarea { display: block; width: 100%; box-sizing: border-box; }
.takeover .artifact-list > .btn { margin-top: 8px; }
.help-box.candidate-box { box-sizing: border-box; width: min(1060px, 96vw); max-height: 92vh; overflow-y: auto; display: grid; grid-template-columns: minmax(0, 1fr); gap: 8px; }
.candidate-form, .candidate-detail { display: grid; grid-template-columns: minmax(0, 1fr); gap: 8px; }
.candidate-form label { display: grid; gap: 2px; }
.candidate-box select { max-width: 100%; }
.candidate-form fieldset { min-width: 0; display: grid; gap: 6px; border: 1px solid var(--vscode-panel-border); border-radius: 3px; }
.candidate-scroll { overflow-x: auto; }
.candidate-scroll table { width: 100%; }
.candidate-scroll th { text-align: left; padding: 2px 10px 2px 0; white-space: nowrap; }
.candidate-scroll td { vertical-align: top; padding: 6px 10px 6px 0; border-top: 1px solid var(--vscode-panel-border); }
.candidate-scroll td:last-child { width: 40%; }
.candidate-scroll .error, .candidate-scroll li, .candidate-path { overflow-wrap: anywhere; }
.candidate-scroll ul { margin: 4px 0; padding-left: 18px; max-height: 30vh; overflow-y: auto; }
.candidate-text { margin: 4px 0; max-height: 30vh; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; }
.candidate-path { color: var(--vscode-descriptionForeground); font-size: 11px; }
.restore ul { margin: 4px 0; padding-left: 18px; overflow-wrap: anywhere; }
.restore-points { max-height: 40vh; overflow-y: auto; }
.restore-points li { margin-bottom: 4px; }
.roundtable-result h4 { margin: 6px 0 2px; }
.roundtable-result ul { margin: 0; padding-left: 18px; }
.roundtable-round { border-top: 1px solid var(--vscode-panel-border); padding-top: 4px; white-space: pre-wrap; }
.history-filter { display: grid; grid-template-columns: minmax(0, 2fr) auto minmax(0, 1fr) auto auto; gap: 6px; }
.history-scope { display: flex; align-items: center; gap: 4px; white-space: nowrap; }
.ledger-filter { display: grid; grid-template-columns: minmax(0, 2fr) minmax(0, 1.5fr) auto auto auto; gap: 6px; }
.history-list .row-sub.prompt { font-style: italic; }
.history-list { max-height: 50vh; overflow: auto; border: 1px solid var(--vscode-panel-border); border-radius: 3px; }
.history-groups { display: grid; gap: 4px; }
.history-groups-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.history-groups-bar .text-input { flex: 1 1 160px; min-width: 0; }
.history-group-members { margin: 0; padding-left: 22px; max-height: 24vh; overflow: auto; }
.history-group-members li { display: flex; align-items: center; gap: 4px; }
.history-group-members .member-title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.history-group-members li.missing .member-title { opacity: 0.7; font-style: italic; }
.history-list .row-check { margin: 0 4px 0 0; }
.history-list .row { grid-template-columns: auto auto minmax(0, 1fr) auto auto; }
.history-list .row-sub { grid-column: 3 / 6; }
.history-list .row-lineage { padding: 0 6px; font-size: 12px; }
.history-box > [hidden] { display: none; }
.help-box.lineage-box { box-sizing: border-box; min-width: 0; width: min(1100px, 94vw); grid-template-columns: minmax(0, 1fr); }
.history-tree { display: grid; grid-template-columns: minmax(0, 1fr); gap: 8px; }
.history-tree-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 8px; }
.lineage-box .btn { min-height: 24px; }
.lineage-query-box { display: flex; flex: 1 1 240px; align-items: center; min-width: 0; }
.lineage-query { flex: 1; min-width: 0; min-height: 24px; }
.lineage-count, .lineage-undecided { color: var(--vscode-descriptionForeground); font-variant-numeric: tabular-nums; }
/* 左が一覧、右が選んだ会話の詳細。幅が足りなければ1列にし、詳細は行の下に出す */
.lineage-body { display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px; }
.lineage-body.wide { grid-template-columns: minmax(0, 2fr) minmax(0, 3fr); height: 68vh; }
.lineage-timeline { margin: 0; padding: 0; list-style: none; max-height: 68vh; overflow: auto; border: 1px solid var(--vscode-panel-border); border-radius: 4px; }
.lineage-pane { overflow: auto; padding: 4px 16px 16px; border: 1px solid var(--vscode-panel-border); border-radius: 4px; }
/* 行の左の点と線は、記録に残った親子を表す。絞り込みで間が隠れたところでは線を切る */
.lineage-step { position: relative; }
.lineage-step::before { content: ''; position: absolute; left: 13px; top: 17px; bottom: calc(100% - 17px); border-left: 1px solid var(--vscode-descriptionForeground); opacity: 0.6; }
.lineage-step.joined-before::before { top: 0; }
.lineage-step.joined-after::before { bottom: 0; }
.lineage-step::after { content: ''; position: absolute; left: 10px; top: 14px; width: 7px; height: 7px; border-radius: 50%; background: var(--vscode-descriptionForeground); }
.lineage-step[aria-current='true']::after { background: var(--vscode-focusBorder); outline: 2px solid var(--vscode-focusBorder); outline-offset: 1px; }
.lineage-step.selected { background: var(--vscode-list-inactiveSelectionBackground); }
.lineage-step.selected > .lineage-row { box-shadow: inset 3px 0 0 var(--vscode-focusBorder); }
.lineage-step.unresolved .lineage-title { font-style: italic; }
.lineage-row { display: grid; grid-template-columns: minmax(0, 1fr); gap: 3px; width: 100%; padding: 8px 10px 8px 28px; color: inherit; background: transparent; border: 0; font: inherit; line-height: 1.45; text-align: left; cursor: pointer; }
.lineage-row:hover { background: var(--vscode-list-hoverBackground); }
.lineage-row:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: -1px; }
.lineage-head { display: flex; flex-wrap: wrap; align-items: center; gap: 2px 6px; min-width: 0; font-size: 12px; }
.lineage-time { font-variant-numeric: tabular-nums; white-space: nowrap; opacity: 0.85; }
.lineage-tag { padding: 0 5px; border: 1px solid var(--vscode-panel-border); border-radius: 3px; font-size: 12px; }
.lineage-tag.current { color: var(--vscode-badge-foreground); background: var(--vscode-badge-background); }
.lineage-title { overflow-wrap: anywhere; font-weight: 600; }
.lineage-excerpt { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; overflow-wrap: anywhere; opacity: 0.85; }
.lineage-sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
.lineage-gap { padding: 3px 10px 3px 28px; color: var(--vscode-descriptionForeground); font-size: 12px; }
.lineage-detail { display: grid; grid-template-columns: minmax(0, 1fr); gap: 10px; line-height: 1.6; }
.lineage-step > .lineage-detail { padding: 0 10px 12px 28px; }
.lineage-detail-title { margin: 8px 0 0; font-size: 1.15em; overflow-wrap: anywhere; }
.lineage-facts { margin: 0; line-height: 1.7; font-size: 12px; opacity: 0.85; }
.lineage-detail .notice { margin: 0; }
.lineage-item { display: grid; grid-template-columns: minmax(0, 1fr); gap: 2px; }
.lineage-name { font-weight: 600; }
.lineage-source { font-size: 12px; font-weight: 400; opacity: 0.85; }
.lineage-none { opacity: 0.85; font-style: italic; }
.lineage-text { white-space: pre-wrap; overflow-wrap: anywhere; }
.lineage-step > .lineage-detail .lineage-text { max-height: 40vh; overflow: auto; }
.lineage-actions, .lineage-branches { display: flex; flex-wrap: wrap; gap: 6px; }
.lineage-branches { padding: 0 10px 8px 28px; }
.lineage-branch { max-width: 100%; overflow: hidden; text-overflow: ellipsis; }
.template-form { display: grid; gap: 8px; }
.template-form label { display: grid; gap: 4px; }
.reference-detail { display: grid; gap: 2px; word-break: break-word; }
.reference-allowed { margin: 4px 0; padding-left: 18px; word-break: break-all; }
.template-compare { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
.template-compare pre { max-height: 40vh; overflow: auto; margin: 0; padding: 6px; white-space: pre-wrap; word-break: break-word; border: 1px solid var(--vscode-panel-border); border-radius: 3px; }
/* フォーカスのあるペインを枠で示す。枠はペインの状態で描き、ペイン自身の標準の枠は消す */
.pane:focus { outline: none; }
.pane.pane-focused { box-shadow: inset 0 0 0 2px var(--vscode-focusBorder); }
.pane:focus-visible.pane-focused { box-shadow: inset 0 0 0 3px var(--vscode-focusBorder); }
/* 強制カラー表示ではbox-shadowが消えるので、システム色のoutlineでフォーカスのペインを示す（Issue 2561） */
@media (forced-colors: active) {
  .pane.pane-focused { box-shadow: none; outline: 2px solid Highlight; outline-offset: -2px; }
  .pane:focus-visible.pane-focused { outline-width: 3px; }
}
button:focus-visible, .row:focus-visible { outline: 2px solid var(--vscode-focusBorder); outline-offset: 1px; }
/* アクセスキーの表示（\`.\`で切り替え）。入力欄は::afterを描けないので囲みのlabelに出す */
.akeys [data-akey-badge]::after, .akeys [data-key-label]:not(:has(kbd)):not(input)::after { margin-left: 6px; padding: 0 4px; border: 1px solid var(--vscode-panel-border); border-radius: 3px; font-family: var(--vscode-editor-font-family, monospace); font-size: 10px; opacity: .8; }
.akeys [data-akey-badge]::after { content: attr(data-akey-badge); }
.akeys [data-key-label]:not(:has(kbd)):not(input)::after { content: attr(data-key-label); }
.palette-box { width: min(620px, 94vw); display: grid; gap: 6px; }
.palette-list { list-style: none; margin: 0; padding: 0; max-height: 55vh; overflow: auto; }
.palette-item { display: flex; justify-content: space-between; gap: 12px; padding: 3px 6px; border-radius: 3px; cursor: pointer; }
.palette-item.selected { background: var(--vscode-list-activeSelectionBackground); color: var(--vscode-list-activeSelectionForeground); }
.palette-item kbd { font-family: var(--vscode-editor-font-family, monospace); opacity: .8; }
/*
 * 段階8（Issue 2151）: カード表示・進み具合・密度。
 * 状態は色（--status）と形（アイコン・帯の模様）の両方で示す。色だけに頼らない:
 * 実行中=回る弧、停滞=三角＋帯が破線、入力待ち=円の感嘆符、要対応=「!」付きのバッジと太い帯。
 */
.session-row { --status: transparent; position: relative; transition: background-color .15s ease, border-color .15s ease, box-shadow .15s ease; animation: mc-enter .18s ease-out; }
.session-row::before { content: ""; position: absolute; top: 3px; bottom: 3px; left: 0; width: 3px; border-radius: 2px; background: var(--status); }
.session-row.status-running { --status: var(--vscode-charts-red); }
.session-row.status-backgroundRunning { --status: var(--vscode-charts-yellow); }
.session-row.status-approvalPending { --status: var(--vscode-charts-orange); }
.session-row.status-handoffPending { --status: var(--vscode-charts-green); }
.session-row.status-stalled { --status: var(--vscode-charts-purple); }
.session-row.status-stalled::before { background: repeating-linear-gradient(180deg, var(--status) 0 4px, transparent 4px 7px); }
.session-row.attention::before { width: 5px; }
/* 返事待ち（Issue 2171）。長い待ちは色に加えて帯と枠を破線にする。未読は丸付きのバッジと太い帯 */
.session-row.status-replyWait { --status: var(--vscode-charts-blue); }
.session-row.status-replyWaitLong { --status: var(--vscode-charts-purple); }
.session-row.status-replyWaitLong::before { background: repeating-linear-gradient(180deg, var(--status) 0 4px, transparent 4px 7px); }
.session-row.unread::before { width: 5px; }
.session-row.unread .row-title { font-weight: 700; }
.pill.replyWait { --pill: var(--vscode-charts-blue); }
.pill.replyWaitLong { --pill: var(--vscode-charts-purple); border-style: dashed; }
.badge.unread { display: inline-block; margin-right: 4px; padding: 0 5px; border-radius: 9px; font-size: 11px; line-height: 15px; color: var(--vscode-foreground); background: color-mix(in srgb, var(--vscode-charts-blue) 28%, transparent); border: 1px solid var(--vscode-charts-blue); }
.row-facts { grid-column: 2 / 4; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--vscode-descriptionForeground); font-size: 11px; font-variant-numeric: tabular-nums; }
.grid .row-facts { grid-column: 1 / 3; }
/* 目的の1文要約（Issue 2172）。タイトルの次に読む行なので本文の色で出す */
.row-purpose { grid-column: 2 / 4; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; color: var(--vscode-foreground); }
.grid .row-purpose { grid-column: 1 / 3; }
.row-skills { grid-column: 2 / 4; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 11px; color: var(--vscode-descriptionForeground); }
.grid .row-skills { grid-column: 1 / 3; }
.detail-skills ol { margin: 0; padding-left: 20px; }
.detail-skills .muted { color: var(--vscode-descriptionForeground); font-variant-numeric: tabular-nums; }
.detail-purpose { margin: 0; }
.detail-purpose .muted { color: var(--vscode-descriptionForeground); }
.pending-kinds { display: flex; flex-wrap: wrap; gap: 4px; }
.pending-kinds button { cursor: pointer; }
.row-sub .badge { margin-left: 6px; }
.badge.attention { display: inline-block; color: var(--vscode-foreground); background: color-mix(in srgb, var(--vscode-charts-yellow) 28%, transparent); border: 1px solid var(--vscode-charts-yellow); line-height: 15px; }
.pane-title .badge { margin-left: 6px; letter-spacing: 0; }
.pill { display: inline-flex; align-items: center; gap: 3px; }
.pill .status-icon { width: 11px; height: 11px; stroke-width: 2; }
.status-icon .status-track { opacity: .3; }
.status-icon .status-fill { fill: currentColor; stroke: none; }
.status-icon.status-running, .status-icon.status-backgroundRunning { animation: mc-spin 1.1s linear infinite; transform-origin: 50% 50%; }
.session-row .pill { animation: mc-pop .25s ease-out; }
.row:not(.session-row) { transition: background-color .15s ease, border-color .15s ease; }
/* カード（グリッド）。帯は左端、カードの枠は状態の色を薄く混ぜる */
.grid .session-row { gap: 4px 8px; padding: 8px 10px 8px 12px; background: var(--vscode-editorWidget-background, transparent); border-color: color-mix(in srgb, var(--status) 45%, var(--vscode-panel-border)); }
.grid .session-row.status-idle { border-color: var(--vscode-panel-border); }
.grid .session-row.status-stalled, .grid .session-row.status-replyWaitLong { border-style: dashed; }
.grid .session-row .row-out { white-space: normal; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; }
/* 上のカードの背景より後ろに置き、ホバーと選択の背景を一覧表示と同じく出す */
.grid .session-row:hover { background: var(--vscode-list-hoverBackground); }
.grid .session-row.selected { background: var(--vscode-list-inactiveSelectionBackground); border-color: var(--vscode-focusBorder); }
/* 工程バー（run） */
.run-progress { grid-column: 2 / 4; display: flex; gap: 2px; height: 6px; min-width: 0; margin-top: 2px; border-radius: 3px; overflow: hidden; background: color-mix(in srgb, var(--vscode-descriptionForeground) 15%, transparent); }
/* 詳細は1列のgrid。行の列指定（2 / 4）を持ち込むと暗黙の列が増えて詳細全体が崩れる */
.detail .run-progress { grid-column: 1 / -1; height: 8px; }
.run-seg { flex: 1 1 0; min-width: 2px; }
.run-seg.done { background: var(--vscode-charts-green, var(--vscode-charts-blue)); }
.run-seg.active { box-shadow: inset 0 0 0 1px var(--vscode-charts-red); }
.run-seg.warn { background: repeating-linear-gradient(135deg, var(--vscode-charts-yellow) 0 3px, transparent 3px 6px); box-shadow: inset 0 0 0 1px var(--vscode-charts-yellow); }
/* 空の状態の案内 */
.empty-guide p { margin: 0 0 6px; }
.empty-guide ul { margin: 0; padding: 0; list-style: none; display: grid; gap: 4px; }
.empty-guide li { display: flex; align-items: center; gap: 8px; }
.empty kbd { min-width: 20px; padding: 0 5px; text-align: center; font-family: var(--vscode-editor-font-family, monospace); font-size: 11px; color: var(--vscode-foreground); border: 1px solid var(--vscode-panel-border); border-radius: 3px; background: var(--vscode-textCodeBlock-background, transparent); }
/* 一覧の行は2段（Issue 2825）。1段目は題名・目的・状態、2段目は場所から待ちの件数まで。カード表示では
   .row-secondを枠として扱わず、中身を今までどおりの縦並びで出す */
.row-second { display: contents; }
.session-list { container-type: inline-size; }
.session-list .session-row { grid-template-columns: 18px minmax(0, 1.4fr) minmax(0, 1fr) auto; gap: 1px 10px; padding: 3px 10px; }
.session-list .session-row > .row-title { grid-column: 2 / 4; }
.session-list .session-row.has-purpose > .row-title { grid-column: 2 / 3; }
.session-list .session-row > .row-purpose { grid-column: 3 / 4; grid-row: 1; }
.session-list .session-row > .row-meta { grid-column: 4 / 5; grid-row: 1; }
.session-list .row-title .mark { margin-right: 4px; }
.session-list .row-second { grid-column: 2 / -1; display: flex; flex-wrap: wrap; align-items: baseline; gap: 0 10px; min-width: 0; }
.session-list .row-second > .row-sub { order: -1; flex: 1 1 0; min-width: 5em; }
.session-list .row-second > .row-sub.row-loop { flex: none; min-width: 0; }
.session-list .row-second > .row-facts { flex: 1 1 0; }
.session-list .row-second > .row-out { flex: 3 1 0; }
.session-list .row-second > .row-sub.actions, .session-list .row-second > .row-sub.pending-kinds { order: 0; flex: none; min-width: 0; }
.session-list .row-second > .row-git { display: contents; }
.session-list .row-git time, .session-list .row-skills { display: none; }
/* Gitの一覧を開いたら、2段目の下に全幅で出す */
.session-list .row-git .git-list { order: 1; }
@container (max-width: 640px) {
  .session-list .session-row > .row-purpose, .session-list .row-second > .row-facts { display: none; }
  .session-list .session-row.has-purpose > .row-title { grid-column: 2 / 4; }
}
/* 密度: コンパクトでは余白を詰め、最後の発言と補足の行を隠す */
.mc.compact .row { padding-top: 2px; padding-bottom: 2px; }
.mc.compact .session-row .row-out, .mc.compact .session-row .row-facts, .mc.compact .session-row .row-skills { display: none; }
.mc.compact .grid { gap: 4px; grid-template-columns: repeat(auto-fill, minmax(170px, 1fr)); }
.mc.compact .grid .session-row { padding: 4px 8px 4px 10px; }
.mc.compact .pane-title { padding-top: 4px; padding-bottom: 4px; }
.mc.compact .group-title { padding-top: 2px; padding-bottom: 2px; }
/* ハイコントラストでは塗りを消して枠と模様で示す */
body.vscode-high-contrast .badge.unread, body.vscode-high-contrast-light .badge.unread { background: transparent; border-color: var(--vscode-contrastBorder, var(--vscode-charts-blue)); }
body.vscode-high-contrast .badge.attention, body.vscode-high-contrast-light .badge.attention { background: transparent; border-color: var(--vscode-contrastBorder, var(--vscode-charts-yellow)); }
body.vscode-high-contrast .grid .session-row, body.vscode-high-contrast-light .grid .session-row { background: transparent; border-color: var(--vscode-contrastBorder, var(--vscode-panel-border)); }
body.vscode-high-contrast .run-progress, body.vscode-high-contrast-light .run-progress { background: transparent; outline: 1px solid var(--vscode-contrastBorder, var(--vscode-panel-border)); }
@keyframes mc-spin { to { transform: rotate(360deg); } }
@keyframes mc-enter { from { opacity: 0; transform: translateY(-2px); } to { opacity: 1; transform: none; } }
@keyframes mc-pop { from { opacity: .4; transform: scale(.92); } to { opacity: 1; transform: none; } }
/* 作業履歴カレンダー（Mission Control 段階23、Issue 2179）。期日付きのTodo（段階24）も同じ枠に出す。作業量の段階はセッション数の比で0〜4 */
.calendar-box { width: min(820px, 96vw); max-height: 92vh; overflow: auto; }
.calendar { width: 100%; border-collapse: collapse; table-layout: fixed; }
.calendar th { padding: 2px; font-weight: 400; color: var(--vscode-descriptionForeground); }
.calendar-cell { height: 46px; padding: 3px 4px; vertical-align: top; border: 1px solid var(--vscode-panel-border); cursor: pointer; }
.calendar-cell.outside { cursor: default; border-color: transparent; }
.calendar-date { display: block; font-variant-numeric: tabular-nums; }
.calendar-summary { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 11px; color: var(--vscode-descriptionForeground); }
.calendar-cell.level-1 { background: color-mix(in srgb, var(--vscode-charts-green, var(--vscode-charts-blue)) 12%, transparent); }
.calendar-cell.level-2 { background: color-mix(in srgb, var(--vscode-charts-green, var(--vscode-charts-blue)) 24%, transparent); }
.calendar-cell.level-3 { background: color-mix(in srgb, var(--vscode-charts-green, var(--vscode-charts-blue)) 38%, transparent); }
.calendar-cell.level-4 { background: color-mix(in srgb, var(--vscode-charts-green, var(--vscode-charts-blue)) 54%, transparent); }
.calendar-cell.today .calendar-date { font-weight: 700; text-decoration: underline; }
.calendar-cell.selected { outline: 2px solid var(--vscode-focusBorder); outline-offset: -2px; }
.calendar-units { margin: 0; padding-left: 18px; font-size: 12px; }
.calendar-todo { color: var(--vscode-charts-orange, var(--vscode-foreground)); }
.todo-list { max-height: 30vh; overflow-y: auto; }
.row.todo-done .row-title { text-decoration: line-through; opacity: .6; }
.row.todo-overdue .row-sub { color: var(--vscode-errorForeground); }
body.vscode-high-contrast .calendar-cell[class*="level-"]:not(.level-0), body.vscode-high-contrast-light .calendar-cell[class*="level-"]:not(.level-0) { border-style: dashed; }
/* 動きを減らす設定では、アニメーションと遷移をすべて止める（スピナーは弧の形だけが残る） */
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { animation: none !important; transition: none !important; scroll-behavior: auto !important; }
}
`;
