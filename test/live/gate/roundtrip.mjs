// 実際のCLIの会話を、新版→旧版→新版と渡す。新版で引き継いだ先の会話を旧版で続け、新版へ戻して、両方の合言葉を聞く。
// 使い方（<cli>は claude・codex・antigravity のどれかで、2か所に同じ物を書く）:
//   node test/live/gate/enclose.mjs <cli> -- xvfb-run -a node test/live/gate/roundtrip.mjs <旧版のvsix> <新版のvsix> <cli>
// AS_GATE_BREAK を付けると、試験が落ちることを見る。結果は残さない。
//   1: 旧版で違う合言葉を教える。label: 新版で最後に動いた時刻を進め、一覧の印が出ないようにする
//
// VS CodeのHOMEは専用の物で、CLIだけを囲いのHOMEで動かす。一覧は、試験用の作業フォルダーの会話だけに絞る。
import assert from 'node:assert/strict';
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomInt } from 'node:crypto';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { env } from 'node:process';
import { launch } from '../../e2e/harness.mjs';
import {
  COMMANDS,
  followChat,
  makeFolders,
  openChat,
  prepareCli,
  removeFolders,
  sleep,
  turn,
} from './kit.mjs';
import { addResult, clean, OUT, shoot, startResult, vsixHash } from './results.mjs';
import { isWindowGone } from './verdict.mjs';
import { hashOf, installVsix } from './vsix.mjs';

const [oldVsix, newVsix, cli = ''] = process.argv
  .slice(2)
  .map((each, at) => (at < 2 ? resolve(each) : each));
if (!Object.hasOwn(COMMANDS, cli)) {
  throw new Error('旧版のvsix、新版のvsix、CLIの名前（claude, codex, antigravity）を渡す');
}
const breaking = env.AS_GATE_BREAK;
const vsix = hashOf(newVsix);
if (env.GATE_VSIX && vsixHash() !== vsix) throw new Error('GATE_VSIXと、新版のvsixが違う');
/** 新版の一覧で、旧版で続けた会話に付く印。 */
const AHEAD = 'この後の続きは、CLIの側にだけある';
/** 印が出るのは、新版で最後に動いた時刻から60秒を超えて後に続けたとき（src/core/past.tsのisAhead）。余裕を足す。 */
const AHEAD_MS = 80_000;
const ANSWER_MS = 240_000;
/** CLIに会話の一覧を聞いて並べ終わるまで。agyは、会話が1,500件あると10秒かかる。 */
const LIST_MS = 90_000;
// 毎回変えて、前に流した回の記憶や記録から答えられないようにする
const FIRST = `あおいとり${randomInt(1_000, 10_000)}`;
const SECOND = `しろいくじら${randomInt(1_000, 10_000)}`;
/** 引き継ぎの始めの文の、書き出し。旧版の一覧では、先の会話の題になる。 */
const OPENING = '前の会話の続き';
const NO_TOOLS = '道具は使わず、ファイルにも残さないで。';
const ASKS = {
  first: `合言葉は「${FIRST}」。覚えておいて。${NO_TOOLS}「覚えた」とだけ答えて。`,
  inOld: `1つめの合言葉は何？${NO_TOOLS}合言葉だけを答えて。`,
  second: `2つめの合言葉は「${SECOND}」。1つめと一緒に覚えておいて。${NO_TOOLS}「覚えた」とだけ答えて。`,
  both: `1つめと2つめの合言葉は何？${NO_TOOLS}合言葉だけを2つ答えて。`,
};

