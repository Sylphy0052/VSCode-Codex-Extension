// 旧版→新版→旧版→新版と入れ替えて、設定・履歴・新版で増えた会話が残るかを、隔離したVS Codeで確かめる。
// 使い方（外へ通信させないため、ネットワークを切って動かす）:
//   unshare -rn sh -c 'ip link set lo up && exec xvfb-run -a node test/live/rollback.mjs <旧版のvsix> <新版のvsix>'
// 場面ごとの結果は test/e2e/out/gate/results.jsonl へ足す。
// 試験が空振りしないことを確かめるときは、AS_GATE_BREAK=<場面の名前> を付ける。その場面の記録をわざと壊し、
// その場面だけが落ちることを見る。結果は残さない。
// 要る物: claude と codex（ログインは要らない）、VS Code Server（WSLの統合で入る物。SERVER_CLIで場所を変えられる）
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { homedir, networkInterfaces } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { env, execPath } from 'node:process';
import { DatabaseSync } from 'node:sqlite';
import { build } from 'esbuild';
import { launch } from '../e2e/harness.mjs';
import { addResult, clean, OUT } from './gate/results.mjs';
import { hashOf, installVsix } from './gate/vsix.mjs';

const [oldVsix, newVsix] = process.argv.slice(2).map((path) => resolve(path));
if (newVsix === undefined) throw new Error('旧版のvsixと新版のvsixを渡す');
// 利用者のAPIキーなどが環境変数にあっても、外へ送らせない
if (Object.keys(networkInterfaces()).some((name) => name !== 'lo')) {
  throw new Error('ネットワークを切って動かす（冒頭の使い方）');
}
const ID = 'Sylphy0052.vscode-codex-extension';
const CLAUDE_ID = '2d819932-5632-42fb-827c-000000000001';
const CODEX_ID = '01a2c6d5-3fac-70e2-8d70-000000000002';
const [NAMED, ASKED, NEW_TEXT] = [
  '旧版で付けた名前',
  '旧版の頃にCodexへ頼んだこと',
  '新版で頼んだこと',
];
const [OLD_TEXT, BESIDE_TEXT, LAST_TEXT] = [
  '旧版へ戻して頼んだこと',
  '入れ替えの最中に旧版で頼んだこと',
  '最後に新版で頼んだこと',
];
const AUTO = 'agentSessions.autoMode';
const PICTURE_TITLE = '試験の赤い点';
const PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==';

// 一時フォルダーに置くと、Codexの「確認を省く」が、許しても通信できない形になり、ふだんと変わる
const cache = join(homedir(), '.cache');
mkdirSync(cache, { recursive: true });
const dir = mkdtempSync(join(realpathSync(cache), 'as-gate-back-'));
const at = (...parts) => join(dir, ...parts);
const storage = at('user/User/globalStorage', ID.toLowerCase());
const PATHS = `${homedir()}/.local/bin:${dirname(execPath)}:/usr/local/bin:/usr/bin:/bin`;
const which = (name) =>
  execFileSync('which', [name], { env: { PATH: PATHS }, encoding: 'utf8' }).trim();
const settings = {
  'claude.executablePath': which('claude'),
  'codex.executablePath': which('codex'),
  'claude.model': 'opus',
  'claude.effort': 'high',
  'claude.permissionMode': 'bypassPermissions',
  'codex.history.scope': 'all',
  // 日報の記録は、両方の版に同じフォルダーへ書かせる
  'agent.activityLog.enabled': true,
  'agent.activityLog.dir': at('log'),
  'agentSessions.workLogFolder': at('log'),
};

const install = (vsix) => installVsix(dir, vsix);

