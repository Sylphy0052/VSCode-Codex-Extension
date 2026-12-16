import { describe, expect, it } from 'vitest';
import * as net from 'node:net';
import type { ConversationTarget } from '../../src/provider/conversation';
import { MissionControlPreviews, probeLoopbackPort } from '../../src/view/missionControlPreviews';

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
  const opened: string[] = [];
  const previews = new MissionControlPreviews({
    hostEnvironmentId,
    probe: (port) => Promise.resolve(open.has(port)),
    confirm: () => Promise.resolve(accept),
    open: (uri) => {
      opened.push(uri);
      return Promise.resolve();
    },
  });
  return { previews, opened, open };
}

async function list(previews: MissionControlPreviews, output: string, t = target) {
  const result = await previews.run({ target: t, output }, { op: 'list' });
  if (result.kind !== 'list') throw new Error(result.kind);
  return result.list;
}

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
    expect(ok).toEqual({ kind: 'opened', uri: 'http://localhost:5173/' });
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
    const opened: string[] = [];
    const previews = new MissionControlPreviews({
      hostEnvironmentId: 'wsl',
      probe: (port) => Promise.resolve(live.has(port)),
      confirm: () => {
        live.delete(3000);
        return Promise.resolve(true);
      },
      open: (uri) => {
        opened.push(uri);
        return Promise.resolve();
      },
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

  it('開く処理の失敗は呼び出し元へ伝える', async () => {
    const previews = new MissionControlPreviews({
      hostEnvironmentId: 'wsl',
      probe: () => Promise.resolve(true),
      confirm: () => Promise.resolve(true),
      open: () => Promise.reject(new Error('開けません')),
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
      open: () => Promise.resolve(),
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
