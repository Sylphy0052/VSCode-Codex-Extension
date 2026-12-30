import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { Conversation } from '../../src/core/conversation';
import { ConversationStore } from '../../src/core/store';
import { toLabel } from '../../src/core/label';
import { firstTitle, TITLE_LIMIT_MS, titleSource, usableTitle } from '../../src/core/title';
import { FAKE_KEY, FakeProvider, temporaryDir } from './helpers';

let root: string;
let cli: FakeProvider;
let isOn: boolean;
beforeEach(() => {
  root = temporaryDir();
  cli = new FakeProvider();
  cli.title = () => Promise.resolve('索引の作成');
  isOn = true;
});
const options = (owner = 'window-a') => ({
  store: new ConversationStore(root),
  provider: cli,
  owner,
  onChange: () => undefined,
  onPlan: () => undefined,
  canRename: () => isOn,
});
function begin(text = '検索を速くして\n詳しくは後で'): Conversation {
  const chat = Conversation.create({ cli: 'claude', cwd: '/work' }, options());
  chat.send(text, 'default');
  return chat;
}
const settled = () => new Promise((done) => setTimeout(done, 0));
const end = (interrupted = false) => cli.emit({ type: 'end', interrupted });

describe('題の自動命名', () => {
  it('応答が終わるまでは依頼の1行目で、最初の応答の後に1回だけ替わる', async () => {
    const chat = begin();
    await settled();
    expect(chat.info.title).toBe('検索を速くして');
    expect(cli.titled).toEqual([]);
    end();
    await settled();
    expect(chat.info.title).toBe('索引の作成');
    expect(new ConversationStore(root).readMeta(chat.info.id)?.title).toBe('索引の作成');

    cli.title = () => Promise.resolve('別の題');
    chat.send('次', 'default');
    end();
    await settled();
    expect(chat.info.title).toBe('索引の作成');
    expect(cli.titled).toEqual(['検索を速くして 詳しくは後で']);
  });

  it('計画の承認を待つ間に、もう替わっている', async () => {
    const chat = begin();
    cli.emit({ type: 'plan', requestId: 'p', markdown: '# 題\n\n## 結論\n作る。' });
    await settled();
    expect(chat.info.title).toBe('索引の作成');
  });

  it.each([
    ['中断した', () => end(true)],
    ['失敗した', () => cli.emit({ type: 'failure', message: 'x', fatal: false })],
  ])('最初の応答を%sときは、次の応答の後に替える', async (_name, stop) => {
    const chat = begin();
    stop();
    await settled();
    expect(chat.info.title).toBe('検索を速くして');
    chat.send('続けて', 'default');
    end();
    await settled();
    expect(chat.info.title).toBe('索引の作成');
    expect(cli.titled).toEqual(['検索を速くして 詳しくは後で']);
  });

  it('作れなければ1行目のままにし、繰り返さない', async () => {
    cli.title = () => Promise.reject(new Error('上限'));
    const chat = begin();
    end();
    await settled();
    chat.send('次', 'default');
    end();
    await settled();
    expect(chat.info.title).toBe('検索を速くして');
    expect(cli.titled).toHaveLength(1);
  });

  it('いつまでも返らなければ、待つのをやめて1行目のままにする', async () => {
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());
    let give: (title: string) => void = () => undefined;
    cli.title = () => new Promise((resolve) => (give = resolve));
    const chat = begin();
    end();
    await vi.advanceTimersByTimeAsync(TITLE_LIMIT_MS);
    give('遅すぎた題');
    await vi.advanceTimersByTimeAsync(0);
    expect(chat.info.title).toBe('検索を速くして');
  });

  it('記録に書けなければ、理由を画面に出す', async () => {
    const chat = begin();
    vi.spyOn(ConversationStore.prototype, 'writeMeta').mockImplementation(({ title }) => {
      if (title === '索引の作成') throw new Error('空きが無い');
    });
    onTestFinished(() => void vi.restoreAllMocks());
    end();
    await settled();
    expect(chat.allItems.at(-1)).toMatchObject({
      level: 'error',
      text: expect.stringContaining('空きが無い') as string,
    });
  });

  it('設定でオフにすると、頼まない', async () => {
    isOn = false;
    const chat = begin();
    end();
    await settled();
    expect(chat.info.title).toBe('検索を速くして');
    expect(cli.titled).toEqual([]);
  });

  it('前の版で始めた会話の題は変えない', async () => {
    const chat = begin();
    chat.dispose();
    const store = new ConversationStore(root);
    const meta = store.readMeta(chat.info.id);
    if (meta === undefined) throw new Error('会話が無い');
    store.writeMeta({ ...meta, title: '前の題', isFirstTitle: undefined });
    const opened = Conversation.load(chat.info.id, options('window-b'));
    opened?.send('続けて', 'default');
    end();
    await settled();
    expect(opened?.info.title).toBe('前の題');
    expect(cli.titled).toEqual([]);
  });

  it('題を待つ間にほかのウィンドウが引き取ったら、書かない', async () => {
    let give: (title: string) => void = () => undefined;
    cli.title = () => new Promise((resolve) => (give = resolve));
    const chat = begin();
    end();
    const store = new ConversationStore(root);
    store.releaseOwner(chat.info.id, 'window-a');
    store.claimOwner(chat.info.id, 'window-b');
    give('遅れた題');
    await settled();
    expect(store.readMeta(chat.info.id)?.title).toBe('検索を速くして');
  });
});

