import { execFileSync } from 'node:child_process';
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
  c.observe(cwd, { items: [], busy: true }, 0);
  return c;
}

describe('WorkspaceCheckpoints', () => {
  it('複数の編集で各操作前と操作後を区別して保存する', () => {
    write('a.txt', 'v1');
    const c = primed();
    c.observe(cwd, { items: [edit('e1', 'inProgress', ['a.txt'])], busy: true }, 1000);
    write('a.txt', 'v2');
    c.observe(cwd, { items: [edit('e1', 'completed', ['a.txt'])], busy: true }, 2000);
    c.observe(
      cwd,
      {
        items: [
          edit('e1', 'completed', ['a.txt']),
          edit('e2', 'running', [path.join(cwd, 'a.txt')]),
        ],
        busy: true,
      },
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
    c.observe(cwd, { items: [edit('e1', 'completed', ['a.txt'])], busy: true }, 1);
    const view = c.viewFor('e1', 2);
    expect(view).toMatchObject({ complete: false, incomplete: 'noBefore', afterAt: 1 });
    expect(view?.beforeAt).toBeUndefined();
  });

  it('対象パスが終了時に初めて判ったときも不完全にする（Codexのstartedにchangesが無い場合）', () => {
    write('a.txt', 'v1');
    const c = primed();
    c.observe(cwd, { items: [edit('e1', 'inProgress', [])], busy: true }, 1);
    write('a.txt', 'v2');
    c.observe(cwd, { items: [edit('e1', 'completed', ['a.txt'])], busy: true }, 2);
    expect(c.viewFor('e1', 3)?.incomplete).toBe('noBefore');
  });

  it('履歴の読み込みで既にあった編集は記録しない', () => {
    write('a.txt', 'v1');
    const c = new WorkspaceCheckpoints(store);
    c.observe(cwd, { items: [edit('old', 'completed', ['a.txt'])], busy: true }, 0);
    c.observe(
      cwd,
      {
        items: [edit('old', 'completed', ['a.txt']), edit('new', 'running', ['a.txt'])],
        busy: true,
      },
      1,
    );
    expect(c.viewFor('old', 2)).toBeUndefined();
    expect(c.viewFor('new', 2)?.incomplete).toBe('running');
    expect(checkpointLabel(c.viewFor('new', 2)!)).toBe('復元点 記録中');
  });

  it('操作前と操作後が同じなら記録が遅れた疑いを示す。失敗した操作では疑わない', () => {
    write('a.txt', 'already written');
    const c = primed();
    c.observe(
      cwd,
      { items: [edit('e1', 'running', ['a.txt']), edit('e2', 'running', ['a.txt'])], busy: true },
      1,
    );
    c.observe(
      cwd,
      { items: [edit('e1', 'completed', ['a.txt']), edit('e2', 'エラー', ['a.txt'])], busy: true },
      2,
    );
    expect(c.viewFor('e1', 3)?.incomplete).toBe('beforeLate');
    expect(c.viewFor('e2', 3)?.complete).toBe(true);
  });

  it('同じ通知が重なっても操作後は1回だけ記録する', () => {
    write('a.txt', 'v1');
    const c = primed();
    c.observe(cwd, { items: [edit('e1', 'inProgress', ['a.txt'])], busy: true }, 1);
    write('a.txt', 'v2');
    c.observe(cwd, { items: [edit('e1', 'completed', ['a.txt'])], busy: true }, 2);
    write('a.txt', 'v3');
    c.observe(cwd, { items: [edit('e1', 'completed', ['a.txt'])], busy: true }, 3);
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
    small.add('a', [Buffer.from('123456')], 0);
    small.add('b', [Buffer.from('abcdef')], 1);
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

describe('WorkspaceCheckpoints（レビュー指摘への備え）', () => {
  it('ターンの外で初めて見た終了済みの編集は履歴として記録しない', () => {
    write('a.txt', 'v1');
    const c = new WorkspaceCheckpoints(store);
    c.observe(cwd, { items: [], busy: false }, 0);
    c.observe(cwd, { items: [edit('h1', 'completed', ['a.txt'])], busy: false }, 1);
    expect(c.viewFor('h1', 2)).toBeUndefined();
    expect(store.usage.blobs).toBe(0);
  });

  it('上限で外した操作を履歴から作り直さない', () => {
    write('a.txt', 'v1');
    const c = new WorkspaceCheckpoints(store, 1);
    c.observe(cwd, { items: [], busy: true }, 0);
    const first = [edit('e1', 'running', ['a.txt'])];
    c.observe(cwd, { items: first, busy: true }, 1);
    const both = [...first, edit('e2', 'running', ['a.txt'])];
    c.observe(cwd, { items: both, busy: true }, 2);
    expect(c.viewFor('e1', 3)).toBeUndefined();
    const done = [edit('e1', 'completed', ['a.txt']), edit('e2', 'completed', ['a.txt'])];
    c.observe(cwd, { items: done, busy: true }, 4);
    expect(c.viewFor('e1', 5)).toBeUndefined();
    expect(c.viewFor('e2', 5)?.afterAt).toBe(4);
  });

  it('1件の失敗で残りの項目の記録を止めない', () => {
    write('a.txt', 'v1');
    const c = primed();
    const broken = { ...edit('bad', 'running', []), diffs: null } as unknown as ChatItem;
    const errors = c.observe(
      cwd,
      { items: [broken, edit('ok', 'running', ['a.txt'])], busy: true },
      1,
    );
    expect(errors).toHaveLength(1);
    expect(c.viewFor('ok', 2)?.incomplete).toBe('running');
  });

  it('1操作で上限を超える本文は大きなものとして保存せず、他の復元点を巻き込まない', () => {
    const tiny = new CheckpointStore({ maxBytes: 64 * 1024 * 1024, ttlMs: 60_000 });
    const c = new WorkspaceCheckpoints(tiny);
    const body = 'x'.repeat(1000 * 1024);
    const names = Array.from({ length: 9 }, (_, i) => `f${i}.txt`);
    for (const name of names) write(name, body + name);
    const result = c.snapshotChange(cwd, 'big', names, 'before', 0);
    expect(result.excluded).toEqual([{ path: 'f8.txt', reason: 'large' }]);
    expect(tiny.usage.blobs).toBe(8);
  });

  it('合計の上限を超えても、いま足した復元点は外さない', () => {
    const small = new CheckpointStore({ maxBytes: 4, ttlMs: 60_000 });
    small.add('old', [Buffer.from('ab')], 0);
    const [hash] = small.add('new', [Buffer.from('123456')], 1);
    // 足した直後は外さない（返したハッシュが解放済みを指さない）。次の掃除では上限に従う
    expect(small.usage.checkpoints).toBe(1);
    expect(small.read(hash as string)?.toString()).toBe('123456');
  });

  it('作業ディレクトリが変わったら記録を作り直す', () => {
    write('a.txt', 'v1');
    const c = primed();
    c.observe(cwd, { items: [edit('e1', 'running', ['a.txt'])], busy: true }, 1);
    const other = path.join(root, 'other');
    fs.mkdirSync(other);
    c.observe(other, { items: [edit('e1', 'running', ['a.txt'])], busy: true }, 2);
    expect(c.viewFor('e1', 3)).toBeUndefined();
    expect(store.usage.checkpoints).toBe(0);
  });

  it('..で始まる名前は範囲内、末尾にドットを付けた秘密情報の名前は除外する', () => {
    write('..notes.txt', 'n');
    write('.env.', 'TOKEN=x');
    expect(readForCheckpoint(cwd, '..notes.txt').kind).toBe('file');
    expect(readForCheckpoint(cwd, '.env.')).toEqual({ kind: 'excluded', reason: 'secret' });
    expect(readForCheckpoint(cwd, 'a.txt::$DATA')).toEqual({
      kind: 'excluded',
      reason: 'unreadable',
    });
  });

  it('FIFOは読まずに除外する', () => {
    const fifo = path.join(cwd, 'pipe');
    try {
      execFileSync('mkfifo', [fifo]);
    } catch {
      return;
    }
    expect(readForCheckpoint(cwd, 'pipe')).toEqual({ kind: 'excluded', reason: 'unreadable' });
  });
});

describe('WorkspaceCheckpoints（2巡目の指摘への備え）', () => {
  it('完了した操作を飛ばしても、手前で未完了の操作と後から足した操作を記録する', () => {
    write('a.txt', 'v1');
    const c = primed();
    c.observe(
      cwd,
      { items: [edit('e1', 'running', ['a.txt']), edit('e2', 'running', ['a.txt'])], busy: true },
      1,
    );
    const step2 = [edit('e1', 'completed', ['a.txt']), edit('e2', 'running', ['a.txt'])];
    c.observe(cwd, { items: step2, busy: true }, 2);
    c.observe(cwd, { items: [...step2, edit('e3', 'running', ['a.txt'])], busy: true }, 3);
    c.observe(
      cwd,
      {
        items: [
          edit('e1', 'completed', ['a.txt']),
          edit('e2', 'completed', ['a.txt']),
          edit('e3', 'completed', ['a.txt']),
        ],
        busy: true,
      },
      4,
    );
    expect(c.viewFor('e1', 5)?.afterAt).toBe(2);
    expect(c.viewFor('e2', 5)?.afterAt).toBe(4);
    expect(c.viewFor('e3', 5)).toMatchObject({ beforeAt: 3, afterAt: 4 });
  });

  it('項目が減ったら頭から見直し、差し替わった位置の新しい操作を記録する', () => {
    write('a.txt', 'v1');
    const c = primed();
    const three = ['e1', 'e2', 'e3'].map((id) => edit(id, 'completed', ['a.txt']));
    c.observe(cwd, { items: three, busy: true }, 1);
    c.observe(
      cwd,
      { items: [edit('e1', 'completed', ['a.txt']), edit('e5', 'running', ['a.txt'])], busy: true },
      2,
    );
    expect(c.viewFor('e5', 3)?.beforeAt).toBe(2);
  });

  it('同じ作業ディレクトリで別の会話へ差し替わったら、記録を作り直し履歴として扱う', () => {
    write('a.txt', 'v1');
    const c = primed();
    c.observe(cwd, { items: [edit('e1', 'running', ['a.txt'])], busy: true }, 1);
    const other = [edit('x1', 'completed', ['a.txt']), edit('x2', 'completed', ['a.txt'])];
    c.observe(cwd, { items: other, busy: false }, 2);
    expect(c.viewFor('e1', 3)).toBeUndefined();
    expect(c.viewFor('x1', 3)).toBeUndefined();
    expect(c.viewFor('x2', 3)).toBeUndefined();
  });

  it('ターン終了と同じ更新で初めて現れた編集は、操作前の無い復元点として示す', () => {
    write('a.txt', 'v1');
    const c = primed();
    c.observe(cwd, { items: [edit('e1', 'completed', ['a.txt'])], busy: false }, 1);
    expect(c.viewFor('e1', 2)).toMatchObject({ complete: false, incomplete: 'noBefore' });
  });

  it('操作前を足す間に前回分が外れていたら、期限切れとして示す', () => {
    const small = new CheckpointStore({ maxBytes: 10, ttlMs: 60_000 });
    const c = new WorkspaceCheckpoints(small);
    write('a.txt', '123456');
    write('b.txt', 'abcdef');
    write('c.txt', 'b');
    c.snapshotChange(cwd, 'e1', ['a.txt'], 'before', 0);
    c.snapshotChange(cwd, 'e2', ['b.txt'], 'before', 1);
    const result = c.snapshotChange(cwd, 'e1', ['c.txt'], 'before', 2);
    expect(result.complete).toBe(false);
    write('a.txt', 'changed');
    c.snapshotChange(cwd, 'e1', [], 'after', 3);
    expect(c.viewFor('e1', 4)?.incomplete).toBe('expired');
  });

  it('操作後を2回呼んでも読み直すのは足したパスだけ', () => {
    write('a.txt', 'v1');
    write('b.txt', 'w1');
    const c = primed();
    c.snapshotChange(cwd, 'e1', ['a.txt'], 'before', 1);
    write('a.txt', 'v2');
    const first = c.snapshotChange(cwd, 'e1', ['a.txt'], 'after', 2);
    write('a.txt', 'v3');
    const second = c.snapshotChange(cwd, 'e1', ['b.txt'], 'after', 3);
    // a.txtは読み直さないので、1回目の操作後の内容のまま
    expect(second.hashes.find((h) => h.path === 'a.txt')).toEqual(first.hashes[0]);
    expect(second.hashes.map((h) => h.path)).toEqual(['a.txt', 'b.txt']);
    expect(c.viewFor('e1', 4)?.files.map((f) => f.path)).toEqual(['a.txt', 'b.txt']);
  });

  it('ハードリンクと「:」を含む名前は読まずに除外する', () => {
    write('a.txt', 'v1');
    fs.linkSync(path.join(cwd, 'a.txt'), path.join(cwd, 'b.txt'));
    expect(readForCheckpoint(cwd, 'a.txt')).toEqual({ kind: 'excluded', reason: 'link' });
    expect(readForCheckpoint(cwd, 'a.txt:stream')).toEqual({
      kind: 'excluded',
      reason: 'unreadable',
    });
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
    // 除外があるのに完全と言う値・制御文字を含むパス
    expect(
      parseCheckpointView({
        files: [{ path: 'a\u202Etxt.exe', reason: 'secret' }],
        complete: true,
      }),
    ).toEqual({
      files: [{ path: 'a txt.exe', reason: 'secret' }],
      complete: false,
      incomplete: 'excluded',
    });
  });
});
