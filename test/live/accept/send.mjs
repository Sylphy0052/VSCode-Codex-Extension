// 会話間の送信50回。3つのウィンドウの3つの会話の間で送り、送った番号と、届いた文・画面の状態を突き合わせる。
// 使い方: npm run build && xvfb-run -a node test/live/accept/send.mjs [<結果の名前の一部>]
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createResults, out, reasonOf, say, until, Windows } from './windows.mjs';

const only = process.argv[2] ?? '';
/** 会話の題と、それを動かすウィンドウの名前。 */
const HOMES = { A: 'work', B: 'second', C: 'third' };
const titleOf = (key) => `会話${key}`;
/** 送り手が、受け付けられない依頼を取り消すまでは30秒。 */
const LOST_MS = 45_000;

/** 場面と、送り手→宛先。同じ行の物は、同時に送る。落とすのは、宛先の会話のウィンドウ。 */
const GROUPS = [
  ...['AB', 'BC', 'CA', 'BA', 'CB', 'AC'].map((pair) => ['idle', pair]),
  ['together', 'AB', 'BC', 'CA'],
  ['busy', 'AB'],
  ['beforeTaken', 'AB'],
  ['together', 'AC', 'CB', 'BA'],
  ['permission', 'BC'],
  ['afterDelivered', 'CB'],
  ['together', 'AC', 'BC'],
  ['question', 'AB'],
  ['beforeLost', 'BC'],
  ['together', 'AB', 'BC', 'CA'],
  ['whileRead', 'CA'],
  ['busy', 'CA'],
  ['idle', 'AC'],
  ['permission', 'CA'],
  ['whileLost', 'AB'],
  ['together', 'BA', 'CA'],
  ['idle', 'BC'],
  ['afterDelivered', 'BA'],
  ['together', 'AC', 'CB', 'BA'],
  ['question', 'CB'],
  ['whileUnsure', 'AC'],
  ['idle', 'CB'],
  ['beforeTaken', 'BA'],
  ['together', 'AB', 'CB'],
  ['busy', 'BC'],
  ['permission', 'AC'],
  ['afterDelivered', 'AC'],
  ['together', 'AB', 'BC', 'CA'],
  ['beforeLost', 'CA'],
  ['busy', 'BA'],
  ['idle', 'AB'],
];
const SCENES = {
  idle: '手の空いた相手',
  together: '同時に送る',
  busy: '作業中の相手',
  permission: '許可の返事待ち',
  question: '質問の返事待ち',
  beforeTaken: '受け付けの前に落とし、30秒以内に引き取る',
  beforeLost: '受け付けの前に落とし、30秒は引き取らない',
  whileRead: '送っている間に落とす（CLIは読んだ）',
  whileLost: '送っている間に落とす（CLIに届いていない）',
  whileUnsure: '送っている間に落とす（CLIの記録で分からない）',
  afterDelivered: '届いた直後に落とす',
};
/** CLIの代わりの動きを変える文。書いていない場面は、読んですぐ答える。 */
const ACTS = { whileRead: '反応の無い伝言', whileUnsure: '反応の無い伝言（記録では分からない）' };
/** 送り手の画面に、最後に出ているべき文。書いていない場面は「届いた」。 */
const LAST = { beforeLost: /^届かなかった: ./, whileUnsure: /^届いたか確かめられない/ };

let count = 0;
const plan = GROUPS.map(([kind, ...pairs]) => ({
  kind,
  letters: pairs.map(([from, to]) => {
    count += 1;
    const id = `send-${String(count).padStart(2, '0')}`;
    const act = ACTS[kind] ?? '伝言';
    const body = `[${id}] ${act}。会話${from}から会話${to}への${count * 7919}番目の話`;
    return { id, from, to, kind, body };
  }),
}));
assert.equal(count, 50);

const results = createResults('send');
const windows = await Windows.open(['second', 'third']);
const { code } = windows;
const chats = {};
/** 「この会話の間は許可する」を選んだ会話。 */
const allowed = new Set();

/** 会話間の送信として、CLIの代わりが受け取った物。 */
const received = (mark) =>
  code.received().filter((r) => r.send?.startsWith('別の会話（') && r.send.includes(mark));
const outgoing = (key, mark) =>
  chats[key].locator('.msg.peer', { hasText: mark }).filter({ hasText: 'へAIが送った文' });
const incoming = (key, mark) =>
  chats[key].locator('.msg.peer', { hasText: mark }).filter({ hasText: 'のAIから届いた文' });
