// 合格の試験（軽さ・見た目）で共通の部品。結果の記録、作り話の会話の記録、製品のビルドの起動。
/* global setInterval, clearInterval */
import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { loadavg, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { launch } from '../../e2e/harness.mjs';

export const ROOT = resolve(import.meta.dirname, '../../..');
export const OUT = join(ROOT, 'test/e2e/out/accept');
export const STORE = 'user/User/globalStorage/sylphy0052.vscode-codex-extension/v2';
export const STATUS_ITEM = '[id="Sylphy0052.vscode-codex-extension.agentSessions.status"]';
export const VERSION = `ext ${JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version}`;
/** 利用者のCLIを探させないPATH。HOMEは試験ごとの空のフォルダー。 */
export const NO_CLI = { PATH: '/usr/bin:/bin' };

export const load = () =>
  loadavg()
    .map((value) => value.toFixed(2))
    .join(' ');
export const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
export const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

export async function until(what, check, limit = 30_000) {
  const end = Date.now() + limit;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`${what}にならない`);
    await sleep(50);
  }
}

/** 1件を1行で残す。同じ試験の前の行は、新しい行に置き換える。 */
export function reporter(cli) {
  mkdirSync(OUT, { recursive: true });
  const file = join(OUT, `perf-${cli}.jsonl`);
  const counts = { ok: 0, fail: 0, none: 0 };
  return {
    add(test, result, note) {
      counts[result] += 1;
      const line = {
        test,
        cli,
        result,
        note,
        version: VERSION,
        at: new Date().toISOString(),
      };
      const kept = existsSync(file)
        ? readFileSync(file, 'utf8')
            .split('\n')
            .filter((text) => text !== '' && JSON.parse(text).test !== test)
        : [];
      writeFileSync(file, `${[...kept, JSON.stringify(line)].join('\n')}\n`);
      console.log(`${result.padEnd(4)} ${test} ${note}`);
    },
    end() {
      console.log(`件数: ok ${counts.ok} / fail ${counts.fail} / none ${counts.none} → ${file}`);
      // 1件も流れなかったときも、合格にしない
      if (counts.fail > 0 || counts.ok === 0) process.exitCode = 1;
    },
  };
}

export const buildProduct = () => execFileSync('npm', ['run', 'build'], { cwd: ROOT });

/**
 * 製品のビルドを入れた（または入れない）専用のプロファイルを作る。
 * 起動の前に記録を置けるように、起動とは分ける。
 */
export function prepare({ installed = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'as-accept-'));
  mkdirSync(join(dir, 'ext'), { recursive: true });
  mkdirSync(join(dir, 'work'), { recursive: true });
  if (installed) {
    for (const name of ['package.json', 'resources', 'dist']) {
      cpSync(join(ROOT, name), join(dir, 'ext/agent-sessions', name), {
        recursive: true,
      });
    }
  }
  return dir;
}

/** prepareしたプロファイルで、製品のビルドのVS Codeを起動する。 */
export const launchProduct = (dir, options = {}) =>
  launch({ installed: true, dir, vars: NO_CLI, ...options });

const ago = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();

/**
 * 作り話の会話を、製品の保存の形（src/core/store.ts）で置く。
 * `owner` を付けると、生きているウィンドウが動かしている印を置く（keepAliveで保つ）。
 */
export function writeConversation(dir, id, { minutes = 5, items = [], plan, owner, ...meta }) {
  const folder = join(dir, STORE, 'conversations', id);
  // 製品が会話を作るときに置くフォルダー（src/core/store.ts の create）
  for (const name of ['plans', 'decisions']) mkdirSync(join(folder, name), { recursive: true });
  const full = {
    id,
    cli: 'claude',
    cwd: join(dir, 'work'),
    mode: 'default',
    createdAt: ago(minutes + 10),
    lastActiveAt: ago(minutes),
    running: false,
    status: 'idle',
    closed: false,
    waiting: [],
    sessionRef: `fiction-${id}`,
    ...meta,
  };
  writeFileSync(join(folder, 'meta.json'), JSON.stringify(full));
  const lines = items.map((item) => `\n${JSON.stringify(item)}`);
  writeFileSync(join(folder, 'items.jsonl'), lines.join(''));
  // 「全体」の時間の線。作業を始めて、返事待ちか終わりになった
  const isWaiting = full.status === 'waiting';
  const turns = [
    { at: full.createdAt, state: 'running' },
    {
      at: full.lastActiveAt,
      ...(isWaiting ? { state: 'waiting' } : { state: 'idle', how: 'done' }),
    },
  ];
  writeFileSync(
    join(folder, 'flow.jsonl'),
    turns.map((turn) => `\n${JSON.stringify(turn)}`).join(''),
  );
  if (plan !== undefined) {
    writeFileSync(join(folder, 'plans/0001.json'), JSON.stringify(plan));
  }
  if (owner === true) {
    const mark = { owner: 'fiction-window', pid: process.pid };
    writeFileSync(join(folder, 'owner.json'), JSON.stringify(mark));
  }
  return join(folder, 'owner.json');
}

/** 持ち主の印が古くならないように、更新し続ける。 */
export function keepAlive(marks) {
  const timer = setInterval(() => {
    const now = new Date();
    for (const mark of marks) if (existsSync(mark)) utimesSync(mark, now, now);
  }, 4_000);
  return () => clearInterval(timer);
}

/** 左端のアイコン。押すとサイドバーが開き、もう一度押すと閉じる。 */
export const sidebarIcon = (page) =>
  page.locator('.activitybar a.action-label[aria-label^="Agent Sessions"]');
