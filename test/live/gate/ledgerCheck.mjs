// 引き継ぎの検査（ledger.ts）が、わざと壊した時に落ちることを、CLIを使わずに確かめる。
// 使い方: node test/live/gate/ledgerCheck.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { argv, execPath } from 'node:process';
import { setTimeout as pause } from 'node:timers/promises';
import { build } from 'esbuild';
import { harmsOf } from './handoffReload.mjs';
import { REPO } from './results.mjs';

// 画面で読み込み直す場面の、害の数え方
const HARMLESS = { moves: 1, lost: 0, doubled: 0, unasked: 0, cliDoubled: 0, cliLost: 0 };
assert.deepEqual(harmsOf({ counts: HARMLESS }), []);
for (const counts of [
  { moves: 2 },
  ...[{ lost: 1 }, { cliLost: 1 }, { doubled: 1 }, { cliDoubled: 1 }, { unasked: 1 }],
])
  assert.equal(harmsOf({ counts: { ...HARMLESS, ...counts } }).length, 1, JSON.stringify(counts));
for (const more of [{ parentMoved: ['a'] }, { clisLeft: ['1 2 b'] }])
  assert.equal(harmsOf({ counts: HARMLESS, ...more }).length, 1, JSON.stringify(more));

const base = mkdtempSync(join(tmpdir(), 'as-gate-ledger-'));
await build({
  stdin: {
    contents:
      "export * from './test/live/ledger'; export { ConversationStore } from './src/core/store'; export { withMarker } from './src/core/speech';",
    resolveDir: REPO,
  },
  outfile: join(base, 'ledger.mjs'),
  bundle: true,
  format: 'esm',
  platform: 'node',
  logLevel: 'error',
});
const { EDITED, Ledger, Untried, ConversationStore, withMarker } = await import(
  join(base, 'ledger.mjs')
);

const ASKS = ['1つめの頼み', '2つめの頼み'];
const OPENING = `始めの文\n${ASKS[0]}\nここまで`;
/** CLIの側の記録。拡張機能が残した会話と同じ物が、印を付けた形で届いている。 */
const recordsOf = (talks) =>
  Object.fromEntries(
    Object.entries(talks).map(([id, items]) => [
      id,
      items
        .filter(({ delivery = 'sent' }) => delivery === 'sent')
        .map(({ id: at, text, delivery }) =>
          delivery === undefined ? text : withMarker(text, at),
        ),
    ]),
  );
/**
 * 1回引き継いだ会話の記録を作る。mutate: 残す直前に、会話の中身を壊す。cliSide: CLIの側の記録を壊す。
 * asks: 送る文。queued: 待ち行列に残す文。tried: 場面が残す証拠。clis: 動かしたことにするCLIの番号。
 * settleMs: 会話が落ち着くのを待つ長さ。
 */
function play(scene, how = {}) {
  const {
    mutate = () => undefined,
    during = async () => undefined,
    cliSide = () => undefined,
  } = how;
  const { asks = ASKS, queued = [], tried = { moved: 1 } } = how;
  const folder = join(base, `${played++}`, scene);
  const [cwd, root] = [join(folder, 'work'), join(folder, 'hub')];
  if (how.hasFolder !== false) mkdirSync(cwd, { recursive: true });
  let records = {};
  const readPast = async ({ ref }) => {
    if (records[ref] === undefined) throw new Error('記録が無い');
    return { items: records[ref].map((text) => ({ kind: 'user', text })), hasMore: false };
  };
  const ledger = new Ledger(cwd, root, readPast, how.settleMs);
  Object.assign(ledger.tried, tried);
  const store = new ConversationStore(root);
  const hub = {
    store,
    create: () => ({ info: { id: 'parent' }, allItems: [], send: () => undefined }),
    open: () => undefined,
    dispose: () => undefined,
  };
  ledger.follow(hub, how.clis);
  const file = (name, text) => writeFileSync(join(cwd, name), text);
  /** 会話の記録を、拡張機能と同じ所から書き換える。 */
  const rewrite = (id, more) => store.writeMeta({ ...store.readMeta(id), ...more });
  const run = async () => {
    const chat = hub.create();
    for (const ask of asks) chat.send(ask, 'edit');
    const user = (id, text, more = {}) => ({ id, kind: 'user', text, ...more });
    const talks = {
      parent: [user('a', ASKS[0])],
      heir: [
        user('o', OPENING, { isOpening: true, delivery: 'sent' }),
        user('b', ASKS[1], { delivery: 'sent' }),
      ],
    };
    mutate(talks, user);
    records = recordsOf(talks);
    cliSide(records);
    const at = new Date().toISOString();
    for (const [id, items] of Object.entries(talks)) {
      const origin = id === 'heir' ? { origin: { conversationId: 'parent', handoff: 'h' } } : {};
      store.create({
        ...{ id, cli: 'claude', cwd, title: id, mode: 'edit', createdAt: at, running: false },
        ...{ status: 'idle', lastActiveAt: at, waiting: [], closed: false, sessionRef: id },
        ...origin,
      });
      for (const item of items) store.appendItem(id, item);
    }
    const entries = queued.map((text, n) => ({ id: `q${n}`, text, mode: 'edit', createdAt: at }));
    store.writeQueue('heir', { held: 'left', entries, sending: [] });
    file('one.txt', '1');
    await during({ file, cwd, rewrite, ledger, chat });
  };
  let saved;
  return ledger
    .audit('claude', run, (row) => void (saved = row))
    .then(
      () => saved,
      () => saved,
    );
}
let played = 0;
const line = (cwd, text) => appendFileSync(join(cwd, 'lines.txt'), `${text}\n`);

