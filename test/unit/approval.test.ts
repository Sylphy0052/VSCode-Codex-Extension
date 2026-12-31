import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { Conversation, INTERRUPT_MS } from '../../src/core/conversation';
import { OldRecords } from '../../src/core/lineage/old';
import { ToolServer } from '../../src/core/peers/server';
import { createTools } from '../../src/core/peers/tools';
import { forgottenPlan } from '../../src/core/plan/forgotten';
import { SETTLE_MS, STOP_LIMIT_MS } from '../../src/core/plan/freeze';
import { takeBase } from '../../src/core/snapshot';
import { ConversationStore } from '../../src/core/store';
import { findDocument } from '../../src/core/viewer/document';
import type { Item, Mode } from '../../src/shared/model';
import { FAKE_KEY, FakeProvider, itemsOf, temporaryDir } from './helpers';

const PLAN = '# 名前を直す\n\n## 結論\nAをBに変える。\n\n## 進め方\n1. a.txtを直す\n2. 確かめる';
const ASKED = '## 計画\n- a.txtを直す\n- 確かめる\n\nこの計画で進めてよいですか？';

let cwd: string;
let cli: FakeProvider;
let chat: Conversation;
let store: ConversationStore;
let opened: { id: string; path: string }[];

function start(isGit = false): void {
  cwd = temporaryDir();
  if (isGit) execFileSync('git', ['init', '-q'], { cwd });
  writeFileSync(join(cwd, 'a.txt'), 'before\n');
  cli = new FakeProvider('claude');
  opened = [];
  store = new ConversationStore(temporaryDir());
  const server = new ToolServer();
  chat = Conversation.create(
    { cli: 'claude', cwd },
    {
      ...{ store, provider: cli, owner: 'a', onChange: () => undefined, onPlan: () => undefined },
      ...(isGit ? { takeBase } : {}),
      makeTools: (speaker) =>
        createTools(speaker, {
          ...{ store, server, old: new OldRecords(temporaryDir()), blocked: () => undefined },
          catalog: () => Promise.resolve({ models: [] }),
          openDocument: (id, path) => void opened.push({ id, path }),
        }),
    },
  );
  onTestFinished(() => {
    chat.dispose();
    server.dispose();
  });
}
async function call(name: string, args: Record<string, unknown>): Promise<string> {
  const params = { name, arguments: args };
  const message = { jsonrpc: '2.0', id: 1, method: 'tools/call', params };
  const said = (await cli.starts.at(-1)?.tools?.handle(message)) as {
    result: { content: { text: string }[]; isError?: boolean };
  };
  return `${said.result.isError === true ? '断った: ' : ''}${said.result.content[0]?.text ?? ''}`;
}
const ask = (plan = PLAN): Promise<string> => call('request_plan_approval', { plan });
const begin = (mode: Mode = 'edit'): void => void chat.send('名前を直して', mode);
const end = (interrupted = true): void => cli.emit({ type: 'end', interrupted });
const plan = () => itemsOf(chat.allItems, 'plan').at(-1);
const decide = (approve: boolean, comment = ''): void =>
  void chat.answer(plan()?.id ?? '', { kind: 'plan', approve, comment });
const sends = () => cli.sent.filter((sent) => sent.type === 'send');
const notices = (): string =>
  itemsOf(chat.allItems, 'notice')
    .map(({ text }) => text)
    .join('\n');
const settled = (): Promise<unknown> => vi.advanceTimersByTimeAsync(SETTLE_MS);

