// 合格の試験「画面」。返事待ち0件・1件・30件を、3つのテーマ、広い幅と狭い幅で撮り、機械で分かる物を調べる。
// 使い方: VSCODE_BIN=... xvfb-run -a -s '-screen 0 1920x1200x24' node test/live/accept/looks.mjs [名前の一部]
// 狭い幅は、サイドバーを240pxにし、ウィンドウも640pxにして編集の列を狭くする。CLIは代わり（replay）。
/* global innerWidth */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { launch } from '../../e2e/harness.mjs';
import { auditDocument } from './audit.mjs';
import { keepAlive, NO_CLI, OUT, reporter, sidebarIcon, sleep, until } from './common.mjs';
import { fill } from './fiction.mjs';
import { keyboardTest } from './keyboard.mjs';

const THEMES = {
  明るい: { theme: 'Default Light Modern', body: 'vscode-light' },
  暗い: { theme: 'Default Dark Modern', body: 'vscode-dark' },
  高コントラスト: {
    theme: 'Default High Contrast',
    body: 'vscode-high-contrast',
  },
};
const WIDTHS = {
  広い: { window: [1440, 900], sidebar: 300 },
  狭い: { window: [640, 900], sidebar: 240 },
};
const STATE_WORDS = [
  ...['操作の許可', '質問', '計画の承認', '止まった', '応答なし'],
  ...['終わった', '作業中', '長い処理', '返事待ち'],
];
const SHOTS = join(OUT, 'looks');
const FAKE_CLAUDE = `#!/bin/sh
case "$*" in
  --version) echo '7.0.1 (fake)' ;;
  'auth status --json') echo '{"loggedIn":true,"authMethod":"fake.ai","email":"a@example.com"}' ;;
  *) exit 2 ;;
esac
`;

const base = {
  'telemetry.telemetryLevel': 'off',
  'update.mode': 'none',
  'workbench.startupEditor': 'none',
  'security.workspace.trust.enabled': false,
  'window.dialogStyle': 'custom',
  'chat.disableAIFeatures': true,
  'window.autoDetectColorScheme': false,
  'window.autoDetectHighContrast': false,
  // 右の列があると、狭い窓でサイドバーが240pxにならない
  'workbench.secondarySideBar.defaultVisibility': 'hidden',
};

/** selectorが見えている画面の枠。 */
const find = (code, selector) => code.frame(selector, 15_000);

async function command(code, title) {
  await code.command(`Agent Sessions: ${title}`);
}
async function closeEditors(code) {
  await code.command('View: Close All Editors');
  await until(
    '編集の列が空',
    async () => (await code.page.locator('.tabs-container .tab').count()) === 0,
  );
}

/** サイドバーの行を押して開く画面。 */
async function pick(code, section, title) {
  const side = await find(code, 'section[aria-label="要対応"]');
  await side.locator(`section[aria-label="${section}"] .item`, { hasText: title }).first().click();
}

/** 件数ごとに、撮る画面と開き方。サイドバーは開いたまま、編集の列を1枚ずつ替える。 */
function screens(count) {
  const now = (label, title) => [
    label,
    async (code) => {
      await pick(code, '要対応', title);
      return find(code, 'main.now');
    },
  ];
  const chatOf =
    count === 0 ? ['このウィンドウ', '棚卸しの表'] : ['このウィンドウ', '速く出す計画'];
  const chat = async (code) => {
    await pick(code, ...chatOf);
    return find(code, '.composer textarea');
  };
  return [
    ['サイドバー', async (code) => find(code, 'section[aria-label="要対応"]')],
    ...(count === 0
      ? [
          [
            'いま',
            async (code) => {
              await command(code, 'いまを開く');
              return find(code, 'main.empty');
            },
          ],
        ]
      : [now('いま', '速く出す計画')]),
    ...(count < 3 ? [] : [now('いま-質問', '合計の欄'), now('いま-許可', '集計の書き出し')]),
    ['会話', chat],
    [
      '計画',
      async (code) => {
        const frame = await chat(code);
        await frame.getByRole('button', { name: '計画を開く' }).first().click();
        // 会話の隣に開くので、計画の列だけを残して撮る
        await find(code, '.state');
        await code.page.locator('.tabs-container .tab', { hasText: '計画 第' }).click();
        await code.command('View: Close Editors in Other Groups');
        await until(
          '列が1つ',
          async () => (await code.page.locator('.tabs-container').count()) === 1,
        );
        return find(code, '.state');
      },
    ],
    [
      '全体',
      async (code) => {
        await command(code, '全体を開く');
        return find(code, 'main.timeline button.line');
      },
    ],
    [
      'CLIの管理',
      async (code) => {
        await command(code, 'CLIの管理を開く');
        return find(code, 'section.cli');
      },
    ],
  ];
}

