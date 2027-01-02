// 画面から引き継ぐ途中で、ウィンドウを2回読み込み直す場面（handUiReload）。流すのは handoffUi.mjs。
// 1回目は、元の会話を止めている途中。製品は、移す前なら引き継ぎをやめ、移した後なら、始めの文を止めて渡す。
// 2回目は、引き継ぎ先のCLIが頼みを受け取り、応答を終える前。続きは、どちらも利用者が画面から始める。
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { lifeOf } from './enclosure.mjs';
import { REPO } from './results.mjs';
import { openChat, sleep, turn } from './kit.mjs';

const MOVE_MS = 60_000;
const WORK_MS = 240_000;
/** 読み込み直した後に、前のCLIが消えるのを待つ長さ。 */
const LEAVE_MS = 20_000;
const LOOK_MS = 10;
const GO_ON = '続けて';
/** コマンドの一覧から選ぶと数秒かかり、止めている途中を逃す。同じコマンドをキーに割り当てる。 */
const RELOAD = { key: 'ctrl+alt+f9', command: 'workbench.action.reloadWindow' };
/** 引き継ぎ先の画面にだけあるボタン。 */
const HEIR = 'button:has-text("前の会話を開く")';
const MARK = 'AGENT_EXTENSION_CLI_MARK=';

/** 会話の記録とCLIの側の記録を数える物（ledger.ts）を、動かせる形にする。 */
async function loadLedger(dir) {
  const outfile = join(dir, 'logs/ledger.mjs');
  await build({
    stdin: {
      contents:
        "export { compare, compareCli } from './test/live/ledger'; export { createProviders } from './src/host/providers';",
      resolveDir: REPO,
    },
    ...{ outfile, bundle: true, format: 'esm', platform: 'node', logLevel: 'error' },
    banner: {
      js: "import { createRequire } from 'node:module';const require = createRequire(import.meta.url);",
    },
  });
  return import(pathToFileURL(outfile).href);
}

/** 拡張機能が起動したCLIと、CLIが起動した物。番号は使い回されるので、起動した時刻も添えた文にする。 */
function clisNow() {
  const pids = readdirSync('/proc').filter((name) => /^\d+$/.test(name));
  const mine = pids.filter((pid) => {
    try {
      return readFileSync(`/proc/${pid}/environ`, 'utf8')
        .split('\0')
        .some((each) => each.startsWith(MARK));
    } catch {
      return false; // 読む前に終わった
    }
  });
  return mine.map((pid) => lifeOf(pid)).filter((life) => life !== undefined);
}
const isLeft = (life) => lifeOf(life.split(' ')[0]) === life;

/**
 * 起きてはいけない害。途中で止まった回でも数える。
 * counts: 会話の記録と、CLIの側の記録を数えた物。parentMoved: 移した後に、元の会話で変わった物。
 */
export function harmsOf({ counts, parentMoved = [], clisLeft = [] }) {
  const { moves = 0, lost = 0, doubled = 0, unasked = 0, cliDoubled = 0, cliLost = 0 } = counts;
  return [
    ...(moves > 1 ? [`引き継ぎ先が${moves}つある`] : []),
    ...(lost + cliLost > 0 ? [`発言が消えた: 画面の側${lost}件、CLIの側${cliLost}件`] : []),
    ...(doubled + cliDoubled > 0
      ? [`発言が2回届いた: 画面の側${doubled}件、CLIの側${cliDoubled}件`]
      : []),
    ...(unasked > 0 ? [`送っていない発言が${unasked}件ある`] : []),
    ...(parentMoved.length > 0
      ? [`引き継いだ後に、元の会話が動いた: ${parentMoved.join('、')}`]
      : []),
    ...(clisLeft.length > 0 ? [`読み込み直す前のCLIが${clisLeft.length}つ残っている`] : []),
  ];
}

