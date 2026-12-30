/** 許可の前の差分と、会話の全変更の中身。 */
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { describeCall } from '../../src/core/adapters/antigravityItems';
import { describeTool } from '../../src/core/adapters/claudeTools';
import { describeItem, toPermission } from '../../src/core/adapters/codexItems';
import { readChanges } from '../../src/core/changeList';
import { applyEdit, pathsOf, previewEdits, type Edit } from '../../src/core/edits';
import { readBase, takeBase, type Base } from '../../src/core/snapshot';
import type { Item } from '../../src/shared/model';
import { parseFromChat, parseFromNow } from '../../src/shared/parse';
import { FAKE_KEY, temporaryDir } from './helpers';

let work: string;
beforeEach(() => {
  work = temporaryDir();
});
function write(name: string, text: string | Buffer): void {
  const path = join(work, name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}
const git = (...args: string[]): string =>
  execFileSync('git', args, { cwd: work, encoding: 'utf8' }).trim();
const patch = (before: string, diff: string): string | undefined =>
  applyEdit(before, { path: 'a', change: { kind: 'patch', diff } });

describe('変更を当てる', () => {
  it('離れた2か所の差分を当て、間と後ろの行を残す', () => {
    const before = Array.from({ length: 20 }, (_, i) => `line ${i + 1}\n`).join('');
    const first = '@@ -1,3 +1,3 @@\n line 1\n-line 2\n+two\n line 3\n';
    const second = '@@ -17,3 +17,3 @@\n line 17\n-line 18\n+eighteen\n line 19\n';
    const after = before.replace('line 2\n', 'two\n').replace('line 18', 'eighteen');
    expect(patch(before, first + second)).toBe(after);
  });

  it.each([
    ['行を足すだけ', 'a\nb\n', '@@ -1,0 +2 @@\n+x\n', 'a\nx\nb\n'],
    ['空のファイルに足す', '', '@@ -0,0 +1,2 @@\n+x\n+y\n', 'x\ny\n'],
    ['全部の行を消す', 'a\n', '@@ -1 +0,0 @@\n-a\n', ''],
    ['記号で始まる行', '-- a\n', '@@ -1 +1 @@\n--- a\n+++ b\n', '++ b\n'],
    ['CRLF', 'a\r\nb\r\n', '@@ -2 +2 @@\n-b\r\n+c\r\n', 'a\r\nc\r\n'],
    ['最後の改行を足す', 'a', '@@ -1 +1 @@\n-a\n\\ No newline at end of file\n+a\n', 'a\n'],
    ['最後の改行を消す', 'a\n', '@@ -1 +1 @@\n-a\n+a\n\\ No newline at end of file\n', 'a'],
    ['最後の改行が無いまま', 'a\nb', '@@ -1 +1 @@\n-a\n+x\n', 'x\nb'],
  ])('%s', (_, before, diff, after) => {
    expect(patch(before, diff)).toBe(after);
  });

  it.each([
    ['行の中身が違う', 'z\n', '@@ -1 +1 @@\n-a\n+b\n'],
    ['行が足りない', 'a\n', '@@ -5 +5 @@\n-a\n+b\n'],
    ['途中で切れている', 'a\nb\n', '@@ -1,2 +1,2 @@\n-a\n+x'],
  ])('%s差分は、当てずに断る', (_, before, diff) => {
    expect(() => patch(before, diff)).toThrow();
  });

  it('置き換えは順に当て、指定があるときだけ全部を替え、`$`を記号として扱わない', () => {
    const replace = (...parts: { from: string; to: string; isAll?: boolean }[]) =>
      applyEdit('a a b', { path: 'a', change: { kind: 'replace', parts } });
    expect(replace({ from: 'a', to: '$&' })).toBe('$& a b');
    expect(replace({ from: 'a', to: '$&', isAll: true })).toBe('$& $& b');
    expect(replace({ from: 'b', to: 'c' }, { from: 'c', to: 'd' })).toBe('a a d');
    expect(() => replace({ from: 'x', to: 'y' })).toThrow('合わない');
  });

  it('改行がCRLFのファイルにも、LFで示された置き換えを当て、CRLFのまま残す', () => {
    const parts = [{ from: 'b\nc', to: 'x\ny' }];
    const edit: Edit = { path: 'a', change: { kind: 'replace', parts } };
    expect(applyEdit('a\r\nb\r\nc\r\n', edit)).toBe('a\r\nx\r\ny\r\n');
  });

  it('変えた後の全文を作れない変更は、理由を出す', () => {
    write('a.ipynb', '{}');
    const edits: Edit[] = [{ path: 'a.ipynb', change: { kind: 'unknown', reason: 'セル' } }];
    expect(previewEdits(edits, work)).toEqual([{ path: join(work, 'a.ipynb'), problem: 'セル' }]);
  });

  it('今のファイルから前と後を作り、認証情報を伏せる。見せられない物は理由にする', () => {
    write('a.txt', `${FAKE_KEY}\nold\n`);
    write('b.bin', Buffer.from([1, 0, 2]));
    write('big.txt', 'x'.repeat(2 * 1024 * 1024 + 1));
    mkdirSync(join(work, 'dir'));
    const to = (path: string): Edit => ({ path, change: { kind: 'write', content: 'new\n' } });
    const parts = [{ from: 'old', to: 'new' }];
    const replaced: Edit = { path: 'a.txt', change: { kind: 'replace', parts } };
    const gone: Edit = { path: join(work, 'a.txt'), change: { kind: 'delete' } };
    const rest = ['sub/new.txt', 'b.bin', 'big.txt', 'dir'].map(to);
    const [edited, removed, added, ...bad] = previewEdits([replaced, gone, ...rest], work);
    expect(edited?.before).toMatch(/old\n$/);
    expect(edited?.after).toMatch(/new\n$/);
    expect(JSON.stringify([edited, removed])).not.toContain(FAKE_KEY);
    expect(removed).not.toHaveProperty('after');
    expect(added).toEqual({ path: join(work, 'sub/new.txt'), after: 'new\n' });
    const reasons = ['文字のファイルではない', '2MBより大きい', 'ふつうのファイルではない'];
    expect(bad.map(({ problem }) => problem)).toEqual(reasons);
  });
});

describe('CLIごとの変更の形', () => {
  const written = [{ path: '/w/a', change: { kind: 'write', content: 'x' } }];

  it('Claude Code', () => {
    const input = { file_path: '/w/a', old_string: 'a', new_string: 'b', replace_all: true };
    const parts = [{ from: 'a', to: 'b', isAll: true }];
    const replaced = [{ path: '/w/a', change: { kind: 'replace', parts } }];
    expect(describeTool('Edit', input, '/w').edits).toEqual(replaced);
    expect(describeTool('Write', { file_path: '/w/a', content: 'x' }, '/w').edits).toEqual(written);
    const many = { file_path: '/w/a', edits: [input] };
    expect(describeTool('MultiEdit', many, '/w').edits).toEqual(replaced);
    const cell = describeTool('NotebookEdit', { notebook_path: '/w/a.ipynb' }, '/w');
    expect(cell.edits).toMatchObject([{ path: '/w/a.ipynb', change: { kind: 'unknown' } }]);
    expect(describeTool('Bash', { command: 'ls' }, '/w')).not.toHaveProperty('edits');
  });

  it('Antigravity', () => {
    const args = { Path: '/w/a', Edits: [{ Target: 'a', Replacement: 'b' }] };
    const parts = [{ from: 'a', to: 'b' }];
    const replaced = [{ path: '/w/a', change: { kind: 'replace', parts } }];
    expect(describeCall('edit_file', args, '/w').edits).toEqual(replaced);
    const file = { Path: '/w/a', Content: 'x' };
    expect(describeCall('write_file', file, '/w').edits).toEqual(written);
    expect(describeCall('read_file', { Path: '/w/a' }, '/w')).not.toHaveProperty('edits');
  });

  it('Codex', () => {
    const diff = '@@ -1 +1 @@\n-a\n+b\n';
    const changes = [
      { path: '/w/new', kind: { type: 'add' }, diff: 'x\n' },
      { path: '/w/gone', kind: { type: 'delete' }, diff: 'x\n' },
      { path: '/w/a', kind: { type: 'update', move_path: '/w/b' }, diff },
    ];
    const item = { type: 'fileChange', changes };
    const edits = [
      { path: '/w/new', change: { kind: 'write', content: 'x\n' } },
      { path: '/w/gone', change: { kind: 'delete' } },
      { path: '/w/a', moveTo: '/w/b', change: { kind: 'patch', diff } },
    ];
    expect(describeItem(item, '/w')?.edits).toEqual(edits);
    expect(toPermission('item/fileChange/requestApproval', {}, item, '/w')?.edits).toEqual(edits);
    const paths = ['/w/new', '/w/gone', '/w/a', '/w/b'];
    expect(pathsOf(describeItem(item, '/w')?.edits)).toEqual({ paths });
  });
});

const tool = (...paths: string[]): Item => ({
  ...{ id: paths.join(), kind: 'tool', title: 'Edit', status: 'done' },
  paths,
});
async function names(base: Base, items: Item[] = []): Promise<string[]> {
  const { files } = await readChanges(base, items, work);
  return files.map(({ name, kind, isByTool }) => `${name} ${kind}${isByTool ? ' 道具' : ''}`);
}

describe('会話の始めの控え', () => {
  const EDITED = '1\n2\n3\n索引に入れていない\n';
  beforeEach(() => {
    git('init', '-q');
    write('.gitignore', '*.log\n');
    write('kept.txt', 'kept\n');
    write('edited.txt', '1\n2\n3\n');
    write('moved.txt', 'long enough to be found as moved\n'.repeat(5));
    git('add', '.');
    write('edited.txt', EDITED);
    write('untracked.txt', 'x\n');
  });

  it('利用者のファイルと索引を変えず、フックを動かさず、専用の参照だけを足す', async () => {
    const look = () => [git('status', '--porcelain'), git('ls-files', '-s')];
    const index = () => readFileSync(join(work, '.git/index'));
    const [seen, kept] = [look(), index()];
    for (const name of ['post-index-change', 'reference-transaction']) {
      write(`.git/hooks/${name}`, `#!/bin/sh\ntouch '${join(work, 'hooked.log')}'\n`);
      execFileSync('chmod', ['+x', join(work, '.git/hooks', name)]);
    }
    const base = await takeBase(work, 'c1', false);
    expect(base).toMatchObject({ commit: git('show-ref', '-s') });
    expect(git('for-each-ref', '--format=%(refname)')).toBe('refs/agent-sessions/c1');
    const objects = git('count-objects');
    write('edited.txt', '新しい中身\n');
    expect(await names(base)).toEqual(['edited.txt changed']);
    expect(git('count-objects')).toBe(objects);
    expect(index()).toEqual(kept);
    expect(existsSync(join(work, 'hooked.log'))).toBe(false);
    write('edited.txt', EDITED);
    expect(look()).toEqual(seen);
  });

  it('道具の記録に無い変更も出し、道具で変えた物と分ける', async () => {
    git('config', 'diff.renames', 'false'); // 利用者の設定に関わらず、移動を見つける
    const base = await takeBase(work, 'c1', false);
    write('edited.txt', '1\n');
    write('日本語 の.txt', '新しい\n');
    renameSync(join(work, 'moved.txt'), join(work, 'to.txt'));
    rmSync(join(work, 'untracked.txt'));
    write('made.log', '道具で作った');
    write('command.log', 'コマンドで作った');
    const items = [tool(join(work, 'edited.txt')), tool('made.log', 'kept.txt')];
    const wanted = [
      'edited.txt changed 道具',
      'made.log unknown 道具',
      'to.txt moved',
      'untracked.txt deleted',
      '日本語 の.txt added',
    ];
    expect((await names(base, items)).sort()).toEqual(wanted.sort());
    const { files, notes } = await readChanges(base, items, work);
    expect(files.find(({ kind }) => kind === 'moved')?.from).toEqual({
      ...{ path: join(work, 'moved.txt'), name: 'moved.txt' },
    });
    expect(notes.join()).toContain('Gitが無視するファイル');
    expect(notes.join()).toContain('別の会話');
  });

  it('失敗した道具の変更は数えず、番号の順に並べる', async () => {
    const base = await takeBase(work, 'c1', false);
    write('failed.log', 'x');
    for (const name of ['a10', 'a9']) write(name, 'x');
    const failed = { ...tool('failed.log'), status: 'failed' } as Item;
    expect(await names(base, [failed])).toEqual(['a9 added', 'a10 added']);
  });

  it('リンクの先のフォルダーで始めた会話でも、道具で変えた物と分かる', async () => {
    const link = join(temporaryDir(), 'link');
    symlinkSync(work, link);
    const base = await takeBase(link, 'c1', false);
    write('kept.txt', 'x\n');
    const { files } = await readChanges(base, [tool(join(link, 'kept.txt'))], link);
    expect(files).toMatchObject([{ name: 'kept.txt', isByTool: true, canDiff: true }]);
  });

  it('起動元のGitの環境変数に引きずられず、会話のリポジトリを見る', async () => {
    vi.stubEnv('GIT_DIR', join(temporaryDir(), 'none'));
    onTestFinished(() => void vi.unstubAllEnvs());
    expect(await takeBase(work, 'c1', false)).toHaveProperty('commit');
  });

  it('コミットした後も、会話の始めからの変更を出す', async () => {
    const base = await takeBase(work, 'c1', false);
    write('edited.txt', '1\n');
    git('add', '.');
    git('-c', 'user.name=a', '-c', 'user.email=a@example.com', 'commit', '-qm', 'x');
    expect(await names(base)).toEqual(['edited.txt changed']);
  });

  it('始めの中身を、索引に入れていない分も含めて返す。文字でなければ断る', async () => {
    write('b.bin', Buffer.from([1, 0, 2]));
    const base = await takeBase(work, 'c1', false);
    if ('problem' in base) throw new Error(base.problem);
    write('edited.txt', '1\n');
    expect(await readBase(base, 'edited.txt')).toBe(EDITED);
    await expect(readBase(base, 'b.bin')).rejects.toThrow('文字のファイルではない');
  });

  it('始めの中身は、作業場所に置くときの改行で返す', async () => {
    write('.gitattributes', '*.txt text eol=crlf\n');
    write('crlf.txt', 'a\r\n');
    const base = await takeBase(work, 'c1', false);
    if ('problem' in base) throw new Error(base.problem);
    expect(await readBase(base, 'crlf.txt')).toBe('a\r\n');
  });

  it('索引に入れた直後に、同じ大きさで変えたファイルも見落とさない', async () => {
    // Gitは時刻を秒で比べる。索引と書き換えを同じ秒に収め、次の秒に控えを取る
    const untilNext = () => new Promise((done) => setTimeout(done, 1005 - (Date.now() % 1000)));
    await untilNext();
    write('kept.txt', 'aaaa\n');
    git('add', 'kept.txt');
    write('kept.txt', 'bbbb\n');
    await untilNext();
    const base = await takeBase(work, 'c1', false);
    if ('problem' in base) throw new Error(base.problem);
    expect(await readBase(base, 'kept.txt')).toBe('bbbb\n');
  });

  it('下のフォルダーで始めた会話でも、リポジトリ全体の変更を出す', async () => {
    mkdirSync(join(work, 'sub'));
    const base = await takeBase(join(work, 'sub'), 'c1', true);
    write('kept.txt', 'x\n');
    const { files, notes } = await readChanges(base, [], join(work, 'sub'));
    expect(files).toMatchObject([{ kind: 'changed', canDiff: true }]);
    expect(notes[0]).toContain('前からある会話');
  });

  it('リポジトリの外を道具で変えたら、変更前は分からないと出す', async () => {
    const outside = join(temporaryDir(), 'o.txt');
    writeFileSync(outside, 'x');
    const { files } = await readChanges(await takeBase(work, 'c1', false), [tool(outside)], work);
    expect(files).toMatchObject([{ name: outside, canDiff: false, isByTool: true }]);
  });

  it('中にある別のリポジトリを道具で変えても、一覧の全部を読めなくしない', async () => {
    const inner = join(work, 'inner');
    mkdirSync(inner);
    execFileSync('git', ['init', '-q'], { cwd: inner });
    const who = ['-c', 'user.name=a', '-c', 'user.email=a@localhost'];
    execFileSync('git', [...who, 'commit', '-q', '--allow-empty', '-m', 'x'], { cwd: inner });
    git('-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', './inner', 'sub');
    const base = await takeBase(work, 'a', false);
    write('sub/x.txt', 'x\n');
    write('kept.txt', 'changed\n');
    const { files, notes } = await readChanges(base, [tool('sub/x.txt')], work);
    expect(files.map(({ name, canDiff }) => [name, canDiff])).toEqual([
      ['kept.txt', true],
      ['sub/x.txt', false],
    ]);
    expect(notes.join()).toContain('中にある別のリポジトリ');
  });

  it('比べられなければ、0件にせず理由を投げる', async () => {
    const base = await takeBase(work, 'c1', false);
    rmSync(join(work, '.git'), { recursive: true });
    expect(statSync(work).isDirectory()).toBe(true);
    await expect(readChanges(base, [], work)).rejects.toThrow();
  });
});

it('Gitで管理していなければ、道具で変えた物だけを、理由と一緒に出す', async () => {
  write('a.txt', 'x');
  const base = await takeBase(work, 'c1', false);
  const { files, notes, isPartial } = await readChanges(base, [tool('a.txt')], work);
  expect(isPartial).toBe(true);
  expect(files).toMatchObject([{ name: 'a.txt', canDiff: false }]);
  expect(notes.join()).toContain('Gitで管理していない');
  expect(notes.join()).toContain('コマンドによる変更');
});

it.each([-1, 0.5, '0', undefined])('画面から届いた番号が%sなら、受け付けない', (index) => {
  const message = { type: 'openEdit', key: 'k', itemId: 'p', index };
  expect([parseFromChat(message), parseFromNow(message)]).toEqual([undefined, undefined]);
  expect(parseFromChat({ ...message, index: 1 })).toMatchObject({ index: 1 });
  expect(parseFromNow({ ...message, index: 1 })).toMatchObject({ index: 1 });
});
