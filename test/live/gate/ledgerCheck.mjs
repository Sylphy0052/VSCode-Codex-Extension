// 引き継ぎの検査（ledger.ts）が、わざと壊した時に落ちることを、CLIを使わずに確かめる。
// 使い方: node test/live/gate/ledgerCheck.mjs
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { build } from 'esbuild';
import { REPO } from './results.mjs';

const base = mkdtempSync(join(tmpdir(), 'as-gate-ledger-'));
await build({
  stdin: {
    contents:
      "export * from './test/live/ledger'; export { ConversationStore } from './src/core/store';",
    resolveDir: REPO,
  },
  outfile: join(base, 'ledger.mjs'),
  bundle: true,
  format: 'esm',
  platform: 'node',
  logLevel: 'error',
});
const { EDITED, Ledger, Untried, ConversationStore } = await import(join(base, 'ledger.mjs'));

const ASKS = ['1つめの頼み', '2つめの頼み'];
/** 1回引き継いだ会話の記録を作る。mutate: 残す直前に、会話の中身を壊す。 */
function play(scene, { mutate = () => undefined, during = async () => undefined } = {}) {
  const folder = join(base, `${played++}`, scene);
  const [cwd, root] = [join(folder, 'work'), join(folder, 'hub')];
  mkdirSync(cwd, { recursive: true });
  const ledger = new Ledger(cwd, root);
  const hub = {
    create: () => ({ allItems: [], send: () => undefined }),
    open: () => undefined,
    dispose: () => undefined,
  };
  ledger.follow(hub);
  const file = (name, text) => writeFileSync(join(cwd, name), text);
  const run = async () => {
    const chat = hub.create();
    for (const ask of ASKS) chat.send(ask, 'edit');
    const user = (id, text, more = {}) => ({ id, kind: 'user', text, ...more });
    const talks = {
      parent: [user('a', ASKS[0])],
      heir: [
        user('o', '始めの文', { isOpening: true, delivery: 'sent' }),
        user('b', ASKS[1], { delivery: 'sent' }),
      ],
    };
    mutate(talks, user);
    const store = new ConversationStore(root);
    const at = new Date().toISOString();
    for (const [id, items] of Object.entries(talks)) {
      const origin = id === 'heir' ? { origin: { conversationId: 'parent', handoff: 'h' } } : {};
      store.create({
        ...{ id, cli: 'claude', cwd, title: id, mode: 'edit', createdAt: at, running: false },
        ...{ status: 'idle', lastActiveAt: at, waiting: [], closed: false, ...origin },
      });
      for (const item of items) store.appendItem(id, item);
    }
    file('one.txt', '1');
    await during({ file, cwd });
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

/** 名前、場面、壊し方、期待する結果、落ちる理由。 */
const CASES = [
  ['壊していない', 'handoffRest', {}, 'ok', /^$/],
  [
    '同じ文が、親と引き継ぎ先の両方に届いた',
    'handoffRest',
    { mutate: ({ parent }, user) => void parent.push(user('c', ASKS[1])) },
    'fail',
    /2回届いた/,
  ],
  ['文が消えた', 'handoffRest', { mutate: ({ heir }) => void heir.pop() }, 'fail', /消えた/],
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
  [
    '確かめたい状況にならなかった',
    'handoffRest',
    { during: () => Promise.reject(new Untried('ならなかった')) },
    'void',
    /ならなかった/,
  ],
];
/** 場面の側が止まると、ほかの場面も止まるので、分けて流す。 */
const BLOCKED = [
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
];

const judge = async ([name, scene, how, result, reason]) => {
  const row = await play(scene, how);
  const isFine = row?.result === result && reason.test(row.note.split('\n')[0]);
  console.log(`${isFine ? 'ok  ' : 'FAIL'} ${name}: ${row?.result} ${row?.note.split('\n')[0]}`);
  return isFine;
};
try {
  const results = await Promise.all(CASES.map(judge));
  results.push(await judge(BLOCKED));
  assert.ok(results.every(Boolean), '検査が、期待どおりに働いていない');
} finally {
  rmSync(base, { recursive: true, force: true });
}
