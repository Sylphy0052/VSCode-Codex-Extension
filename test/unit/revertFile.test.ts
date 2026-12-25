import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
  vi.restoreAllMocks();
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

/** 実ファイルのまま、書き込みなど一部の操作だけを失敗させる（Issue #2847）。 */
describe('nodeRevertFilePort: 書けなかったとき', () => {
  const noSpace = () => Object.assign(new Error('ENOSPC: no space left'), { code: 'ENOSPC' });
  let file: string;
  let proto: FileHandle;

  beforeEach(async () => {
    file = path.join(root, 'a.txt');
    const probe = await open(path.join(root, 'probe'), 'w');
    proto = Object.getPrototypeOf(probe) as FileHandle;
    await probe.close();
  });

  async function rewriteTo(content: string) {
    const identity = await nodeRevertFilePort.identify(file);
    if (identity === undefined) {
      throw new Error('identity を取れない');
    }
    return nodeRevertFilePort.rewrite(file, identity, () => ({ ok: true, content }));
  }

  it('rewrite: 押す前の内容を残して投げる', async () => {
    writeFileSync(file, 'before');
    vi.spyOn(proto, 'write').mockRejectedValue(noSpace());
    await expect(rewriteTo('much longer content')).rejects.toThrow('ENOSPC');
    expect(readFileSync(file, 'utf8')).toBe('before');
  });

  it('rewrite: 閉じるのにも失敗したら、元へ返せなかった警告のほうを伝える', async () => {
    writeFileSync(file, 'before');
    vi.spyOn(proto, 'truncate').mockRejectedValue(new Error('EIO'));
    // closeはprototypeに無くインスタンスごとに持つため、開いた後に差し替える
    vi.spyOn(proto, 'write').mockImplementation(async function (this: FileHandle) {
      const close = this.close;
      this.close = async () => {
        await close.call(this);
        throw new Error('close failed');
      };
      throw noSpace();
    } as never);
    await expect(rewriteTo('much longer content')).rejects.toThrow('元の内容へ返せませんでした');
  });

  it('createNew: 書きかけのファイルを消して投げ、空きができれば作り直せる', async () => {
    const write = proto.write;
    const spy = vi.spyOn(proto, 'write').mockImplementationOnce(async function (
      this: FileHandle,
      ...args: unknown[]
    ) {
      await (write as (...a: unknown[]) => Promise<unknown>).apply(this, [args[0], 0, 3, 0]);
      throw noSpace();
    } as never);
    await expect(nodeRevertFilePort.createNew(file, 'restored')).rejects.toThrow('ENOSPC');
    expect(existsSync(file)).toBe(false);
    spy.mockRestore();
    await nodeRevertFilePort.createNew(file, 'restored');
    expect(readFileSync(file, 'utf8')).toBe('restored');
  });

  it('createNew: 確定で失敗しても、書きかけのファイルを消す', async () => {
    vi.spyOn(proto, 'sync').mockRejectedValue(noSpace());
    await expect(nodeRevertFilePort.createNew(file, 'restored')).rejects.toThrow('ENOSPC');
    expect(existsSync(file)).toBe(false);
  });

  it('createNew: 書きかけのファイルを消せなければ、残ったことも伝える', async () => {
    const target = path.join(root, 'sub', 'a.txt');
    mkdirSync(path.dirname(target));
    vi.spyOn(proto, 'write').mockImplementation((async () => {
      // 親をファイルへ替え、後片付けの照合をENOTDIRで失敗させる
      renameSync(path.dirname(target), path.join(root, 'moved'));
      writeFileSync(path.dirname(target), '');
      throw noSpace();
    }) as never);
    await expect(nodeRevertFilePort.createNew(target, 'restored')).rejects.toThrow(
      /ENOSPC.*書きかけのファイルを消せませんでした.*ENOTDIR/,
    );
  });

  it('createNew: 書いている間に別のファイルへ替わっていたら、そのファイルは消さない', async () => {
    vi.spyOn(proto, 'write').mockImplementation((async () => {
      const other = path.join(root, 'other.txt');
      writeFileSync(other, 'someone else');
      renameSync(other, file);
      throw noSpace();
    }) as never);
    await expect(nodeRevertFilePort.createNew(file, 'restored')).rejects.toThrow('ENOSPC');
    expect(readFileSync(file, 'utf8')).toBe('someone else');
  });
});

interface LimitedFileOptions {
  /** 1回に書ける上限。書き込みが途中まで進んだ状態を作る。 */
  chunk?: number;
  /** この位置への最初の書き込みだけを失敗させる。 */
  failWriteAt?: number;
  /** 失敗させる同期。`call` を省けば毎回失敗する。 */
  failSync?: { code: string; call?: number };
}

/**
 * 容量に上限のあるファイル（Issue #2847）。`capacity` を超える位置へは書けるところまで書き、
 * 1バイトも書けなければ `ENOSPC` を投げる。上限までの範囲は確保済みとして扱う。
 */