/** 枠と、その中の資料の枠（計画の本文）を調べる。 */
async function audit(frame, minContrast) {
  const merged = {};
  for (const each of [frame, ...frame.childFrames()]) {
    const found = await each.evaluate(auditDocument, {
      minContrast,
      stateWords: STATE_WORDS,
    });
    for (const [kind, list] of Object.entries(found)) (merged[kind] ??= []).push(...list);
  }
  return merged;
}

async function resize(code, { window, sidebar }) {
  const handle = await code.app.browserWindow(code.page);
  await handle.evaluate((win, [w, h]) => win.setContentSize(w, h), window);
  await until('窓の幅', async () => (await code.page.evaluate(() => innerWidth)) === window[0]);
  const part = code.page.locator('.part.sidebar');
  // 窓を縮めた直後は境目の位置がまだ動くので、合うまで引き直す
  let got = 0;
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const box = await part.boundingBox();
    got = box.width;
    if (Math.abs(got - sidebar) < 8) return;
    await code.page.mouse.move(box.x + box.width, 400);
    await code.page.mouse.down();
    await code.page.mouse.move(box.x + sidebar, 400, { steps: 5 });
    await code.page.mouse.up();
    await sleep(300);
  }
  throw new Error(`サイドバーの幅が${sidebar}pxにならない: ${got}px`);
}

async function setTheme(code, settingsFile, { theme, body }) {
  writeFileSync(settingsFile, JSON.stringify({ ...base, 'workbench.colorTheme': theme }));
  const side = await find(code, 'section[aria-label="要対応"]');
  await until(`${theme}の色`, () =>
    side.locator('body').evaluate((element, name) => element.classList.contains(name), body),
  );
}

/**
 * ハイコントラストは7が目安。4.5（WCAG AA）を満たす物は、値を残して合格にする
 * （VS Codeの標準の説明文の色が、そのまま6.65と6.93になる）。
 */
function splitContrast(found) {
  const isUnder = (item) => Number(item.split(' ')[0]) < 4.5;
  found['比が7未満4.5以上'] = found.明るさの比.filter((item) => !isUnder(item));
  found.明るさの比 = found.明るさの比.filter(isUnder);
}

/** 画面ごとの結果を集める。同じ物は、出たテーマと幅をまとめる。 */
function collect(results, screen, where, found) {
  const entry = (results[screen] ??= {});
  for (const [kind, list] of Object.entries(found)) {
    for (const item of new Set(list))
      ((entry[kind] ??= new Map()).get(item) ?? entry[kind].set(item, new Set()).get(item)).add(
        where,
      );
  }
}

