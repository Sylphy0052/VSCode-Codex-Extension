// 実際のCLIの会話を、新版→旧版→新版と渡す。新版で引き継いだ先の会話を旧版で続け、新版へ戻して、両方の合言葉を聞く。
// 使い方: xvfb-run -a node test/live/gate/roundtrip.mjs <旧版のvsix> <新版のvsix> <claude|codex|antigravity>
// AS_GATE_BREAK=1 を付けると、旧版で違う合言葉を教え、試験が落ちることを見る。結果は残さない。
//
// VS CodeのHOMEは専用の物で、CLIだけを元のHOMEで動かす。一覧は、試験用の作業フォルダーの会話だけに絞る。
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
import { addResult, OUT } from './results.mjs';
import { hashOf, installVsix } from './vsix.mjs';

const [oldVsix, newVsix, cli = ''] = process.argv
  .slice(2)
  .map((each, at) => (at < 2 ? resolve(each) : each));
if (!Object.hasOwn(COMMANDS, cli)) {
  throw new Error('旧版のvsix、新版のvsix、CLIの名前（claude, codex, antigravity）を渡す');
}
const isBroken = env.AS_GATE_BREAK === '1';
const ANSWER_MS = 240_000;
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
    await code.page
      .screenshot({ path: join(OUT, `fail-roundtrip-${cli}.jpg`), quality: 60 })
      .catch(() => {});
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
  await code.command('Agent Sessions: 新しい会話へ引き継ぐ');
  const heirs = () => code.conversations().filter((id) => id !== parent.id);
  await until('先の会話', () => heirs().length > 0);
  const [heir] = heirs();
  await until('元のタブが閉じること', () => parent.frame.isDetached());
  const frame = await code.frame('.composer textarea');
  const chat = followChat(code, frame, heir);
  await until('先の会話の応答', async () => textIn(chat.items()) !== '', ANSWER_MS);
  await until('先の会話の応答の終わり', () => chat.isIdle(), ANSWER_MS);
  const refs = { parent: code.meta(parent.id).sessionRef, heir: code.meta(heir).sessionRef };
  assert.ok(refs.parent && refs.heir && refs.parent !== refs.heir, 'CLIの側の会話の番号が無い');
  tried.handedOff = 1;
  return refs;
}

/** 旧版の一覧に、両方の会話が出るのを確かめ、先の会話を開く。返すのは、会話の画面の枠。 */
async function openInOld({ command, frame, page }, refs) {
  if (cli === 'antigravity') {
    await command('Agent: 履歴から再開（Antigravity）');
    const rows = page.locator('.quick-input-list .monaco-list-row');
    for (const ref of [refs.parent, refs.heir]) await rows.filter({ hasText: ref }).waitFor();
    counts.oldListed = await rows.count();
    await rows.filter({ hasText: refs.heir }).click();
    return frame('#composerInputRow textarea', 60_000);
  }
  await page.locator('.activitybar a.action-label[aria-label^="Agents"]').first().click();
  const rows = page.locator('.pane-body .monaco-list-row');
  // 並ぶのは試験用のフォルダーの会話だけ。元の会話は、毎回変える合言葉で見分ける。
  // 先の会話を開けたことは、最後に新版の記録の、CLIの側の会話の番号で確かめる
  // 先の会話の題にも始めの文の全部が入り、合言葉を含むことがある
  const heir = rows.filter({ hasText: OPENING });
  const parent = rows.filter({ hasText: FIRST, hasNotText: OPENING });
  for (const each of [parent, heir]) await each.waitFor({ timeout: 90_000 });
  counts.oldListed = (await parent.count()) + (await heir.count());
  assert.equal(counts.oldListed, 2);
  await heir.click();
  return frame('#composer #input', 60_000);
}
/** 旧版の会話の画面で1つ発言し、応答の文を返す。 */
async function sayInOld(frame, text, expected) {
  const box = frame.locator(cli === 'antigravity' ? '#composerInputRow textarea' : '#input');
  const answers = frame.locator('.item.agent');
  const before = await answers.count();
  await box.fill(text);
  await frame.locator('#send').click();
  await frame
    .locator('.item.user', { hasText: text.slice(0, 20) })
    .last()
    .waitFor();
  // 旧版は画面の外の発言を描かず、見えている文だけを読むと空になる
  const read = async () => (await answers.allTextContents()).slice(before).join('\n');
  let last = '';
  try {
    await until('応答', async () => (last = await read()).includes(expected), ANSWER_MS);
  } catch {
    throw new Error(`旧版での応答に「${expected}」が無い: ${last.slice(0, 200)}`);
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
  // CLIの側の会話は後から並ぶので、並び終わるまで待つ
  await sleep(8_000);
  counts.newListed = await rows.count();
  // いちばん新しく動いた会話が、初めに並ぶ
  await rows.first().click();
  const confirm = page.locator('.monaco-dialog-box').getByRole('button', { name: '開く' });
  const tabs = page.locator('.tabs-container .tab');
  await until('会話のタブ', async () => {
    if (await confirm.isVisible()) await confirm.click();
    return (await tabs.count()) > 0;
  });
  const frame = await code.frame('.composer textarea', 30_000);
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
    assert.ok(answer().includes(word), `「${word}」を答えられない: ${answer().slice(0, 200)}`);
  }
  counts.answered = 2;
}

const startedAt = Date.now();
let [result, note] = ['ok', ''];
try {
  let refs;
  await visit('新版: 会話を作って引き継ぐ', newVsix, async (code) => {
    refs = await start(code);
  });
  await visit('旧版: 先の会話を続ける', oldVsix, async (code) => {
    const frame = await openInOld(code, refs);
    await sayInOld(frame, ASKS.inOld, FIRST);
    tried.answeredInOld = 1;
    const lesson = isBroken ? ASKS.second.replace(SECOND, 'くろいねこ') : ASKS.second;
    await sayInOld(frame, lesson, '覚えた');
    tried.taughtInOld = 1;
  });
  await visit('新版: 両方の合言葉を聞く', newVsix, (code) => finish(code, refs));
} catch (error) {
  // 旧版へ渡す前に止まったなら、往復を試せていない
  result = tried.handedOff === undefined ? 'void' : 'fail';
  note = `${step}: ${error.message.split('\n').slice(0, 4).join(' ')}`;
  console.error(error);
}
removeFolders(folders);
note = note.replaceAll(homedir(), '~').slice(0, 1_000);
const row = { part: 'roundtrip', scene: 'passphrase', cli, result, tried, counts, note };
if (!isBroken) addResult({ ...row, vsix: hashOf(newVsix), ms: Date.now() - startedAt });
console.log(`${result} roundtrip ${cli} ${JSON.stringify({ tried, counts })} ${note}`);
if (result !== 'ok') process.exitCode = 1;
