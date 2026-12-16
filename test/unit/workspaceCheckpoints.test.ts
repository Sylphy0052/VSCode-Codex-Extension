import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { ChatItem } from '../../src/appserver/chatState';
import { parseCheckpointView } from '../../src/chat/checkpointView';
import {
  CheckpointStore,
  fileChangePathsOf,
  readForCheckpoint,
  WorkspaceCheckpoints,
} from '../../src/chat/workspaceCheckpoints';
import {
  checkpointDetailLines,
  checkpointLabel,
} from '../../src/webview/missionControl/checkpointFormat';

function edit(
  id: string,
  status: string,
  paths: string[],
  extra: Partial<ChatItem> = {},
): ChatItem {
  return {
    id,
    kind: 'fileChange',
    text: '',
    detail: paths.join(', '),
    status,
    turnId: undefined,
    diffs: [],
    searchResults: [],
    fileChangePaths: paths.length > 0 ? paths : undefined,
    ...extra,
  } as ChatItem;
}

let root: string;
let cwd: string;
let store: CheckpointStore;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'checkpoints-'));
  cwd = path.join(root, 'work');
  fs.mkdirSync(cwd);
  store = new CheckpointStore({ maxBytes: 1024 * 1024, ttlMs: 60_000 });
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

const write = (name: string, body: string): void => {
  fs.mkdirSync(path.dirname(path.join(cwd, name)), { recursive: true });
  fs.writeFileSync(path.join(cwd, name), body);
};

/** 初回の観測（履歴）を済ませた記録器。 */
function primed(): WorkspaceCheckpoints {
  const c = new WorkspaceCheckpoints(store);
  c.observe(cwd, [], 0);
  return c;
}

