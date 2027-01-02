import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { beforeEach, expect, it } from 'vitest';
import { registeredServers, UnreadableServers } from '../../src/core/adapters/antigravityServers';
import { temporaryDir } from './helpers';

let home: string;
let repo: string;
/** 作業場所。リポジトリの中のフォルダー。 */
let cwd: string;
beforeEach(() => {
  [home, repo] = [temporaryDir(), temporaryDir()];
  cwd = join(repo, 'packages', 'app');
  mkdirSync(cwd, { recursive: true });
  // worktreeの形
  writeFileSync(join(repo, '.git'), 'gitdir: /elsewhere');
});

const put = (path: string, text: string): string => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  return path;
};
const register = (folder: string, ...names: string[]): string =>
  put(
    join(folder, 'mcp_config.json'),
    JSON.stringify({ mcpServers: Object.fromEntries(names.map((name) => [name, {}])) }),
  );
const own = (): string => join(home, '.gemini', 'config');
const read = (at = cwd): string[] => [...registeredServers(at, home)].sort();

it('登録のファイルが無いか、空なら、登録なし', () => {
  expect(read()).toEqual([]);
  const path = put(join(own(), 'mcp_config.json'), '');
  expect(read()).toEqual([]);
  writeFileSync(path, '{}');
  expect(read()).toEqual([]);
});

it('利用者の登録と、作業場所からリポジトリの根元までの登録を読む。切ってある物も、起動されるので含める', () => {
  put(
    join(own(), 'mcp_config.json'),
    '{"mcpServers":{"mine":{"command":"x"},"off":{"command":"x","disabled":true}}}',
  );
  register(join(repo, '.agents'), 'a');
  register(join(repo, '.agent'), 'b');
  register(join(repo, 'packages', '_agents'), 'c');
  register(join(cwd, '_agent'), 'd');
  // 読まれない場所
  register(join(repo, '.gemini', 'config'), 'x');
  expect(read()).toEqual(['a', 'b', 'c', 'd', 'mine', 'off']);
  expect(read(repo)).toEqual(['a', 'b', 'mine', 'off']);
});

it('リポジトリの外では、作業場所のフォルダーだけを読む', () => {
  const outside = temporaryDir();
  const inner = join(outside, 'inner');
  // 中身の無い物は、リポジトリではない
  mkdirSync(join(outside, '.git'));
  register(join(outside, '.agents'), 'above');
  register(join(inner, '.agents'), 'here');
  expect(read(inner)).toEqual(['here']);
  writeFileSync(join(outside, '.git', 'HEAD'), 'ref: refs/heads/main');
  expect(read(inner)).toEqual(['above', 'here']);
});

it('プラグインの登録も読み、利用者が切ったプラグインは除く', () => {
  register(join(own(), 'plugins', 'one'), 'one');
  register(join(own(), 'plugins', 'two'), 'two');
  register(join(repo, '.agents', 'plugins', 'three'), 'three');
  register(join(repo, '.agents', 'plugins', 'four'), 'four');
  put(join(own(), 'plugins', 'README.md'), 'x');
  put(
    join(own(), 'config.json'),
    '{"plugins":{"two":{"enabled":false},"four":{"enabled":false},"one":{"enabled":true}}}',
  );
  expect(read()).toEqual(['one', 'three']);
});

it('一覧に書いた場所のプラグインも、一覧が引き継ぐ一覧も含めて読む', () => {
  register(join(repo, 'shared', 'p'), 'relative');
  register(join(home, 'kept', 'p'), 'from-home');
  const far = temporaryDir();
  register(join(far, 'p'), 'absolute');
  const more = put(
    join(far, 'plugins.json'),
    JSON.stringify({ entries: [{ path: far }], inherits: [{ path: join(far, 'plugins.json') }] }),
  );
  put(
    join(repo, '.agents', 'plugins.json'),
    JSON.stringify({
      entries: [{ path: 'shared' }, { path: '~/kept' }, { path: 'nothing' }],
      inherits: [{ path: more }],
    }),
  );
  expect(read()).toEqual(['absolute', 'from-home', 'relative']);
});

it.each(['{"mcpServers":{"a":{"env":{"K":"hidden-word"}}', '[]', '{"mcpServers":["a"]}'])(
  '壊れていれば（%s）、中身を見せずに、確かめられないと投げる',
  (written) => {
    const path = put(join(own(), 'mcp_config.json'), written);
    let thrown: unknown;
    try {
      read();
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(UnreadableServers);
    expect(thrown).toMatchObject({ path });
    expect(String(thrown)).not.toContain('hidden-word');
  },
);

it('ファイルがあるのに読めないときも、登録なしとはみなさない', () => {
  mkdirSync(join(own(), 'mcp_config.json'), { recursive: true });
  expect(() => read()).toThrow(UnreadableServers);
});
