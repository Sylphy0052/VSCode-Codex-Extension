// 見た目の試験で使う、作り話の会話の記録。返事待ちの件数を指定して置く。
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { writeConversation } from './common.mjs';

const ago = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();

const PLAN = `# 在庫の一覧を速く出す

## 結論
並べ替えの結果を1回だけ作り、変わった行だけを直す。画面を開くまでの時間を3秒から1秒へ減らす。

## 前の版から変えた所
初めの版

## 進め方
1. \`src/inventory/list.ts\`に並べ替えの控えを足す
2. 1万行の作り話の表で時間を測り、前後を表にする
3. 画面の読み込み中の表示を足す

| 行数 | 今 | 目標 |
| --- | --- | --- |
| 1万 | 3.1秒 | 1秒 |

## 採らなかった案
毎回すべて並べ直す。作りは簡単だが、行が増えるほど遅くなる。

## リスク
控えが古くなると、直した行が出ない。https://example.com/very/long/path/that/does/not/wrap/easily/inventory-design-notes

## 決めてほしいこと
- 控えの置き場。推奨は作業場の外のキャッシュのフォルダー
`;

const PERMISSION = {
  kind: 'permission',
  title: 'Bash',
  detail:
    'npm run build && node scripts/export-inventory.mjs --input ./data/inventory-2026-very-long-file-name.csv --output ./out/summary.json',
  reason: '作業場所の外に書く',
  reasonType: 'workingDir',
  state: 'waiting',
};
const QUESTION = {
  kind: 'question',
  questions: [
    {
      id: 'q',
      text: '合計の欄は、税を含めた値と含めない値の、どちらで出しますか',
      multiple: false,
      options: [
        { label: '税を含める', description: '請求書の控えと同じ出し方になる' },
        { label: '税を含めない', description: '倉庫の表と同じ出し方になる' },
      ],
    },
  ],
  state: 'waiting',
};
const TITLES = {
  plan: '在庫の一覧を速く出す計画を立てる',
  permission: '集計の書き出しを動かして、月ごとの合計を作り直す（題が長い会話の例）',
  question: '合計の欄の出し方を決める',
};

/** 返事を待つ1件。計画は持ち主が居なくても答えられる。許可と質問は、動かすウィンドウがある。 */
function waiting(dir, at, kind, cwd) {
  const id = `wait-${String(at).padStart(2, '0')}`;
  const minutes = 90 - at;
  const title = `${TITLES[kind]} ${at + 1}`;
  const itemId = `item-${at}`;
  const request = {
    plan: '在庫の一覧を速く出す',
    permission: 'Bash',
    question: '合計の欄',
  }[kind];
  const user = {
    id: 'u',
    kind: 'user',
    text: `${TITLES[kind]}。作り話の依頼です。`,
  };
  const summary = '並べ替えの結果を1回だけ作り、変わった行だけを直す。';
  const planItem = {
    ...{
      id: itemId,
      kind: 'plan',
      version: 1,
      title: '在庫の一覧を速く出す',
      summary,
    },
    ...{ changed: 0, state: 'waiting', delivery: 'none' },
  };
  const item = {
    permission: { id: itemId, ...PERMISSION },
    question: { id: itemId, ...QUESTION },
  };
  const plan = {
    ...{
      version: 1,
      itemId,
      requestId: `request-${at}`,
      createdAt: ago(minutes),
    },
    ...{ title: planItem.title, summary, changed: 0, markdown: PLAN },
  };
  return writeConversation(dir, id, {
    minutes,
    title,
    cwd,
    status: 'waiting',
    mode: kind === 'plan' ? 'plan' : 'default',
    waiting: [{ itemId, kind, title: request, since: ago(minutes) }],
    items: [user, kind === 'plan' ? planItem : item[kind]],
    ...(kind === 'plan' ? { plan } : { owner: true }),
  });
}

/** 終わった会話。0件でも、一覧と会話と計画の画面に出す物があるようにする。 */
function finished(dir) {
  const items = [
    {
      id: 'u',
      kind: 'user',
      text: '棚卸しの表の列を、品名・数・置き場の順に並べ替えて',
    },
    {
      id: 't',
      kind: 'text',
      done: true,
      text: '並べ替えました。\n\n- `src/inventory/list.ts`を直した\n- 試験は**42件**とも合格\n\n```ts\nconst columns = ["name", "count", "place"] as const;\n```',
    },
    {
      id: 'c',
      kind: 'tool',
      title: 'npm test',
      output: '42件合格',
      status: 'done',
    },
    {
      ...{
        id: 'p',
        kind: 'plan',
        version: 1,
        title: '在庫の一覧を速く出す',
        changed: 0,
      },
      ...{
        summary: '承認して作業を終えた計画。',
        state: 'approved',
        delivery: 'sent',
      },
    },
  ];
  const plan = {
    ...{
      version: 1,
      itemId: 'p',
      requestId: 'r',
      createdAt: ago(200),
      changed: 0,
    },
    ...{
      title: '在庫の一覧を速く出す',
      summary: '承認して作業を終えた計画。',
      markdown: PLAN,
    },
  };
  writeConversation(dir, 'done-00', {
    minutes: 20,
    title: '棚卸しの表を並べ替える',
    items,
    plan,
  });
  writeConversation(dir, 'done-01', {
    ...{ minutes: 140, cli: 'codex', title: '倉庫の地図の文字を大きくする' },
    items,
  });
}

/**
 * 返事待ちが `count` 件の記録を置き、生きている印の場所を返す。
 * 30件では、計画・質問・許可を混ぜ、2件はほかのリポジトリの分にする。
 */
export function fill(dir, count) {
  finished(dir);
  const other = join(dir, 'other-repository');
  mkdirSync(other, { recursive: true });
  const kinds = ['plan', 'question', 'permission'];
  const marks = [];
  for (let at = 0; at < count; at += 1) {
    const cwd = count > 2 && at >= count - 2 ? other : join(dir, 'work');
    // ほかのリポジトリの分は、動かすウィンドウがある種類にする
    const kind = kinds[at % 3] === 'plan' && cwd === other ? 'question' : kinds[at % 3];
    marks.push(waiting(dir, at, kind, cwd));
  }
  return marks;
}