describe('WorkspaceCheckpoints', () => {
  it('複数の編集で各操作前と操作後を区別して保存する', () => {
    write('a.txt', 'v1');
    const c = primed();
    c.observe(cwd, [edit('e1', 'inProgress', ['a.txt'])], 1000);
    write('a.txt', 'v2');
    c.observe(cwd, [edit('e1', 'completed', ['a.txt'])], 2000);
    c.observe(
      cwd,
      [edit('e1', 'completed', ['a.txt']), edit('e2', 'running', [path.join(cwd, 'a.txt')])],
      3000,
    );
    write('a.txt', 'v3');
    const second = c.snapshotChange(cwd, 'e2', [], 'after', 4000);

    const first = c.viewFor('e1', 5000);
    expect(first).toEqual({
      beforeAt: 1000,
      afterAt: 2000,
      files: [{ path: 'a.txt' }],
      complete: true,
    });
    expect(c.viewFor('e2', 5000)?.complete).toBe(true);
    // e1の操作後とe2の操作前は同じ内容なので本文は共有され、v1・v2・v3の3つだけ持つ
    expect(store.usage.blobs).toBe(3);
    expect(second.hashes).toHaveLength(1);
    expect(second.excluded).toEqual([]);
  });

  it('新規作成は操作前を「存在しない」として記録する', () => {
    const c = primed();
    const before = c.snapshotChange(cwd, 'n1', ['new.txt'], 'before', 1);
    expect(before.hashes).toEqual([{ path: 'new.txt', hash: null }]);
    write('new.txt', 'hello');
    const after = c.snapshotChange(cwd, 'n1', ['new.txt'], 'after', 2);
    expect(after.hashes[0]?.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(after.complete).toBe(true);
  });

  it('秘密情報の名前と範囲外へのリンクは本文を保存せず、除外として示す', () => {
    write('.env', 'TOKEN=abc');
    write('ok.txt', 'plain');
    fs.writeFileSync(path.join(root, 'outside.txt'), 'outside body');
    fs.symlinkSync(path.join(root, 'outside.txt'), path.join(cwd, 'link.txt'));
    const c = primed();
    const result = c.snapshotChange(
      cwd,
      'x1',
      ['.env', 'link.txt', 'ok.txt', '../outside.txt', '.git/config'],
      'before',
      1,
    );
    expect(result.excluded).toEqual([
      { path: '.env', reason: 'secret' },
      { path: 'link.txt', reason: 'link' },
      { path: '../outside.txt', reason: 'outside' },
      { path: '.git/config', reason: 'managed' },
    ]);
    expect(result.hashes.map((h) => h.path)).toEqual(['ok.txt']);
    // 保存した本文は ok.txt の5バイトだけ
    expect(store.usage.bytes).toBe(5);
    c.snapshotChange(cwd, 'x1', [], 'after', 2);
    const view = c.viewFor('x1', 3);
    expect(view?.complete).toBe(false);
    expect(view?.incomplete).toBe('excluded');
    expect(checkpointLabel(view!)).toBe('復元点 不完全（除外4件）');
    expect(checkpointDetailLines(view!)).toContain('除外（秘密情報の可能性） .env');
  });

  it('大きなファイルとバイナリは保存しない', () => {
    fs.writeFileSync(path.join(cwd, 'big.bin'), Buffer.alloc(1024 * 1024 + 1, 97));
    fs.writeFileSync(path.join(cwd, 'nul.dat'), Buffer.from([1, 0, 2]));
    expect(readForCheckpoint(cwd, 'big.bin')).toEqual({ kind: 'excluded', reason: 'large' });
    expect(readForCheckpoint(cwd, 'nul.dat')).toEqual({ kind: 'excluded', reason: 'binary' });
    expect(readForCheckpoint(cwd, 'missing.txt')).toEqual({ kind: 'absent' });
  });

  it('初めて見たときに終わっていた編集は、操作前を記録できなかったものとする', () => {
    write('a.txt', 'v2');
    const c = primed();
    c.observe(cwd, [edit('e1', 'completed', ['a.txt'])], 1);
    const view = c.viewFor('e1', 2);
    expect(view).toMatchObject({ complete: false, incomplete: 'noBefore', afterAt: 1 });
    expect(view?.beforeAt).toBeUndefined();
  });

  it('対象パスが終了時に初めて判ったときも不完全にする（Codexのstartedにchangesが無い場合）', () => {
    write('a.txt', 'v1');
    const c = primed();
    c.observe(cwd, [edit('e1', 'inProgress', [])], 1);
    write('a.txt', 'v2');
    c.observe(cwd, [edit('e1', 'completed', ['a.txt'])], 2);
    expect(c.viewFor('e1', 3)?.incomplete).toBe('noBefore');
  });

  it('履歴の読み込みで既にあった編集は記録しない', () => {
    write('a.txt', 'v1');
    const c = new WorkspaceCheckpoints(store);
    c.observe(cwd, [edit('old', 'completed', ['a.txt'])], 0);
    c.observe(cwd, [edit('old', 'completed', ['a.txt']), edit('new', 'running', ['a.txt'])], 1);
    expect(c.viewFor('old', 2)).toBeUndefined();
    expect(c.viewFor('new', 2)?.incomplete).toBe('running');
    expect(checkpointLabel(c.viewFor('new', 2)!)).toBe('復元点 記録中');
  });

  it('操作前と操作後が同じなら記録が遅れた疑いを示す。失敗した操作では疑わない', () => {
    write('a.txt', 'already written');
    const c = primed();
    c.observe(cwd, [edit('e1', 'running', ['a.txt']), edit('e2', 'running', ['a.txt'])], 1);
    c.observe(cwd, [edit('e1', 'completed', ['a.txt']), edit('e2', 'エラー', ['a.txt'])], 2);
    expect(c.viewFor('e1', 3)?.incomplete).toBe('beforeLate');
    expect(c.viewFor('e2', 3)?.complete).toBe(true);
  });

  it('同じ通知が重なっても操作後は1回だけ記録する', () => {
    write('a.txt', 'v1');
    const c = primed();
    c.observe(cwd, [edit('e1', 'inProgress', ['a.txt'])], 1);
    write('a.txt', 'v2');
    c.observe(cwd, [edit('e1', 'completed', ['a.txt'])], 2);
    write('a.txt', 'v3');
    c.observe(cwd, [edit('e1', 'completed', ['a.txt'])], 3);
    expect(c.viewFor('e1', 4)?.afterAt).toBe(2);
  });

  it('保持期限を過ぎた本文は手放し、期限切れと示す', () => {
    write('a.txt', 'v1');
    const c = primed();
    c.snapshotChange(cwd, 'e1', ['a.txt'], 'before', 0);
    write('a.txt', 'v2');
    c.snapshotChange(cwd, 'e1', ['a.txt'], 'after', 1);
    expect(c.viewFor('e1', 60_000)?.complete).toBe(true);
    expect(c.viewFor('e1', 60_002)?.incomplete).toBe('expired');
    expect(store.usage.blobs).toBe(0);
  });

  it('合計の上限を超えたら古い復元点から外す', () => {
    const small = new CheckpointStore({ maxBytes: 10, ttlMs: 60_000 });
    small.save('a', [Buffer.from('123456')], 0);
    small.save('b', [Buffer.from('abcdef')], 1);
    expect(small.isRetained('a', 2)).toBe(false);
    expect(small.isRetained('b', 2)).toBe(true);
    expect(small.usage.bytes).toBe(6);
  });

  it('会話を閉じたら参照を外し、共有していない本文を消す', () => {
    write('a.txt', 'v1');
    const c = primed();
    c.snapshotChange(cwd, 'e1', ['a.txt'], 'before', 0);
    expect(store.usage.blobs).toBe(1);
    c.dispose();
    expect(store.usage).toEqual({ bytes: 0, blobs: 0, checkpoints: 0 });
  });

  it('会話あたりの上限を超えた古い操作を外す', () => {
    write('a.txt', 'v1');
    const c = new WorkspaceCheckpoints(store, 2);
    for (const id of ['e1', 'e2', 'e3']) c.snapshotChange(cwd, id, ['a.txt'], 'before', 0);
    expect(c.viewFor('e1', 1)).toBeUndefined();
    expect(c.viewFor('e3', 1)).toBeDefined();
    expect(store.usage.checkpoints).toBe(2);
  });
});

describe('fileChangePathsOf', () => {
  it('Codexはfile変更のパス、Claudeは差分かfile_pathから取る', () => {
    expect(fileChangePathsOf(edit('x', 'running', ['a', 'b']))).toEqual(['a', 'b']);
    expect(
      fileChangePathsOf(
        edit('x', 'running', [], {
          detail: '/w/c.ts',
          diffs: [
            {
              path: '/w/c.ts',
              kind: 'update',
              movePath: '/w/d.ts',
              diff: '',
              editReplace: undefined,
            },
          ],
        }),
      ),
    ).toEqual(['/w/c.ts', '/w/d.ts']);
    expect(fileChangePathsOf(edit('x', 'running', [], { detail: '/w/e.ts' }))).toEqual(['/w/e.ts']);
  });
});

describe('parseCheckpointView', () => {
  it('形の合わない値を落とし、完全と言いながら理由のある値は不完全にする', () => {
    expect(parseCheckpointView(null)).toBeUndefined();
    expect(parseCheckpointView({ files: 'x' })).toBeUndefined();
    expect(
      parseCheckpointView({
        files: [{ path: 'a\nb', reason: 'secret' }, { path: 1 }, { path: 'c', reason: 'zzz' }],
        complete: true,
        incomplete: 'excluded',
        beforeAt: -1,
        afterAt: 5,
      }),
    ).toEqual({
      afterAt: 5,
      files: [{ path: 'a b', reason: 'secret' }, { path: 'c' }],
      complete: false,
      incomplete: 'excluded',
    });
    const many = Array.from({ length: 60 }, (_, i) => ({ path: `f${i}` }));
    expect(parseCheckpointView({ files: many, complete: true })).toMatchObject({
      complete: false,
    });
  });
});