/** 送り手の画面に出ている、届き具合。 */
async function stateOf({ from, id }) {
  const item = outgoing(from, `[${id}]`).locator('.result');
  return (await item.count()) === 0 ? '（無い）' : item.first().innerText();
}
const showing = (letter, what, pattern, limit) =>
  until(
    `${letter.id}の送り手の画面が「${what}」`,
    async () => pattern.test(await stateOf(letter)),
    limit,
  );
const arrived = (letter) => showing(letter, '届いた', /^届いた$/, 30_000);
const asks = (key) => chats[key].locator('.msg.ask', { hasText: '別の会話へ送る' });

/** 送り手のAIに送らせる。会話ごとの初めの1回は、聞かれるのを確かめてから、この会話の間は許可する。 */
async function speak({ from, to, body, id }) {
  await say(chats[from], `宛先「${titleOf(to)}」${body}`);
  if (!allowed.has(from)) {
    await asks(from).getByText(body).waitFor();
    assert.equal(received(`[${id}]`).length, 0, '許可の前に届いた');
    await chats[from].getByRole('button', { name: 'この会話の間は許可する' }).click();
    allowed.add(from);
  }
  await outgoing(from, `[${id}]`).waitFor();
}
const idle = (key) =>
  chats[key].getByRole('button', { name: '中断する' }).waitFor({ state: 'detached' });

/** 落ちたウィンドウを開き直し、会話を引き取る。 */
async function reopen(key) {
  await windows.add(HOMES[key]);
  chats[key] = await windows.openChat(HOMES[key], titleOf(key));
  await chats[key]
    .getByText('別のウィンドウが動かしている')
    .waitFor({ state: 'detached', timeout: 30_000 });
}
/** 利用者が続きを頼む。途中で落ちた会話は、これまでは次の伝言を読ませない。 */
async function goOn(key, id) {
  const text = `復帰 ${id}`;
  await say(chats[key], text);
  await until('続きが届いた状態', () => code.received().some((r) => r.send?.startsWith(text)));
  await idle(key);
}

const wait = {
  busy: {
    ask: '後で終わる作業',
    ready: (chat) => chat.getByText('作業中').first().waitFor(),
    shown: /まだ届いていない: 相手の会話が作業中/,
    release: () => writeFileSync(windows.file('finish'), ''),
  },
  permission: {
    ask: '許可が要る作業',
    ready: (chat) => chat.locator('.msg.ask.waiting').waitFor(),
    shown: /まだ届いていない: 相手の会話が、利用者の返事を待っている/,
    release: (chat) =>
      chat
        .locator('.msg.ask.waiting')
        .getByRole('button', { name: '許可する', exact: true })
        .click(),
  },
  question: {
    ask: '質問が要る作業',
    ready: (chat) => chat.locator('.msg.ask.waiting').waitFor(),
    shown: /まだ届いていない: 相手の会話が、利用者の返事を待っている/,
    release: async (chat) => {
      const ask = chat.locator('.msg.ask.waiting');
      await ask.getByRole('button', { name: 'キャッシュ' }).click();
      await ask.getByRole('button', { name: '答える' }).click();
    },
  },
};
/** 相手がすぐには読めないときに送り、読める状態になるまで届かないのを確かめる。 */
async function sendWaiting(kind, letter) {
  const { ask, ready, shown, release } = wait[kind];
  const chat = chats[letter.to];
  await say(chat, ask);
  await ready(chat);
  await speak(letter);
  await showing(letter, '相手を待っている', shown);
  assert.equal(received(`[${letter.id}]`).length, 0, '相手が答える前に届いた');
  await release(chat);
  await arrived(letter);
  rmSync(windows.file('finish'), { force: true });
}

