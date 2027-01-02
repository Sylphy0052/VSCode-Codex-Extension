/** 審査で、場所を調べる回数。Windowsのフォルダーをたどると遅いので、同じ場所は1回だけ調べる。 */
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { review } from '../../src/core/review/review';
import { temporaryDir } from './helpers';

vi.mock('node:fs', async (original) => {
  const real = await original<typeof import('node:fs')>();
  return { ...real, lstatSync: vi.fn(real.lstatSync) };
});

it('1回の審査では、同じ場所を1度しか調べない。次の審査では調べ直す', () => {
  const work = temporaryDir();
  const command = Array(50).fill('cat a && echo x >> a && rm a').join('\n');
  const count = (): number =>
    vi.mocked(lstatSync).mock.calls.filter(([path]) => path === join(work, 'a')).length;
  review({ kind: 'command', command, isContained: false }, work, false);
  expect(count()).toBe(1);
  review({ kind: 'command', command, isContained: false }, work, false);
  expect(count()).toBe(2);
});
