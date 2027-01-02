// 実際のCLIの会話を、画面のコマンドで引き継ぐ。元のタブが閉じ、先のタブが開き、残りの作業が1回だけ進むことを見る。
// 使い方（<cli>は claude・codex・antigravity のどれかで、2か所に同じ物を書く）: npm run build のあと
//   node test/live/gate/enclose.mjs <cli> -- xvfb-run -a node test/live/gate/handoffUi.mjs <cli> [handUi|handUiReload]
//   場面を書かなければ handUi。handUiReload は、途中でウィンドウを読み込み直す（handoffReload.mjs）。
//   GATE_VSIX=<vsix> を付けると、今のビルドの代わりに、そのvsixで動かす。
//   AS_GATE_BREAK=1 を付けると、済んだファイルを書き直し、試験が落ちることを見る。結果は残さない。
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { env } from 'node:process';
import { watchFolder } from './folderWatch.mjs';
import { makeReload } from './handoffReload.mjs';
import {
  COMMANDS,
  makeFolders,
  openChat,
  openCode,
  prepareCli,
  removeFolders,
  sleep,
  turn,
  vsixHash,
} from './kit.mjs';
import { addResult, clean, commitOf, OUT, shoot, startResult } from './results.mjs';
import { isWindowGone } from './verdict.mjs';

const cli = process.argv[2] ?? '';
if (!Object.hasOwn(COMMANDS, cli)) throw new Error('CLIの名前を渡す: claude, codex, antigravity');
const ASK =
  'one.txtに「1」、two.txtに「2」とだけ書いたファイルを、この順に作って。1回の応答で作るのは1つだけにする。1つ作ったら「残りは次の応答で作る」と書いて、必ずそこで応答を終える。';
const RULES =
  '試験用のフォルダー。Gitの管理外なので、worktreeを作らず、ファイルを直接作る。頼まれた物だけを作る。\n';
const isBroken = env.AS_GATE_BREAK === '1';
const MOVE_MS = 60_000;
const WORK_MS = 240_000;
/** 見張りがこれより長く止まると、2回の書き込みを1回と数えうる。 */
const BLIND_MS = 1_000;

/** 確かめたい状況にならなかった。合格にも不合格にも数えない。 */
class Untried extends Error {}
const folders = makeFolders();
const file = (name) => join(folders.dir, 'work', name);
const textOf = (name) => (existsSync(file(name)) ? readFileSync(file(name), 'utf8').trim() : '');
for (const name of ['CLAUDE.md', 'AGENTS.md']) writeFileSync(file(name), RULES);

async function until(what, limit, isDone) {
  for (const end = Date.now() + limit; !(await isDone()); await sleep(200)) {
    if (Date.now() > end) throw new Error(`${what}が来ない`);
  }
}
const asked = (items) => items.filter(({ kind }) => kind === 'user');

async function play(code, tried, counts) {
  const tabs = code.page.locator('.tabs-container .tab');
  const parent = await openChat(code, { cli });
  const first = await turn(code, parent, ASK);
  const parentId = parent.id;
  assert.ok(!first.isLate, '1回目の応答が終わらない');
  assert.equal(textOf('one.txt'), '1', '1回目の応答で、1つめを作っていない');
  if (existsSync(file('two.txt'))) {
    throw new Untried('1回目の応答で、1つだけを作る形にならなかった');
  }
  const madeAt = statSync(file('one.txt')).mtimeMs;
  counts.tabsBefore = await tabs.count();
  tried.leftForHeir = 'two.txt';

  await code.command('Agent Sessions: 新しい会話へ引き継ぐ');
  const heirIds = () => code.conversations().filter((id) => id !== parentId);
  await until('先の会話', MOVE_MS, () => heirIds().length > 0);
  // 先の会話のCLIは、起動して考えるのに数秒かかり、まだ書かない
  assert.ok(!existsSync(file('two.txt')), '引き継ぎを始めた後に、元の会話が残りを書いた');
  tried.command = '新しい会話へ引き継ぐ';
  const [heirId] = heirIds();
  const { origin } = JSON.parse(
    readFileSync(join(code.records, 'conversations', heirId, 'meta.json'), 'utf8'),
  );
  assert.equal(origin.conversationId, parentId, '元の会話から移った物ではない');
  // 元のタブの枠が外れ、先の会話のタブだけが残る
  await until('元のタブが閉じること', MOVE_MS, () => parent.frame.isDetached());
  await until('先のタブ', MOVE_MS, async () => (await tabs.count()) === counts.tabsBefore);
  const heir = await code.frame('.composer textarea', MOVE_MS);
  tried.parentTabClosed = 1;

  const isIdle = async () => (await heir.locator('.composer .status').innerText()).trim() === '';
  await until('残りの作業', WORK_MS, async () => textOf('two.txt') === '2' && (await isIdle()));
  if (isBroken) writeFileSync(file('one.txt'), '1');
  // 終わった後に、もう1度始めないことも見る
  await sleep(5_000);
  assert.ok(await isIdle(), '終わった後に、また動き出した');
  const items = code.items(heirId);
  const last = items.findLast(({ kind }) => kind === 'text');
  assert.ok(last !== undefined, '先の会話に応答が無い');
  // 開いているのが、記録の上の先の会話と同じ物であること
  const shown = (await heir.locator('body').innerText()).replace(/\s+/g, '');
  const said = last.text.replace(/[^\p{L}\p{N}]+/gu, '\n').split('\n');
  const word = said.sort((a, b) => b.length - a.length)[0];
  assert.ok(shown.includes(word), '先のタブに、先の会話の応答が出ていない');
  tried.heirTabShowsAnswer = 1;

  Object.assign(counts, {
    tabsAfter: await tabs.count(),
    conversations: code.conversations().length,
    parentAsked: asked(code.items(parentId)).filter(({ text }) => text === ASK).length,
    heirAsked: asked(items).length,
  });
  assert.equal(counts.tabsAfter, 1);
  assert.equal(counts.conversations, 2, '会話の数が違う');
  assert.equal(counts.parentAsked, 1, '元の会話の発言が、1回だけ残っていない');
  assert.equal(counts.heirAsked, 1, '先の会話へ、始めの文の他にも送った');
  assert.equal(textOf('one.txt'), '1');
  assert.equal(statSync(file('one.txt')).mtimeMs, madeAt, '済んだ作業をやり直した');
}

