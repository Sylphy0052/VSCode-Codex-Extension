// 旧版→新版→旧版→新版と入れ替えて、設定・履歴・新版で増えた会話が残るかを、隔離したVS Codeで確かめる。
// 使い方（外へ通信させないため、ネットワークを切って動かす）:
//   unshare -rn sh -c 'ip link set lo up && exec xvfb-run -a node test/live/rollback.mjs <旧版のvsix> <新版のvsix>'
// 要る物: claude と codex（ログインは要らない）、VS Code Server（WSLの統合で入る物。SERVER_CLIで場所を変えられる）
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, networkInterfaces, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { env, execPath } from 'node:process';
import { DatabaseSync } from 'node:sqlite';
import { launch } from '../e2e/harness.mjs';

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

const dir = mkdtempSync(join(realpathSync(tmpdir()), 'as-back-'));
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
};

function serverCli() {
  if (env.SERVER_CLI) return env.SERVER_CLI;
  const root = join(homedir(), '.vscode-server/bin');
  const found = readdirSync(root).map((name) => join(root, name, 'bin/code-server'));
  const cli = found.find((path) => existsSync(path));
  if (cli === undefined) throw new Error('VS Code Serverが無い。SERVER_CLIで指定する');
  return cli;
}
/** 利用者のVS Codeへ入れないよう、置き場所とHOMEの両方を専用にする。 */
function install(vsix) {
  const clean = Object.entries(env).filter(([name]) => !/^(ELECTRON_|VSCODE_)/.test(name));
  execFileSync(
    serverCli(),
    [
      ...['--install-extension', vsix, '--force'],
      ...[`--extensions-dir=${at('ext')}`, `--server-data-dir=${at('server')}`],
    ],
    { env: { ...Object.fromEntries(clean), HOME: at('home') }, stdio: 'pipe' },
  );
}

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
function seedOldState() {
  const [whole, ...places] = databases();
  assert.ok(places.length > 0, '作業場所の値の置き場が無い');
  stateIn(whole, { 'codex.pinnedSessions': [`claude:${CLAUDE_ID}`] });
  for (const path of places) stateIn(path, { 'test.kept': 1 });
  const entries = { [CLAUDE_ID]: { v: NAMED, at: Date.now() } };
  const names = { version: 1, migrated: true, entries };
  writeFileSync(join(storage, 'claude-session-names.json'), JSON.stringify(names));
}
function assertOldStateKept() {
  const [whole, ...places] = databases();
  assert.deepEqual(stateIn(whole)['codex.pinnedSessions'], [`claude:${CLAUDE_ID}`]);
  for (const path of places) assert.equal(stateIn(path)['test.kept'], 1);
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

async function visit(label, act) {
  const code = await launch({ dir, installed: true, settings, vars: { PATH: PATHS } });
  const written = readFileSync(at('user/User/settings.json'), 'utf8');
  try {
    code.page.setDefaultTimeout(20_000);
    await act(code);
    console.log(`ok   ${label}`);
  } catch (error) {
    const path = join(import.meta.dirname, '../e2e/out/fail-rollback.png');
    mkdirSync(dirname(path), { recursive: true });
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
    await chat.getByLabel('モデル').and(chat.locator('select')).waitFor();
    assert.equal(await chat.getByLabel('モデル').inputValue(), 'opus');
    assert.equal(await chat.getByLabel('考える深さ').inputValue(), 'high');
    assert.equal(await chat.getByLabel('権限').inputValue(), 'default');
    await chat.locator('.composer textarea').fill(NEW_TEXT);
    await chat.locator('.composer textarea').press('Enter');
    // ログインしていないので、CLIはすぐ断る。頼んだ文と断りが会話に残る
    await chat.getByText(NEW_TEXT).waitFor();
    await chat.getByText('止まった', { exact: true }).waitFor();
  });
  assertOldStateKept();
  assertKept(kept, storage);
  const conversations = readAll(join(storage, 'v2/conversations'));
  assert.match([...conversations.values()].join('\n'), new RegExp(NEW_TEXT));

  install(oldVsix);
  await visit('旧版へ戻す: 名前・後で実施・前の会話が残る', async ({ page }) => {
    await openSide(page, 'Agents');
    await row(page, ASKED).first().waitFor();
    // 履歴と「後で実施」の両方に出る
    await row(page, NAMED).nth(1).waitFor();
  });
  assertOldStateKept();
  assertKept(records, at('home/.claude/projects'));
  assertKept(rollouts, at('home/.codex/sessions'));
  assertKept(conversations, join(storage, 'v2/conversations'));

  install(newVsix);
  await visit('新版へ戻る: 新版で作った会話を開ける', async (code) => {
    await code.command('Agent Sessions: 前の会話を開く');
    await code.page.locator('.quick-input-list .monaco-list-row', { hasText: NEW_TEXT }).waitFor();
  });
  console.log('往復で失った物は無い');
} finally {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
