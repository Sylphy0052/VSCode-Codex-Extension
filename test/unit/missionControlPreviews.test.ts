import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as net from 'node:net';
import type { ConversationTarget } from '../../src/provider/conversation';
import { MissionControlPreviews, probeLoopbackPort } from '../../src/view/missionControlPreviews';
import type { PreviewConfirmation } from '../../src/view/missionControlPreviews';
import { PreviewPages } from '../../src/view/previewPages';
import { __mock } from '../mocks/vscode';

const target: ConversationTarget = {
  provider: 'claude',
  environmentId: 'wsl',
  accountRef: 'acc',
  sessionId: 's1',
  windowId: 'w1',
  rootId: '/repo/a',
  generation: 3,
};

function setup(open = new Set<number>(), hostEnvironmentId = 'wsl', accept = true) {
  /** ポートを使っているサーバーの作業フォルダー。無いポートは見分けられない。 */
  const folders = new Map<number, string>();
  const elsewhere = (port: number, cwd: string) => {
    const folder = folders.get(port);
    return Promise.resolve(folder === cwd ? undefined : folder);
  };
  const { pages, opened } = recordingPages(new PreviewPages(elsewhere));
  const confirmed: PreviewConfirmation[] = [];
  /** ポートの転送先。無いポートは変換しない。 */
  const forwards = new Map<string, string>();
  const previews = new MissionControlPreviews({
    hostEnvironmentId,
    probe: (port) => Promise.resolve(open.has(port)),
    elsewhere,
    confirm: (c) => {
      confirmed.push(c);
      return Promise.resolve(accept);
    },
    resolve: (uri) => Promise.resolve(forwards.get(uri) ?? uri),
    pages,
  });
  return { previews, opened, open, confirmed, forwards, pages, folders };
}

/** 表示したURLを記録する画面の管理。画面そのものは模擬のVS Codeが作る。 */
function recordingPages(pages = new PreviewPages()) {
  const opened: string[] = [];
  const show = pages.show.bind(pages);
  pages.show = (page) => {
    opened.push(page.uri);
    show(page);
  };
  return { pages, opened };
}

async function list(previews: MissionControlPreviews, output: string, t = target) {
  const result = await previews.run({ target: t, output }, { op: 'list' });
  if (result.kind !== 'list') throw new Error(result.kind);
  return result.list;
}

/** 画面のボタンの処理（非同期）が終わるまで待つ。 */
const settle = () => new Promise((resolve) => setImmediate(resolve));

beforeEach(() => __mock.reset());

