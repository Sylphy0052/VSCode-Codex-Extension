// @vitest-environment jsdom
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { ChatMeta, FromChat, Item, ToChat } from '../../src/shared/model';
import { App } from '../../src/webview/chat/App';

const meta: ChatMeta = {
  ...{ title: '会話', cli: 'codex', mode: 'default', choice: {}, status: 'idle' },
  ...{ isRemote: false, folder: 'repo' },
};
const item: Item = { id: 'r:1:i', kind: 'image', path: '/gen/a.png', title: '青い丸' };
const data = new Uint8Array([1, 2, 3]);
let posted: FromChat[];
/** 画面が作った、画像の中身。 */
let blobs: Map<string, Blob>;

beforeEach(async () => {
  [posted, blobs] = [[], new Map()];
  vi.stubGlobal('scrollTo', vi.fn());
  URL.createObjectURL = (blob) => {
    const url = `blob:${blobs.size + 1}`;
    blobs.set(url, blob as Blob);
    return url;
  };
  URL.revokeObjectURL = (url) => void blobs.delete(url);
  onTestFinished(() => void vi.unstubAllGlobals());
  document.body.innerHTML = '';
  const app = <App saved={{}} post={(m) => void posted.push(m)} save={() => undefined} />;
  await act(() => render(app, document.body));
  onTestFinished(() => act(() => render(null, document.body)));
  await receive({ type: 'reset', meta, items: [item], clis: [] });
});
async function receive(message: ToChat): Promise<void> {
  await act(() => void window.dispatchEvent(new MessageEvent('message', { data: message })));
}
const image = () => document.querySelector<HTMLImageElement>('.msg img');
const sent = (type: FromChat['type']) => posted.filter((message) => message.type === type);

describe('AIが作った画像', () => {
  it('中身を1回だけ頼み、届いたら代わりの文を付けて出す', async () => {
    await receive({ type: 'patch', meta, items: [item] });
    expect(sent('picture')).toEqual([{ type: 'picture', itemId: item.id }]);
    expect(document.querySelector('.msg')?.textContent).toBe('画像を読んでいる');
    await receive({ type: 'picture', itemId: item.id, data, mime: 'image/png' });
    expect([image()?.src, image()?.alt]).toEqual(['blob:1', '青い丸']);
    const blob = blobs.get('blob:1');
    expect([blob?.size, blob?.type]).toEqual([3, 'image/png']);
  });

  it('押すと、ファイルを開くよう頼む', async () => {
    await receive({ type: 'picture', itemId: item.id, data, mime: 'image/png' });
    await act(() => image()?.closest('button')?.click());
    expect(sent('openPicture')).toEqual([{ type: 'openPicture', itemId: item.id }]);
  });

  it('読めなければ、場所と理由を文で出す', async () => {
    await receive({ type: 'picture', itemId: item.id, problem: '残っていない' });
    expect(image()).toBeNull();
    expect(document.querySelector('.msg')?.textContent).toBe(
      '画像を出せない: /gen/a.png（残っていない）',
    );
  });

  it('中身が壊れていて描けなければ、場所と理由を文で出す', async () => {
    await receive({ type: 'picture', itemId: item.id, data, mime: 'image/png' });
    await act(() => void image()?.dispatchEvent(new Event('error')));
    expect(document.querySelector('.msg')?.textContent).toBe(
      '画像を出せない: /gen/a.png（画像として読めない）',
    );
  });

  it('下の端を見ているときは、画像で高さが伸びても下の端を見せる', async () => {
    await receive({ type: 'picture', itemId: item.id, data, mime: 'image/png' });
    vi.mocked(window.scrollTo).mockClear();
    image()?.dispatchEvent(new Event('load'));
    expect(window.scrollTo).toHaveBeenCalledTimes(1);
  });
});