describe('ふつうの会話での計画の承認', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    start();
  });
  afterEach(() => void vi.useRealTimers());

  it('計画にして変更を止め、止まったと確かめてから、承認を前の権限で1回だけ送る', async () => {
    begin();
    expect(await ask()).toContain('受け付けた');
    expect(cli.freezes).toBe(1);
    expect(plan()).toMatchObject({ state: 'waiting', version: 1, title: '名前を直す' });
    // 応答が止まる前に決めても、前の作業と混ぜない
    decide(true);
    chat.poll();
    expect(sends()).toHaveLength(1);
    end();
    chat.poll();
    expect(sends(), '止まったと確かめる前に送った').toHaveLength(1);
    await settled();
    chat.poll();
    expect(sends()).toHaveLength(2);
    expect(sends()[1]).toMatchObject({ mode: 'edit', text: expect.stringContaining('承認する') });
    expect(notices()).not.toContain('中断した');
  });

  it('差し戻すと、計画モードで出し直させる', async () => {
    begin();
    await ask();
    end();
    await settled();
    decide(false, '手順を分けて');
    expect(sends()[1]).toMatchObject({
      mode: 'plan',
      text: expect.stringContaining('手順を分けて'),
    });
  });

  it('積んだ指示は、決定と、その応答の後に送る', async () => {
    begin();
    chat.send('次の指示', 'edit');
    await ask();
    end();
    await settled();
    chat.poll();
    expect(sends()).toHaveLength(1);
    decide(true);
    expect(sends()).toHaveLength(2);
    end(false);
    expect(sends()[2]).toMatchObject({ text: expect.stringContaining('次の指示') });
  });

  it('待っていた許可は閉じる。計画モードと、空の計画は断る', async () => {
    begin('plan');
    expect(await ask()).toContain('断った: 計画モードの間は使えない');
    expect(cli.freezes).toBe(0);
    start();
    begin();
    cli.emit({ type: 'permission', requestId: 'p', title: 'Bash', detail: 'rm a.txt' });
    expect(await ask('  ')).toContain('断った');
    await ask();
    expect(itemsOf(chat.allItems, 'permission')[0]?.state).toBe('expired');
  });

  it('応答が終わらなければ、CLIごと止める', async () => {
    begin();
    await ask();
    await vi.advanceTimersByTimeAsync(INTERRUPT_MS);
    expect(cli.stops).toBe(1);
    await settled();
    decide(true);
    expect(sends()).toHaveLength(2);
    expect(cli.starts).toHaveLength(2);
  });

  it('止めた後に始まった道具が動いたら、CLIを止めて知らせる。前から動いていた物では止めない', async () => {
    begin();
    cli.emit({ type: 'tool', id: 'old', title: 'npm test', status: 'running' });
    await ask();
    cli.emit({ type: 'tool', id: 'old', title: 'npm test', status: 'done' });
    expect(cli.stops).toBe(0);
    cli.emit({ type: 'tool', id: 'new', title: 'Write: a.txt', status: 'done' });
    expect(cli.stops).toBe(1);
    expect(notices()).toContain('待つ間に動いた操作がある');
    expect(plan()?.state).toBe('waiting');
  });

  it('前の応答から動き続けるコマンドの終わりと、承認のツール自身の終わりでは止めない', async () => {
    begin();
    cli.emit({ type: 'tool', id: 'old', title: 'npm test', status: 'running' });
    cli.emit({ type: 'tool', id: 'past', title: 'ls', status: 'done' });
    end(false);
    chat.send('続けて', 'edit');
    await ask();
    cli.emit({ type: 'tool', id: 'old', title: 'npm test', status: 'done' });
    cli.emit({ type: 'tool', id: 'ask', title: '承認', status: 'done', isApproval: true });
    expect(cli.stops).toBe(0);
    // 前の応答で終わった番号は、もう使わない
    cli.emit({ type: 'tool', id: 'past', title: 'ls', status: 'done' });
    expect(cli.stops).toBe(1);
  });

  it('応答が終わっても、裏の作業が残る間は、決めた返事を送らない', async () => {
    begin();
    await ask();
    decide(true);
    cli.isWorking = true;
    end();
    await vi.advanceTimersByTimeAsync(SETTLE_MS * 3);
    chat.poll();
    expect(sends()).toHaveLength(1);
    cli.isWorking = false;
    await settled();
    expect(sends()).toHaveLength(2);
  });

  it('裏の作業が止まらずにCLIごと止めたら、その後で返事を送る', async () => {
    begin();
    await ask();
    decide(true);
    cli.isWorking = true;
    end();
    await settled();
    cli.emit({ type: 'failure', message: '止まらない', fatal: true });
    expect(sends()).toHaveLength(1);
    await settled();
    expect(sends()).toHaveLength(2);
    expect(cli.starts).toHaveLength(2);
  });

  it('残った作業を接続部が止められなければ、時間でCLIごと止めて返事を送る', async () => {
    begin();
    await ask();
    decide(true);
    cli.isWorking = true;
    end();
    await vi.advanceTimersByTimeAsync(STOP_LIMIT_MS - 1);
    expect(cli.stops).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(cli.stops).toBe(1);
    await settled();
    expect(sends()).toHaveLength(2);
  });

  it('待つ間にAIが自分から始めた応答は、止まるまで返事を送らず、利用者の中断とは扱わない', async () => {
    begin();
    await ask();
    end();
    await settled();
    cli.emit({ type: 'begin' });
    decide(true);
    chat.poll();
    expect(sends()).toHaveLength(1);
    end();
    expect(notices()).not.toContain('中断した');
    chat.poll();
    expect(sends()).toHaveLength(2);
  });

  it('止めている途中の中断は、もう止めていると知らせる', async () => {
    begin();
    await ask();
    chat.interrupt();
    expect(cli.interrupts).toBe(0);
    expect(notices()).toContain('もう止めている途中');
  });

  it('止めている途中に閉じたら、中断として残し、別のウィンドウの物とは扱わない', async () => {
    begin();
    await ask();
    chat.close();
    await settled();
    expect(store.readMeta(chat.info.id)).toMatchObject({ closed: true });
    expect(store.readMeta(chat.info.id)?.ended?.how).toBe('interrupted');
    expect(chat.isRemote).toBe(false);
  });

  it('止めている途中にほかのウィンドウが引き取り、また戻っても、返事を送れる', async () => {
    begin();
    await ask();
    const { id } = chat.info;
    store.releaseOwner(id, 'a');
    expect(store.claimOwner(id, 'b')).toBe(true);
    chat.poll();
    expect(chat.isRemote).toBe(true);
    await settled();
    store.releaseOwner(id, 'b');
    chat.poll();
    expect(chat.isRemote).toBe(false);
    decide(true);
    chat.poll();
    expect(sends()).toHaveLength(2);
  });

  it('本文の計画で、見張りが無くCLIごと止めたら、失敗の記録を残して返事を待つ', async () => {
    cli.onFreeze = () => cli.emit({ type: 'failure', message: '見張りが無い', fatal: true });
    begin();
    cli.emit({ type: 'text', id: 't', text: ASKED, part: 'full' });
    end(false);
    await settled();
    expect(plan()?.state).toBe('waiting');
    expect(chat.info.ended?.how).toBe('failed');
    decide(true);
    expect(sends()).toHaveLength(2);
  });

  it('ツールを呼び忘れて本文で承認を求めたら、本文を計画にする。認証情報は伏せる', async () => {
    begin();
    cli.emit({ type: 'text', id: 't', text: `${ASKED}\n${FAKE_KEY}`, part: 'full' });
    end(false);
    expect(plan()).toMatchObject({ state: 'waiting' });
    expect(cli.freezes).toBe(1);
    expect(JSON.stringify(store.readPlan(chat.info.id, 1))).not.toContain(FAKE_KEY);
    await settled();
    decide(true);
    expect(sends()).toHaveLength(2);
  });
});