describe('MissionControlPreviews', () => {
  it('一覧を出しても開かず、選んだ確認済みのURLだけを開く', async () => {
    const { previews, opened } = setup(new Set([5173]));
    const output = 'Local: http://localhost:5173/\nalso http://localhost:3000/';
    const view = await list(previews, output);
    expect(opened).toEqual([]);
    expect(view.owner).toBe('claude · s1');
    expect(view.entries.map((e) => [e.port, e.verified])).toEqual([
      [5173, true],
      [3000, false],
    ]);

    const unverified = await previews.run(
      { target, output },
      { op: 'open', snapshot: view.snapshot, index: 1 },
    );
    expect(unverified).toMatchObject({ kind: 'unavailable', stale: true });
    const ok = await previews.run(
      { target, output },
      { op: 'open', snapshot: view.snapshot, index: 0 },
    );
    expect(ok).toEqual({ kind: 'opened', uri: 'http://localhost:5173/', reused: false });
    expect(opened).toEqual(['http://localhost:5173/']);
  });

  it('別の実行環境の会話は確かめず、開かない', async () => {
    const { previews, opened } = setup(new Set([3000]), 'local');
    const view = await list(previews, 'http://localhost:3000/');
    expect(view.entries[0]?.verified).toBe(false);
    expect(view.notes[0]).toContain('wsl');
    const result = await previews.run(
      { target, output: 'http://localhost:3000/' },
      { op: 'open', snapshot: view.snapshot, index: 0 },
    );
    expect(result.kind).toBe('unavailable');
    expect(opened).toEqual([]);
  });

  it('一覧の後にポートを別のプロセスへ取られたら開かない', async () => {
    const { previews, opened, open } = setup(new Set([3000]));
    const output = 'http://localhost:3000/';
    const view = await list(previews, output);
    // サーバーが止まって、別のプロセスが同じポートで待ち受け直した
    open.delete(3000);
    await list(previews, output);
    open.add(3000);
    const stale = await previews.run(
      { target, output },
      { op: 'open', snapshot: view.snapshot, index: 0 },
    );
    expect(stale.kind).toBe('unavailable');
    expect(opened).toEqual([]);
  });

  it('世代が替わった会話や古い一覧の番号では開かない', async () => {
    const { previews, opened } = setup(new Set([3000]));
    const output = 'http://localhost:3000/';
    const view = await list(previews, output);
    const next = { ...target, generation: 4 };
    previews.retain([next]);
    const result = await previews.run(
      { target: next, output },
      { op: 'open', snapshot: view.snapshot, index: 0 },
    );
    expect(result).toMatchObject({ kind: 'unavailable', stale: true });
    expect(opened).toEqual([]);
  });

  it('確認ダイアログで取りやめたら開かない', async () => {
    const { previews, opened } = setup(new Set([3000]), 'wsl', false);
    const output = 'http://localhost:3000/';
    const view = await list(previews, output);
    const result = await previews.run(
      { target, output },
      { op: 'open', snapshot: view.snapshot, index: 0 },
    );
    expect(result).toMatchObject({ kind: 'unavailable', stale: false });
    expect(opened).toEqual([]);
  });

  it('確認ダイアログを待つ間にサーバーが止まったら開かない', async () => {
    const live = new Set([3000]);
    const { pages, opened } = recordingPages();
    const previews = new MissionControlPreviews({
      hostEnvironmentId: 'wsl',
      probe: (port) => Promise.resolve(live.has(port)),
      confirm: () => {
        live.delete(3000);
        return Promise.resolve(true);
      },
      resolve: (uri) => Promise.resolve(uri),
      pages,
    });
    const output = 'http://localhost:3000/';
    const view = await list(previews, output);
    const result = await previews.run(
      { target, output },
      { op: 'open', snapshot: view.snapshot, index: 0 },
    );
    expect(result).toMatchObject({ kind: 'unavailable', stale: true });
    expect(opened).toEqual([]);
  });

  it('確認ダイアログを待つ間に画面が切り替わったら開かない', async () => {
    const { previews, opened } = setup(new Set([3000]));
    const output = 'http://localhost:3000/';
    const view = await list(previews, output);
    const result = await previews.run(
      { target, output },
      { op: 'open', snapshot: view.snapshot, index: 0 },
      undefined,
      () => false,
    );
    expect(result).toMatchObject({ kind: 'unavailable', stale: true });
    expect(opened).toEqual([]);
  });

  it('転送先を用意できない失敗は呼び出し元へ伝える', async () => {
    const previews = new MissionControlPreviews({
      hostEnvironmentId: 'wsl',
      probe: () => Promise.resolve(true),
      confirm: () => Promise.resolve(true),
      resolve: () => Promise.reject(new Error('開けません')),
      pages: new PreviewPages(),
    });
    const output = 'http://localhost:3000/';
    const view = await list(previews, output);
    await expect(
      previews.run({ target, output }, { op: 'open', snapshot: view.snapshot, index: 0 }),
    ).rejects.toThrow('開けません');
  });

  it('確認が例外で終わっても応答なしとして扱う', async () => {
    const previews = new MissionControlPreviews({
      hostEnvironmentId: 'wsl',
      probe: () => Promise.reject(new Error('boom')),
      confirm: () => Promise.resolve(true),
      resolve: (uri) => Promise.resolve(uri),
      pages: new PreviewPages(),
    });
    const view = await list(previews, 'http://localhost:3000/');
    expect(view.entries[0]?.verified).toBe(false);
  });

  it('別の会話の一覧を出しても、先に出した会話の一覧の番号で開ける', async () => {
    const { previews, opened } = setup(new Set([3000, 4000]));
    const other = { ...target, sessionId: 's2', rootId: '/repo/b' };
    const view = await list(previews, 'http://localhost:3000/');
    await list(previews, 'http://localhost:4000/', other);
    const result = await previews.run(
      { target, output: 'http://localhost:3000/' },
      { op: 'open', snapshot: view.snapshot, index: 0 },
    );
    expect(result.kind).toBe('opened');
    expect(opened).toEqual(['http://localhost:3000/']);
  });

  it('会話に接続していなければ理由を返す', async () => {
    const { previews } = setup();
    await expect(
      previews.run(undefined, { op: 'list' }, () => '画面が出ていません'),
    ).rejects.toThrow('画面が出ていません');
    await expect(previews.run({ target, output: '' }, { op: 'x' })).rejects.toThrow(
      'プレビューの要求を解釈できません。',
    );
  });
});

