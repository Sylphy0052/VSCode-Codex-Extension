import { describe, expect, it } from 'vitest';
import {
  findChangedAttachmentFiles,
  parseAttachmentFileStamps,
} from '../../src/view/missionControlAttachments';

describe('parseAttachmentFileStamps', () => {
  it('形の合う控えだけを受け付ける', () => {
    expect(parseAttachmentFileStamps([{ path: '/a.png', mtimeMs: 1, size: 2 }])).toEqual([
      { path: '/a.png', mtimeMs: 1, size: 2 },
    ]);
  });

  it('配列でない・件数超過・欠けた項目・空パス・NaNは不正として断る', () => {
    expect(parseAttachmentFileStamps('x')).toBeUndefined();
    expect(
      parseAttachmentFileStamps(
        Array.from({ length: 21 }, (_, i) => ({ path: `/${i}`, mtimeMs: 0, size: 0 })),
      ),
    ).toBeUndefined();
    expect(parseAttachmentFileStamps([null])).toBeUndefined();
    expect(parseAttachmentFileStamps([{ path: '', mtimeMs: 0, size: 0 }])).toBeUndefined();
    expect(parseAttachmentFileStamps([{ path: '/a', mtimeMs: NaN, size: 0 }])).toBeUndefined();
    expect(parseAttachmentFileStamps([{ path: '/a', mtimeMs: 0 }])).toBeUndefined();
  });
});

describe('findChangedAttachmentFiles', () => {
  const files = new Map([
    ['/same.png', { mtimeMs: 10, size: 100 }],
    ['/edited.png', { mtimeMs: 20, size: 100 }],
  ]);
  const statFile = (p: string): Promise<{ mtimeMs: number; size: number }> => {
    const info = files.get(p);
    return info === undefined ? Promise.reject(new Error('ENOENT')) : Promise.resolve(info);
  };

  it('更新・消失したファイルを返し、変わっていないものは返さない', async () => {
    const allowed = new Set(['/same.png', '/edited.png', '/gone.png']);
    const changed = await findChangedAttachmentFiles(
      [
        { path: '/same.png', mtimeMs: 10, size: 100 },
        { path: '/edited.png', mtimeMs: 10, size: 100 },
        { path: '/gone.png', mtimeMs: 10, size: 100 },
      ],
      allowed,
      statFile,
    );
    expect(changed).toEqual(['/edited.png', '/gone.png']);
  });

  it('選ばせていないパスは調べずに変わった扱いにする', async () => {
    let called = 0;
    const changed = await findChangedAttachmentFiles(
      [{ path: '/same.png', mtimeMs: 10, size: 100 }],
      new Set(),
      (p) => {
        called += 1;
        return statFile(p);
      },
    );
    expect(changed).toEqual(['/same.png']);
    expect(called).toBe(0);
  });
});
