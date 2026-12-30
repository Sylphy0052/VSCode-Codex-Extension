/** 発言に付ける画像と、`/`コマンドの渡し方。 */
import { existsSync, mkdtempSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { toCatalog } from '../../src/core/adapters/claudeCatalog';
import { ImageBox } from '../../src/core/images';
import { rankPaths } from '../../src/core/mentions';
import { isCommand, markerFor, withMarker } from '../../src/core/speech';
import { imageIds, numberImages } from '../../src/shared/images';
import { insertAt, mentionOf, selectionText, triggerAt } from '../../src/shared/typing';

const MB = 1024 * 1024;
const png = (size = 16): Buffer => {
  const data = Buffer.alloc(size);
  Buffer.from('89504e470d0a1a0a', 'hex').copy(data);
  return data;
};

describe('画像', () => {
  let root: string;
  let box: ImageBox;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'agent-sessions-images-'));
    box = new ImageBox(join(root, 'images'), (id) => join(root, id));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('送る時に会話の物になり、CLIには順番の付いた文と場所を渡す', () => {
    const text = `見て ${box.add(png())} と ${box.add(png())}`;
    const [first = '', second = ''] = imageIds(text);
    expect(box.claim('c1', text)).toBeUndefined();
    expect(box.spoken('c1', text)).toEqual({
      text: '見て ［画像 1］ と ［画像 2］',
      images: [
        { path: join(root, 'c1', first), type: 'image/png' },
        { path: join(root, 'c1', second), type: 'image/png' },
      ],
    });
    // ほかの会話からは使えない
    expect(box.claim('c2', text)).toContain('残っていない');
    expect(() => box.spoken('c2', text)).toThrow('残っていない');
  });

  it('5MBちょうどは預かり、1バイトでも超えると断る', () => {
    expect(imageIds(box.add(png(5 * MB)))).toHaveLength(1);
    expect(() => box.add(png(5 * MB + 1))).toThrow('5MBまで');
  });

  it.each([
    ['jpeg', Buffer.from('ffd8ffe0', 'hex'), 'jpg'],
    ['gif', Buffer.from('GIF89a'), 'gif'],
    ['webp', Buffer.from('RIFF\0\0\0\0WEBP'), 'webp'],
  ])('%sを預かる', (_name, data, extension) => {
    expect(box.add(data)).toMatch(new RegExp(`\\.${extension}］$`));
  });
  it('中身が画像でなければ断る', () => {
    expect(() => box.add(Buffer.from('<svg></svg>'))).toThrow('png・jpeg・gif・webp');
  });

  it('5枚までと、合わせて10MBまでを送れる。断るときは、1枚も移さない', () => {
    const marks = (count: number, size: number): string =>
      Array.from({ length: count }, () => box.add(png(size))).join();
    expect(box.claim('c1', marks(5, 2 * MB))).toBeUndefined();
    expect(box.claim('c1', marks(6, 16))).toContain('5枚まで');
    const heavy = marks(3, 4 * MB);
    expect(box.claim('c1', heavy)).toContain('10MBまで');
    for (const id of imageIds(heavy)) expect(existsSync(join(root, 'images', id))).toBe(true);
  });

  it('送らないまま7日たった物だけを消す', () => {
    const [old = '', fresh = ''] = [box.add(png()), box.add(png())].flatMap(imageIds);
    const then = Date.now() / 1000 - 8 * 24 * 60 * 60;
    utimesSync(join(root, 'images', old), then, then);
    box.sweep();
    expect(existsSync(join(root, 'images', old))).toBe(false);
    expect(existsSync(join(root, 'images', fresh))).toBe(true);
  });

  it('場所をたどる名前は、画像の印とみなさない', () => {
    expect(numberImages('［画像 ../../secret.png］')).toBe('［画像 ../../secret.png］');
    expect(box.dataUrl('c1', '../c1/a.png')).toBeUndefined();
  });
});

describe('`/`コマンド', () => {
  it('引数に混ざる印を付けない。ふつうの文とパスには付ける', () => {
    expect(withMarker('/compact 要点だけ', 'n1')).toBe('/compact 要点だけ');
    expect(markerFor('/a:b', 'n1')).toBeUndefined();
    expect(withMarker('/home/me/a.ts を見て', 'n1')).toBe(
      '/home/me/a.ts を見て\n\n［発言の番号 n1］',
    );
    expect(isCommand('直して /compact')).toBe(false);
  });
});

it('Claude Codeのコマンドのうち、画面で選ぶ設定と、裏で使う物は候補に出さない', () => {
  const names = ['review', 'model', 'clear', '__inner', 'review', ''];
  const commands = names.map((name) => ({ name, description: '説明\n続き', argumentHint: '' }));
  expect(toCatalog({ models: [], commands }, '').commands).toEqual([
    { name: 'review', note: '説明' },
  ]);
  // 一覧が届かないのは、0件とは違う
  expect(toCatalog({ models: [] }, '')).not.toHaveProperty('commands');
});

describe('入力欄の候補', () => {
  it.each([
    ['/com', { kind: 'command', from: 0, query: 'com' }],
    ['見て /com', undefined],
    ['/compact 要', undefined],
    ['見て @src/a', { kind: 'file', from: 3, query: 'src/a' }],
    ['これを@a', { kind: 'file', from: 3, query: 'a' }],
    ['me@example', undefined],
    ['@a.ts を', undefined],
  ])('%s', (text, expected) => {
    expect(triggerAt(text, text.length)).toEqual(expected);
  });

  it('選んだ物を、前後とくっつけずに入れる', () => {
    expect(insertAt('これを@a直す', 3, 5, '@src/a.ts')).toEqual({
      text: 'これを @src/a.ts 直す',
      caret: 14,
    });
    expect(mentionOf('a b.txt')).toBe('@"a b.txt"');
  });

  it('名前の近い順に並べ、合わない物は出さない', () => {
    const paths = ['docs/queue.md', 'src/core/queue.ts', 'src/quiet/x.ts', 'README.md'];
    expect(rankPaths(paths, 'queue', 10)).toEqual(['docs/queue.md', 'src/core/queue.ts']);
    expect(rankPaths(paths, 'QT', 10)).toEqual(['src/quiet/x.ts', 'src/core/queue.ts']);
  });

  it('選んだ範囲を、中に囲みがあっても途切れない形にする', () => {
    const place = { path: 'a.md', from: 3, to: 5, language: 'markdown' };
    expect(selectionText({ ...place, text: '```\nx\n```' })).toBe(
      'a.md の3〜5行目:\n````markdown\n```\nx\n```\n````\n',
    );
  });
});