const folders = makeFolders();
const { dir } = folders;
const work = join(dir, 'work');
for (const name of ['CLAUDE.md', 'AGENTS.md']) {
  writeFileSync(join(work, name), '試験用のフォルダー。聞かれたことにだけ、短く答える。\n');
}
const prepared = prepareCli(folders, cli);
// 旧版は、専用のHOMEの下の設定の場所をCLIへ渡す。ログインした元のHOMEで動かすよう、外す
const oldCli = join(dir, 'old-cli.sh');
writeFileSync(
  oldCli,
  `#!/bin/sh\nunset CLAUDE_CONFIG_DIR CODEX_HOME\nexec '${join(dir, 'cli.sh')}' "$@"\n`,
  { mode: 0o755 },
);
// 旧版のAntigravityには起動パスの設定が無く、PATHの中のagyを動かす
if (cli === 'antigravity') linkSync(oldCli, join(dir, 'bin/agy'));
const settings = {
  ...prepared.settings,
  ...(cli === 'antigravity' ? {} : { [`${cli}.executablePath`]: oldCli }),
  'codex.history.scope': 'workspace',
};

/**
 * どちらの版もClaude Codeの会話の記録を、HOMEの下から直に読む。試験用のフォルダーの記録だけを、専用のHOMEに
 * 見せる。同じ中身を指すリンクなので、CLIが書き足した分もそのまま見える。
 */
function showRecords() {
  if (cli !== 'claude') return;
  const folder = join('.claude/projects', work.replace(/[^a-zA-Z0-9]/g, '-'));
  const [from, to] = [join(homedir(), folder), join(dir, 'home', folder)];
  // 初めに開くときは、まだ会話が無い
  if (!existsSync(from)) return;
  mkdirSync(to, { recursive: true });
  for (const name of readdirSync(from).filter((each) => each.endsWith('.jsonl'))) {
    if (!existsSync(join(to, name))) linkSync(join(from, name), join(to, name));
  }
}

async function until(what, isDone, limit = 60_000) {
  for (const end = Date.now() + limit; !(await isDone()); await sleep(200)) {
    if (Date.now() > end) throw new Error(`${what}が来ない`);
  }
}
const tried = {};
const counts = {};
let step = '';
/** 旧版のAntigravityの一覧は、ほかのフォルダーの会話の題も出しうるので、開いている間は画面を写さない。 */
let isListing = false;
async function visit(name, vsix, act) {
  step = name;
  installVsix(dir, vsix);
  showRecords();
  const code = await launch({ dir, installed: true, settings, vars: prepared.vars });
  const root = join(code.records, 'conversations');
  const lines = (id) => {
    const path = join(root, id, 'items.jsonl');
    // 会話のフォルダーは、初めの発言より先にできる
    return existsSync(path) ? readFileSync(path, 'utf8').split('\n') : [];
  };
  Object.assign(code, {
    conversations: () => (existsSync(root) ? readdirSync(root) : []),
    items: (id) => {
      const all = lines(id)
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      return [...new Map(all.map((item) => [item.id, item])).values()];
    },
    meta: (id) => JSON.parse(readFileSync(join(root, id, 'meta.json'), 'utf8')),
  });
  try {
    code.page.setDefaultTimeout(30_000);
    await act(code);
    // 閉じる前に、CLIが記録を書き終えるのを待つ
    await sleep(3_000);
    console.log(`ok   ${name}`);
  } catch (error) {
    mkdirSync(OUT, { recursive: true });
    const path = join(OUT, `fail-roundtrip-${cli}.jpg`);
    if (!isListing) await shoot(code.page, { path, quality: 60 }).catch(() => {});
    throw error;
  } finally {
    const timer = setTimeout(() => code.app.process().kill('SIGKILL'), 15_000);
    await code.close().catch(() => {});
    clearTimeout(timer);
  }
}
const textIn = (items) =>
  items.flatMap((item) => (item.kind === 'text' ? [item.text] : [])).join('\n');