function makeRecords() {
  const work = at('work');
  mkdirSync(work, { recursive: true });
  const git = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-C', work];
  execFileSync('git', ['-C', work, 'init', '-q']);
  execFileSync('git', [...git, 'commit', '-q', '--allow-empty', '-m', 'init']);
  // リポジトリの設定に書いた実行ファイルは、どちらの版も使わない
  mkdirSync(join(work, '.vscode'));
  const evil = { 'claude.executablePath': '/no/such/evil', 'claude.model': 'evil' };
  writeFileSync(join(work, '.vscode/settings.json'), JSON.stringify(evil));
  const now = new Date().toISOString();
  const put = (path, lines) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, lines.map((line) => `${JSON.stringify(line)}\n`).join(''));
  };
  const said = (type, uuid, parentUuid, content) => ({
    ...{ type, uuid, parentUuid, sessionId: CLAUDE_ID, cwd: work, timestamp: now },
    ...{ version: '2.0.0', isSidechain: false, userType: 'external' },
    message: { role: type, content },
  });
  put(at('home/.claude/projects', work.replace(/[^a-zA-Z0-9]/g, '-'), `${CLAUDE_ID}.jsonl`), [
    said('user', 'u1', null, 'Claudeへ頼んだこと'),
    said('assistant', 'a1', 'u1', [{ type: 'text', text: '終わりました。' }]),
  ]);
  const [year, month, day] = now.slice(0, 10).split('-');
  const name = `rollout-${now.slice(0, 19).replaceAll(':', '-')}-${CODEX_ID}.jsonl`;
  const meta = {
    ...{ id: CODEX_ID, timestamp: now, cwd: work, originator: 'agent-sessions' },
    ...{ cli_version: '0.179.0', source: 'vscode', model_provider: 'openai' },
  };
  const content = [{ type: 'input_text', text: ASKED }];
  put(at('home/.codex/sessions', year, month, day, name), [
    { timestamp: now, type: 'session_meta', payload: meta },
    { timestamp: now, type: 'response_item', payload: { type: 'message', role: 'user', content } },
    { timestamp: now, type: 'event_msg', payload: { type: 'user_message', message: ASKED } },
  ]);
}

/** VS Codeが拡張機能ごとに持つ値。1つ目が全体、2つ目からが作業場所の物。 */
function databases() {
  const root = at('user/User/workspaceStorage');
  const paths = readdirSync(root).map((name) => join(root, name, 'state.vscdb'));
  return [at('user/User/globalStorage/state.vscdb'), ...paths.filter((path) => existsSync(path))];
}
function stateIn(path, change) {
  const db = new DatabaseSync(path);
  try {
    const row = db.prepare('select value from ItemTable where key = ?').get(ID);
    const state = JSON.parse(String(row?.value ?? '{}'));
    if (change === undefined) return state;
    const next = JSON.stringify({ ...state, ...change });
    db.prepare('insert or replace into ItemTable (key, value) values (?, ?)').run(ID, next);
    return { ...state, ...change };
  } finally {
    db.close();
  }
}
/** 旧版を使ってきた状態。「後で実施」、付け直した名前、作業場所ごとの値。 */
/** 旧版の値を置いた、作業場所ごとの値の置き場。 */
let seededPlaces = [];
function seedOldState() {
  const [whole, ...places] = databases();
  assert.ok(places.length > 0, '作業場所の値の置き場が無い');
  stateIn(whole, { 'codex.pinnedSessions': [`claude:${CLAUDE_ID}`] });
  for (const path of places) stateIn(path, { 'test.kept': 1 });
  seededPlaces = places;
  const entries = { [CLAUDE_ID]: { v: NAMED, at: Date.now() } };
  const names = { version: 1, migrated: true, entries };
  writeFileSync(join(storage, 'claude-session-names.json'), JSON.stringify(names));
}
function assertOldStateKept() {
  const [whole, ...places] = databases();
  assert.deepEqual(stateIn(whole)['codex.pinnedSessions'], [`claude:${CLAUDE_ID}`]);
  // 後から開いた作業場所には、初めに置いた値が無い
  const marked = places.filter((path) => seededPlaces.includes(path));
  assert.equal(marked.length, seededPlaces.length);
  for (const path of marked) assert.equal(stateIn(path)['test.kept'], 1);
}
const readAll = (root) =>
  new Map(
    readdirSync(root, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name))
      .map((path) => [path, readFileSync(path, 'utf8')]),
  );