/** ctx: handoffUi.mjsの、頼みの文と、試験のフォルダーを見る手。 */
export function makeReload({ cli, folders, ask, until, textOf, hasFile, breakWork, Untried }) {
  writeFileSync(join(folders.dir, 'user/User/keybindings.json'), JSON.stringify([RELOAD]));
  /** 利用者が送った文。 */
  const accepted = [];
  /** CLIの側の会話の番号。続けた時に変わることがある。 */
  const refs = new Map();
  /** 移したと決まった時の、元の会話の記録。 */
  let parentAtMove;
  let parentId;
  let clisLeft = [];

  const metaOf = (code, id) => {
    const path = join(code.records, 'conversations', id, 'meta.json');
    return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : undefined;
  };
  const heirOf = (code) => code.conversations().find((id) => id !== parentId);
  const openingOf = (code, id) => code.items(id).find(({ isOpening }) => isOpening === true);
  const fingerprint = (code) => code.items(parentId).map((item) => [item.id, JSON.stringify(item)]);

  /** 今の進み具合。証拠に残す。 */
  function look(code) {
    const parent = metaOf(code, parentId);
    const heirId = heirOf(code);
    const heir = heirId === undefined ? undefined : metaOf(code, heirId);
    for (const meta of [parent, heir]) {
      if (meta?.sessionRef !== undefined) refs.set(meta.sessionRef, meta.cwd);
    }
    return {
      step: parent?.handoff?.step ?? 'なし',
      ...(heir === undefined
        ? {}
        : {
            heir: heir.status,
            opening: openingOf(code, heirId)?.delivery ?? 'なし',
            ended: heir.ended?.how ?? 'なし',
            twoMade: hasFile('two.txt'),
          }),
    };
  }

  /** その時が来たら読み込み直す。拡張機能のプロセスが終わる直前の様子まで見届け、画面が戻るのを待つ。 */
  async function reloadWhen(code, what, isTime, isDue) {
    const host = lifeOf(await code.hostPid('work'));
    const before = new Set(clisNow());
    let pressed;
    for (const end = Date.now() + MOVE_MS; !isTime((pressed = look(code))); await sleep(LOOK_MS)) {
      if (Date.now() > end) throw new Error(`${what}が来ない: ${JSON.stringify(pressed)}`);
      if (isDue(pressed)) throw new Untried(`${what}を捕まえ損ねた: ${JSON.stringify(pressed)}`);
    }
    const at = Date.now();
    const pressing = code.page.keyboard.press('Control+Alt+F9');
    let last = pressed;
    for (const end = at + MOVE_MS; isLeft(host); await sleep(LOOK_MS)) {
      if (Date.now() > end) throw new Untried(`${what}に、読み込み直しが始まらない`);
      last = look(code);
      for (const life of clisNow()) before.add(life);
    }
    await pressing;
    const closedMs = Date.now() - at;
    await code.page
      .locator('.activitybar a.action-label[aria-label^="Agent Sessions"]')
      .waitFor({ timeout: MOVE_MS });
    for (const end = Date.now() + LEAVE_MS; ; await sleep(200)) {
      clisLeft = [...before].filter(isLeft);
      if (clisLeft.length === 0) break;
      if (Date.now() > end) throw new Error('読み込み直す前のCLIが残っている');
    }
    return { pressed, last, closedMs, clis: before.size };
  }

  const press = (frame, name) =>
    frame
      .getByRole('button', { name, exact: true })
      .first()
      .evaluate((each) => each.click());
  const sees = (frame, name) =>
    frame.getByRole('button', { name, exact: true }).first().isVisible();

  /**
   * 製品は、読み込み直した後に、ひとりでに続けない。始めの文がどこまで届いたかで変わる画面の案内のとおりに、
   * 利用者が続ける。返すのは、した操作。
   */
  async function goOn(code, heir) {
    const delivery = () => openingOf(code, heirOf(code))?.delivery;
    await until('届いたかの確かめ', MOVE_MS, () => delivery() !== 'sending');
    await sleep(3_000);
    assert.notEqual(look(code).heir, 'running', '利用者が続ける前に、引き継ぎ先が動き出した');
    for (const name of ['確かめて送り直す', '続けて送る']) {
      if (!(await sees(heir, name))) continue;
      await press(heir, name);
      return name;
    }
    await heir.getByText('続けるときは「続けて」と送る').first().waitFor();
    // 2回目は、1回目と違う文にする。同じ文が2回届いたことと見分ける
    const text = accepted.includes(GO_ON) ? `${GO_ON}。` : GO_ON;
    await heir.locator('.composer textarea').fill(text);
    accepted.push(text);
    await press(heir, '送る');
    return text;
  }

  async function play(code, tried, counts) {
    const parent = await openChat(code, { cli });
    const first = await turn(code, parent, ask);
    parentId = parent.id;
    accepted.push(ask);
    assert.ok(!first.isLate, '1回目の応答が終わらない');
    assert.equal(textOf('one.txt'), '1', '1回目の応答で、1つめを作っていない');
    if (hasFile('two.txt')) throw new Untried('1回目の応答で、1つだけを作る形にならなかった');

    const stopping = reloadWhen(
      code,
      '元の会話を止めている途中',
      ({ step }) => step === 'stopping',
      ({ step }) => step === 'moved',
    );
    await Promise.all([stopping, code.command('Agent Sessions: 新しい会話へ引き継ぐ')]);
    tried.stoppingReload = await stopping;
    // 止めている途中なら、拡張機能は引き継ぎをやめて知らせる。利用者が引き継ぎ直す
    let heir;
    const settled = () => ['なし', 'moved'].includes(look(code).step);
    await until('読み込み直した後の、引き継ぎの結果', MOVE_MS, settled);
    tried.afterStopping = look(code).step;
    if (tried.afterStopping === 'なし') {
      const again = await code.frame('.composer textarea', MOVE_MS);
      await again.getByText('引き継ぎの途中で会話が閉じたので').first().waitFor();
      assert.equal(heirOf(code), undefined, 'やめたのに、引き継ぎ先がある');
      assert.ok(!hasFile('two.txt'), '引き継ぎを始めた後に、元の会話が残りを書いた');
      await code.command('Agent Sessions: 新しい会話へ引き継ぐ');
    } else {
      parentAtMove = new Map(fingerprint(code));
      const moved = await code.frame('button:has-text("続きを開く")', MOVE_MS);
      await press(moved, '続きを開く');
      heir = await code.frame(HEIR, MOVE_MS);
      tried.goOnAfterStopping = await goOn(code, heir);
    }

    tried.heirReload = await reloadWhen(
      code,
      '引き継ぎ先が動いている途中',
      ({ step, heir: status, opening }) =>
        step === 'moved' && status === 'running' && opening === 'sent',
      ({ ended }) => ended === 'done',
    );
    parentAtMove ??= new Map(fingerprint(code));
    if (tried.heirReload.last.ended === 'done') {
      throw new Untried('読み込み直す前に、引き継ぎ先の応答が終わっていた');
    }
    heir = await code.frame(HEIR, MOVE_MS);
    const heirId = heirOf(code);
    counts.twoBeforeGoOn = hasFile('two.txt') ? 1 : 0;
    tried.goOnAfterHeir = await goOn(code, heir);
    const isIdle = async () => (await heir.locator('.composer .status').innerText()).trim() === '';
    const endedAt = metaOf(code, heirId).ended?.at;
    const isDone = async () => {
      const { ended } = metaOf(code, heirId);
      look(code);
      return ended?.how === 'done' && ended.at !== endedAt && (await isIdle());
    };
    await until('残りの作業', WORK_MS, isDone);
    assert.equal(textOf('two.txt'), '2', '応答は終わったが、残りの作業が済んでいない');
    breakWork();
    // 終わった後に、もう1度始めないことも見る
    await sleep(5_000);
    assert.ok(await isIdle(), '終わった後に、また動き出した');
    assert.equal(textOf('one.txt'), '1');
    assert.ok(openingOf(code, heirId).text.includes(ask), '始めの文に、利用者の頼みが無い');
    const said = await heir.locator('.msg.me').count();
    assert.ok(said >= 1, '読み込み直した画面に、利用者の側の文が出ていない');
  }

  /** 途中で止まった回でも、会話の記録と、CLIの側の記録から、害を調べる。 */
  async function harms(code, counts, isSettled) {
    if (parentId === undefined) return [];
    look(code);
    const { compare, compareCli, createProviders } = await loadLedger(folders.dir);
    const logs = join(folders.dir, 'logs');
    const provider = createProviders(() => undefined, {
      folder: logs,
      script: join(logs, 'antigravityHook.js'),
    }).get(cli);
    Object.assign(counts, compare(code.records, accepted));
    Object.assign(
      counts,
      await compareCli(code.records, accepted, (past) => provider.readPast(past), refs),
    );
    const now = new Map(fingerprint(code));
    const parentMoved =
      parentAtMove === undefined
        ? []
        : [...now].filter(([id, text]) => parentAtMove.get(id) !== text).map(([id]) => id);
    const { status, handoff } = metaOf(code, parentId);
    if (handoff?.step === 'moved' && status === 'running') parentMoved.push('状態がrunning');
    const found = harmsOf({ counts, parentMoved, clisLeft });
    if (isSettled) {
      if (counts.conversations !== 2) found.push(`会話が${counts.conversations}つある`);
      if (counts.badOpenings > 0) found.push('引き継ぎ先に、始めの文が1回だけ届いた形でない');
    }
    return found;
  }
  return { play, harms };
}