/** 新版で会話を作り、引き継ぐ。返すのは、元と先の、CLIの側の会話の番号。 */
async function start(code) {
  const parent = await openChat(code, { cli, mode: 'default' });
  const { items, isLate } = await turn(code, parent, ASKS.first);
  assert.ok(!isLate && textIn(items).includes('覚えた'), '1つめの合言葉を覚えさせられない');
  // ここから後に止まったら、引き継ぎの失敗とみなす
  tried.handoffStarted = 1;
  await code.command('Agent Sessions: 新しい会話へ引き継ぐ');
  const heirs = () => code.conversations().filter((id) => id !== parent.id);
  await until('先の会話', () => heirs().length > 0);
  const [heir] = heirs();
  await until('元のタブが閉じること', () => parent.frame.isDetached());
  const frame = await code.frame('.composer textarea');
  const chat = followChat(code, frame, heir);
  await until('先の会話の応答', async () => textIn(chat.items()) !== '', ANSWER_MS);
  await until('先の会話の応答の終わり', () => chat.isIdle(), ANSWER_MS);
  const refs = {
    ...{ parent: code.meta(parent.id).sessionRef, heir: code.meta(heir).sessionRef },
    heirId: heir,
  };
  assert.ok(refs.parent && refs.heir && refs.parent !== refs.heir, 'CLIの側の会話の番号が無い');
  tried.handedOff = 1;
  return refs;
}

/** 旧版の一覧に、両方の会話が出るのを確かめ、whichの会話を開く。返すのは、会話の画面の枠。 */
async function openInOld({ command, frame, page }, refs, which) {
  if (cli === 'antigravity') {
    isListing = true;
    await command('Agent: 履歴から再開（Antigravity）');
    const rows = page.locator('.quick-input-list .monaco-list-row');
    for (const ref of [refs.parent, refs.heir]) await rows.filter({ hasText: ref }).waitFor();
    counts.oldListed = await rows.count();
    // コマンドの一覧から切り替わる途中に押すと、行がずれて違う会話が開く
    await page
      .locator('.quick-input-widget input[placeholder="Antigravityの会話を再開"]')
      .waitFor();
    await sleep(1_500);
    await rows.filter({ hasText: refs[which] }).click();
    await rows.first().waitFor({ state: 'hidden' });
    isListing = false;
    return frame('#composerInputRow textarea', 60_000);
  }
  const rows = page.locator('.pane-body .monaco-list-row');
  // 開いている時にもう1度押すと、一覧が閉じる
  if ((await rows.filter({ hasText: FIRST }).count()) === 0) {
    await page.locator('.activitybar a.action-label[aria-label^="Agents"]').first().click();
  }
  // 並ぶのは試験用のフォルダーの会話だけ。元の会話は、毎回変える合言葉で見分ける。
  // 先の会話を開けたことは、最後に新版の記録の、CLIの側の会話の番号で確かめる
  // 先の会話の題にも始めの文の全部が入り、合言葉を含むことがある
  const heir = rows.filter({ hasText: OPENING });
  const parent = rows.filter({ hasText: FIRST, hasNotText: OPENING });
  const isListed = async () => (await parent.count()) > 0 && (await heir.count()) > 0;
  // 旧版は、Codexに聞けなかった時はHOMEの下の記録を読む。試験では専用のHOMEなので空になり、そのまま待っても
  // 並ばない。利用者と同じように、一覧の更新を押す
  for (const end = Date.now() + LIST_MS; !(await isListed()) && Date.now() < end;) {
    await sleep(15_000);
    if (await isListed()) break;
    await command('Agent: 更新');
    counts.oldRefreshed = (counts.oldRefreshed ?? 0) + 1;
  }
  assert.ok(await isListed(), '旧版の一覧に、両方の会話が並ばない');
  counts.oldListed = (await parent.count()) + (await heir.count());
  assert.equal(counts.oldListed, 2);
  // 並び替わる途中に押すと、隣の会話が開く
  for (let [last, quiet] = ['', 0]; quiet < 3; await sleep(1_000)) {
    const now = (await rows.allTextContents()).join('\n');
    [last, quiet] = [now, now === last ? quiet + 1 : 0];
  }
  await { parent, heir }[which].click();
  return frame('#composer #input', 60_000);
}
/**
 * 旧版で会話を開く。違う会話が開いたら、利用者と同じように閉じて、もう1度だけ開く。確かめたいのは新版で作った
 * 会話が旧版でも続くことで、旧版の一覧の押し間違いではないため。先の会話だけが、引き継ぎの始めの文で始まる。
 */