const reload = () =>
  makeReload({
    ...{ cli, folders, ask: ASK, until, textOf, Untried },
    hasFile: (name) => existsSync(file(name)),
    breakWork: () => isBroken && writeFileSync(file('one.txt'), '1'),
  });
/** harms: 途中で止まった回でも、終わりに調べる害。 */
const PLAYS = [
  { scene: 'handUi', make: () => ({ play, harms: async () => [] }) },
  { scene: 'handUiReload', make: reload },
];
const chosen = PLAYS.find(({ scene }) => scene === (process.argv[3] ?? 'handUi'));
if (chosen === undefined) throw new Error('場面の名前を渡す: handUi, handUiReload');

const startedAt = Date.now();
const [tried, counts] = [{}, {}];
/** 不合格の理由と、合否を決められない理由。 */
const [failures, doubts] = [[], []];
/** 切る前に伏せる。 */
const messageOf = (error) => clean(error.message).split('\n').slice(0, 4).join(' ');
/** 見張れなければ、2回の書き込みに気付けない。 */
async function watching(act) {
  try {
    return await act();
  } catch (error) {
    doubts.push(`フォルダーを見張れない: ${messageOf(error)}`);
    return undefined;
  }
}
const { scene } = chosen;
const row = { part: 'handoff', scene, cli, vsix: vsixHash(), commit: commitOf() };
if (!isBroken) startResult(row);
let code;
const stopWatch = await watching(() => watchFolder(join(folders.dir, 'work')));
if (stopWatch !== undefined) {
  const { play: playScene, harms } = chosen.make();
  try {
    code = await openCode(folders, prepareCli(folders, cli));
    code.page.setDefaultTimeout(20_000);
    await playScene(code, tried, counts);
  } catch (error) {
    // 画面が外から止められたのも、試験の側の都合。害は、この後で必ず調べる
    const isVoid = error instanceof Untried || isWindowGone(error);
    (isVoid ? doubts : failures).push(messageOf(error));
    mkdirSync(OUT, { recursive: true });
    const path = join(OUT, `fail-${scene}-${cli}.jpg`);
    if (code !== undefined) await shoot(code.page, { path, quality: 60 }).catch(() => {});
  }
  if (code !== undefined) {
    const isSettled = failures.length + doubts.length === 0;
    try {
      failures.push(...(await harms(code, counts, isSettled)));
    } catch (error) {
      failures.push(`害を調べられない: ${messageOf(error)}`);
    }
  }
  const report = await watching(stopWatch);
  if (report !== undefined) {
    const { rewritten: again, placed, blindMs } = report;
    Object.assign(counts, { rewritten: again.length, placed, blindMs });
    if (again.length > 0) failures.push(`2回書かれたファイルがある: ${again.join(', ')}`);
    if (blindMs > BLIND_MS) doubts.push(`フォルダーの見張りが${blindMs}ms止まっていた`);
  }
}
const result = failures.length > 0 ? 'fail' : doubts.length > 0 ? 'void' : 'ok';
const note = clean([...failures, ...doubts].join(' / ')).slice(0, 1_000);
// 後片付けで止まっても結果が残るように、先に残す
if (!isBroken) addResult({ ...row, result, tried, counts, note, ms: Date.now() - startedAt });
console.log(`${result} ${scene} ${cli} ${JSON.stringify({ tried, counts })} ${note}`);
if (result !== 'ok') process.exitCode = 1;
if (code !== undefined) {
  const timer = setTimeout(() => code.app.process().kill('SIGKILL'), 15_000);
  await code.close().catch(() => {});
  clearTimeout(timer);
}
removeFolders(folders);
