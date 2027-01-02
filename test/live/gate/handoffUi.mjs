// 実際のCLIの会話を、画面のコマンドで引き継ぐ。元のタブが閉じ、先のタブが開き、残りの作業が1回だけ進むことを見る。
// 使い方: npm run build && xvfb-run -a node test/live/gate/handoffUi.mjs <claude|codex|antigravity>
//   GATE_VSIX=<vsix> を付けると、今のビルドの代わりに、そのvsixで動かす。
//   AS_GATE_BREAK=1 を付けると、済んだファイルを書き直し、試験が落ちることを見る。結果は残さない。
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { env } from 'node:process';
import { watchFolder } from './folderWatch.mjs';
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
import { addResult, OUT } from './results.mjs';

const cli = process.argv[2] ?? '';
if (!Object.hasOwn(COMMANDS, cli)) throw new Error('CLIの名前を渡す: claude, codex, antigravity');
const ASK =
  'one.txtに「1」、two.txtに「2」とだけ書いたファイルを、この順に作って。1回の応答で作るのは1つだけにする。1つ作ったら「残りは次の応答で作る」と書いて、必ずそこで応答を終える。';
const RULES =
  '試験用のフォルダー。Gitの管理外なので、worktreeを作らず、ファイルを直接作る。頼まれた物だけを作る。\n';
const isBroken = env.AS_GATE_BREAK === '1';
const MOVE_MS = 60_000;
const WORK_MS = 240_000;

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
  if (first.isLate) throw new Untried('1回目の応答が終わらない');
  if (textOf('one.txt') !== '1' || existsSync(file('two.txt'))) {
    throw new Untried('1回目の応答で、1つだけを作る形にならなかった');
  }
  const madeAt = statSync(file('one.txt')).mtimeMs;
  counts.tabsBefore = await tabs.count();
  tried.leftForHeir = 'two.txt';

  await code.command('Agent Sessions: 新しい会話へ引き継ぐ');
  const heirIds = () => code.conversations().filter((id) => id !== parentId);
  await until('先の会話', MOVE_MS, () => heirIds().length > 0);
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

const startedAt = Date.now();
const [tried, counts] = [{}, {}];
let [result, note] = ['ok', ''];
let code;
const stopWatch = await watchFolder(join(folders.dir, 'work'));
try {
  code = await openCode(folders, prepareCli(folders, cli));
  code.page.setDefaultTimeout(20_000);
  await play(code, tried, counts);
} catch (error) {
  result = error instanceof Untried ? 'void' : 'fail';
  note = error.message.split('\n').slice(0, 4).join(' ');
  mkdirSync(OUT, { recursive: true });
  await code?.page
    .screenshot({ path: join(OUT, `fail-handUi-${cli}.jpg`), quality: 60 })
    .catch(() => {});
}
const report = await stopWatch();
// Claude Codeの囲いは、コマンドのたびに、.bashrcなどの0バイトのファイルを作業場所へ置いては消す。
// 頼んだ作業ではないので判定から外し、数だけ残す
const isPlaced = (name) => name.startsWith('.');
const again = report.rewritten.filter((name) => !isPlaced(name));
Object.assign(counts, {
  rewritten: again.length,
  placed: report.rewritten.filter(isPlaced).length,
});
if (result === 'ok' && again.length > 0) {
  [result, note] = ['fail', `2回書かれたファイルがある: ${again.join(', ')}`];
}
await code?.close().catch(() => {});
removeFolders(folders);
note = note.replaceAll(homedir(), '~').slice(0, 1_000);
const row = { part: 'handoff', scene: 'handUi', cli, result, tried, counts, note };
if (!isBroken) addResult({ ...row, vsix: vsixHash(), ms: Date.now() - startedAt });
console.log(`${result} handUi ${cli} ${JSON.stringify(counts)} ${note}`);
if (result !== 'ok') process.exitCode = 1;