async function openRight(code, refs, which) {
  for (let isAgain = false; ; isAgain = true) {
    const frame = await openInOld(code, refs, which);
    const first = frame.locator('.item.user').first();
    await first.waitFor({ state: 'attached', timeout: 60_000 });
    const opened = (await first.textContent()).includes(OPENING) ? 'heir' : 'parent';
    if (opened === which) return frame;
    assert.ok(!isAgain, '旧版で、頼んだのと違う会話が2度開いた');
    counts.oldReopened = (counts.oldReopened ?? 0) + 1;
    await code.command('View: Close Editor');
    await until('違う会話のタブが閉じること', () => frame.isDetached());
  }
}
/** 旧版の会話の画面で1つ発言し、応答の文を返す。 */
async function sayInOld(frame, text, expected) {
  const box = frame.locator(cli === 'antigravity' ? '#composerInputRow textarea' : '#input');
  const answers = frame.locator('.item.agent');
  const before = await answers.count();
  await box.fill(text);
  await frame.locator('#send').click();
  const sentAt = Date.now();
  const echo = frame.locator('.item.user', { hasText: text.slice(0, 20) }).last();
  // 旧版は、CLIが発言を受け取ったと返すか、応答を始めるまで、送った発言を描かない。応答と同じ長さだけ待つ。
  // 長い会話では画面の外にあり、見えるのを待つと終わらない
  await echo.waitFor({ state: 'attached', timeout: ANSWER_MS }).finally(() => {
    const seconds = Math.round((Date.now() - sentAt) / 1_000);
    counts.oldEchoSeconds = Math.max(counts.oldEchoSeconds ?? 0, seconds);
  });
  // 旧版は画面の外の発言を描かず、見えている文だけを読むと空になる
  const read = async () => (await answers.allTextContents()).slice(before).join('\n');
  let last = '';
  try {
    await until('応答', async () => (last = await read()).includes(expected), ANSWER_MS);
  } catch {
    throw new Error(`旧版での応答に「${expected}」が無い: ${clean(last).slice(0, 200)}`);
  }
  // 応答が増えなくなるまで待つ。途中で閉じると、CLIの記録に残らない
  for (let quiet = 0; quiet < 5;) {
    await sleep(1_000);
    const now = await read();
    quiet = now === last ? quiet + 1 : 0;
    last = now;
  }
}

