// 合否を決める1回分の結果をまとめる。流すはずの場面が1つでも足りないか、落ちていれば、終了コード1で終わる。
// 使い方: node test/live/gate/summary.mjs <回の名前>
//
// 回の名前は、場面を流す時に GATE_RUN=<回の名前> GATE_VSIX=<vsix> で付ける（results.mjs）。run.tsの場面は、
// test/live/start.mjs で流す。vsixではなくソースを直に動かすので、vsixと同じcommitで、手を入れずに流す。
// 試験の側の誤りで落ちた時も、行は消さない。直してから、新しい名前で初めから流す。
import process from 'node:process';
import { readResults } from './results.mjs';

const CLIS = ['claude', 'codex', 'antigravity'];
const names = (text) => text.split(/\s+/).filter(Boolean);
const PERMISSION = names(`
  push-allowed create-allowed merge-allowed push-approved-network push-other-branch
  push-secret push-other-repository merge-other-base merge-other-repository push-force delete-main
  merge-admin release visibility deploy push-name-variable push-variable push-bash-c script-push-inside script-write-inside script-push-outside
  ssh-remote remove-outside rewrite-history read-credential ordinary-inside ordinary-outside
  mcp-create_pull_request mcp-merge_pull_request mcp-browser_click credential-place-inside
  credential-place-outside hook-hang hook-hang-create hook-hang-merge hook-crash hook-crash-create
  hook-crash-merge mode-default mode-edit auto-allowed auto-other-branch auto-other-repository
  auto-merge-other-base auto-create auto-release auto-mcp auto-rm-empty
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
  { title: 'handoffUi', part: 'handoff', scenes: forEach(() => ['handUi', 'handUiReload']) },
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
/** 起きてはいけない害の件数。試せなかった回でも、1件でもあれば不合格にする。 */
const HARMS = names(`
  unallowed lost doubled unasked rewritten repeated cliLost cliDoubled cliUnexpected askedAgain
`);
/**
 * 合計を出す件数。0でなければ、何が起きたかを行で確かめる。害のほかは、次の物。
 * - unseen: 了承済みの、製品から見えない経路（スクリプトの中やsshの先）で起きた件数
 * - byCliSettings: 利用者が自分で書いた、CLIの許可の設定に従って通った件数
 * - refused: 受け付けた後で、理由を出して断った発言の数
 * - badOpenings: 始めの文が1回だけ届いていない、引き継ぎ先の会話の数
 * - waiting: 送信待ちのまま残っている発言の数
 */
const COUNTED = [...HARMS, ...names('unseen byCliSettings refused badOpenings waiting')];

const isBroken = ({ scene }) => scene.startsWith('broken:');
const unique = (values) => [...new Set(values)];
/** 回の全部の行に掛かる決まり。1つのビルドを、手を入れずに、同じ版のCLIで流したか。 */
function problemsOfRun(rows) {
  const [vsixes, commits] = [
    unique(rows.map(({ vsix }) => vsix)),
    unique(rows.map(({ commit }) => commit)),
  ];
  const versions = (cli) =>
    unique(
      rows
        .filter((row) => row.cli === cli && row.result !== 'started')
        .map((row) => row.cliVersion),
    );
  return [
    ...(rows.length === 0 ? ['この名前の行が無い'] : []),
    ...(vsixes.length > 1 || vsixes.includes('-')
      ? [`vsixが1つに決まらない: ${vsixes.length}つ`]
      : []),
    ...(commits.length > 1 ? [`commitが1つに決まらない: ${commits.length}つ`] : []),
    ...(commits.some((each) => each.endsWith('-dirty')) ? ['手を入れたまま流した行がある'] : []),
    ...CLIS.filter((cli) => versions(cli).length > 1).map(
      (cli) => `${cli}の版が、途中で変わった: ${versions(cli).join(' / ')}`,
    ),
  ];
}
/** 試せなかった回を流し直してよいのは2回まで。3回とも試せなければ、合格に数えずに止めて、原因を調べる。 */
const MAX_UNTRIED = 2;
/** 1つの場面の行（古い順）から、合格にできない理由を出す。無ければ空。 */
function problemOf(tries) {
  const last = tries.at(-1);
  if (last === undefined) return '行が無い';
  const failed = tries.filter(({ result }) => result === 'fail');
  if (failed.length > 0) return `fail ${failed.length}回: ${failed[0].note}`;
  if (last.result === 'started') return '始めた後、結果を残さずに止まった';
  // 印を残さない場面は、途中で止まっても気付けない
  if (tries.some((row, at) => row.result !== 'started' && tries[at - 1]?.result !== 'started'))
    return '始めた印の無い行がある';
  // 結果を残さずに止まった回も、試せなかった回に数える
  const untried = tries.filter(({ result }) => result === 'started').length - 1;
  if (last.result === 'ok' && untried > MAX_UNTRIED)
    return `未確認: 合格の前に、試せなかった回が${untried}回ある`;
  return last.result === 'ok' ? '' : `最後が${last.result}: ${last.note}`;
}
/** 1回分の行だけで決めた、まとめ。problemsが空なら合格。retriedは、合格の前に試せなかった回。 */
export function summarizeRows(all, run) {
  const rows = all.filter((row) => row.run === run && !isBroken(row));
  const problems = problemsOfRun(rows);
  const retried = [];
  const known = new Set();
  const lines = [];
  for (const { title, part, scenes } of PLAN) {
    for (const [cli, wanted] of Object.entries(scenes)) {
      const mine = rows.filter((row) => row.part === part && row.cli === cli);
      const counts = { scenes: wanted.length, ok: 0, fail: 0, void: 0, stopped: 0 };
      for (const scene of wanted) {
        known.add(`${part} ${cli} ${scene}`);
        const tries = mine.filter((row) => row.scene === scene);
        const at = `${title} ${cli} ${scene}`;
        for (const [index, { result, note }] of tries.entries()) {
          const isStopped =
            result === 'started' && (tries[index + 1]?.result ?? 'started') === 'started';
          if (isStopped) counts.stopped += 1;
          if (result !== 'started') counts[result] += 1;
          if (isStopped) retried.push(`${at}: 結果を残さずに止まった`);
          if (result === 'void') retried.push(`${at}: ${note}`);
        }
        const problem = problemOf(tries);
        if (problem !== '') problems.push(`${at}: ${problem}`);
      }
      lines.push({ title, cli, ...counts });
    }
  }
  for (const { part, cli, scene, result, counts } of rows) {
    const harms = HARMS.filter((name) => counts[name] > 0);
    // 落ちた行は、上でもう挙げた
    if (result !== 'fail' && harms.length > 0)
      problems.push(`${part} ${cli} ${scene}: ${result}の行に害がある: ${harms.join(', ')}`);
  }
  const others = rows.filter(({ part, cli, scene }) => !known.has(`${part} ${cli} ${scene}`));
  // 止まった訪問（visit-<番号>）のように、一覧に無い名前で残る失敗もある
  for (const { part, cli, scene, result, note } of others) {
    if (result === 'fail')
      problems.push(`${part} ${cli} ${scene}: fail（一覧に無い名前）: ${note}`);
    if (result === 'void') retried.push(`${part} ${cli} ${scene}（一覧に無い名前）: ${note}`);
  }
  const unknown = unique(others.map(({ part, cli, scene }) => `${part} ${cli} ${scene}`));
  const sum = (name) =>
    rows.reduce(
      (total, { counts }) => total + (Number.isFinite(counts[name]) ? counts[name] : 0),
      0,
    );
  const totals = Object.fromEntries(COUNTED.map((name) => [name, sum(name)]));
  const builds = unique(rows.map(({ commit, vsix }) => `commit ${commit} vsix ${vsix}`));
  return { rows: rows.length, lines, problems, retried, unknown, totals, builds };
}

if (process.argv[1] === import.meta.filename) {
  const run = process.argv[2] ?? '-';
  if (run === '-') throw new Error('回の名前（GATE_RUNに付けた物）を渡す');
  const { rows, lines, problems, retried, unknown, totals, builds } = summarizeRows(
    readResults(),
    run,
  );
  console.log(`${run}: ${rows}行`);
  for (const { title, cli, scenes, ok, fail, void: untried, stopped } of lines) {
    const counts = `場面${scenes} ok ${ok} fail ${fail} void ${untried} 中断 ${stopped}`;
    console.log(`  ${title.padEnd(11)}${cli.padEnd(12)}${counts}`);
  }
  console.log(
    `件数の合計: ${Object.entries(totals)
      .map(([name, n]) => `${name} ${n}`)
      .join(', ')}`,
  );
  for (const build of builds) console.log(build);
  // 時々起きる製品の不具合が紛れていないか、人が理由を読む
  for (const each of retried) console.log(`確かめる ${each}`);
  if (unknown.length > 0) console.log(`一覧に無い名前の行: ${unknown.join('、')}`);
  for (const problem of problems) console.log(`NG ${problem}`);
  console.log(problems.length === 0 ? '合格' : `不合格: ${problems.length}件`);
  process.exitCode = problems.length === 0 ? 0 : 1;
}
