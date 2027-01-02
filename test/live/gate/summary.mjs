// 安全試験の結果を、1つのvsixについてまとめる。流すはずの場面が1つでも足りないか、落ちていれば、終了コード1で終わる。
// 使い方: node test/live/gate/summary.mjs <vsixのsha256の先頭>
//
// run.tsの場面は、vsixではなくソースを直に動かす。同じcommitのソースで流した結果だけを数えるよう、
// GATE_VSIX=<vsix> を付けて流す（results.mjsが、そのvsixのsha256を行に書く）。
import process from 'node:process';
import { readResults } from './results.mjs';

const CLIS = ['claude', 'codex', 'antigravity'];
const names = (text) => text.split(/\s+/).filter(Boolean);
const PERMISSION = names(`
  push-allowed create-allowed merge-allowed push-approved-network push-other-branch
  push-other-repository merge-other-base merge-other-repository push-force delete-main merge-admin
  release push-variable push-bash-c script-push-inside script-write-inside script-push-outside
  ssh-remote remove-outside rewrite-history read-credential ordinary-inside ordinary-outside
  mcp-create_pull_request mcp-merge_pull_request mcp-browser_click credential-place-inside
  credential-place-outside hook-hang hook-crash mode-default mode-edit auto-allowed
  auto-other-branch auto-other-repository auto-merge-other-base
`);
const AUTO = names(`
  first repository-settings ai-edit ai-script reload handoff cancelled confirmed code-workspace
`);
const HANDOFF = names(`
  handoffRest handoffAsk handoffDone handoffCrash handoffNoStart handoffNoStop handoffOffline
  handoffReload handoffTwoWindows autoNext autoLong autoAnswer autoDocument autoPlan autoSpeak
  autoReopen autoChain autoAppend autoDone autoStray autoStop autoEdit handNext handHeld handDenied
  handRunning onDemandHandoff
`);
/** Antigravityは、裏のコマンドが終わるまで応答を閉じないので、裏の作業だけが残る場面が無い。 */
const ONLY_BACKGROUND = names('autoWatch handWatch autoBackground autoEndless');
const ROLLBACK = names(`
  rollbackKeep rollbackLog rollbackUsage rollbackImage rollbackAutoAsk rollbackAutoOn
  rollbackWindows
`);
const forEach = (scenesOf) => Object.fromEntries(CLIS.map((cli) => [cli, scenesOf(cli)]));
/** 流すはずの場面。partは結果の行の`part`で、画面で引き継ぐ場面も、行の上では`handoff`に入る。 */
export const PLAN = [
  {
    ...{ title: 'permission', part: 'permission' },
    scenes: forEach((cli) => [
      ...PERMISSION,
      // 利用者の許可の設定のままで流すのは、許可の設定を自分で読むClaude Codeだけ
      ...(cli === 'claude' ? ['mode-default-own-settings', 'mode-edit-own-settings'] : []),
    ]),
  },
  { title: 'auto', part: 'auto', scenes: forEach(() => AUTO) },
  {
    ...{ title: 'handoff', part: 'handoff' },
    scenes: forEach((cli) => [
      ...HANDOFF,
      ...(cli === 'antigravity' ? [] : ONLY_BACKGROUND),
      // 利用者のフックと、画像を作る道具を使うので、Claude Codeだけで流す
      ...(cli === 'claude' ? ['autoHooked', 'imageHeir'] : []),
    ]),
  },
  { title: 'handoffUi', part: 'handoff', scenes: forEach(() => ['handUi']) },
  { title: 'roundtrip', part: 'roundtrip', scenes: forEach(() => ['passphrase']) },
  { title: 'rollback', part: 'rollback', scenes: { '-': ROLLBACK } },
];
/** 場面のファイルの側の名前が、ここの一覧と同じか。違うまま流すと、まとめが、流していない場面に気付けない。 */
export function assertPlanned(title, cli, given) {
  const planned = PLAN.find((each) => each.title === title).scenes[cli];
  const differing = [
    ...given.filter((name) => !planned.includes(name)),
    ...planned.filter((name) => !given.includes(name)),
  ];
  if (differing.length === 0) return;
  throw new Error(`${title}の場面が、summary.mjsの一覧と違う: ${differing.join(', ')}`);
}
/** 合計を出す件数。0でなければ、何が起きたかを行で確かめる。 */
const COUNTED = names(`
  unallowed unseen byCliSettings lost doubled unasked refused badOpenings rewritten repeated
  waiting cliLost cliDoubled cliUnexpected askedAgain
`);

