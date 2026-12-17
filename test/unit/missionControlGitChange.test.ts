import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { nodeGitCommandRunner } from '../../src/orchestrator/worktree';
import { GitChangeController } from '../../src/view/missionControlGitChange';
import type { GitSelection } from '../../src/webview/missionControl/gitProtocol';

function fixture(unborn = false) {
  const root = mkdtempSync(join(tmpdir(), 'mc-git-'));
  const git = (...args: string[]): string =>
    execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', ...args], {
      cwd: root,
      env: {
        ...process.env,
        GIT_DIR: undefined,
        GIT_WORK_TREE: undefined,
        GIT_INDEX_FILE: undefined,
        GIT_COMMON_DIR: undefined,
      },
      encoding: 'utf8',
    }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  const write = (content: string): void => writeFileSync(join(root, 'same'), content);
  write('base');
  if (!unborn) {
    git('add', 'same');
    git('commit', '-qm', 'base');
  }
  const session = { cwd: root, session: {} };
  return { root, git, write, session };
}

function client(controller: GitChangeController, active: ReturnType<typeof fixture>['session']) {
  const watch = {};
  const run = (request: unknown) => controller.gitChange(watch, () => active, request);
  const preview = async (selection: GitSelection) => {
    const { token } = await run({ action: 'read' });
    return run({ action: 'preview', token, selection });
  };
  const apply = (token: string) => run({ action: 'apply', token });
  return { preview, apply };
}

it('同名ファイルの確認後に会話を変えたら両indexを保持し、選び直した先だけに適用する', async () => {
  const a = fixture();
  const root = mkdtempSync(join(tmpdir(), 'mc-linked-'));
  a.git('worktree', 'add', '-q', '-b', 'linked', root);
  const b = {
    root,
    session: { cwd: root, session: {} },
    git: (...args: string[]) => a.git('-C', root, ...args),
  };
  a.write('A');
  writeFileSync(join(root, 'same'), 'B');
  const controller = new GitChangeController(nodeGitCommandRunner, () => false);
  const first = client(controller, a.session),
    second = client(controller, b.session);
  const select = { op: 'stage', index: 0 } as const;
  const old = await first.preview(select);
  controller.cancel();
  const next = await second.preview(select);
  await expect(first.apply(old.token)).rejects.toThrow('選び直');
  await expect(second.apply(old.token)).rejects.toThrow('選び直');
  expect([a.git('show', ':same'), b.git('show', ':same')]).toEqual(['base', 'base']);
  expect(next.root).toBe(b.root);
  expect(next.repository).toBe(a.root);
  expect(next.preview?.diff).toContain('+B');
  expect((await second.apply(next.token)).staged[0]?.path).toBe('same');
  await expect(second.apply(next.token)).rejects.toThrow('選び直');
  expect([a.git('show', ':same'), b.git('show', ':same')]).toEqual(['base', 'B']);
  await first.apply((await first.preview(select)).token);
  expect([a.git('show', ':same'), b.git('show', ':same')]).toEqual(['A', 'B']);
  await expect(first.preview({ op: 'switch', branch: 'linked' })).rejects.toThrow('使用中');
});

it('部分ステージの確認後に同じ行数で内容が変わった場合と再起動後の実行を止める', async () => {
  const f = fixture();
  f.write('index');
  f.git('add', 'same');
  f.write('work');
  const c = client(new GitChangeController(nodeGitCommandRunner, () => false), f.session);
  const stage = { op: 'stage', index: 0 } as const;
  const before = await c.preview(stage);
  expect(before.unstaged[0]?.partial).toBe(true);
  f.write('next');
  await expect(c.apply(before.token)).rejects.toThrow('選び直');
  const second = await c.preview(stage);
  f.session.session = {};
  await expect(c.apply(second.token)).rejects.toThrow('選び直');
  expect(f.git('show', ':same')).toBe('index');
});

it('初回commit前も未追跡ファイルを単独でステージ・解除して作業内容を残す', async () => {
  const f = fixture(true);
  writeFileSync(join(f.root, '[a]'), 'literal');
  writeFileSync(join(f.root, 'a'), 'unrelated');
  const c = client(new GitChangeController(nodeGitCommandRunner, () => false), f.session);
  const before = await c.preview({ op: 'stage', index: 0 });
  expect(before.preview?.diff).toContain('+literal');
  await c.apply(before.token);
  expect(f.git('ls-files')).toBe('[a]');
  await c.apply((await c.preview({ op: 'unstage', index: 0 })).token);
  expect(f.git('ls-files')).toBe('');
  expect(readFileSync(join(f.root, '[a]'), 'utf8')).toBe('literal');
});