describe('題に使える文', () => {
  it.each([
    ['依頼にある番号', '#42 索引の作成', 'issue 42を直して', '#42 索引の作成'],
    ['全角で書いた番号', '#42 索引の作成', 'Issue ４２ を直して', '#42 索引の作成'],
    ['依頼に無い番号', '#43 索引の作成', 'issue 42を直して', undefined],
    ['依頼に無いIssueの番号', 'Issue 7の修正', '直して', undefined],
    ['依頼に無いPRの番号', 'PR17の修正', '直して', undefined],
    ['Issueではない数', '3つのファイルの整理', '整理して', '3つのファイルの整理'],
    ['かぎかっこで囲んだ題', '「索引の作成」', '作って', '索引の作成'],
    ['空の題', '  ', '作って', undefined],
    ['返らなかった題', undefined, '作って', undefined],
    ['改行のある題', '索引の\n作成', '作って', '索引の 作成'],
  ])('%s', (_name, raw, request, expected) => {
    expect(usableTitle(raw, request)).toBe(expected);
  });

  it('認証情報は、切る前の文で伏せる', () => {
    const long = `${'あ'.repeat(35)} ${FAKE_KEY}`;
    for (const text of [firstTitle(long), usableTitle(long, long), titleSource(long)]) {
      expect(text).not.toContain('sk-ant');
    }
    // 見えない文字を挟んでも、消した後の形で見つける
    for (const mark of ['\u200B', '\u200D', '\u2063', '\uFE0F', '\u{E0041}']) {
      const split = `${FAKE_KEY.slice(0, 9)}${mark}${FAKE_KEY.slice(9)}`;
      expect(toLabel(split, 80)).not.toContain('sk-ant');
    }
  });

  it('文の向きを変える文字と制御文字を残さない', () => {
    expect(toLabel('a\u202Eb\u0007c\u2028d', 40)).toBe('ab c d');
  });

  it('絵文字の途中で切らない', () => {
    expect(toLabel('😀'.repeat(5), 3)).toBe('😀😀😀…');
  });
});

it('題にも、題を作らせる文にも、画像のファイルの名前を出さない', () => {
  const request = '見て ［画像 0123456789ab.png］\n続き';
  expect(firstTitle(request)).toBe('見て ［画像 1］');
  expect(titleSource(request)).toContain('見て ［画像 1］');
  expect(titleSource(request)).not.toContain('0123456789ab');
});