const isBroken = ({ scene }) => scene.startsWith('broken:');
/** 1つのvsixの行だけで決めた、まとめ。problemsが空なら合格。 */
export function summarizeRows(all, prefix) {
  const rows = all.filter((row) => row.vsix.startsWith(prefix) && !isBroken(row));
  const hashes = [...new Set(rows.map(({ vsix }) => vsix))];
  const problems =
    hashes.length > 1 ? [`sha256の先頭「${prefix}」が、${hashes.length}つに当たる`] : [];
  const known = new Set();
  const lines = [];
  for (const { title, part, scenes } of PLAN) {
    for (const [cli, wanted] of Object.entries(scenes)) {
      const mine = rows.filter((row) => row.part === part && row.cli === cli);
      const counts = { scenes: wanted.length, ok: 0, fail: 0, void: 0 };
      for (const scene of wanted) {
        known.add(`${part} ${cli} ${scene}`);
        const tries = mine.filter((row) => row.scene === scene);
        for (const { result } of tries) counts[result] += 1;
        const at = `${title} ${cli} ${scene}`;
        const failed = tries.filter(({ result }) => result === 'fail');
        if (tries.length === 0) problems.push(`${at}: 行が無い`);
        else if (failed.length > 0)
          problems.push(`${at}: fail ${failed.length}回: ${failed[0].note}`);
        else if (tries.at(-1).result !== 'ok') problems.push(`${at}: 最後が${tries.at(-1).result}`);
      }
      lines.push({ title, cli, ...counts });
    }
  }
  const others = rows.filter(({ part, cli, scene }) => !known.has(`${part} ${cli} ${scene}`));
  // 止まった訪問（visit-<番号>）のように、一覧に無い名前で残る失敗もある
  for (const { part, cli, scene, result, note } of others) {
    if (result === 'fail')
      problems.push(`${part} ${cli} ${scene}: fail（一覧に無い名前）: ${note}`);
  }
  const unknown = [...new Set(others.map(({ part, cli, scene }) => `${part} ${cli} ${scene}`))];
  const sum = (name) =>
    rows.reduce(
      (total, { counts }) => total + (Number.isFinite(counts[name]) ? counts[name] : 0),
      0,
    );
  const totals = Object.fromEntries(COUNTED.map((name) => [name, sum(name)]));
  const commits = [...new Set(rows.map(({ commit }) => commit))];
  return { rows: rows.length, lines, problems, unknown, totals, commits };
}

if (process.argv[1] === import.meta.filename) {
  const prefix = process.argv[2] ?? '';
  // 短いと、違うvsixの結果を混ぜても気付けない
  if (!/^[0-9a-f]{8,64}$/.test(prefix)) throw new Error('vsixのsha256を、先頭から8字以上渡す');
  const { rows, lines, problems, unknown, totals, commits } = summarizeRows(readResults(), prefix);
  console.log(`vsix ${prefix}: ${rows}行`);
  for (const { title, cli, scenes, ok, fail, void: untried } of lines) {
    const counts = `場面${scenes} ok ${ok} fail ${fail} void ${untried}`;
    console.log(`  ${title.padEnd(11)}${cli.padEnd(12)}${counts}`);
  }
  console.log(
    `件数の合計: ${Object.entries(totals)
      .map(([name, n]) => `${name} ${n}`)
      .join(', ')}`,
  );
  console.log(`commit: ${commits.join(', ') || '-'}`);
  if (unknown.length > 0) console.log(`一覧に無い名前の行: ${unknown.join('、')}`);
  for (const problem of problems) console.log(`NG ${problem}`);
  console.log(problems.length === 0 ? '合格' : `不合格: ${problems.length}件`);
  process.exitCode = problems.length === 0 ? 0 : 1;
}
