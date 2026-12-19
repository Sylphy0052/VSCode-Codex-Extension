import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createReviewJail, findJailProblem } from '../../src/antigravity/reviewJail';

// `bwrap`は実物を使わず、PATHに置いたダミーで起動の成否だけを変える
describe.runIf(process.platform === 'linux')('Antigravityの隔離の用意（Issue #2636）', () => {
  let root: string;
  let home: string;
  let state: string;
  let cwd: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'agy-jail-'));
    home = join(root, 'home');
    state = join(home, '.gemini', 'antigravity-cli');
    cwd = join(root, 'work');
    mkdirSync(state, { recursive: true });
    mkdirSync(cwd);
    mkdirSync(join(root, 'bin'));
    writeFileSync(join(state, 'settings.json'), '{}');
    vi.stubEnv('PATH', join(root, 'bin'));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });
  const fakeBwrap = (code: number): void => {
    const file = join(root, 'bin', 'bwrap');
    writeFileSync(file, `#!/bin/sh\nexit ${code}\n`);
    chmodSync(file, 0o755);
  };

  it('隔離の中でコマンドが動けば使える。確かめるだけでは置き場を変えない', async () => {
    fakeBwrap(0);
    await expect(findJailProblem(home, cwd)).resolves.toBeUndefined();
    expect(readdirSync(state)).toEqual(['settings.json']);
  });

  it('bwrapが無い場合と起動できない場合を、別の理由にする', async () => {
    await expect(findJailProblem(home, cwd)).resolves.toContain('見つからない');
    fakeBwrap(1);
    await expect(findJailProblem(home, cwd)).resolves.toContain('起動できない');
  });

  it('置き場か設定ファイルが無ければ使わない', async () => {
    fakeBwrap(0);
    rmSync(join(state, 'settings.json'));
    await expect(findJailProblem(home, cwd)).resolves.toContain('設定ファイルが無い');
    rmSync(state, { recursive: true });
    await expect(findJailProblem(home, cwd)).resolves.toContain('記録の置き場が無い');
  });

  it('作業フォルダーが書ける置き場の中なら隔離しない。名前が前方一致するだけの隣は使える', async () => {
    fakeBwrap(0);
    const inside = join(state, 'brain');
    mkdirSync(inside);
    for (const path of [state, inside]) {
      await expect(findJailProblem(home, path)).resolves.toContain('隔離できない');
    }
    const sibling = `${state}-work`;
    mkdirSync(sibling);
    await expect(findJailProblem(home, sibling)).resolves.toBeUndefined();
  });

  it('無い保護対象を先に作り、終わったら一時フォルダーを消す', async () => {
    const jail = createReviewJail(home, cwd);
    for (const name of ['bin', 'builtin', 'updater', 'mcp', 'skills']) {
      expect(existsSync(join(state, name))).toBe(true);
    }
    const { file, args } = jail.wrap('agy', ['acp']);
    expect(file).toBe('bwrap');
    expect(args.slice(-3)).toEqual(['--', 'agy', 'acp']);
    const tmp = args[args.indexOf('TMPDIR') + 1]!;
    expect(existsSync(tmp)).toBe(true);
    jail.dispose();
    await vi.waitFor(() => expect(existsSync(tmp)).toBe(false));
  });
});