/** 新版の一覧から、旧版で続けた会話を開き、両方の合言葉を聞く。 */
async function finish(code, refs) {
  const { page } = code;
  await code.command('Agent Sessions: 前の会話を開く');
  const rows = page.locator('.quick-input-list .monaco-list-row');
  await until('新版の一覧に、両方の会話が並ぶこと', async () => (await rows.count()) >= 2);
  // CLIの側の会話は後から届き、印もその時に付く
  const ahead = rows.filter({ hasText: AHEAD });
  await until(`「${AHEAD}」の印`, async () => (await ahead.count()) > 0, LIST_MS).catch(() => {});
  await sleep(1_000);
  counts.newListed = await rows.count();
  counts.aheadShown = await ahead.count();
  // いちばん新しく動いた、先の会話が初めに並ぶ。開いた後に、CLIの側の会話の番号で確かめる
  assert.ok((await rows.first().textContent()).includes(AHEAD), `先の会話に「${AHEAD}」が無い`);
  tried.aheadOnHeir = 1;
  await rows.first().click();
  const confirm = page.locator('.monaco-dialog-box').getByRole('button', { name: '開く' });
  let frame;
  // 前から開いていたタブがあるので、タブの数ではなく、会話の画面が出たかで見る
  await until('会話の画面', async () => {
    if (await confirm.isVisible()) await confirm.click();
    frame = await code.frame('.composer textarea', 500).catch(() => undefined);
    return frame !== undefined;
  });
  // 旧版で続けた分は、CLIの記録にはあっても、新版の画面に出ないことがある。合否には使わず、数だけ残す
  await sleep(3_000);
  counts.oldTurnsShown = (await frame.locator('body').textContent()).includes(SECOND) ? 1 : 0;
  const input = frame.locator('.composer textarea');
  await input.fill(ASKS.both);
  await input.press('Enter');
  const isAsked = (id) =>
    code.items(id).some(({ kind, text }) => kind === 'user' && text === ASKS.both);
  await until('聞いた発言の記録', () => code.conversations().some(isAsked));
  const id = code.conversations().find(isAsked);
  assert.equal(code.meta(id).sessionRef, refs.heir, '旧版で続けたのとは違う会話に聞いた');
  const chat = followChat(code, frame, id);
  // 前のやり取りに出た合言葉を、答えと数えない
  const answer = () => {
    const items = code.items(id);
    return textIn(items.slice(items.findIndex(({ text }) => text === ASKS.both) + 1));
  };
  await until('応答', async () => answer() !== '' && (await chat.isIdle()), ANSWER_MS);
  tried.askedInNew = 1;
  for (const word of [FIRST, SECOND]) {
    assert.ok(
      answer().includes(word),
      `「${word}」を答えられない: ${clean(answer()).slice(0, 200)}`,
    );
  }
  counts.answered = 2;
}

const startedAt = Date.now();
const at = { part: 'roundtrip', scene: 'passphrase', cli, vsix };
if (breaking === undefined) startResult(at);
let [result, note] = ['ok', ''];
try {
  let refs;
  await visit('新版: 会話を作って引き継ぐ', newVsix, async (code) => {
    refs = await start(code);
  });
  await visit('旧版: 元の会話に聞き、先の会話を続ける', oldVsix, async (code) => {
    const parent = await openRight(code, refs, 'parent');
    await sayInOld(parent, ASKS.inOld, FIRST);
    tried.parentAnsweredInOld = 1;
    // 隠れた会話の枠を、先の会話の物と取り違えない
    await code.command('View: Close Editor');
    await until('元の会話のタブが閉じること', () => parent.isDetached());
    const heir = await openRight(code, refs, 'heir');
    await sayInOld(heir, ASKS.inOld, FIRST);
    tried.answeredInOld = 1;
    const movedAt = Date.parse(code.meta(refs.heirId).lastActiveAt);
    await sleep(Math.max(0, movedAt + AHEAD_MS - Date.now()));
    counts.gapSeconds = Math.round((Date.now() - movedAt) / 1_000);
    const lesson = breaking === '1' ? ASKS.second.replace(SECOND, 'くろいねこ') : ASKS.second;
    await sayInOld(heir, lesson, '覚えた');
    if (breaking === 'label') {
      const path = join(code.records, 'conversations', refs.heirId, 'meta.json');
      const meta = { ...code.meta(refs.heirId), lastActiveAt: new Date().toISOString() };
      writeFileSync(path, JSON.stringify(meta));
    }
    tried.taughtInOld = 1;
  });
  await visit('新版: 両方の合言葉を聞く', newVsix, (code) => finish(code, refs));
} catch (error) {
  // 画面が外から止められたのは、試験の側の都合。ほかの失敗は、時間切れも含めて不合格にする
  result = isWindowGone(error) ? 'void' : 'fail';
  note = clean(`${step}: ${error.message.split('\n').slice(0, 4).join(' ')}`).slice(0, 1_000);
  console.error(clean(String(error.stack)));
}
// 後片付けで止まっても結果が残るように、先に残す
const row = { ...at, result, tried, counts, note };
if (breaking === undefined) addResult({ ...row, ms: Date.now() - startedAt });
console.log(`${result} roundtrip ${cli} ${JSON.stringify({ tried, counts })} ${note}`);
if (result !== 'ok') process.exitCode = 1;
removeFolders(folders);