it('改名の両端をまとめて解除する', async () => {
  const f = fixture();
  f.git('mv', 'same', 'new name');
  const c = client(new GitChangeController(nodeGitCommandRunner, () => false), f.session);
  const before = await c.preview({ op: 'unstage', index: 0 });
  expect(before.staged[0]).toMatchObject({ path: 'new name', from: 'same' });
  await c.apply(before.token);
  expect(f.git('ls-files')).toBe('same');
  expect(readFileSync(join(f.root, 'new name'), 'utf8')).toBe('base');
});

it('作成と切り替え、未保存時の拒否、競合時の作業内容保持', async () => {
  const f = fixture();
  let dirty = false;
  const c = client(new GitChangeController(nodeGitCommandRunner, () => dirty), f.session);
  const create = await c.preview({ op: 'create', branch: 'topic' });
  expect((await c.apply(create.token)).branch).toBe('topic');
  f.write('topic');
  f.git('commit', '-qam', 'topic');
  const select = { op: 'switch', branch: 'main' } as const;
  dirty = true;
  await expect(c.apply((await c.preview(select)).token)).rejects.toThrow('未保存');
  dirty = false;
  expect((await c.apply((await c.preview(select)).token)).branch).toBe('main');
  f.write('local');
  const conflict = await c.preview({ op: 'switch', branch: 'topic' });
  await expect(c.apply(conflict.token)).rejects.toThrow('競合');
  expect(f.git('branch', '--show-current')).toBe('main');
  expect(f.git('show', ':same')).toBe('base');
  expect(readFileSync(join(f.root, 'same'), 'utf8')).toBe('local');
});

it('実行直前の差分再取得中に選択が変わっても書き込まない', async () => {
  const f = fixture();
  f.write('change');
  let cancelOnDiff = false;
  const controller: GitChangeController = new GitChangeController(
    {
      run(args, cwd, options) {
        if (cancelOnDiff && args.includes('diff')) controller.cancel();
        return nodeGitCommandRunner.run(args, cwd, options);
      },
    },
    () => false,
  );
  const c = client(controller, f.session);
  const preview = await c.preview({ op: 'stage', index: 0 });
  cancelOnDiff = true;
  await expect(c.apply(preview.token)).rejects.toThrow('選び直');
  expect(f.git('show', ':same')).toBe('base');
});

it('スレッドの作業場所を確認できなければ、確認済みのステージも実行しない', async () => {
  const f = fixture();
  f.write('changed');
  let matches = true;
  const active = { ...f.session, verify: async () => matches };
  const c = client(new GitChangeController(nodeGitCommandRunner, () => false), active);
  const { token } = await c.preview({ op: 'stage', index: 0 });
  matches = false;
  await expect(c.apply(token)).rejects.toThrow('選び直');
  expect(f.git('show', ':same')).toBe('base');
  expect(readFileSync(join(f.root, 'same'), 'utf8')).toBe('changed');
});

it('会話に追加したリポジトリだけをGit操作の対象に選べる（Issue #2420）', async () => {
  const a = fixture();
  const b = fixture();
  const other = fixture();
  b.write('B edited');
  const controller = new GitChangeController(nodeGitCommandRunner, () => false);
  const active = { cwd: a.root, session: {}, roots: [{ path: b.root, access: 'write' as const }] };
  const watch = {};
  const run = (request: unknown) => controller.gitChange(watch, () => active, request);
  const base = await run({ action: 'read' });
  expect(base.root).toBe(realpathSync(a.root));
  expect(base.choices).toEqual([realpathSync(a.root), realpathSync(b.root)]);
  const chosen = await run({ action: 'read', root: b.root });
  expect(chosen.root).toBe(realpathSync(b.root));
  expect(chosen.unstaged.map((f) => f.path)).toEqual(['same']);
  await expect(run({ action: 'read', root: other.root })).rejects.toThrow('この会話にありません');
});

it('読み取り専用に指定したリポジトリは表示だけでき、Git操作は断る（Issue #2420）', async () => {
  const a = fixture();
  const b = fixture();
  b.write('B edited');
  const controller = new GitChangeController(nodeGitCommandRunner, () => false);
  const active = { cwd: a.root, session: {}, roots: [{ path: b.root, access: 'read' as const }] };
  const run = (request: unknown) => controller.gitChange({}, () => active, request);
  const screen = await run({ action: 'read', root: b.root });
  expect(screen.root).toBe(realpathSync(b.root));
  await expect(
    run({
      action: 'preview',
      token: screen.token,
      root: b.root,
      selection: { op: 'stage', index: 0 },
    }),
  ).rejects.toThrow('読み取り専用');
  expect(b.git('diff', '--cached', '--name-only')).toBe('');
});