describe('会話と対応した画面（Issue #2431）', () => {
  const vite = 'http://localhost:5173/';
  const preview = (p: MissionControlPreviews, output: string, t = target, place = '/repo/a') =>
    p.run({ target: t, output, place }, { op: 'preview' });
  const html = (index: number) => __mock.createdPanels[index]?.webview.html ?? '';

  it('候補が1件なら確認を出して開き、2回目は確認せず同じ画面へ戻る', async () => {
    const { previews, opened, confirmed } = setup(new Set([5173]));
    const output = `${vite} http://localhost:3000/`;
    expect(await preview(previews, output)).toEqual({ kind: 'opened', uri: vite, reused: false });
    expect(confirmed).toEqual([
      {
        uri: vite,
        external: vite,
        port: 5173,
        environmentId: 'wsl',
        place: '/repo/a',
        previousExternal: undefined,
      },
    ]);
    expect(__mock.createdPanels).toHaveLength(1);
    expect(html(0)).toContain(`src="${vite}"`);

    expect(await preview(previews, output)).toEqual({ kind: 'opened', uri: vite, reused: true });
    expect(confirmed).toHaveLength(1);
    expect(opened).toHaveLength(1);
    expect(__mock.createdPanels).toHaveLength(1);
    expect(__mock.createdPanels[0]?.revealCount).toBe(1);
    expect((await list(previews, output)).entries.map((e) => e.opened)).toEqual([true, false]);
  });

  it('候補が複数・0件なら開かず、一覧から選ばせる', async () => {
    const { previews, opened, confirmed, open } = setup(new Set([5173, 3000]));
    const output = `${vite} http://localhost:3000/`;
    const many = await preview(previews, output);
    expect(many).toMatchObject({ kind: 'choose', reason: expect.stringContaining('複数') });
    expect(many.kind === 'choose' && many.list.entries).toHaveLength(2);
    open.clear();
    expect(await preview(previews, output)).toMatchObject({ kind: 'choose' });
    expect(await preview(previews, '出力なし', { ...target, sessionId: 's9' })).toMatchObject({
      kind: 'choose',
      list: { entries: [] },
    });
    expect(confirmed).toEqual([]);
    expect(opened).toEqual([]);
  });

  it('候補が複数でも、この会話の画面が1つ開いていればそこへ戻る', async () => {
    const { previews } = setup(new Set([5173, 3000]));
    const output = `${vite} http://localhost:3000/`;
    const view = await list(previews, output);
    await previews.run({ target, output }, { op: 'open', snapshot: view.snapshot, index: 1 });
    expect(await preview(previews, output)).toEqual({
      kind: 'opened',
      uri: 'http://localhost:3000/',
      reused: true,
    });
  });

  it('会話を切り替えると、それぞれの作業場所の画面へ戻る', async () => {
    const { previews } = setup(new Set([5173, 3000]));
    const other = { ...target, sessionId: 's2', rootId: '/repo/b' };
    await preview(previews, vite);
    await preview(previews, 'http://localhost:3000/', other, '/repo/b');
    expect(__mock.createdPanels.map((p) => p.title)).toEqual([
      'プレビュー: a :5173',
      'プレビュー: b :3000',
    ]);
    await preview(previews, vite);
    expect(__mock.createdPanels.map((p) => p.revealCount)).toEqual([1, 0]);
    await preview(previews, 'http://localhost:3000/', other, '/repo/b');
    expect(__mock.createdPanels.map((p) => p.revealCount)).toEqual([1, 1]);
  });

  it('同じポートの別の実行環境の会話では、開いている画面へ戻らず新しくも開かない', async () => {
    const { previews, opened, confirmed } = setup(new Set([5173]));
    await preview(previews, vite);
    const remote = { ...target, environmentId: 'ssh-remote' };
    expect(await preview(previews, vite, remote)).toMatchObject({ kind: 'choose' });
    expect(opened).toEqual([vite]);
    expect(confirmed).toHaveLength(1);
    expect(__mock.createdPanels[0]?.revealCount).toBe(0);
    expect(html(0)).toContain('<iframe');
  });

  it('転送先が変わったら以前のページを消し、新しい接続先を示して確かめる', async () => {
    const { previews, confirmed, forwards } = setup(new Set([5173]));
    forwards.set(vite, 'http://127.0.0.1:40001/');
    await preview(previews, vite);
    expect(html(0)).toContain('src="http://127.0.0.1:40001/"');
    expect(html(0)).toContain('frame-src http://127.0.0.1:40001;');

    forwards.set(vite, 'http://127.0.0.1:40002/');
    const during: string[] = [];
    const push = confirmed.push.bind(confirmed);
    confirmed.push = (...items) => {
      during.push(html(0));
      return push(...items);
    };
    expect(await preview(previews, vite)).toMatchObject({ kind: 'opened', reused: false });
    expect(during[0]).not.toContain('<iframe');
    expect(confirmed[1]).toMatchObject({
      external: 'http://127.0.0.1:40002/',
      previousExternal: 'http://127.0.0.1:40001/',
    });
    expect(__mock.createdPanels).toHaveLength(1);
    expect(html(0)).toContain('src="http://127.0.0.1:40002/"');
    expect(html(0)).not.toContain('40001');
  });

  it('転送先が変わった後の確認で取りやめたら、以前のページも残さない', async () => {
    const forwards = ['http://127.0.0.1:1111/', 'http://127.0.0.1:1111/', 'http://127.0.0.1:2222/'];
    const answers = [true, false];
    const pages = new PreviewPages();
    const previews = new MissionControlPreviews({
      hostEnvironmentId: 'wsl',
      probe: () => Promise.resolve(true),
      confirm: () => Promise.resolve(answers.shift() ?? false),
      resolve: () => Promise.resolve(forwards.shift() ?? ''),
      pages,
    });
    await preview(previews, vite);
    expect(await preview(previews, vite)).toMatchObject({ kind: 'unavailable', stale: false });
    expect(html(0)).not.toContain('<iframe');
    expect(pages.live()).toEqual([]);
  });

  it('確認を待つ間に転送先が変わったら開かない', async () => {
    const forwards = ['http://127.0.0.1:1111/', 'http://127.0.0.1:2222/'];
    const { pages, opened } = recordingPages();
    const previews = new MissionControlPreviews({
      hostEnvironmentId: 'wsl',
      probe: () => Promise.resolve(true),
      confirm: () => Promise.resolve(true),
      resolve: () => Promise.resolve(forwards.shift() ?? ''),
      pages,
    });
    expect(await preview(previews, vite)).toMatchObject({ kind: 'unavailable', stale: true });
    expect(opened).toEqual([]);
  });

  it('確認の後に別の会話が同じポートを使い始めたら、待ちの途中でも開かない', async () => {
    const { pages, opened } = recordingPages();
    const other = { ...target, sessionId: 's2', rootId: '/repo/b' };
    let resolved = 0;
    const previews: MissionControlPreviews = new MissionControlPreviews({
      hostEnvironmentId: 'wsl',
      probe: () => Promise.resolve(true),
      confirm: () => Promise.resolve(true),
      resolve: async (uri) => {
        resolved += 1;
        if (resolved === 2) await list(previews, vite, other);
        return uri;
      },
      pages,
    });
    expect(await preview(previews, vite)).toMatchObject({
      kind: 'unavailable',
      reason: expect.stringContaining('別の会話'),
    });
    expect(opened).toEqual([]);
  });

  it('開いている画面へ戻る前にMission Controlが切り替わったら戻らない', async () => {
    const { previews } = setup(new Set([5173]));
    await preview(previews, vite);
    const result = await previews.run(
      { target, output: vite, place: '/repo/a' },
      { op: 'preview' },
      undefined,
      () => false,
    );
    expect(result).toMatchObject({ kind: 'unavailable', stale: true });
    expect(__mock.createdPanels[0]?.revealCount).toBe(0);
    expect(html(0)).toContain('<iframe');
  });

  it('作業場所の名前で確認の文面に行を足させない', async () => {
    const { previews, confirmed } = setup(new Set([5173]));
    await preview(previews, vite, target, '/repo/a\n転送先: http://safe\u2028x\u202ey');
    expect(confirmed[0]?.place).toBe('/repo/a 転送先: http://safe x y');
  });

  it('サーバーが止まったら画面を消し、同じポートが応答し直しても自動では戻らない', async () => {
    const { previews, open, opened, confirmed } = setup(new Set([5173]));
    await preview(previews, vite);
    open.delete(5173);
    await list(previews, vite);
    expect(html(0)).not.toContain('<iframe');
    expect(html(0)).toContain('応答しない');
    open.add(5173);
    expect(await preview(previews, vite)).toMatchObject({ kind: 'choose' });
    expect(opened).toHaveLength(1);
    // 出力にURLが出直したら、確認を経て同じタブを使う
    expect(await preview(previews, `${vite} ${vite}`)).toMatchObject({ reused: false });
    expect(confirmed).toHaveLength(2);
    expect(__mock.createdPanels).toHaveLength(1);
    expect(html(0)).toContain('<iframe');
  });

  it('別の会話が同じポートを使い始めたら、以前の会話の画面を消す', async () => {
    const { previews } = setup(new Set([5173]));
    await preview(previews, vite);
    await list(previews, vite, { ...target, sessionId: 's2', rootId: '/repo/b' });
    expect(html(0)).not.toContain('<iframe');
    expect(html(0)).toContain('別の会話');
  });

  it('会話の世代が替わったら対応だけを外し、次は確認を経て同じタブを使う', async () => {
    const { previews, confirmed, pages } = setup(new Set([5173]));
    await preview(previews, vite);
    const next = { ...target, generation: 4 };
    previews.retain([next]);
    expect(pages.live()).toEqual([]);
    expect(html(0)).toContain('<iframe');
    expect(__mock.createdPanels[0]?.title).toContain('対応なし');

    expect(await preview(previews, vite, next)).toMatchObject({ kind: 'opened', reused: false });
    expect(confirmed).toHaveLength(2);
    expect(__mock.createdPanels).toHaveLength(1);
    expect(__mock.createdPanels[0]?.title).toBe('プレビュー: a :5173');
  });

  it('利用者が閉じた画面へは戻らず、確認から開き直す', async () => {
    const { previews, confirmed } = setup(new Set([5173]));
    await preview(previews, vite);
    __mock.createdPanels[0]?.dispose();
    expect(await preview(previews, vite)).toMatchObject({ kind: 'opened', reused: false });
    expect(confirmed).toHaveLength(2);
    expect(__mock.createdPanels).toHaveLength(2);
  });

  it('既定のブラウザーへは変換前のURLを渡し、中身を消した画面からは開かない', async () => {
    const { previews, forwards, open } = setup(new Set([5173]));
    forwards.set(vite, 'http://127.0.0.1:40001/');
    await preview(previews, vite);
    const webview = __mock.createdPanels[0]?.webview;
    webview?.simulateMessage({ type: 'other' });
    webview?.simulateMessage(null);
    expect(__mock.openedExternalUris).toEqual([]);
    webview?.simulateMessage({ type: 'openExternal' });
    await vi.waitFor(() => expect(__mock.openedExternalUris).toEqual([vite]));
    open.delete(5173);
    await list(previews, vite);
    webview?.simulateMessage({ type: 'openExternal' });
    await settle();
    expect(__mock.openedExternalUris).toEqual([vite]);
  });

  describe('同じポートを別の作業場所のサーバーが使い始めたとき（Issue #2756）', () => {
    const press = async (type: 'reload' | 'openExternal') => {
      __mock.createdPanels[0]?.webview.simulateMessage({ type });
      await settle();
    };

    it('開かずに理由を出し、元のサーバーが戻れば開く', async () => {
      const { previews, opened, folders } = setup(new Set([5173]));
      folders.set(5173, '/repo/b');
      const result = await preview(previews, vite);
      expect(result).toMatchObject({ kind: 'choose', list: { entries: [{ verified: false }] } });
      expect(result.kind === 'choose' && result.list.entries[0]?.reason).toContain('/repo/b');
      expect(opened).toEqual([]);

      folders.set(5173, '/repo/a');
      expect(await preview(previews, vite)).toMatchObject({ kind: 'opened' });
    });

    it('以前の画面へ戻らず、中身を消す', async () => {
      const { previews, folders } = setup(new Set([5173]));
      await preview(previews, vite);
      folders.set(5173, '/repo/b');
      expect(await preview(previews, vite)).toMatchObject({ kind: 'choose' });
      expect(html(0)).not.toContain('<iframe');
      expect(html(0)).toContain('/repo/b');
    });

    it.each(['reload', 'openExternal'] as const)(
      '画面の%sでも別のページを出さない',
      async (type) => {
        const { previews, folders } = setup(new Set([5173]));
        await preview(previews, vite);
        folders.set(5173, '/repo/b');
        await press(type);
        expect(html(0)).not.toContain('<iframe');
        expect(html(0)).toContain('/repo/b');
        expect(__mock.openedExternalUris).toEqual([]);
      },
    );

    it('会話との対応が外れて残った画面の再読み込みも止める', async () => {
      const { previews, folders } = setup(new Set([5173]));
      await preview(previews, vite);
      previews.retain([]);
      expect(html(0)).toContain('<iframe');
      folders.set(5173, '/repo/b');
      await press('reload');
      expect(html(0)).not.toContain('<iframe');
    });

    it('同じ作業場所なら、サーバーが止まっていても再読み込みで画面を作り直す', async () => {
      const { previews, open } = setup(new Set([5173]));
      await preview(previews, vite);
      const before = html(0);
      open.clear();
      await press('reload');
      expect(html(0)).toContain(`src="${vite}"`);
      expect(html(0)).not.toBe(before);
    });

    it('稼働の知らせで、そのポートの別の作業場所の画面だけを消す', async () => {
      const { previews, folders, pages } = setup(new Set([5173, 3000]));
      await preview(previews, vite);
      const other = { ...target, sessionId: 's2', rootId: '/repo/b' };
      await preview(previews, 'http://localhost:3000/', other, '/repo/b');
      folders.set(5173, '/repo/b');
      await pages.recheckPort(3000);
      expect(html(0)).toContain('<iframe');
      await pages.recheckPort(5173);
      expect(html(0)).not.toContain('<iframe');
      expect(html(1)).toContain('<iframe');
    });
  });

  it('作業場所の名前やURLをHTMLとして解釈させない', async () => {
    const { previews } = setup(new Set([5173]));
    await preview(previews, vite, target, '/repo/<img src=x onerror=alert(1)>');
    expect(html(0)).not.toContain('<img');
    expect(html(0)).toContain('&lt;img');
  });
});

describe('probeLoopbackPort', () => {
  it('待ち受けているポートだけ真になる', async () => {
    const server = net.createServer((socket) => socket.end());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('no port');
    try {
      expect(await probeLoopbackPort(address.port)).toBe(true);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('待ち受けの無いポートは偽になる', async () => {
    expect(await probeLoopbackPort(1, 50)).toBe(false);
  });
});