async function shootAll(code, count, settingsFile, results) {
  for (const [themeName, theme] of Object.entries(THEMES)) {
    await setTheme(code, settingsFile, theme);
    for (const [widthName, width] of Object.entries(WIDTHS)) {
      await resize(code, width);
      for (const [screen, open] of screens(count)) {
        const where = `${themeName}/${widthName}`;
        try {
          await closeEditors(code);
          // 隣の列を開くとサイドバーが縮むので、画面ごとに幅を合わせ直す
          await resize(code, width);
          const frame = await open(code);
          // 開いた直後の動き（色の変化と差し込み）が終わってから撮る
          await sleep(350);
          const { width: shown } = await code.page.locator('.part.sidebar').boundingBox();
          if (Math.abs(shown - width.sidebar) >= 8) await resize(code, width);
          await code.page.screenshot({
            path: join(SHOTS, `${count}件-${screen}-${themeName}-${widthName}.jpg`),
            quality: 60,
          });
          const isContrast = themeName === '高コントラスト';
          const found = await audit(frame, isContrast ? 7 : 4.5);
          if (isContrast) splitContrast(found);
          collect(results, screen, where, found);
        } catch (error) {
          collect(results, screen, where, {
            開けない: [error.message.split('\n')[0]],
          });
        }
      }
      console.log(`  ${count}件 ${themeName} ${widthName} を撮った`);
    }
  }
}

/** 「省略」は全文を別の所で読め、「比が7未満」は目安だけに届かないので、不合格にはしない。 */
function verdict(entry) {
  const allowed = ['省略', '比が7未満4.5以上'];
  const describe = ([kind, list]) => {
    const examples = [...list]
      .slice(0, 3)
      .map(([item, wheres]) => `${item}(${[...wheres].join(',')})`);
    return `${kind}${list.size}種: ${examples.join(' ')}`;
  };
  const shown = Object.entries(entry).filter(([kind, list]) => kind !== '省略' && list.size > 0);
  const isBad = shown.some(([kind]) => !allowed.includes(kind));
  const cut = entry['省略']?.size ?? 0;
  const note = [...shown.map(describe), `省略(全文は別に出る)${cut}種`];
  return [isBad ? 'fail' : 'ok', note.join(' ／ ')];
}

async function looksTest(count, report) {
  const dir = mkdtempSync(join(tmpdir(), 'as-looks-'));
  const clis = mkdtempSync(join(tmpdir(), 'as-looks-clis-'));
  writeFileSync(join(clis, 'claude'), FAKE_CLAUDE, { mode: 0o755 });
  mkdirSync(SHOTS, { recursive: true });
  mkdirSync(join(dir, 'work'), { recursive: true });
  const stop = keepAlive(fill(dir, count));
  let code;
  try {
    code = await launch({
      ...{ replay: true, dir, settings: base },
      vars: { ...NO_CLI, AS_CLIS: clis },
    });
    await sidebarIcon(code.page).click();
    const side = await find(code, 'section[aria-label="要対応"]');
    await until(`要対応${count}件`, async () => {
      const shown = await side.locator('section[aria-label="要対応"] li').count();
      return shown === count;
    });
    const results = {};
    await shootAll(code, count, join(dir, 'user/User/settings.json'), results);
    const details = JSON.stringify(
      results,
      (_, v) => (v instanceof Map || v instanceof Set ? [...v] : v),
      1,
    );
    writeFileSync(join(OUT, `looks-${count}.json`), details);
    for (const [screen, entry] of Object.entries(results)) {
      report.add(`画面-返事待ち${count}件-${screen}`, ...verdict(entry));
    }
  } finally {
    stop();
    await code?.close();
    for (const path of [dir, clis]) rmSync(path, { recursive: true, force: true, maxRetries: 5 });
  }
}

const TESTS = {
  '画面-返事待ち0件': (report) => looksTest(0, report),
  '画面-返事待ち1件': (report) => looksTest(1, report),
  '画面-返事待ち30件': (report) => looksTest(30, report),
  'キーボード-返事待ち1件': (report) => keyboardTest(1, report),
  'キーボード-返事待ち30件': (report) => keyboardTest(30, report),
};

const only = process.argv[2] ?? '';
const report = reporter('replay');
for (const [name, test] of Object.entries(TESTS)) {
  if (!name.includes(only)) continue;
  try {
    await test(report);
  } catch (error) {
    report.add(name, 'fail', `走れない: ${error.message.split('\n')[0]}`);
  }
}
report.end();
