import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'release-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function setVersion(version: string): void {
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'x', version }));
  writeFileSync(
    join(dir, 'package-lock.json'),
    JSON.stringify({ name: 'x', version, packages: { '': { version } } }),
  );
}
function run(script: string, ...args: string[]): number | null {
  return spawnSync(process.execPath, [resolve('scripts', script), ...args], { cwd: dir }).status;
}
function read(file: string): { version: string; packages: Record<string, { version: string }> } {
  return JSON.parse(readFileSync(join(dir, file), 'utf8'));
}

describe('版の上げ方', () => {
  it.each([
    [[], '2.0.9', '2.0.10'],
    [['minor'], '2.0.9', '2.1.0'],
  ])('%j で %s を %s にする', (args, from, to) => {
    setVersion(from);
    expect(run('bump-version.mjs', ...args)).toBe(0);
    expect(read('package.json').version).toBe(to);
    expect(read('package-lock.json').version).toBe(to);
    expect(read('package-lock.json').packages['']?.version).toBe(to);
  });

  it.each([
    ['日付で採番した旧版', '2026.1230.2', []],
    ['知らない上げ方', '2.0.0', ['major']],
  ])('%sは変えずに失敗する', (_name, from, args) => {
    setVersion(from);
    expect(run('bump-version.mjs', ...args)).not.toBe(0);
    expect(read('package.json').version).toBe(from);
  });
});

describe('公開するタグ', () => {
  it.each([
    ['v2.0.1', 0],
    ['v2.0.2', 1],
    ['2.0.1', 1],
    ['v2026.1230.1', 1],
    ['', 1],
  ])('版が2.0.1のとき、タグ「%s」の終了コードは%i', (tag, code) => {
    setVersion('2.0.1');
    expect(run('check-release-tag.mjs', tag)).toBe(code);
  });

  it('旧版の番号は、タグと同じでも公開しない', () => {
    setVersion('2026.1230.1');
    expect(run('check-release-tag.mjs', 'v2026.1230.1')).toBe(1);
  });
});
