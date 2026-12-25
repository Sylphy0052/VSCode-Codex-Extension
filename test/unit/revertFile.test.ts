import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  nodeRevertFilePort,
  replaceContent,
  type RewritableHandle,
} from '../../src/util/revertFile';

/**
 * `nodeRevertFilePort` を実ファイルシステムで確かめる（Issue #1170）。
 * 一時ディレクトリの中だけを触る。
 */
let root: string;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'revert-file-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('nodeRevertFilePort', () => {
  it('identify: 存在すれば dev/ino を返し、無ければ undefined', async () => {
    const file = path.join(root, 'a.txt');
    writeFileSync(file, 'x');
    const identity = await nodeRevertFilePort.identify(file);
    expect(identity).toBeDefined();
    expect(await nodeRevertFilePort.identify(path.join(root, 'missing.txt'))).toBeUndefined();
  });

  it('rewrite: 同じ実体なら現在の内容を渡し、返った内容で置き換える', async () => {
    const file = path.join(root, 'a.txt');
    writeFileSync(file, 'new content that is longer');
    const identity = await nodeRevertFilePort.identify(file);
    if (identity === undefined) {
      throw new Error('identity を取れない');
    }
    const seen: string[] = [];
    const outcome = await nodeRevertFilePort.rewrite(file, identity, (current) => {
      seen.push(current);
      return { ok: true, content: 'old' };
    });
    expect(outcome).toEqual({ kind: 'written' });
    expect(seen).toEqual(['new content that is longer']);
    // 短い内容で置き換えても、元の長い内容の尻尾が残らない（truncate している）
    expect(readFileSync(file, 'utf8')).toBe('old');
  });

  it('rewrite: 判断が断れば何も書かない', async () => {
    const file = path.join(root, 'a.txt');
    writeFileSync(file, 'keep');
    const identity = await nodeRevertFilePort.identify(file);
    if (identity === undefined) {
      throw new Error('identity を取れない');
    }
    const outcome = await nodeRevertFilePort.rewrite(file, identity, () => ({
      ok: false,
      reason: '内容が違う',
    }));
    expect(outcome).toEqual({ kind: 'aborted', reason: '内容が違う' });
    expect(readFileSync(file, 'utf8')).toBe('keep');
  });

  it('rewrite: 控えたあとに別の実体へ差し替えられていたら changed を返し、書かない', async () => {
    const file = path.join(root, 'a.txt');
    writeFileSync(file, 'original');
    const identity = await nodeRevertFilePort.identify(file);
    if (identity === undefined) {
      throw new Error('identity を取れない');
    }
    // 同じパスへ別のファイル（別の inode）を rename で被せる
    const other = path.join(root, 'other.txt');
    writeFileSync(other, 'replacement');
    renameSync(other, file);

    let called = false;
    const outcome = await nodeRevertFilePort.rewrite(file, identity, () => {
      called = true;
      return { ok: true, content: 'must not be written' };
    });
    expect(outcome).toEqual({ kind: 'changed' });
    expect(called).toBe(false);
    expect(readFileSync(file, 'utf8')).toBe('replacement');
  });

  it('createNew: 無ければ作り、既にあれば投げて上書きしない', async () => {
    const file = path.join(root, 'gone.txt');
    await nodeRevertFilePort.createNew(file, 'restored');
    expect(readFileSync(file, 'utf8')).toBe('restored');
    await expect(nodeRevertFilePort.createNew(file, 'again')).rejects.toThrow();
    expect(readFileSync(file, 'utf8')).toBe('restored');
  });
});

/**
 * 容量に上限のあるファイル（Issue #2847）。`capacity` を超える位置へは書けるところまで書き、
 * 1バイトも書けなければ `ENOSPC` を投げる。上限までの範囲は確保済みとして扱う。
 */
class LimitedFile implements RewritableHandle {
  constructor(
    public bytes: Buffer,
    private readonly capacity: number,
    private readonly failAt: { write?: number; sync?: string } = {},
  ) {}
  private writes = 0;

  async write(buffer: Buffer, offset: number, length: number, position: number) {
    this.writes += 1;
    const room = Math.min(length, this.capacity - position);
    if (this.writes === this.failAt.write || room <= 0) {
      throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
    }
    const next = Buffer.alloc(Math.max(this.bytes.length, position + room));
    this.bytes.copy(next);
    buffer.copy(next, position, offset, offset + room);
    this.bytes = next;
    return { bytesWritten: room };
  }

  async truncate(length: number) {
    this.bytes = Buffer.from(this.bytes.subarray(0, length));
  }

  async sync() {
    if (this.failAt.sync !== undefined) {
      throw Object.assign(new Error(this.failAt.sync), { code: this.failAt.sync });
    }
  }
}

describe('replaceContent', () => {
  const small = Buffer.from('short\n');
  const large = Buffer.from('0123456789'.repeat(20));

  it('大きい内容にも小さい内容にも、ちょうどその内容で置き換える', async () => {
    const grow = new LimitedFile(small, 1000);
    await replaceContent(grow, small, large);
    expect(grow.bytes.equals(large)).toBe(true);
    const shrink = new LimitedFile(large, 1000);
    await replaceContent(shrink, large, small);
    expect(shrink.bytes.equals(small)).toBe(true);
    const empty = new LimitedFile(large, 1000);
    await replaceContent(empty, large, Buffer.alloc(0));
    expect(empty.bytes).toHaveLength(0);
  });

  it('途中で容量が尽きたら、元の内容と長さへ戻して投げる', async () => {
    const file = new LimitedFile(small, 64);
    await expect(replaceContent(file, small, large)).rejects.toThrow('ENOSPC');
    expect(file.bytes.equals(small)).toBe(true);
  });

  it('容量の確定で失敗したら、元の内容へ戻して投げる', async () => {
    const file = new LimitedFile(small, 1000, { sync: 'ENOSPC' });
    await expect(replaceContent(file, small, large)).rejects.toThrow('ENOSPC');
    expect(file.bytes.equals(small)).toBe(true);
  });

  it('同期に対応しないファイルシステムでも置き換える', async () => {
    const file = new LimitedFile(small, 1000, { sync: 'EINVAL' });
    await replaceContent(file, small, large);
    expect(file.bytes.equals(large)).toBe(true);
  });

  it('元の範囲の上書きで失敗しても、元の内容へ戻す', async () => {
    const file = new LimitedFile(small, 1000, { write: 2 });
    await expect(replaceContent(file, small, large)).rejects.toThrow('ENOSPC');
    expect(file.bytes.equals(small)).toBe(true);
  });

  it('元へ返せなければ、確かめるよう伝えて投げる', async () => {
    const file = new LimitedFile(small, 64);
    file.truncate = () => Promise.reject(new Error('EIO'));
    await expect(replaceContent(file, small, large)).rejects.toThrow(
      /ENOSPC.*元の内容へ返せませんでした.*EIO/,
    );
  });
});
