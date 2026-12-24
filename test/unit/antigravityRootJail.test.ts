import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  createRootJail,
  findReadOnlyWrite,
  findRootJailProblem,
  rootJailArgs,
} from '../../src/antigravity/rootJail';
import type { RootGrant } from '../../src/session/rootGrants';

describe('読み取り専用のリポジトリを守る隔離（Issue #2420）', () => {
  it('全体を書けるまま重ね、その後で読み取り専用のルートだけを重ねる', () => {
    const args = rootJailArgs(['/ro/a', '/ro/b']);
    const pairs = (flag: string): string[][] =>
      args.flatMap((arg, i) => (arg === flag ? [[args[i + 1] ?? '', args[i + 2] ?? '']] : []));
    expect(pairs('--bind')).toEqual([
      ['/', '/'],
      ['/ro', '/ro'],
    ]);
    expect(pairs('--ro-bind')).toEqual([
      ['/ro/a', '/ro/a'],
      ['/ro/b', '/ro/b'],
    ]);
    // 後に書いた重ね方が勝つので、読み取り専用は全体より後でなければならない
    expect(args.indexOf('--ro-bind')).toBeGreaterThan(args.lastIndexOf('--bind'));
    // 仲介役のソケットを通した書き込みを防ぐため、/runは空にする
    expect(args.join(' ')).toContain('--tmpfs /run');
    expect(args).toContain('--die-with-parent');
    expect(args.at(-1)).toBe('--');
  });

  it('親を重ねるときも、空にした/runは元に戻さない', () => {
    const args = rootJailArgs(['/run/media/disk/repo', '/running/repo']);
    const bound = args.flatMap((arg, i) => (arg === '--bind' ? [args[i + 1]] : []));
    expect(bound).toEqual(['/', '/running']);
  });
});

describe('読み取り専用のルートへの書き込みの判定（Issue #2420）', () => {
  let dir: string;
  let grants: RootGrant[];
  let editable: string;
  let readOnly: string;
  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'agy-rootjail-')));
    editable = join(dir, 'editable');
    readOnly = join(dir, 'readonly');
    mkdirSync(editable);
    mkdirSync(readOnly);
    symlinkSync(readOnly, join(editable, 'link'));
    grants = [
      { realPath: editable, access: 'write' },
      { realPath: readOnly, access: 'read' },
    ];
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const request = (kind: unknown, ...paths: unknown[]) => ({
    toolCall: { kind, locations: paths.map((path) => ({ path })) },
  });

  it('編集・削除・移動の書き込み先が読み取り専用のルートの中なら、その実パスを返す', () => {
    for (const kind of ['edit', 'delete', 'move'])
      expect(findReadOnlyWrite(request(kind, join(readOnly, 'f')), dir, grants)).toBe(
        join(readOnly, 'f'),
      );
  });

  it('リンクを経由した書き込み先と、作業フォルダーからの相対パスも実パスで照合する', () => {
    expect(findReadOnlyWrite(request('edit', join(editable, 'link', 'f')), dir, grants)).toBe(
      join(editable, 'link', 'f'),
    );
    expect(findReadOnlyWrite(request('edit', 'readonly/new/f'), dir, grants)).toBe(
      join(readOnly, 'new', 'f'),
    );
  });

  it('複数の書き込み先のうち1つでも読み取り専用側なら返す', () => {
    expect(
      findReadOnlyWrite(request('move', join(editable, 'f'), join(readOnly, 'g')), dir, grants),
    ).toBe(join(readOnly, 'g'));
  });

  it('編集もできる側・ルートの外・読み取り・書き込み先の無い要求は通す', () => {
    expect(findReadOnlyWrite(request('edit', join(editable, 'f')), dir, grants)).toBeUndefined();
    expect(findReadOnlyWrite(request('edit', join(dir, 'other')), dir, grants)).toBeUndefined();
    expect(findReadOnlyWrite(request('read', join(readOnly, 'f')), dir, grants)).toBeUndefined();
    expect(findReadOnlyWrite(request('execute', join(readOnly, 'f')), dir, grants)).toBeUndefined();
    expect(findReadOnlyWrite({}, dir, grants)).toBeUndefined();
    expect(
      findReadOnlyWrite({ toolCall: { kind: 'edit', locations: 'x' } }, dir, grants),
    ).toBeUndefined();
    expect(findReadOnlyWrite(request('edit', 1, ''), dir, grants)).toBeUndefined();
  });

  it('読み取り専用のルートが無ければ何も照合しない', () => {
    expect(
      findReadOnlyWrite(request('edit', join(readOnly, 'f')), dir, [grants[0] as RootGrant]),
    ).toBeUndefined();
  });
});

