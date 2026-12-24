import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { parseForkParent, readForkParents } from '../../src/antigravity/forkParents';

const PARENT = '0b0a9a52-1111-4222-8333-444455556666';
const ANCESTOR = '1c1b8b63-1111-4222-8333-444455556666';

/** agyの`parent_references.data`と同じ並び（5番目が関係の種類、6番目が親の会話ID）。 */
function reference(parent: string, relation = 2): Uint8Array {
  const id = Buffer.from(parent);
  return Uint8Array.from([5 * 8, relation, 6 * 8 + 2, id.length, ...id]);
}

describe('Antigravityの分岐元の読み取り（Issue #2721）', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'agy-forks-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const save = (id: string, rows: readonly [idx: number, data: Uint8Array][]): void => {
    const db = new DatabaseSync(join(dir, `${id}.db`));
    db.exec('CREATE TABLE parent_references (idx INTEGER PRIMARY KEY, data BLOB)');
    const insert = db.prepare('INSERT INTO parent_references (idx, data) VALUES (?, ?)');
    for (const [idx, data] of rows) insert.run(idx, data);
    db.close();
  };

  it('分岐を重ねた会話は、idxが最大の行を直接の親にする', async () => {
    save('child', [
      [1, reference(PARENT)],
      [0, reference(ANCESTOR)],
    ]);
    save('root', []);
    expect(await readForkParents(['child', 'root'], dir)).toEqual({
      parentOf: new Map([['child', PARENT]]),
      unread: false,
    });
  });

  it('DBが無い会話は親なしとし、読めない会話があれば印を付けて残りは返す', async () => {
    save('child', [[0, reference(PARENT)]]);
    expect(await readForkParents(['gone', '../child'], dir)).toEqual({
      parentOf: new Map(),
      unread: false,
    });
    await writeFile(join(dir, 'broken.db'), 'SQLiteではない');
    expect(await readForkParents(['broken', 'child'], dir)).toEqual({
      parentOf: new Map([['child', PARENT]]),
      unread: true,
    });
  });

  it('表が無いDBと、関係の種類が分岐でない行からは結ばず、印を付ける', async () => {
    new DatabaseSync(join(dir, 'old.db')).close();
    save('other', [[0, reference(PARENT, 1)]]);
    await mkdir(join(dir, 'dir.db'));
    for (const id of ['old', 'other', 'dir']) {
      expect(await readForkParents([id], dir)).toEqual({ parentOf: new Map(), unread: true });
    }
  });

  it('知らない項目は読み飛ばし、途中で切れた値と、IDでない親は受けない', () => {
    const extra = [1 * 8 + 2, 2, 0xff, 0xff, 2 * 8, 0x96, 0x01, 3 * 8 + 1, 0, 0, 0, 0, 0, 0, 0, 0];
    expect(parseForkParent(Uint8Array.from([...extra, ...reference(PARENT)]))).toBe(PARENT);
    expect(parseForkParent(reference(PARENT).subarray(0, 20))).toBeUndefined();
    expect(parseForkParent(reference('../evil'))).toBeUndefined();
    expect(parseForkParent(Uint8Array.from([5 * 8, 2]))).toBeUndefined();
    expect(parseForkParent(new Uint8Array())).toBeUndefined();
  });
});