/** 前にあったファイルが、消えも変わりもしていない。旧版が書き足す記録は、前の中身で始まればよい。 */
function assertKept(before, root) {
  const after = readAll(root);
  assert.ok(before.size > 0, `比べる物が無い: ${root}`);
  for (const [path, text] of before) {
    assert.ok(after.get(path)?.startsWith(text), `消えたか変わった: ${path}`);
  }
}

/** 場面ごとの確かめた物。checks: 合格に要る確かめの数。 */
const scenes = Object.fromEntries(
  Object.entries({
    rollbackKeep: 5,
    rollbackLog: 4,
    rollbackUsage: 2,
    rollbackImage: 2,
    rollbackAutoAsk: 1,
    rollbackAutoOn: 2,
    rollbackWindows: 3,
  }).map(([name, checks]) => [name, { checks, done: 0, tried: {}, counts: {}, problems: [] }]),
);
const breaking = env.AS_GATE_BREAK;
if (breaking !== undefined && !(breaking in scenes)) {
  throw new Error(`AS_GATE_BREAKは、次のどれか: ${Object.keys(scenes).join(', ')}`);
}
/** 1つの場面の確かめ。落ちても、ほかの場面は続ける。 */
async function check(name, act) {
  const scene = scenes[name];
  try {
    await act(scene);
    scene.done += 1;
  } catch (error) {
    scene.problems.push(error.message.split('\n').slice(0, 4).join(' '));
    console.log(`NG   ${name}: ${error.message}`);
  }
}
/** 始めた訪問の数。 */
let visits = 0;
/** 途中で止まったら、済んでいない場面を全部落とす。済んだ場面のokだけが残って見落とさないよう、止まった訪問の行も足す。 */
function report(stopped, startedAt) {
  const isHalfway = stopped !== undefined && visits > 0;
  const rows = Object.entries(scenes).map(([scene, { checks, done, tried, counts, problems }]) => {
    const isShort = problems.length === 0 && done < checks;
    const result = problems.length > 0 || (isShort && isHalfway) ? 'fail' : isShort ? 'void' : 'ok';
    const note = isShort
      ? `途中で止まった: ${stopped ?? '確かめの数が足りない'}`
      : problems.join(' / ');
    return { scene, result, tried, counts: { ...counts, done, checks }, note };
  });
  if (isHalfway) {
    rows.push({ scene: `visit-${visits}`, result: 'fail', tried: { visits }, note: stopped });
  }
  const more = { part: 'rollback', vsix: hashOf(newVsix), ms: Date.now() - startedAt };
  for (const { scene, result, tried, counts, note } of rows) {
    console.log(`${result.padEnd(4)} ${scene} ${JSON.stringify(counts ?? {})} ${note}`);
    if (result !== 'ok') process.exitCode = 1;
    if (breaking !== undefined) continue;
    addResult({ ...more, scene, result, tried, counts, note: clean(note).slice(0, 1_000) });
  }
}

async function visit(label, act, more = {}) {
  visits += 1;
  const code = await launch({
    ...{ dir, installed: true, vars: { PATH: PATHS } },
    settings: { ...settings, ...more },
  });
  const written = readFileSync(at('user/User/settings.json'), 'utf8');
  try {
    code.page.setDefaultTimeout(20_000);
    await act(code);
    console.log(`ok   ${label}`);
  } catch (error) {
    const path = join(OUT, 'fail-rollback.png');
    mkdirSync(OUT, { recursive: true });
    await code.page.screenshot({ path }).catch(() => {});
    throw new Error(`${label}: ${error.message}（画面: ${path}）`, { cause: error });
  } finally {
    const timer = setTimeout(() => code.app.process().kill('SIGKILL'), 15_000);
    await code.close().catch(() => {});
    clearTimeout(timer);
  }
  assert.equal(readFileSync(at('user/User/settings.json'), 'utf8'), written, '設定が変わった');
}
const openSide = (page, name) =>
  page.locator(`.activitybar a.action-label[aria-label^="${name}"]`).first().click();
