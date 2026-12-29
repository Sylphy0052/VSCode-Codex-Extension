import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { env } from 'node:process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

let bin: string;
beforeEach(() => {
  bin = mkdtempSync(join(tmpdir(), 'check-'));
});
afterEach(() => rmSync(bin, { recursive: true, force: true }));

/** npmの代わりに、呼ばれた名前を書き残し、`failing` だけ失敗するコマンドを置いて検査を走らせる。 */
function check(failing: string): { status: number | null; called: string[] } {
  const log = join(bin, 'called');
  writeFileSync(join(bin, 'npm'), `#!/bin/sh\necho "$3" >> '${log}'\n[ "$3" != '${failing}' ]\n`);
  chmodSync(join(bin, 'npm'), 0o755);
  const vars = Object.assign({}, env, { PATH: `${bin}${delimiter}${env['PATH']}` });
  const { status } = spawnSync('bash', ['scripts/check.sh'], { env: vars });
  const called = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').sort() : [];
  return { status, called };
}

describe('マージ前の検査', () => {
  it('全部通ったらビルドまで進む', () => {
    expect(check('')).toEqual({
      status: 0,
      called: ['build', 'format:check', 'lint', 'test', 'typecheck'],
    });
  });

  it.each(['format:check', 'lint', 'typecheck', 'test'])(
    '%sだけが落ちても失敗にし、ビルドしない',
    (name) => {
      const result = check(name);
      expect(result.status).not.toBe(0);
      expect(result.called).not.toContain('build');
    },
  );

  it('ビルドが落ちたら失敗にする', () => {
    expect(check('build').status).not.toBe(0);
  });
});