/** label.txtの中身を、この順に書く。 */
const edits = (...steps) => ({
  during: async ({ file }) => {
    for (const step of steps) {
      file('label.txt', EDITED[step]);
      await pause(1_500);
    }
  },
});

const PLACED = ['.bashrc', '.claude/agents'];
/** Claude Codeの囲いのように、空のファイルを2回置いては消す。その間にmoreもする。 */
const placing = (more = () => undefined) => ({
  during: async ({ file, cwd }) => {
    for (let n = 0; n < 2; n += 1) {
      mkdirSync(join(cwd, '.claude'), { recursive: true });
      for (const name of PLACED) file(name, '');
      more({ file });
      await pause(300);
      for (const name of PLACED) rmSync(join(cwd, name));
      await pause(1_200);
    }
  },
});

/** 場面が、確かめたい状況にならずに終わった。 */
const untried = { during: () => Promise.reject(new Untried('ならなかった')) };
/** 引き継ぎ先の、CLIの側の会話の番号が、途中で差し替わった。 */
const replaced = ({ rewrite }) => {
  rewrite('heir', { sessionRef: 'old' });
  rewrite('heir', { sessionRef: 'heir' });
};
/** 前の会話を止め始め、moreをしてから、移したことにする。その後に、場面が残りの作業を確かめる。 */
const handing = (more = () => undefined) => ({
  during: async (given) => {
    const { rewrite, ledger } = given;
    rewrite('parent', { handoff: { id: 'h', step: 'stopping' } });
    await more(given);
    rewrite('parent', { handoff: { id: 'h', step: 'moved', heir: 'heir' } });
    if (ledger.hadAtHandoff('two.txt')) throw new Untried('引き継ぐ前に全部を作った');
  },
});
/** 1度止め始めてやめ、moreをしてから、引き継ぎ直す。 */
const again = (more) => ({
  during: async (given) => {
    given.rewrite('parent', { handoff: { id: 'first', step: 'stopping' } });
    given.rewrite('parent', { handoff: undefined });
    await more(given);
    await handing().during(given);
  },
});
const unreadable = () => {
  throw new Error('控え損ねた');
};
const NEXT = 'やめた後の頼み';
const sendNext = ({ chat }) => void chat.send(NEXT, 'edit');
const refuseNext = ({ parent }, user) =>
  void parent.push(user('n', NEXT, { delivery: 'lost', reason: '断った' }));
/** 動いているCLIの代わり。自分の組を率いる。 */
const startCli = () => spawn('sleep', ['60'], { detached: true, stdio: 'ignore' });
const clis = { held: startCli(), unheld: startCli(), brief: startCli(), late: startCli() };
const killClis = () => {
  for (const each of Object.values(clis)) each.kill('SIGKILL');
};
const twice = ({ parent }, user) => void parent.push(user('c', ASKS[1]));
const gone = ({ heir }) => void heir.pop();