/** 相手のウィンドウを止めてから送り、受け付けられないまま落とす。 */
async function crashBefore(letter, isTaken) {
  process.kill(await windows.hostPid(HOMES[letter.to]), 'SIGSTOP');
  await speak(letter);
  await showing(letter, '受け付けた', /^受け付けた。まだ届いていない/);
  assert.equal(received(`[${letter.id}]`).length, 0, '止めたウィンドウに届いた');
  await windows.crash(HOMES[letter.to]);
  if (!isTaken) await showing(letter, '届かなかった', LAST.beforeLost, LOST_MS);
  await reopen(letter.to);
  if (isTaken) await arrived(letter);
  await goOn(letter.to, letter.id);
}
/** CLIへ渡した後、反応を見る前に落とす。`flag` は、CLIの代わりの動きを変えるファイル。 */
async function crashWhile(letter, flag) {
  if (flag !== undefined) writeFileSync(windows.file(flag), '');
  await speak(letter);
  await showing(letter, '送っている', /^送っている/);
  assert.equal(received(`[${letter.id}]`).length, flag === 'lose' ? 0 : 1);
  await windows.crash(HOMES[letter.to]);
  if (flag === 'lose') rmSync(windows.file('lose'));
  await reopen(letter.to);
  if (letter.kind === 'whileUnsure') {
    await showing(letter, '届いたか確かめられない', LAST.whileUnsure);
    await incoming(letter.to, `[${letter.id}]`).getByText('届いたか確かめられない').waitFor();
  } else if (flag === 'lose') {
    // 届いていないと分かった物は、続きを頼むまで待ち行列にあり、送り手にも理由が出る
    await showing(letter, '相手が止まっている', /まだ届いていない: 相手の待ち行列が止まっている/);
    await chats[letter.to].locator('.queue').getByText(`[${letter.id}]`).waitFor();
  }
  await goOn(letter.to, letter.id);
  if (letter.kind !== 'whileUnsure') await arrived(letter);
}
/** CLIの代わりが受け取った瞬間に落とす。 */
async function crashAfter(letter) {
  await windows.crash(HOMES[letter.to], async () => {
    await say(chats[letter.from], `宛先「${titleOf(letter.to)}」${letter.body}`);
    await until('届いた状態', () => received(`[${letter.id}]`).length > 0, 20_000, 5);
  });
  await reopen(letter.to);
  await arrived(letter);
  await goOn(letter.to, letter.id);
}

const run = {
  idle: async ([letter]) => {
    await speak(letter);
    await arrived(letter);
  },
  together: async (letters) => {
    await Promise.all(letters.map(speak));
    await Promise.all(letters.map(arrived));
  },
  busy: ([letter]) => sendWaiting('busy', letter),
  permission: ([letter]) => sendWaiting('permission', letter),
  question: ([letter]) => sendWaiting('question', letter),
  beforeTaken: ([letter]) => crashBefore(letter, true),
  beforeLost: ([letter]) => crashBefore(letter, false),
  whileRead: ([letter]) => crashWhile(letter),
  whileLost: ([letter]) => crashWhile(letter, 'lose'),
  whileUnsure: ([letter]) => crashWhile(letter),
  afterDelivered: ([letter]) => crashAfter(letter),
};

/** 途中で失敗した場面の跡を片付け、次の場面を始められるようにする。 */
async function recover(id) {
  for (const name of ['finish', 'lose']) rmSync(windows.file(name), { force: true });
  for (const [key, name] of Object.entries(HOMES)) {
    if (!windows.opened.has(name)) await reopen(key);
    else if (chats[key].isDetached() || chats[key].page().isClosed())
      chats[key] = await windows.openChat(name, titleOf(key));
    const stop = chats[key].getByRole('button', { name: '中断する' });
    if (await stop.isVisible().catch(() => false)) await stop.click();
    await goOn(key, `${id}の後`);
  }
}

/** 最後に、番号ごとに全部の会話の受け取りと画面を突き合わせる。 */
async function check(letter, owners, error) {
  const { id, from, to, kind, body } = letter;
  const mark = `[${id}]`;
  const got = received(mark);
  const places = got.map(({ session }) => owners.get(session) ?? '不明な会話');
  const state = await stateOf(letter);
  const seen = {};
  for (const key of Object.keys(HOMES)) seen[key] = await incoming(key, mark).count();
  const wrongs = [
    ...(error === undefined ? [] : [`場面: ${error}`]),
    ...(places.some((key) => key !== to) ? ['誤送信'] : []),
    ...(got.length > 1 ? ['重複'] : []),
    ...(got.some(({ send }) => !send.includes(body)) ? ['中身が違う'] : []),
    ...(Object.entries(seen).some(([key, n]) => key !== to && n > 0) ? ['別の会話に表示'] : []),
    ...(seen[to] > 1 ? ['相手の画面に重複'] : []),
    ...((LAST[kind] ?? /^届いた$/).test(state) ? [] : ['送り手の表示が期待と違う']),
    // 「届いた」と出した物は1回届き、「届かなかった」と出した物は届いていない
    ...(/^届いた$/.test(state) && (got.length !== 1 || seen[to] !== 1) ? ['黙って消えた'] : []),
    ...(/^届かなかった/.test(state) && got.length > 0 ? ['届いたのに「届かなかった」'] : []),
  ];
  const note = `会話${from}→会話${to}｜${SCENES[kind]}｜送り手: ${state}｜CLIの受け取り: ${got.length}回${places.length > 0 ? `（会話${places.join('・')}）` : ''}`;
  results.add(id, wrongs.length === 0 ? 'ok' : 'fail', [...wrongs, note].join('｜'));
}

