import { mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { hasRules, readable, ruleFolders, sightOf } from '../../src/core/adapters/codexSight';
import { temporaryDir } from './helpers';

const put = (path: string): string => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, 'x');
  return path;
};
const isIn = (path: string, folder: string): boolean =>
  path === folder || path.startsWith(folder === sep ? sep : `${folder}${sep}`);
/** 並べた場所のどれかをたどれば、中身を読めるか。囲いは、リンクの先の実体を見せる。 */
const isShown = (places: readonly string[], path: string): boolean =>
  places.some((place) => isIn(path, place) || isIn(realpathSync(path), realpathSync(place)));

afterEach(() => vi.unstubAllEnvs());

describe.skipIf(process.platform === 'win32')('Codexの囲いの中から見せる場所', () => {
  const home = (): string => join(realpathSync(temporaryDir()), 'home', 'me');

  it('隠す物のほかは、隣の物も、よそのフォルダーも見せる', () => {
    const at = home();
    const shown = ['.gitconfig', '.config/git/ignore', '.config/gh-other/a', 'work/a.ts'];
    const hidden = ['.ssh/id', '.config/gh/hosts.yml', '.codex/auth.json'];
    [...shown, ...hidden].forEach((each) => put(join(at, each)));
    const places = readable([
      join(at, '.ssh'),
      join(at, '.config/gh'),
      join(at, '.codex/auth.json'),
    ]);
    for (const each of shown) expect([each, isShown(places, join(at, each))]).toEqual([each, true]);
    for (const each of hidden) {
      expect([each, isShown(places, join(at, each))]).toEqual([each, false]);
    }
    expect(places).toContain('/usr');
    // Codexが囲いの中に作る物を、外の物で上書きしない
    expect(places).not.toContain('/dev');
    expect(places).not.toContain('/proc');
    expect(places).not.toContain(sep);
  });

  it('隠す物か、その親へのリンクは見せない。ほかへのリンクは見せ、切れたリンクは飛ばす', () => {
    const at = home();
    put(join(at, '.ssh/id'));
    put(join(at, 'work/a.ts'));
    const link = (name: string, to: string): void => symlinkSync(to, join(at, name));
    link('keys', join(at, '.ssh'));
    link('key', join(at, '.ssh/id'));
    link('me', at);
    link('up', dirname(at));
    link('code', join(at, 'work'));
    link('gone', join(at, '無い'));
    const places = readable([join(at, '.ssh')]);
    const own = places.filter((each) => dirname(each) === at).map((each) => each.slice(at.length));
    expect(own.sort()).toEqual(['/code', '/work']);
  });

  it('隠す物がリンクなら、先の実体も見せない。まだ無い物も、後からできたときに見えない', () => {
    const at = home();
    const real = put(join(at, 'dotfiles/gh/hosts.yml'));
    put(join(at, 'dotfiles/vim/rc'));
    put(join(at, 'store/a'));
    mkdirSync(join(at, '.config'), { recursive: true });
    symlinkSync(join(at, 'dotfiles/gh'), join(at, '.config/gh'));
    symlinkSync(join(at, 'store'), join(at, '.cargo'));
    const places = readable([join(at, '.config/gh'), join(at, '.cargo/credentials')]);
    expect(isShown(places, real)).toBe(false);
    expect(isShown(places, join(at, 'dotfiles/vim/rc'))).toBe(true);
    expect(isShown(places, put(join(at, 'store/credentials')))).toBe(false);
    expect(isShown(places, join(at, 'store/a'))).toBe(true);
  });

  it('作業場所と一時フォルダーだけに書け、読む禁止は1つも書かない', () => {
    const { filesystem, isSealed } = sightOf('/work', [join(homedir(), '.ssh')], 'linux');
    expect(isSealed).toBe(false);
    expect(filesystem).toMatchObject({ ':minimal': 'read', '/work': 'write', ':tmpdir': 'write' });
    // 1つでもあると、許したコマンドも通信できない
    expect(Object.values(filesystem)).not.toContain('deny');
    expect(Object.keys(filesystem)).not.toContain(':root');
    const writes = Object.entries(filesystem).filter(([, how]) => how === 'write');
    expect(writes.map(([path]) => path).sort()).toEqual(['/work', ':slash_tmp', ':tmpdir']);
  });

  it.each([
    ['作業場所がホーム', homedir(), undefined, 'linux'],
    ['作業場所が隠す物そのもの', join(homedir(), '.ssh'), undefined, 'linux'],
    ['一時フォルダーの中に隠す物がある', '/work', homedir(), 'linux'],
    ['Linuxのほか', '/work', undefined, 'darwin'],
  ])('%sなら、読む禁止で隠す', (_, cwd, temp, platform) => {
    if (temp !== undefined) vi.stubEnv('TMPDIR', temp);
    const hidden = join(homedir(), '.ssh');
    const { filesystem, isSealed } = sightOf(cwd, [hidden], platform);
    expect(isSealed).toBe(true);
    expect(filesystem).toMatchObject({ ':root': 'read', [hidden]: 'deny' });
  });
});

describe('利用者の許可ルールの有無', () => {
  const layers = (...names: object[]): object[] => names.map((name) => ({ name, config: {} }));

  it('設定の層ごとの場所と、ホームと、作業場所を見る', () => {
    const [own, user, project, system] = [1, 2, 3, 4].map(temporaryDir) as [
      string,
      string,
      string,
      string,
    ];
    vi.stubEnv('CODEX_HOME', own);
    const folders = ruleFolders(
      layers(
        { type: 'sessionFlags' },
        { type: 'user', file: join(user, 'config.toml'), profile: null },
        { type: 'project', dotCodexFolder: project },
        { type: 'system', file: join(system, 'config.toml') },
      ),
      '/work',
    );
    expect(folders).toEqual(
      [own, '/work/.codex', user, project, system].map((folder) => join(folder, 'rules')),
    );
    expect(hasRules(folders)).toBe(false);
    for (const folder of [own, user, project, system]) {
      const path = put(join(folder, 'rules/default.rules'));
      expect(hasRules(folders)).toBe(true);
      rmSync(path);
      expect(hasRules(folders)).toBe(false);
    }
    put(join(own, 'rules/README.md'));
    expect(hasRules(folders)).toBe(false);
  });

  it('層を読めないか、置き場所が分からない層があれば、あるとみなす', () => {
    expect(hasRules(ruleFolders(undefined, '/work'))).toBe(true);
    expect(hasRules(ruleFolders(layers({ type: '知らない層' }), '/work'))).toBe(true);
  });
});