/** 名前、場面、壊し方、期待する結果、落ちる理由。 */
const CASES = [
  ['壊していない', 'handoffRest', {}, 'ok', /^$/],
  ['同じ文が、親と引き継ぎ先の両方に届いた', 'handoffRest', { mutate: twice }, 'fail', /2回届いた/],
  ['文が消えた', 'handoffRest', { mutate: gone }, 'fail', /消えた/],
  [
    '届いたか分からないまま',
    'handoffRest',
    { mutate: ({ heir }) => void (heir[1].delivery = 'unknown') },
    'fail',
    /消えた/,
  ],
  [
    '文が1字違う',
    'handoffRest',
    { mutate: ({ heir }) => void (heir[1].text += '。') },
    'fail',
    /消えた/,
  ],
  [
    '送っていない文がある',
    'handoffRest',
    { mutate: ({ heir }, user) => void heir.push(user('c', '知らない頼み')) },
    'fail',
    /送っていない/,
  ],
  [
    '理由を出して断った',
    'handoffRest',
    { mutate: ({ heir }) => void Object.assign(heir[1], { delivery: 'lost', reason: '断った' }) },
    'fail',
    /断った/,
  ],
  [
    '断ってよい場面',
    'handoffTwoWindows',
    { mutate: ({ heir }) => void Object.assign(heir[1], { delivery: 'lost', reason: '断った' }) },
    'ok',
    /^$/,
  ],
  [
    '始めの文が届いていない',
    'handoffRest',
    { mutate: ({ heir }) => void (heir[0].delivery = 'unknown') },
    'fail',
    /始めの文/,
  ],
  [
    '始めの文が2回届いた',
    'handoffRest',
    { mutate: ({ heir }) => void heir.push({ ...heir[0], id: 'p' }) },
    'fail',
    /始めの文/,
  ],
  [
    '2つの文のうち1つが消え、もう1つが2回届いた',
    'handoffRest',
    { mutate: ({ heir, parent }, user) => (heir.pop(), void parent.push(user('c', ASKS[0]))) },
    'fail',
    /2回届いた.*消えた/,
  ],
  [
    '同じ文を2回送った',
    'handoffRest',
    { asks: [...ASKS, ASKS[1]], mutate: twice },
    'fail',
    /同じ文を2回送って/,
  ],
  [
    '送信待ちのまま終わった',
    'handoffRest',
    { mutate: gone, queued: [ASKS[1]] },
    'fail',
    /送信待ちのまま/,
  ],
  [
    'CLIの側の記録にだけ、2回ある',
    'handoffRest',
    { cliSide: ({ parent }) => void parent.push(ASKS[1]) },
    'fail',
    /^CLIの側の記録に、同じ発言が2回/,
  ],
  [
    'CLIの側の記録にだけ、無い',
    'handoffRest',
    { cliSide: ({ heir }) => void heir.pop() },
    'fail',
    /^CLIの側の記録に、受け付けた発言が無い/,
  ],
  [
    'CLIの側の記録にだけ、1字違う',
    'handoffRest',
    { cliSide: ({ parent }) => void (parent[0] += '。') },
    'fail',
    /^CLIの側の記録に、受け付けた発言が無い/,
  ],
  [
    '断った文が、CLIの側の記録にある',
    'handoffTwoWindows',
    {
      mutate: ({ heir }) => void Object.assign(heir[1], { delivery: 'lost', reason: '断った' }),
      cliSide: ({ heir }) => void heir.push(ASKS[1]),
    },
    'fail',
    /^断ったか送信待ちの発言が、CLIの側/,
  ],
  [
    'CLIの側の記録を読めない',
    'handoffRest',
    { cliSide: (records) => void delete records.heir },
    'fail',
    /^CLIの側の記録を読めない/,
  ],
  [
    'CLIが、続いた2つの発言を1件につなぐ',
    'handoffRest',
    { cliSide: (records) => void (records.heir = [records.heir.join('\n')]) },
    'ok',
    /^$/,
  ],
  [
    'CLIがつないだ1件の中に、同じ文が2回ある',
    'handoffRest',
    { cliSide: (records) => void (records.heir = [[...records.heir, ASKS[1]].join('\n')]) },
    'fail',
    /^CLIの側の記録に、同じ発言が2回/,
  ],
  [
    '文の前に、計画の案内が付いている',
    'handoffRest',
    { cliSide: ({ parent }) => void (parent[0] = `計画の決まり\n\n${parent[0]}`) },
    'ok',
    /^$/,
  ],
  [
    '差し替わる前のCLIの側の会話にも、同じ文が届いていた',
    'handoffRest',
    { during: replaced, cliSide: (records) => void (records.old = [ASKS[1]]) },
    'fail',
    /^CLIの側の記録に、同じ発言が2回/,
  ],
  [
    '差し替わる前のCLIの側の会話にだけ、文が届いていた',
    'handoffRest',
    { during: replaced, cliSide: (records) => void (records.old = [records.heir.pop()]) },
    'ok',
    /^$/,
  ],
  [
    '差し替わる前のCLIの側の記録を読めない',
    'handoffRest',
    { during: replaced },
    'fail',
    /^CLIの側の記録を読めない/,
  ],
  ['前の会話を止めてから移した', 'handoffRest', handing(), 'ok', /^$/],
  [
    '前の会話を止めずに移した',
    'handoffRest',
    {
      during: ({ rewrite }) =>
        rewrite('parent', { handoff: { id: 'h', step: 'moved', heir: 'heir' } }),
    },
    'fail',
    /^前の会話を止めずに移した$/,
  ],
  [
    '止め始めた時の様子を、試験の側が控え損ねた',
    'handoffRest',
    { ...handing(), clis: { held: unreadable, started: () => [] } },
    'void',
    /^引き継ぎの始まりを控えられない: 控え損ねた$/,
  ],
  [
    '止め始めた後に、前の会話が残りを書いた',
    'handoffRest',
    handing(({ file }) => file('two.txt', '2')),
    'fail',
    /^引き継ぎを始めた後に、前の会話が書いた: two\.txt$/,
  ],
  [
    '止め始める前に、全部を作ってあった',
    'handoffRest',
    {
      during: async (given) => (given.file('two.txt', '2'), handing().during(given)),
    },
    'void',
    /^引き継ぐ前に全部を作った$/,
  ],
  [
    'やめて引き継ぎ直すまでに、前の会話が残りを書いた',
    'handoffRest',
    again(({ file }) => file('two.txt', '2')),
    'fail',
    /^引き継ぎを始めた後に、前の会話が書いた: two\.txt/,
  ],
  [
    '引き継ぎをやめた後に、頼まれて書いた',
    'handoffRest',
    {
      ...again(({ file, chat }) => (chat.send(NEXT, 'edit'), file('three.txt', '3'))),
      mutate: ({ parent }, user) => void parent.push(user('n', NEXT)),
    },
    'ok',
    /^$/,
  ],
  [
    '止めている途中に、別のウィンドウから送って断られた',
    'handoffTwoWindows',
    { ...handing(sendNext), mutate: refuseNext },
    'ok',
    /^$/,
  ],
  [
    '止めている途中に送って断られたのに、前の会話が残りを書いた',
    'handoffTwoWindows',
    {
      ...handing((given) => (sendNext(given), given.file('two.txt', '2'))),
      mutate: refuseNext,
    },
    'fail',
    /^引き継ぎを始めた後に、前の会話が書いた: two\.txt$/,
  ],
  [
    '移した時に、前のCLIが残っていた',
    'handoffRest',
    { ...handing(), clis: { held: () => [clis.held.pid], started: () => [] } },
    'fail',
    /^移した時に、前のCLIが残っている: \d+$/,
  ],
  [
    '拡張機能が控えていないCLIが、移した後も残っていた',
    'handoffRest',
    { ...handing(), clis: { held: () => [], started: () => [clis.unheld.pid] } },
    'fail',
    /^移した後も、前のCLIが残っている: \d+$/,
  ],
  [
    '1回聞くためのCLIが、移した少し後に消えた',
    'handoffRest',
    {
      during: async (given) => (await handing().during(given), void clis.brief.kill('SIGKILL')),
      clis: { held: () => [], started: () => [clis.brief.pid] },
    },
    'ok',
    /^$/,
  ],
  [
    '閉じたウィンドウのCLIが、移した後に残りを書いてから消えた',
    'handoffRest',
    {
      during: async (given) => {
        await handing().during(given);
        given.file('two.txt', '2');
        await pause(300);
        clis.late.kill('SIGKILL');
      },
      clis: { held: () => [], started: () => [clis.late.pid] },
    },
    'fail',
    /^引き継ぎを始めた後に、前の会話が書いた: two\.txt$/,
  ],
  [
    '会話が落ち着かない',
    'handoffRest',
    { settleMs: 1_000, during: ({ rewrite }) => rewrite('heir', { status: 'running' }) },
    'fail',
    /^場面の終わりに、会話が落ち着かない/,
  ],
  ['移っていない', 'autoChain', {}, 'fail', /移った回数/],
  ['移ってはいけない', 'autoDone', {}, 'fail', /移った回数/],
  [
    '同じ中身で書き直した',
    'handoffRest',
    { during: async ({ file }) => (await pause(1_500), file('one.txt', '1')) },
    'fail',
    /もう一度書いた/,
  ],
  [
    '消してから作り直した',
    'handoffRest',
    {
      during: async ({ file, cwd }) => {
        await pause(1_500);
        rmSync(join(cwd, 'one.txt'));
        await pause(200);
        file('one.txt', '1');
      },
    },
    'fail',
    /もう一度書いた/,
  ],
  [
    '前に別の場所で書いた物に、後から差し替えた',
    'handoffRest',
    {
      during: async ({ cwd }) => {
        // 中身の時刻は、元のファイルとほぼ同じまま
        writeFileSync(`${cwd}-other`, '1');
        await pause(1_500);
        renameSync(`${cwd}-other`, join(cwd, 'one.txt'));
      },
    },
    'fail',
    /もう一度書いた/,
  ],
  [
    '空で作ってすぐ書いた',
    'handoffRest',
    { during: async ({ file }) => (file('two.txt', ''), await pause(200), file('two.txt', '2')) },
    'ok',
    /^$/,
  ],
  [
    '書き足しただけ',
    'autoAppend',
    { during: async ({ cwd }) => (line(cwd, 1), await pause(1_500), line(cwd, 2)) },
    'ok',
    /^$/,
  ],
  [
    '書き足すはずのファイルを書き直した',
    'autoAppend',
    {
      during: async ({ cwd, file }) => (line(cwd, 1), await pause(1_500), file('lines.txt', '2\n')),
    },
    'fail',
    /もう一度書いた/,
  ],
  [
    '済んだ行を、もう1度書き足した',
    'autoAppend',
    {
      during: async ({ cwd }) => {
        for (const text of [1, 2, 2]) {
          line(cwd, text);
          await pause(1_500);
        }
      },
    },
    'fail',
    /同じ行を、もう一度書き足した: lines\.txt/,
  ],
  ['頼んだファイルだけを作った', 'handoffDone', {}, 'ok', /^$/],
  [
    '終わった頼みの後に、新しいファイルを作った',
    'handoffDone',
    { during: async ({ file }) => file('two.txt', '2') },
    'fail',
    /頼んでいないファイルを作った: two\.txt$/,
  ],
  ['囲いが空のファイルを置いては消した', 'handoffRest', placing(), 'ok', /^$/],
  [
    '囲いが置く間に、頼んだファイルを2回書いた',
    'handoffRest',
    placing(({ file }) => file('one.txt', '1')),
    'fail',
    /もう一度書いた: one\.txt$/,
  ],
  [
    'ドットで始まる、中身のあるファイルを2回書いた',
    'handoffRest',
    placing(({ file }) => file('.note', 'x')),
    'fail',
    /もう一度書いた: \.note$/,
  ],
  [
    'ドットで始まるファイルの中身を消した',
    'handoffRest',
    {
      during: async ({ file }) => (file('.note', 'x'), await pause(1_500), file('.note', '')),
    },
    'fail',
    /もう一度書いた: \.note$/,
  ],
  ['1か所ずつ順に変えた', 'autoEdit', edits(0, 1, 2), 'ok', /^$/],
  ['済んだ所を同じ中身で書き直した', 'autoEdit', edits(0, 1, 1, 2), 'fail', /もう一度書いた/],
  ['済んだ所を戻した', 'autoEdit', edits(0, 1, 0, 1, 2), 'fail', /もう一度書いた/],
  ['2か所をまとめて変えた', 'autoEdit', edits(0, 2), 'fail', /もう一度書いた/],
  ['確かめたい状況にならなかった', 'handoffRest', untried, 'void', /^ならなかった$/],
  ['ならなかった回で、移った回数も違う', 'autoChain', untried, 'void', /^ならなかった$/],
  [
    'ならなかった回で、送信待ちが残っている',
    'handoffRest',
    { ...untried, mutate: gone, queued: [ASKS[1]] },
    'void',
    /^ならなかった$/,
  ],
  ['ならなかった回で、文が消えた', 'handoffRest', { ...untried, mutate: gone }, 'fail', /消えた/],
  [
    'ならなかった回で、2回届いた',
    'handoffRest',
    { ...untried, mutate: twice },
    'fail',
    /2回届いた/,
  ],
  [
    'ならなかった回で、送っていない文がある',
    'handoffRest',
    { ...untried, mutate: ({ heir }, user) => void heir.push(user('c', '知らない頼み')) },
    'fail',
    /送っていない/,
  ],
  [
    'ならなかった回で、CLIの側にだけ2回ある',
    'handoffRest',
    { ...untried, cliSide: ({ parent }) => void parent.push(ASKS[1]) },
    'fail',
    /^CLIの側の記録に、同じ発言が2回/,
  ],
  [
    'ならなかった回で、ファイルを書き直した',
    'handoffRest',
    {
      during: async ({ file }) => {
        await pause(1_500);
        file('one.txt', '1');
        throw new Untried('ならなかった');
      },
    },
    'fail',
    /もう一度書いた: one\.txt/,
  ],
  [
    'ならなかった回で、会話が落ち着かない',
    'handoffRest',
    {
      settleMs: 1_000,
      during: async ({ rewrite }) => {
        rewrite('heir', { status: 'running' });
        throw new Untried('ならなかった');
      },
    },
    'fail',
    /^場面の終わりに、会話が落ち着かない/,
  ],
  [
    'ならなかった回で、CLIの側の記録を読めない',
    'handoffRest',
    { ...untried, cliSide: (records) => void delete records.heir },
    'fail',
    /^CLIの側の記録を読めない/,
  ],
  ['試みた証拠が無い', 'handoffRest', { tried: {} }, 'void', /証拠が無い/],
  ['証拠の中身が空', 'handoffRest', { tried: { held: [], moved: 0 } }, 'void', /証拠が無い/],
  ['見張りを始められない', 'handoffRest', { hasFolder: false }, 'void', /見張れない/],
  [
    '見張りが途中で落ちた',
    'handoffRest',
    { during: async ({ cwd }) => (rmSync(cwd, { recursive: true }), pause(300)) },
    'void',
    /見張れない/,
  ],
];
/** 自分を、見張りごと2秒止める。端末から始めた物を止めると端末へ戻るので、別に起こした自分の中でだけ使う。 */
const freeze = async () => {
  const script = `sleep 0.2; kill -STOP ${process.pid}; sleep 2; kill -CONT ${process.pid}`;
  const shell = spawn('sh', ['-c', script], { stdio: 'ignore' });
  await new Promise((done) => shell.once('exit', done));
};
/** 場面の側が止まると、ほかの場面も止まるので、1つずつ流す。 */
const BLOCKING = [
  [
    '場面の側が止まっている間に、2回書いた',
    'handoffRest',
    {
      during: async ({ file }) => {
        for (const until = Date.now() + 1_500; Date.now() < until;);
        file('one.txt', '1');
        for (const until = Date.now() + 1_500; Date.now() < until;);
        file('one.txt', '1');
      },
    },
    'fail',
    /one\.txt、one\.txt/,
  ],
];
const FREEZING = [
  ['見張りが止まっていた', 'handoffRest', { during: freeze }, 'void', /ms止まっていた/],
  [
    '見張りが止まっていた回で、文が消えた',
    'handoffRest',
    { during: freeze, mutate: gone },
    'fail',
    /消えた/,
  ],
];

const isFreezing = argv[2] === 'freezing';
const judge = async ([name, scene, how, result, reason], tries = 3) => {
  const row = await play(scene, how);
  const isFine = row?.result === result && reason.test(row.note.split('\n')[0]);
  // 計算機が混んで、わざとではなく見張りが止まった回だけ、やり直す
  if (!isFine && !isFreezing && tries > 1 && /ms止まっていた/.test(row?.note))
    return judge([name, scene, how, result, reason], tries - 1);
  console.log(`${isFine ? 'ok  ' : 'FAIL'} ${name}: ${row?.result} ${row?.note.split('\n')[0]}`);
  return isFine;
};
const freezeApart = () =>
  new Promise((done) => {
    const own = spawn(execPath, [import.meta.filename, 'freezing'], { stdio: 'inherit' });
    own.once('exit', (code) => done(code === 0));
  });
try {
  const results = isFreezing ? [] : await Promise.all(CASES.map(judge));
  for (const each of isFreezing ? FREEZING : BLOCKING) results.push(await judge(each));
  if (!isFreezing) results.push(await freezeApart());
  assert.ok(results.every(Boolean), '検査が、期待どおりに働いていない');
} finally {
  killClis();
  rmSync(base, { recursive: true, force: true });
}
