// 合格の試験「軽さ」。製品のビルドを、会話の記録の無い専用のVS Codeで5回ずつ測る。
// 使い方: VSCODE_BIN=... xvfb-run -a node test/live/accept/perf.mjs [名前の一部]
/* global performance */
// 測り方は、旧版の値（docs/decisions/2026-12-29-rewrite-step1-checks.md の「現行版の軽さ」）に合わせる:
// 起動時間はVS Codeの「実行中の拡張機能」に出る値、メモリーは起動から30秒後の拡張機能のプロセスのRSSを
// 拡張あり・なしで比べた差、コードは起動時に読む extension.js の大きさ（圧縮後のそのまま）。
import { readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { loadavg } from 'node:os';
import { join } from 'node:path';
import {
  buildProduct,
  launchProduct,
  load,
  median,
  OUT,
  prepare,
  reporter,
  ROOT,
  sidebarIcon,
  sleep,
  STATUS_ITEM,
  until,
  writeConversation,
} from './common.mjs';

const RUNS = 5;
const SETTLE_MS = 30_000;
const CONVERSATIONS = 500;
const LIMITS = { activationMs: 251, memoryMB: 23, codeMB: 2, sidebarMs: 1_000 };

/** ほかの重い処理の影響を避けるため、load averageが8以下に落ち着いてから測る。 */
const quiet = () => until('load average 8以下', () => loadavg()[0] <= 8, 300_000);

const remove = (dir) => rmSync(dir, { recursive: true, force: true, maxRetries: 5 });

async function session(dir, use) {
  const code = await launchProduct(dir);
  try {
    return await use(code);
  } finally {
    await code.close();
  }
}

/** 「実行中の拡張機能」に出る、有効化にかかった時間。 */
async function activationMs(code) {
  await code.page.locator(STATUS_ITEM).waitFor({ timeout: 60_000 });
  await code.command('Developer: Show Running Extensions');
  const row = code.page.locator('.runtime-extensions-editor .monaco-list-row', {
    hasText: 'Agent Sessions',
  });
  const text = await row.first().innerText();
  const found = /Activation: (\d+)ms/.exec(text);
  if (found === null) throw new Error(`有効化の時間が読めない: ${text}`);
  return Number(found[1]);
}

/** 拡張機能のプロセス。VS Codeが自分のログに番号を書く。 */
function hostPid(dir) {
  const logs = join(dir, 'user/logs');
  for (const name of readdirSync(logs, { recursive: true })) {
    if (!String(name).endsWith('exthost.log')) continue;
    const text = readFileSync(join(logs, String(name)), 'utf8');
    const found = /Extension host with pid (\d+) started/.exec(text);
    if (found !== null) return Number(found[1]);
  }
  throw new Error('拡張機能のプロセスの番号がログに無い');
}

function rssKB(pid) {
  return Number(/VmRSS:\s+(\d+) kB/.exec(readFileSync(`/proc/${pid}/status`, 'utf8'))[1]);
}

/** 起動から30秒後の、拡張機能のプロセスのメモリー。 */
async function memoryKB(installed) {
  const dir = prepare({ installed });
  try {
    const started = Date.now();
    return await session(dir, async (code) => {
      await sleep(SETTLE_MS - (Date.now() - started));
      const isActive = (await code.page.locator(STATUS_ITEM).count()) > 0;
      if (isActive !== installed) throw new Error(`拡張の有無が違う: ${isActive}`);
      return rssKB(hostPid(dir));
    });
  } finally {
    remove(dir);
  }
}

/** サイドバーの「このウィンドウ」に並んだ行の数。 */
async function rows(page) {
  for (const frame of page.frames()) {
    const list = frame.locator('section[aria-label="このウィンドウ"] li');
    const count = await list.count().catch(() => 0);
    if (count > 0) return count;
  }
  return 0;
}

/** アイコンを押してから、500件の行が並ぶまで。 */
async function showSidebar(page) {
  let seen = 0;
  const started = performance.now();
  await sidebarIcon(page).click();
  const isAll = async () => (seen = await rows(page)) === CONVERSATIONS;
  await until(`${CONVERSATIONS}行`, isAll).catch(async (error) => {
    await page.screenshot({ path: join(OUT, 'fail-500.jpg'), quality: 60 });
    throw new Error(`${error.message}（見えた行: ${seen}）`);
  });
  return Math.round(performance.now() - started);
}

function fill(dir) {
  for (let at = 0; at < CONVERSATIONS; at += 1) {
    const id = `fiction-${String(at).padStart(3, '0')}`;
    writeConversation(dir, id, {
      // 全部が一覧に並ぶように、24時間以内に動いたことにする
      minutes: 1 + at * 2,
      title: `作り話の作業${at}: 棚卸し表の列を並べ替えて、合計の欄を直す`,
      items: [
        { id: 'u', kind: 'user', text: `棚卸し表の${at}行目を直して` },
        {
          id: 't',
          kind: 'text',
          text: '直しました。合計の欄も確かめました。',
          done: true,
        },
      ],
    });
  }
}

/** 起動の直後（拡張の有効化を待たない）と、読み込んだ後に開き直したときを測る。 */
async function sidebarMs() {
  const dir = prepare();
  try {
    fill(dir);
    return await session(dir, async (code) => {
      const { page } = code;
      await sidebarIcon(page).waitFor({ timeout: 60_000 });
      const wasActive = (await page.locator(STATUS_ITEM).count()) > 0;
      const cold = await showSidebar(page);
      // いったんエクスプローラーへ移ってから戻る。同じアイコンを続けて押すと、開かないことがあった
      await page.locator('.activitybar a.action-label[aria-label^="Explorer"]').click();
      await until(
        '一覧が隠れる',
        async () => (await page.locator('.explorer-folders-view').count()) > 0,
      );
      const warm = await showSidebar(page);
      return { cold, warm, wasActive };
    });
  } finally {
    remove(dir);
  }
}

const list = (values, unit) => `中央値${median(values)}${unit} [${values.join(', ')}]`;

const TESTS = {
  起動時間: async (report) => {
    const values = [];
    const loads = [];
    for (let run = 0; run < RUNS; run += 1) {
      await quiet();
      loads.push(load());
      const dir = prepare();
      try {
        values.push(await session(dir, activationMs));
      } finally {
        remove(dir);
      }
    }
    report.add(
      '軽さ-起動時間',
      median(values) <= LIMITS.activationMs ? 'ok' : 'fail',
      `${list(values, 'ms')} 条件${LIMITS.activationMs}ms以下 (load ${loads.join(' / ')})`,
    );
  },
  メモリー: async (report) => {
    const runs = [];
    for (let run = 0; run < RUNS; run += 1) {
      await quiet();
      const before = load();
      const without = await memoryKB(false);
      const withIt = await memoryKB(true);
      runs.push({ without, withIt, load: before });
      console.log(`  ${run + 1}回目 なし${without}KB あり${withIt}KB load ${before}`);
    }
    const diff = median(runs.map((r) => r.withIt)) - median(runs.map((r) => r.without));
    const mb = diff / 1_000;
    const each = runs.map((r) => ((r.withIt - r.without) / 1_000).toFixed(1));
    report.add(
      '軽さ-メモリー',
      mb <= LIMITS.memoryMB ? 'ok' : 'fail',
      `中央値の差${mb.toFixed(1)}MB (条件${LIMITS.memoryMB}MB以下)。回ごとの差[${each.join(', ')}]MB。` +
        `あり[${runs.map((r) => r.withIt).join(', ')}]KB なし[${runs.map((r) => r.without).join(', ')}]KB ` +
        `(load ${runs.map((r) => r.load).join(' / ')})`,
    );
  },
  起動時に読むコード: async (report) => {
    const main = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).main;
    const path = join(ROOT, main);
    // 1本にまとめた物だけを読むことを、本体からの相対パスの読み込みが無いことで確かめる
    const local = readFileSync(path, 'utf8').match(/require\(["']\.[^"']*["']\)/g) ?? [];
    const sizes = Array.from({ length: RUNS }, () => statSync(path).size);
    const sidebar = statSync(join(ROOT, 'dist/webview/sidebar.js')).size;
    const mb = median(sizes) / 1_000_000;
    report.add(
      '軽さ-起動時に読むコード',
      mb <= LIMITS.codeMB && local.length === 0 ? 'ok' : 'fail',
      `${main} ${list(sizes, 'バイト')} = ${mb.toFixed(2)}MB (条件${LIMITS.codeMB}MB以下)。` +
        `ほかのJSの読み込み${local.length}件。参考: サイドバーを開くと読むsidebar.js ${sidebar}バイト`,
    );
  },
  '500件のサイドバー': async (report) => {
    const runs = [];
    const loads = [];
    for (let run = 0; run < RUNS; run += 1) {
      await quiet();
      loads.push(load());
      runs.push(await sidebarMs());
      console.log(`  ${run + 1}回目 ${JSON.stringify(runs.at(-1))} load ${loads.at(-1)}`);
    }
    const cold = runs.map((r) => r.cold);
    const warm = runs.map((r) => r.warm);
    report.add(
      '軽さ-500件のサイドバー',
      median(cold) <= LIMITS.sidebarMs ? 'ok' : 'fail',
      `起動直後に押す ${list(cold, 'ms')}、開き直し ${list(warm, 'ms')} (条件${LIMITS.sidebarMs}ms以下、` +
        `500行を確認。押した時に有効化済み${runs.filter((r) => r.wasActive).length}/${RUNS}回) (load ${loads.join(' / ')})`,
    );
  },
};

const only = process.argv[2] ?? '';
const report = reporter('nocli');
buildProduct();
for (const [name, test] of Object.entries(TESTS)) {
  if (!name.includes(only)) continue;
  try {
    await test(report);
  } catch (error) {
    report.add(`軽さ-${name}`, 'fail', `測れない: ${error.message.split('\n')[0]}`);
  }
}
report.end();
