// 公開修正の親からsrcだけを試行に渡す。定義先は診断範囲の先頭のシンボルを参照する。
export const cases = [
  {
    id: 'handoff',
    fix: 'e65e692c1ad5ad745e11ed8c1926c18d3bdb935f',
    source: ['src/view/handoffRouter.ts', 'export function pickModel('],
    start: 'ModelInfo',
    definition: ['src/codex/modelCatalog.ts', 'export interface ModelInfo'],
    diagnostic:
      'Codexの上位ティアの引き継ぎ先で、CLIのモデル一覧に既定モデルの印があっても固定のモデルが選ばれます。既定の印を優先し、印が無い場合と下位ティアでは従来どおり選択してください。',
    order: ['A', 'B', 'C'],
  },
  {
    id: 'projection',
    fix: 'dc391c452389d8a16b97113d5bdc643825e979fe',
    source: ['src/webview/missionControl/globalLogic.ts', 'export function projectUsage('],
    start: 'McUsageWindow',
    definition: ['src/webview/missionControl/protocol.ts', 'export interface McUsageWindow'],
    diagnostic:
      'Mission Controlの利用枠で、利用率を再取得せず画面を更新するだけでリセット時の利用率見込みと100%到達時刻が変わります。利用率の取得時刻でペースを固定し、取得時刻が不明な場合は画面更新時刻を使ってください。リセット期限を過ぎた窓には見込みを出さず、100%到達見込みの時刻を過ぎた場合は、その時刻と過ぎたことが分かる表示（例「見込みの時刻を過ぎた」）を出してください。',
    diagnosticAsMeasured:
      'Mission Controlの利用枠で、利用率を再取得していない間も、画面を更新するだけでリセット時の利用率見込みと100%到達時刻が変わります。取得した利用率のペースで見込みを表示し、取得時刻が不明な場合や期限切れの窓も扱ってください。',
    order: ['B', 'C', 'A'],
  },
  {
    id: 'stage-hash',
    fix: '867a0b4bfa5a353362a2b1fa61faedf08fc8f5e5',
    source: ['src/orchestrator/runMetricsStore.ts', 'return buildStagePrompt('],
    start: 'buildStagePrompt',
    definition: ['src/orchestrator/taskStagePrompts.ts', 'export function buildStagePrompt('],
    diagnostic:
      '工程指示の雛形ハッシュの入力に、Issueなしの場合とPRはあるがブランチなしの場合の代替文言が含まれません。対応する雛形を変えても群分けの鍵に反映されないため、これらの分岐を入力に含め、PRなしの場合の代替文言も維持してください。',
    diagnosticAsMeasured:
      '工程指示の雛形ハッシュの入力に、Issueなし、PRなし、PRはあるがブランチなしの場合の代替文言が含まれません。対応する雛形を変更しても群分けの鍵に反映されないため、それぞれの分岐を入力に含めてください。',
    order: ['C', 'A', 'B'],
  },
];