/** この環境で`bwrap`を動かせるか。動かせなければ実物での確認を飛ばす。 */
const canJail =
  process.platform === 'linux' &&
  spawnSync('bwrap', [...rootJailArgs([]), 'true'], { timeout: 5000 }).status === 0;

describe.runIf(canJail)(
  '実物のbwrapで、読み取り専用のルートへの書き込みを止める（Issue #2420）',
  () => {
    let dir: string;
    let editable: string;
    let readOnly: string;
    beforeEach(() => {
      dir = realpathSync(mkdtempSync(join(tmpdir(), 'agy-rootjail-real-')));
      editable = join(dir, 'editable');
      readOnly = join(dir, 'readonly');
      mkdirSync(editable);
      mkdirSync(readOnly);
      // 同じ名前のファイルを両方に置く（受入基準1）
      writeFileSync(join(editable, 'same.txt'), 'E');
      writeFileSync(join(readOnly, 'same.txt'), 'R');
      symlinkSync(readOnly, join(editable, 'link'));
    });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    const shell = (script: string) => {
      const { file, args } = createRootJail([readOnly]).wrap('sh', ['-c', script]);
      return spawnSync(file, args, { cwd: editable, timeout: 10000, encoding: 'utf8' });
    };

    it('編集もできる側は書けて、読み取り専用側は直接もリンク経由も書けない', () => {
      expect(shell('echo E2 > same.txt').status).toBe(0);
      expect(readFileSync(join(editable, 'same.txt'), 'utf8')).toBe('E2\n');
      for (const target of [join(readOnly, 'same.txt'), 'link/same.txt']) {
        const result = shell(`echo X > ${target}`);
        expect(result.status).not.toBe(0);
        expect(result.stderr).toMatch(/Read-only file system/u);
      }
      for (const script of [`rm ${join(readOnly, 'same.txt')}`, 'touch link/new.txt'])
        expect(shell(script).status).not.toBe(0);
      expect(readFileSync(join(readOnly, 'same.txt'), 'utf8')).toBe('R');
      expect(existsSync(join(readOnly, 'new.txt'))).toBe(false);
    });

    it('親フォルダーごと移して、同じパスに別のものを置くこともできない（Issue #2776）', () => {
      const parent = join(dir, 'parent');
      const nested = join(parent, 'nested');
      mkdirSync(nested, { recursive: true });
      writeFileSync(join(nested, 'record'), 'R');
      const { file, args } = createRootJail([nested]).wrap('sh', [
        '-c',
        `mv ${dir} ${dir}-moved; mv ${parent} ${parent}-moved; mkdir -p ${nested}; echo X > ${nested}/record; echo O > ${parent}/other`,
      ]);
      spawnSync(file, args, { cwd: editable, timeout: 10000 });
      expect(existsSync(`${dir}-moved`)).toBe(false);
      expect(existsSync(`${parent}-moved`)).toBe(false);
      expect(readFileSync(join(nested, 'record'), 'utf8')).toBe('R');
      // 守る場所の隣には、今まで通り書ける
      expect(readFileSync(join(parent, 'other'), 'utf8')).toBe('O\n');
    });

    it('隔離を使えるかの確認は、使えれば何も返さず、使えなければbwrapのエラーを添えて返す', async () => {
      await expect(findRootJailProblem([readOnly])).resolves.toBeUndefined();
      const problem = await findRootJailProblem([join(dir, 'missing')]);
      expect(problem).toMatch(
        /^読み取り専用のリポジトリを守る隔離（bwrap）を起動できません（.+）$/u,
      );
      expect(problem).toContain(join(dir, 'missing'));
    });

    it('隔離の外（ルートの外の一時フォルダー）には今まで通り書ける', () => {
      expect(shell(`echo O > ${join(dir, 'outside.txt')}`).status).toBe(0);
      expect(readFileSync(join(dir, 'outside.txt'), 'utf8')).toBe('O\n');
    });
  },
);