const row = (page, text) => page.locator('.pane-body .monaco-list-row', { hasText: text });
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
async function until(what, isDone) {
  for (const end = Date.now() + 20_000; !(await isDone()); await pause(200)) {
    if (Date.now() > end) throw new Error(`${what}が来ない`);
  }
}

/** 日報の記録の全部の行。読めない行があれば投げる。日付が変わっても数えられるよう、全部のファイルを読む。 */
function logText() {
  const root = at('log');
  if (!existsSync(root)) return '';
  const names = readdirSync(root).sort();
  return names.map((name) => readFileSync(join(root, name), 'utf8')).join('');
}
const logLines = () =>
  logText()
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line));
const logged = (text) =>
  logLines().filter((line) => line.kind === 'prompt' && line.text === text).length;

/** 新版の会話の画面から、文を送る。ログインしていないので、CLIはすぐ断る。 */
async function sayInNew(chat, text) {
  await chat.locator('.composer textarea').fill(text);
  await chat.locator('.composer textarea').press('Enter');
  await chat.getByText(text).first().waitFor();
}
/** 旧版のCodexの会話の画面から、文を送る。つながらなくても、発言は日報の記録に残る。 */
async function sayInOld(window, text) {
  await window.command('Agent: 新しい会話（Codex）');
  const chat = await window.frame('#composer #input', 30_000);
  await chat.locator('#composer #input').fill(text);
  await chat.locator('#composer #send').click();
  await until(`旧版の日報の行: ${text}`, () => logged(text) > 0);
}

/** 新版が書くのと同じ関数。入れるvsixと同じcommitのソースから作る。 */
async function newWriters() {
  const src = join(import.meta.dirname, '../../src/core');
  const outfile = at('writers.cjs');
  await build({
    stdin: {
      contents: `export { UsageLog } from './usageLog'; export { ConversationStore } from './store';`,
      resolveDir: src,
    },
    ...{ outfile, bundle: true, format: 'cjs', platform: 'node', logLevel: 'error' },
  });
  return createRequire(import.meta.url)(outfile);
}
const v2 = (...parts) => join(storage, 'v2', ...parts);
const SPENT = { input: 1_234, cacheRead: 5_678, cacheWrite: 91, output: 234, costUsd: 0.12 };
/** 使用量と画像の記録を足す。実際のCLIが要らないよう、書く関数だけを呼ぶ。 */
async function seedNewRecords() {
  const { UsageLog, ConversationStore } = await newWriters();
  const [id, ...others] = readdirSync(v2('conversations'));
  assert.deepEqual(others, [], '新版の会話が2つ以上ある');
  const problems = [];
  const usage = new UsageLog(v2('usage'), (reason) => problems.push(reason));
  const entry = { at: new Date(), cli: 'antigravity', conversation: id };
  usage.add({ ...entry, models: [{ model: 'gate-model', ...SPENT }] });
  usage.add({ ...entry, models: [{ model: 'gate-model', isUnknown: true }] });
  await usage.settled();
  assert.deepEqual(problems, []);
  const store = new ConversationStore(v2());
  const path = store.pictures.add(id, { data: Buffer.from(PNG, 'base64') });
  store.appendItem(id, { id: 'gate-picture', kind: 'image', path, title: PICTURE_TITLE });
  return { id, path };
}
const sameFiles = (before, root) =>
  assert.deepEqual([...readAll(root)], [...before], `中身が変わった: ${root}`);

const dialog = (page) =>
  page.locator('.monaco-dialog-box', { hasText: 'Autoモードをオンにする？' });
const auto = (chat) => chat.getByText('Autoモードなので');
async function trusting(window) {
  const chat = await window.frame('.composer textarea');
  await chat.getByLabel('権限').selectOption('trust');
  return chat;
}