/** 初めの送信だけを聞き、その後は、ウィンドウが落ちた後も聞かない。 */
async function checkAsks(sent) {
  const seen = {};
  for (const key of allowed) seen[key] = await asks(key).count();
  const isOk = allowed.size > 0 && Object.values(seen).every((n) => n === 1);
  const note = [...allowed].map(
    (key) =>
      `会話${key}: 送信${sent.filter(({ from }) => from === key).length}回で聞いた数${seen[key]}`,
  );
  results.add('tool-first-send', isOk ? 'ok' : 'fail', `許可の前は届かない｜${note.join('、')}`);
}

/** 一覧は、3つのウィンドウの会話を全部返し、閉じた会話を返さない。 */
async function checkList() {
  const listed = () => code.received().filter((r) => r.listed);
  const ask = async (key, name) => {
    const before = listed().length;
    await say(chats[key], `会話の一覧 ${name}`);
    await until('一覧が返った状態', () => listed().length > before);
    await idle(key);
    return listed().at(-1).listed;
  };
  const names = (list) => list.map(({ title }) => title).sort();
  const three = Object.keys(HOMES).map(titleOf);
  try {
    await windows.startChat('third', '閉じる会話');
    const four = await ask('A', '1');
    assert.deepEqual(names(four), [...three, '閉じる会話'].sort());
    await windows.opened.get('third').command('Agent Sessions: 会話を閉じる');
    chats.C = await windows.openChat('third', titleOf('C'));
    for (const key of Object.keys(HOMES)) {
      const list = await ask(key, `2${key}`);
      assert.deepEqual(names(list), three);
      assert.deepEqual(names(list.filter(({ isYou }) => isYou)), [titleOf(key)]);
      assert.ok(list.every(({ cli, folder }) => cli === 'Claude Code' && folder === code.work));
      assert.equal(new Set(list.map(({ to }) => to)).size, 3);
    }
    results.add(
      'tool-list-sessions',
      'ok',
      `閉じる前: ${names(four).join('、')}｜閉じた後: ${three.join('、')}`,
    );
  } catch (error) {
    results.add('tool-list-sessions', 'fail', reasonOf(error));
  }
}

/** 残っている物が全部さばけたと分かるよう、最後にもう1周送る。 */
async function flush() {
  for (const [from, to] of ['AB', 'BC', 'CA']) {
    const letter = { id: `締め-${from}${to}`, from, to, body: `[締め-${from}${to}] 伝言` };
    await speak(letter);
    await arrived(letter);
  }
}

try {
  for (const [key, name] of Object.entries(HOMES)) {
    chats[key] = await windows.startChat(name, titleOf(key));
  }
  const errors = new Map();
  const sent = [];
  for (const { kind, letters } of plan) {
    if (!letters.some(({ id }) => id.includes(only)) && only !== '') continue;
    const started = Date.now();
    sent.push(...letters);
    try {
      await run[kind](letters);
      console.log(
        `     ${letters.map(({ id }) => id).join('、')} ${SCENES[kind]} ${Date.now() - started}ms`,
      );
    } catch (error) {
      for (const { id } of letters) errors.set(id, reasonOf(error));
      console.log(`     ${letters[0].id} ${SCENES[kind]}: ${error.stack}`);
      for (const [key, name] of Object.entries(HOMES)) {
        const path = join(out, `send-fail-${letters[0].id}-${key}.png`);
        await windows.opened
          .get(name)
          ?.page.screenshot({ path })
          .catch(() => {});
      }
      // 片付かなければ、後の場面は試せない。残りを不合格のまま止める
      const problem = await recover(letters[0].id).then(() => undefined, reasonOf);
      if (problem !== undefined) throw new Error(`${letters[0].id}の後の片付け: ${problem}`);
    }
  }
  if (sent.length > 0) {
    await flush().catch((error) => console.log(`     締め: ${error.stack}`));
    const owners = new Map(
      Object.keys(HOMES).map((key) => [
        code.received().find((r) => r.send?.startsWith(titleOf(key)))?.session,
        key,
      ]),
    );
    for (const letter of sent) await check(letter, owners, errors.get(letter.id));
  }
  if (only === '' || 'tool-first-send'.includes(only)) {
    if (sent.length === 0) await flush();
    await checkAsks(sent);
  }
  if (only === '' || 'tool-list-sessions'.includes(only)) await checkList();
  for (const [key, name] of Object.entries(HOMES)) {
    await windows.opened.get(name).page.screenshot({ path: join(out, `send-last-${key}.png`) });
  }
} catch (error) {
  const targets = plan.flatMap(({ letters }) => letters).filter(({ id }) => id.includes(only));
  for (const { id } of targets) results.add(id, 'fail', `途中で止まった: ${reasonOf(error)}`);
} finally {
  await windows.close();
}
process.exit(results.finish() ? 0 : 1);