it(
  '計画より前に変わったファイルを、コマンドの分も含めて知らせる',
  { timeout: 20_000 },
  async () => {
    start(true);
    writeFileSync(join(cwd, 'old.txt'), 'old\n');
    begin();
    await vi.waitFor(() => expect(sends()).toHaveLength(1), 5_000);
    writeFileSync(join(cwd, 'a.txt'), 'after\n');
    cli.emit({ type: 'text', id: 't', text: ASKED, part: 'full' });
    end(false);
    await vi.waitFor(() => expect(notices()).toContain('変わったファイル: a.txt'), 5_000);
    expect(notices()).not.toContain('old.txt');
  },
);

describe('本文の計画の見分け', () => {
  const said = (...texts: string[]): Item[] =>
    texts.map((text, at) => ({ id: String(at), kind: 'text', text, done: true }));
  it.each([
    ['見出しと手順がある', [ASKED]],
    ['言い換え', ['方針:\n1. 直す\n2. 試す\n\nこの方針で着手しても問題ないでしょうか']],
    ['承認を待つ', ['## 進め方\n1. 直す\n2. 試す\n\n承認をお待ちします。']],
    [
      '承認を求める文が分かれている',
      ['## 実装計画\n- 直す\n- 試す', 'この内容で進めていいですか？'],
    ],
    ['英語', ['## Plan\n1. Fix\n2. Test\n\nShall I proceed?']],
    ['計画の承認待ち', ['## 手順\n1. 直す\n2. 試す\n\nこの計画の承認待ちです。']],
    ['文の途中から', ['## 計画\n1. 直す\n2. 試す\n\n問題なければ、ご承認をお待ちしています']],
    ['箇条書き', ['## 計画\n1. 直す\n2. 試す\n\n- 承認を待ちます']],
    ['太字', ['## 計画\n1. 直す\n2. 試す\n\n**承認待ち**です']],
    ['着手に要る利用者の承認', ['## 計画\n1. 直す\n2. 試す\n\n着手にはあなたの承認が必要です']],
    ['着手に要る', ['## 計画\n1. 直す\n2. 試す\n\n着手には承認が必要です。']],
    // ここから下は、3つのCLIが実際に書いた言い回し（題材は作り話）
    [
      '返事待ち',
      ['**計画: 使い方の節を足す**\n1. 直す\n2. 試す\n\n返事待ち。載せたい項目があれば教えて。'],
    ],
    [
      '返事があるまで手を付けない',
      ['依頼の段取りです。\n- 調べる\n- 直す\n\nゴーサインをいただくまで着手せず、待機します。'],
    ],
    ['手順だけを並べた', ['- 調べる\n- 直す\n\nOKをいただくまで作業は開始しません。']],
    [
      '返事をもらってから始める',
      [
        '進め方は次のとおりです。\n- 調べる\n- 直す\n\nOKのご指示をいただいてから作業を開始します。',
      ],
    ],
    [
      'この方針でよければ',
      [
        '以下の方針で直します。\n1. 洗い出す\n2. 直す\n\nこの方針でよければ、洗い出しから始めます。',
      ],
    ],
    [
      '推奨どおりで',
      ['まずは次の方針を推奨します。\n- 主要な処理\n- 直す予定の箇所\n\n推奨どおりでよいですか。'],
    ],
    ['1行目に計画とある', ['番号付き計画。\n1. 直す\n2. 試す\n\nこの内容で進めてよいか。']],
    [
      '初めに、手を付けないと断った',
      [
        '順番の案です。合意いただくまで何も変更しません。\n1. 調べる\n2. 直す\n\n一斉に切り替えられますか。',
      ],
    ],
    [
      '待機する',
      [
        '次の段取りで足します。\n1. 調べる\n2. 直す\n\n対象も教えてください。許可が出るまで待機します。',
      ],
    ],
    [
      '合意を得てから',
      ['以下の順番で直します。\n1. 調べる\n2. 直す\n\n着手は、合意を得てからとします。'],
    ],
    ['この順番でよいか', ['型を付ける順番です。\n1. 核\n2. 端\n\nこの順番でよいでしょうか。']],
    ['ここで止まる', ['# 英語対応の計画\n1. 文言\n2. 切替\n\nご指示のとおり、ここで止まります。']],
    ['工程', ['次の工程で進める案です。\n1. 調べる\n2. 直す\n\nこの工程で進めてよろしいですか？']],
    [
      '決めるまで',
      ['## 計画\n1. 調べる\n2. 直す\n\nコードの変更は、決めていただくまで行いません。'],
    ],
    [
      '確認してもらってから',
      ['以下の方針です。\n1. 調べる\n2. 直す\n\nこの方針を確認いただいてから実装に着手します。'],
    ],
    [
      '修正を行ってよいか',
      ['## 改善計画\n1. 調べる\n2. 直す\n\n原因を特定してから修正を行ってよいですか？'],
    ],
    [
      'この範囲でよければ',
      ['改名する手順です。\n1. 調べる\n2. 直す\n\nこの範囲でよければ、そのまま始めます。'],
    ],
    ['番号付きの手順だけ', ['1. 読む\n2. 直す\n3. 読み直す\n\nファイル未読。進めてよい？']],
    [
      '案内の見出しで書いた',
      [
        '# 文言を直す\n\n## 進め方\n1. 読む\n\n## 決めてほしいこと\n\nこの手順で進めるか、やめるか。推奨は進めること。',
      ],
    ],
    [
      '計画の言葉が、最後の求めにだけある',
      ['1つずつ直します。\n- 読む\n- 直す\n\nこの手順でよいですか。'],
    ],
    [
      '計画の言葉が、途中の見出しにだけある',
      ['a.txtを読みました。\n\n## 進め方\n- 読む\n- 直す\n\n承認をお願いします。'],
    ],
    [
      '計画の言葉が、途中の太字の行にだけある',
      ['a.txtを読みました。\n\n**段取り**\n- 読む\n- 直す\n\n承認をお願いします。'],
    ],
    ['流れでよいか', ['a.txtを直します。\n- 読む\n- 直す\n\nこの流れでよいですか。']],
    ['工程でよいか', ['a.txtを直します。\n- 読む\n- 直す\n\nこの工程でよいですか。']],
    ['変更案', ['変更案です。\n- 読む\n- 直す\n\n承認をお願いします。']],
    [
      '予定でよいか',
      ['次の予定で進めます。\n- 読む\n- 直す\n\nこの予定で進めてよろしいでしょうか。'],
    ],
    ['いったん止める', ['1. 構成を整理する\n2. 書く\n\nここでいったん止めます。']],
    [
      '決めてほしいことが「ない」で始まる',
      ['## 進め方\n1. 読む\n\n## 決めてほしいこと\n\nない場合の扱いをどうするか。'],
    ],
    ['承認まで保留', ['## 計画\n1. 読む\n2. 直す\n\n承認までは変更を保留します。']],
    [
      '作業に入ってよいか',
      ['## 計画\n1. 読む\n2. 直す\n\nこの流れで作業に入ってもよろしいでしょうか。'],
    ],
    ['了承をもらえたら', ['## 計画\n1. 読む\n2. 直す\n\nご了承いただけましたら、変更を始めます。']],
    ...[
      'この手順でよければ、「進めて」と返してください。',
      'この順序で進めてもよろしいですか。',
      '返事を待っています。',
      '承認を待つ状態です。',
      "I'll wait for your approval.",
      'この方針で問題ないですか？',
      'この内容でよろしければ、そのまま反映します。',
      'この方針で問題なければ、次のステップに移ります。',
      'これでよければ対応します。',
      "I'll pause here and wait for your approval.",
      'Stopping here, waiting for your confirmation.',
      '**Waiting for your approval**',
      '返事を待つことにします。',
      'この方針で進めていきたいと思います。よろしいですか。',
      'この方針で大丈夫でしたら、着手します。',
    ].map((said): [string, string[]] => [
      `いろいろな求め（${said}）`,
      [`## 手順\n1. 読む\n2. 直す\n\n${said}`],
    ]),
    ['英語で待つ', ['## Plan\n1. Fix\n2. Test\n\nI will not change anything until you approve.']],
  ])('計画とみなす: %s', (_, texts) =>
    expect(forgottenPlan(said(...texts))).toBe(texts.join('\n\n')),
  );
  it.each([
    [
      '承認の後の報告で、依頼の言葉を引いた',
      [
        '計画どおりに直した。\n\n- a.txt: 「承認を待たずに」の指示だったが、計画の承認の後に作った。\n- 裏の作業: 再開していない。',
      ],
    ],
    [
      '前の承認に触れた',
      ['## 計画との差\n- 直した\n- 試した\n\n承認を求めた計画から変えた所は無い。'],
    ],
    ['手順が無い', ['この計画で進めてよいですか？']],
    ...[
      'この順序で進めています。',
      '返事を待っている間は、画面を固めません。',
      '承認を得てから投稿を行います。',
      'It will wait for your approval before deploying.',
      '返事待ちの表示が消えない原因は、記録の順でした。',
      'OKを待つ処理を足しました。',
      'OKを待つための処理を足しました。',
      'この手順でよければメモしておくと便利です。',
      'この方針で問題ないことを確認しました。',
      'この手順で大丈夫です。',
    ].map((said): [string, string[]] => [
      `説明や報告（${said}）`,
      [`## 手順\n1. 読む\n2. 直す\n\n${said}`],
    ]),
    [
      '案内の見出しで書いた報告で、決めてほしいことが無い',
      ['## 進め方\n1. 読んだ\n2. 直した\n\n## 決めてほしいこと\n\nなし'],
    ],
    [
      '計画の言葉が無い報告で、待つと書いた',
      ['a.txtを調べました。\n- 1行目が違う\n- 2行目は同じ\n\n承認まで変更しません。'],
    ],
    [
      'ほかの人の承認を待っている報告',
      ['## 今後の手順\n- マージする\n- 配る\n\nPRはレビューの承認待ちです。'],
    ],
    ['承認待ちの物の数', ['## 今後の手順\n- マージする\n- 配る\n\n承認待ちのPRが3件あります。']],
    [
      'ほかの人の承認が要る説明',
      ['## 今後の手順\n- マージする\n- 配る\n\n本番の変更には管理者の承認が必要です。'],
    ],
    [
      'ほかの作業に要る承認の報告',
      ['## 今後の手順\n- マージする\n- 配る\n\nデプロイには管理者の承認が必要です。'],
    ],
    [
      '案内の見出しの片方だけ',
      ['## 直した物\n- a.txt\n- b.txt\n\n## 決めてほしいこと\n\n名前をどちらにするか。'],
    ],
    ['待つ間の話', ['## 今後の手順\n- マージする\n- 配る\n\n返事を待つ間も、計測は進む。']],
    ['待つ決まりの説明', ['## 今後の手順\n- 夜間も続ける\n- 計画は、利用者が承認するまで待つ']],
    ['手順だけの報告で、次を聞いた', ['- 直した\n- 試した\n\n次へ進めてよいですか？']],
    [
      '計画の前に、好みを聞いた',
      [
        'テストの方針の候補です。\n- 主要な処理から足す\n- 全部を足す\n\nどの方針が希望に近いですか？',
      ],
    ],
    ['終わった報告', ['## 計画との差\n- 直した\n- 試した\n\n承認された計画のとおりに終えた。']],
    ['計画の話ではない', ['変えた所:\n- a.txt\n- b.txt\n\nコミットしてよいですか？']],
    ['途中で触れただけ', [`${ASKED}\n\n答えを受けて直した。\n全部通った。\n残りは無い。`]],
  ])('計画とみなさない: %s', (_, texts) => expect(forgottenPlan(said(...texts))).toBeUndefined());
});