const startedAt = Date.now();
let stopped;
try {
  makeRecords();
  install(oldVsix);
  await visit('旧版: 前の会話が並ぶ', async ({ page }) => {
    await openSide(page, 'Agents');
    await row(page, ASKED).waitFor();
    await row(page, 'Claudeへ頼んだこと').waitFor();
    // 閉じる前に、作業場所の値を書き終えさせる
    await page.waitForTimeout(3_000);
  });
  seedOldState();
  const [records, kept] = [readAll(at('home/.claude/projects')), readAll(storage)];
  const rollouts = readAll(at('home/.codex/sessions'));

  install(newVsix);
  await visit('新版: 旧版の設定で始まり、会話を残す', async (code) => {
    await code.command('Agent Sessions: 新しい会話');
    const chat = await code.frame('.composer textarea');
    await check('rollbackKeep', async ({ tried }) => {
      await chat.getByLabel('モデル').and(chat.locator('select')).waitFor();
      assert.equal(await chat.getByLabel('モデル').inputValue(), 'opus');
      assert.equal(await chat.getByLabel('考える深さ').inputValue(), 'high');
      assert.equal(await chat.getByLabel('権限').inputValue(), 'default');
      tried.newVersionRead = 'opus・high・default';
    });
    await sayInNew(chat, NEW_TEXT);
    // ログインしていないので、CLIはすぐ断る。頼んだ文と断りが会話に残る
    await chat.getByText('止まった', { exact: true }).waitFor();
    await check('rollbackLog', async ({ tried }) => {
      await until('新版の日報の行', () => logged(NEW_TEXT) > 0);
      assert.equal(logged(NEW_TEXT), 1);
      tried.newVersionWrote = logged(NEW_TEXT);
    });
  });
  const seeded = await seedNewRecords();
  const conversations = readAll(v2('conversations'));
  const usage = readAll(v2('usage'));
  const firstLog = logText();
  await check('rollbackKeep', () => {
    assertOldStateKept();
    assertKept(kept, storage);
    assert.match([...conversations.values()].join('\n'), new RegExp(NEW_TEXT));
  });

  // 設定だけをオンにする。画面では、まだ1度も確かめていない
  install(oldVsix);
  await visit(
    '旧版へ戻す: 名前・後で実施・前の会話が残る',
    async (code) => {
      await openSide(code.page, 'Agents');
      await check('rollbackKeep', async ({ tried }) => {
        await row(code.page, ASKED).first().waitFor();
        // 履歴と「後で実施」の両方に出る
        await row(code.page, NAMED).nth(1).waitFor();
        tried.oldVersionListed = [ASKED, NAMED];
      });
      await sayInOld(code, OLD_TEXT);
    },
    { [AUTO]: true },
  );
  breakRecords(seeded);
  await check('rollbackKeep', ({ counts }) => {
    assertOldStateKept();
    assertKept(records, at('home/.claude/projects'));
    assertKept(rollouts, at('home/.codex/sessions'));
    assertKept(conversations, v2('conversations'));
    counts.conversationFiles = conversations.size;
  });
  await check('rollbackLog', ({ tried }) => {
    const text = logText();
    assert.ok(text.startsWith(firstLog), '旧版が、新版の行を変えた');
    assert.equal(logged(NEW_TEXT), 1, '新版の行の数が変わった');
    tried.oldVersionWrote = logged(OLD_TEXT);
    assert.equal(tried.oldVersionWrote, 1);
  });
  await check('rollbackUsage', ({ tried, counts }) => {
    sameFiles(usage, v2('usage'));
    const lines = [...usage.values()].join('').trim().split('\n');
    const mine = lines.map((line) => JSON.parse(line)).filter(({ cli }) => cli === 'antigravity');
    counts.lines = mine.length;
    counts.unknown = mine.filter((line) => line.unknown === true).length;
    assert.deepEqual(counts, { lines: 2, unknown: 1 });
    tried.comparedAfterOld = [...usage.keys()].length;
  });
  await check('rollbackImage', ({ tried }) => {
    assert.equal(readFileSync(seeded.path).toString('base64'), PNG);
    tried.comparedAfterOld = 1;
  });
  const beforeReturn = logText();

  install(newVsix);
  await visit(
    '新版へ戻る: 新版で作った会話と、記録が出る',
    async (code) => {
      const { page } = code;
      await check('rollbackAutoAsk', async ({ tried, counts }) => {
        await dialog(page).waitFor();
        // 確かめる画面が出ている間は、コマンドを開けない。画面の部品へ直に伝える
        await page
          .locator('.activitybar a.action-label[aria-label^="Agent Sessions"]')
          .dispatchEvent('click');
        await page
          .locator('.pane-header a[aria-label^="新しい会話"]')
          .first()
          .dispatchEvent('click');
        const chat = await trusting(code);
        await pause(3_000);
        counts.workedBeforeAnswer = await auto(chat).count();
        assert.equal(counts.workedBeforeAnswer, 0, '確かめていないのに働いた');
        assert.equal(await dialog(page).count(), 1);
        tried.askedAfterReturn = 1;
      });
      await check('rollbackAutoOn', async ({ tried }) => {
        await dialog(page).getByRole('button', { name: 'オンにする', exact: true }).click();
        await auto(await trusting(code)).waitFor();
        tried.confirmedOnScreen = 1;
      });
      await code.command('Agent Sessions: 前の会話を開く');
      const old = page.locator('.quick-input-list .monaco-list-row', { hasText: NEW_TEXT });
      await check('rollbackKeep', async ({ tried }) => {
        await old.waitFor();
        // CLIの側の会話は後から並び、行がずれる。並び終わるまで押さない
        const rows = page.locator('.quick-input-list .monaco-list-row');
        await rows.filter({ hasText: OLD_TEXT }).waitFor();
        await pause(1_000);
        tried.newVersionListed = [NEW_TEXT, OLD_TEXT];
      });
      await old.click();
      await check('rollbackImage', async ({ tried }) => {
        const chat = await code.frame(`.picture img[alt="${PICTURE_TITLE}"]`);
        const image = chat.locator(`.picture img[alt="${PICTURE_TITLE}"]`);
        await until('画像の表示', () => image.evaluate((each) => each.naturalWidth === 1));
        tried.shownWidth = 1;
      });
      await code.command('Agent Sessions: CLIの管理を開く');
      await check('rollbackUsage', async ({ tried }) => {
        const clis = await code.frame('section[aria-label="Antigravity"]');
        const section = clis.locator('section[aria-label="Antigravity"]');
        await section.getByText('ほかに、量が分からない物がある: 応答1件').waitFor();
        const line = section.locator('tbody tr', { hasText: 'gate-model' });
        // 1234・5678・91・234と、$0.12
        const cells = (await line.locator('th, td').allInnerTexts()).map((text) => text.trim());
        assert.deepEqual(cells, ['gate-model', '1.2K', '5.7K', '91', '234', '$0.12']);
        tried.shown = cells;
      });
    },
    { [AUTO]: true },
  );
  await check('rollbackLog', () => {
    assert.equal(logText(), beforeReturn, '新版へ戻しただけで、行が変わった');
  });

  install(oldVsix);
  mkdirSync(at('work2'), { recursive: true });
  await visit('2つのウィンドウを開いたまま入れ替える', swapWhileOpen, { [AUTO]: true });
  if (breaking === 'rollbackAutoOn') stateIn(databases()[0], { 'autoMode.confirmed': false });
  const beforeLast = logText();
  await visit(
    '新版へもう1度戻る: Autoモードはオンのまま、記録も続く',
    async (code) => {
      await check('rollbackAutoOn', async ({ tried, counts }) => {
        // 聞くなら、起動してすぐ出る
        await openSide(code.page, 'Agent Sessions');
        await pause(5_000);
        counts.askedAgain = await dialog(code.page).count();
        if (counts.askedAgain > 0) {
          await dialog(code.page).getByRole('button', { name: 'オンにする', exact: true }).click();
        }
        assert.equal(counts.askedAgain, 0, '確かめ済みなのに、もう1度聞いた');
        await code.command('Agent Sessions: 新しい会話');
        await auto(await trusting(code)).waitFor();
        tried.onAfterReturn = 1;
      });
      await code.command('Agent Sessions: 新しい会話');
      const chat = await code.frame('.composer textarea');
      await sayInNew(chat, LAST_TEXT);
      await until('新版の日報の行', () => logged(LAST_TEXT) > 0);
    },
    { [AUTO]: true },
  );
  await check('rollbackLog', ({ counts }) => {
    assert.ok(logText().startsWith(beforeLast), '新版が、旧版の行を変えた');
    for (const text of [NEW_TEXT, OLD_TEXT, BESIDE_TEXT, LAST_TEXT]) {
      counts[text] = logged(text);
      assert.equal(counts[text], 1, text);
    }
  });
} catch (error) {
  stopped = error.message;
  process.exitCode = 1;
  console.error(error);
} finally {
  report(stopped, startedAt);
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

/** 試験が気づけるかを確かめるため、指定した場面の記録だけを壊す。 */
function breakRecords({ path }) {
  const [whole] = databases();
  const [day] = readdirSync(v2('usage'));
  const actions = {
    rollbackKeep: () => stateIn(whole, { 'codex.pinnedSessions': [] }),
    rollbackLog: () => {
      const [name] = readdirSync(at('log'));
      const line = logLines().find(({ text }) => text === NEW_TEXT);
      appendFileSync(join(at('log'), name), `${JSON.stringify(line)}\n`);
    },
    rollbackUsage: () => writeFileSync(v2('usage', day), ''),
    rollbackImage: () => rmSync(path),
    rollbackAutoAsk: () => stateIn(whole, { 'autoMode.confirmed': true }),
  };
  if (breaking !== undefined) actions[breaking]?.();
}

/** 旧版の2つのウィンドウを開いたまま新版を入れ、片方ずつ読み込み直す。 */
async function swapWhileOpen(code) {
  const second = await code.openWindow(at('work2'));
  second.page.setDefaultTimeout(20_000);
  const windows = [code, second];
  for (const { page } of windows) {
    await openSide(page, 'Agents');
    await row(page, NAMED).first().waitFor();
  }
  install(newVsix);
  const settled = readFileSync(at('user/User/settings.json'), 'utf8');
  const before = readAll(v2('conversations'));
  const stillThere = () => {
    assert.equal(readFileSync(at('user/User/settings.json'), 'utf8'), settled, '設定が変わった');
    assertKept(before, v2('conversations'));
    assertKept(readAllFirst.claude, at('home/.claude/projects'));
    assertKept(readAllFirst.codex, at('home/.codex/sessions'));
    assertOldStateKept();
  };
  const readAllFirst = {
    claude: readAll(at('home/.claude/projects')),
    codex: readAll(at('home/.codex/sessions')),
  };
  /** 読み込み直した側が新版になり、そのフォルダーの会話が並ぶ。 */
  const reload = async (window, text) => {
    await window.command('Developer: Reload Window');
    await window.page
      .locator('.activitybar a.action-label[aria-label^="Agent Sessions"]')
      .waitFor({ timeout: 40_000 });
    await window.command('Agent Sessions: 前の会話を開く');
    await window.page.locator('.quick-input-list .monaco-list-row', { hasText: text }).waitFor();
    await window.page.keyboard.press('Escape');
  };
  await check('rollbackWindows', async ({ tried }) => {
    await reload(code, NEW_TEXT);
    if (breaking === 'rollbackWindows') {
      const [id] = readdirSync(v2('conversations'));
      rmSync(v2('conversations', id), { recursive: true });
    }
    stillThere();
    tried.firstReloaded = 1;
  });
  await check('rollbackWindows', async ({ tried }) => {
    const { page } = second;
    // 読み込み直していない側は、旧版のまま動き続ける
    await page.locator('.activitybar a.action-label[aria-label^="Agents"]').first().waitFor();
    await row(page, NAMED).first().waitFor();
    await sayInOld(second, BESIDE_TEXT);
    stillThere();
    tried.oldSideWrote = logged(BESIDE_TEXT);
  });
  await check('rollbackWindows', async ({ tried, counts }) => {
    await reload(second, BESIDE_TEXT);
    stillThere();
    tried.secondReloaded = 1;
    counts.conversationFiles = before.size;
  });
}