class LimitedFile implements RewritableHandle {
  constructor(
    public bytes: Buffer,
    private readonly capacity: number,
    private readonly options: LimitedFileOptions = {},
  ) {}
  /** 操作のたびの長さ。途中で縮めていないかを見る。 */
  readonly lengths: number[] = [];
  /** 書いた位置。元の範囲へいつ触れたかを見る。 */
  readonly positions: number[] = [];
  private hasFailedWrite = false;
  private syncs = 0;

  async write(buffer: Buffer, offset: number, length: number, position: number) {
    const room = Math.min(length, this.options.chunk ?? length, this.capacity - position);
    const failsHere = !this.hasFailedWrite && position === this.options.failWriteAt;
    if (failsHere || room <= 0) {
      this.hasFailedWrite = true;
      throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
    }
    const next = Buffer.alloc(Math.max(this.bytes.length, position + room));
    this.bytes.copy(next);
    buffer.copy(next, position, offset, offset + room);
    this.bytes = next;
    this.lengths.push(next.length);
    this.positions.push(position);
    return { bytesWritten: room };
  }

  async truncate(length: number) {
    this.bytes = Buffer.from(this.bytes.subarray(0, length));
    this.lengths.push(length);
  }

  async sync() {
    this.syncs += 1;
    const fail = this.options.failSync;
    if (fail !== undefined && (fail.call ?? this.syncs) === this.syncs) {
      throw Object.assign(new Error(fail.code), { code: fail.code });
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

  it('元の長さより短くするのは、縮める置き換えの最後だけにする', async () => {
    const grow = new LimitedFile(small, 1000, { chunk: 4 });
    await replaceContent(grow, small, large);
    expect(Math.min(...grow.lengths)).toBeGreaterThanOrEqual(small.length);
    const shrink = new LimitedFile(large, 1000, { chunk: 4 });
    await replaceContent(shrink, large, small);
    expect(shrink.lengths.at(-1)).toBe(small.length);
    expect(Math.min(...shrink.lengths.slice(0, -1))).toBe(large.length);
  });

  it('途中で容量が尽きたら、元の内容と長さへ戻して投げる', async () => {
    const file = new LimitedFile(small, 64);
    await expect(replaceContent(file, small, large)).rejects.toThrow('ENOSPC');
    expect(file.bytes.equals(small)).toBe(true);
    expect(Math.min(...file.lengths)).toBe(small.length);
    // 増える分を確保できるまで、元の範囲には一度も書かない
    expect(Math.min(...file.positions)).toBeGreaterThanOrEqual(small.length);
  });

  it('同期に対応しないファイルシステムでも置き換える', async () => {
    const file = new LimitedFile(small, 1000, { failSync: { code: 'EINVAL' } });
    await replaceContent(file, small, large);
    expect(file.bytes.equals(large)).toBe(true);
  });

  // 増やすときの同期は、1回目が末尾の確保の後、2回目が元の範囲の上書きの後
  it.each([
    ['増やす: 末尾の確保の確定', small, large, { failSync: { code: 'ENOSPC', call: 1 } }],
    ['増やす: 上書きの確定', small, large, { failSync: { code: 'EDQUOT', call: 2 } }],
    ['増やす: 上書きの始め', small, large, { failWriteAt: 0 }],
    ['増やす: 上書きの途中', small, large, { chunk: 4, failWriteAt: 4 }],
    ['縮める: 上書きの途中', large, small, { chunk: 4, failWriteAt: 4 }],
    ['縮める: 上書きの確定', large, small, { failSync: { code: 'EDQUOT', call: 1 } }],
  ])('%sで失敗したら、元の内容へ戻して投げる', async (_name, before, after, options) => {
    const file = new LimitedFile(before, 1000, options);
    await expect(replaceContent(file, before, after)).rejects.toThrow(/^(ENOSPC|EDQUOT)/);
    expect(file.bytes.equals(before)).toBe(true);
    expect(Math.min(...file.lengths)).toBeGreaterThanOrEqual(before.length);
  });

  it('元へ返せなければ、確かめるよう伝えて投げる', async () => {
    const file = new LimitedFile(small, 64);
    file.truncate = () => Promise.reject(new Error('EIO'));
    await expect(replaceContent(file, small, large)).rejects.toThrow(
      /ENOSPC.*元の内容へ返せませんでした.*EIO/,
    );
  });

  it('長さを戻せなくても、上書きした範囲は元の内容へ返す', async () => {
    const file = new LimitedFile(small, 1000, { chunk: 4, failWriteAt: 4 });
    file.truncate = () => Promise.reject(new Error('EIO'));
    await expect(replaceContent(file, small, large)).rejects.toThrow('元の内容へ返せませんでした');
    expect(file.bytes.subarray(0, small.length).equals(small)).toBe(true);
  });
});