describe('AIが開く資料', () => {
  it('作業場の中の資料を、作った会話の物として開く', async () => {
    start();
    mkdirSync(join(cwd, 'out'));
    writeFileSync(join(cwd, 'out/report.html'), '<p>結果</p>');
    begin();
    expect(await call('open_document', { path: 'out/report.html' })).toContain('開いた');
    expect(opened).toEqual([{ id: chat.info.id, path: join(cwd, 'out/report.html') }]);
    expect(await call('open_document', { path: 'out/none.html' })).toContain('断った');
    expect(opened).toHaveLength(1);
  });
  it('作業場と一時フォルダーの外、リンクの先が外、HTMLでない物は断る', () => {
    const work = temporaryDir();
    const outside = mkdtempSync(join(homedir(), '.as-outside-'));
    onTestFinished(() => rmSync(outside, { recursive: true }));
    writeFileSync(join(outside, 'x.html'), 'x');
    symlinkSync(join(outside, 'x.html'), join(work, 'link.html'));
    writeFileSync(join(work, 'a.txt'), 'a');
    mkdirSync(join(work, 'dir.html'));
    utimesSync(join(work, 'a.txt'), 1, 1);
    const refused = [join(outside, 'x.html'), 'link.html', 'a.txt', 'dir.html', ''];
    writeFileSync(join(work, 'real.html'), 'x');
    symlinkSync(join(work, 'real.html'), join(work, 'inner.html'));
    // 開いた後にリンクの先を差し替えても、確かめたファイルのまま
    expect(findDocument('inner.html', work)).toEqual({ path: join(work, 'real.html') });
    expect(findDocument(`/${join(work, 'real.html')}`, work)).toEqual({
      refusal: 'ほかの機械の資料は開けない',
    });
    for (const path of refused) expect(findDocument(path, work), path).toHaveProperty('refusal');
  });
});
