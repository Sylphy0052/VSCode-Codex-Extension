/**
 * セカンドオピニオンで送る差分のファイルを選ぶ（Issue #2341）。実gitのリポジトリで確かめる。
 */

import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { __mock } from '../mocks/vscode';
import { initialChatState, type ChatState } from '../../src/appserver/chatState';
import type { LoopPlan, LoopStopReason } from '../../src/loop/loopController';
import type { Logger } from '../../src/log';
import type {
  TaskSession,
  TaskSessionHost,
  TaskSessionInput,
} from '../../src/orchestrator/taskSession';
import { nodeGitCommandRunner, type GitCommandRunner } from '../../src/orchestrator/worktree';
import { AdvisorSessionStore } from '../../src/secondOpinion/advisorSession';
import { MAX_DIFF_OMISSION_ENTRIES } from '../../src/secondOpinion/diffBudget';
import { describeNotSentFiles, type SecondOpinionDisplay } from '../../src/secondOpinion/display';
import { buildSecondOpinionPrompt, codeSpan } from '../../src/secondOpinion/prompt';
import { SecondOpinionRegistry } from '../../src/secondOpinion/run';
import {
  captureWorkspaceSnapshot,
  listSnapshotTargets,
  selectionPathspecGroups,
} from '../../src/secondOpinion/snapshot';
import { parseInline } from '../../src/view/markdown';
import {
  startSecondOpinion,
  updateSecondOpinionMaterial,
  type SecondOpinionPanelPort,
} from '../../src/view/secondOpinionCommand';

let repo: string;

const git = (...args: string[]): string =>
  execFileSync('git', args, { cwd: repo, encoding: 'utf8' });

const write = (name: string, text: string): void => {
  mkdirSync(path.dirname(path.join(repo, name)), { recursive: true });
  writeFileSync(path.join(repo, name), text);
};

beforeEach(() => {
  repo = mkdtempSync(path.join(tmpdir(), 'so-select-'));
  git('init', '-q');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'test');
  write('keep.txt', 'keep-before\n');
  write('sub/drop [1].txt', 'drop-before\n');
  write('sub/old.txt', 'renamed-body-1\nrenamed-body-2\nrenamed-body-3\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  write('keep.txt', 'KEEP-AFTER\n');
  write('sub/drop [1].txt', 'DROP-AFTER\n');
  git('mv', 'sub/old.txt', 'sub/new.txt');
  write('sub/untracked-drop.txt', 'UNTRACKED-DROP\n');
});

afterEach(() => {
  rmSync(repo, { recursive: true, force: true });
});

/** 送るファイル。残り（内容を変えた1件、改名の両側、未追跡の1件）は選ばない。 */
const include = ['keep.txt'];
const NOT_SELECTED = ['sub/drop [1].txt', 'sub/new.txt', 'sub/old.txt', 'sub/untracked-drop.txt'];
/** 選んでいないファイルの中身。材料のどこにも出てはならない。 */
const HIDDEN = ['DROP-AFTER', 'drop-before', 'renamed-body', 'UNTRACKED-DROP'];

async function capture(cwd: string, options: Parameters<typeof captureWorkspaceSnapshot>[2]) {
  const result = await captureWorkspaceSnapshot(cwd, nodeGitCommandRunner, options);
  if (!result.ok) {
    throw new Error(result.reason);
  }
  return result;
}

/** 相談先へ渡る内容（差分、材料、未追跡ファイルの本文）をまとめた文字列。 */
const deliveredOf = ({ snapshot, material }: Awaited<ReturnType<typeof capture>>): string =>
  JSON.stringify([snapshot.diff, material, snapshot.untrackedFiles]);

/** `match`に当たる`git`の呼び出しだけを失敗させる。 */
const failingOn = (match: (args: readonly string[]) => boolean): GitCommandRunner => ({
  run: (args, cwd, options) =>
    match(args)
      ? Promise.resolve({ code: 1, stdout: '', stderr: 'boom' })
      : nodeGitCommandRunner.run(args, cwd, options),
});

/** 変更の一覧（`git diff --raw`）を返した直後に、1回だけ`change`を実行する。 */
const changingAfterOverview = (change: () => void): GitCommandRunner => {
  let changed = false;
  return {
    run: async (args, cwd, options) => {
      const result = await nodeGitCommandRunner.run(args, cwd, options);
      if (args.includes('--raw') && !changed) {
        changed = true;
        change();
      }
      return result;
    },
  };
};

describe('送るファイルの一覧', () => {
  it.each([
    ['最上位', ''],
    ['サブディレクトリ', 'sub'],
  ])(
    '%sから開いても、追跡も未追跡も最上位からのパスで返し、リネームは削除と追加に分ける',
    async (_name, dir) => {
      const targets = await listSnapshotTargets(path.join(repo, dir), nodeGitCommandRunner);

      expect(targets).toMatchObject({
        ok: true,
        tracked: ['keep.txt', 'sub/drop [1].txt', 'sub/new.txt', 'sub/old.txt'],
        untracked: ['sub/untracked-drop.txt'],
      });
    },
  );

  it('gitの作業ツリーでなければ、0件ではなく理由を返す', async () => {
    const plain = mkdtempSync(path.join(tmpdir(), 'so-select-plain-'));
    try {
      const targets = await listSnapshotTargets(plain, nodeGitCommandRunner);

      expect(targets).toEqual({ ok: false, reason: expect.stringContaining('作業ツリーではない') });
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
  });

  it.each([
    ['変更されたファイルの一覧', (args: readonly string[]) => args.includes('--raw')],
    ['未追跡ファイルの一覧', (args: readonly string[]) => args[0] === 'ls-files'],
    ['作業ディレクトリの位置', (args: readonly string[]) => args.includes('--show-prefix')],
  ])('%sを取れなければ、0件ではなく理由を返す', async (_name, match) => {
    const targets = await listSnapshotTargets(repo, failingOn(match));

    expect(targets).toEqual({ ok: false, reason: expect.stringContaining('取得できません') });
  });
});

describe('送るファイルを選んだスナップショット', () => {
  it('サブディレクトリから開き diff.relative を使っていても、選んでいない中身はどの材料にも無い', async () => {
    git('config', 'diff.relative', 'true');

    const captured = await capture(path.join(repo, 'sub'), { include });

    const all = deliveredOf(captured);
    expect(all).toContain('KEEP-AFTER');
    for (const hidden of HIDDEN) {
      expect(all).not.toContain(hidden);
    }
    expect(captured.material.changedPaths).toEqual(['keep.txt']);
    expect(captured.snapshot.notSentPaths).toEqual(NOT_SELECTED);
  });

  it('サブディレクトリから開いても、最上位からのパスで選んだ未追跡ファイルを送る', async () => {
    const { snapshot } = await capture(path.join(repo, 'sub'), {
      include: ['sub/untracked-drop.txt'],
    });

    expect(snapshot.untrackedFiles.map((f) => [f.path, f.content])).toEqual([
      ['untracked-drop.txt', 'UNTRACKED-DROP\n'],
    ]);
    expect(snapshot.diff).toBe('');
  });

  it('追跡ファイルを1件も選ばなくても、全差分には戻らない', async () => {
    const { snapshot, material } = await capture(repo, { include: ['sub/untracked-drop.txt'] });

    expect(snapshot.diff).toBe('');
    expect(material.applyDiff).toBe('');
    expect(snapshot.untrackedFiles.map((f) => f.path)).toEqual(['sub/untracked-drop.txt']);
  });

  it('1件も選ばない指定では、全部を送らずに断る', async () => {
    const result = await captureWorkspaceSnapshot(repo, nodeGitCommandRunner, { include: [] });

    expect(result).toEqual({ ok: false, reason: '選んだファイルに、送れる変更がありません' });
  });

  it('選ばなかったファイルの名前だけをプロンプトへ明記する', async () => {
    const { snapshot } = await capture(repo, {
      include: ['keep.txt', 'sub/new.txt', 'sub/old.txt', 'sub/untracked-drop.txt'],
    });

    const prompt = buildSecondOpinionPrompt({
      userRequest: '確認して',
      artifact: { kind: 'workspaceChanges', snapshot },
    });

    expect(prompt).toContain('### 送っていないファイル');
    expect(prompt).toContain('sub/drop [1].txt');
    expect(prompt).not.toContain('DROP-AFTER');
  });

  it.each([
    [
      '選んでいない未追跡ファイルを追跡に入れても',
      () => git('add', 'sub/untracked-drop.txt'),
      ['sub/untracked-drop.txt'],
    ],
    [
      '選んでいない追跡ファイルを追跡から外しても',
      () => git('rm', '--cached', '-q', 'sub/drop [1].txt'),
      ['sub/drop [1].txt'],
    ],
    [
      '選んでいないファイルを改名しても',
      () => {
        git('mv', 'sub/drop [1].txt', 'sub/moved.txt');
        renameSync(
          path.join(repo, 'sub/untracked-drop.txt'),
          path.join(repo, 'sub/untracked-moved.txt'),
        );
      },
      ['sub/moved.txt', 'sub/untracked-moved.txt'],
    ],
  ])('%s、中身は載らず名前だけが残る', async (_name, change, names) => {
    change();

    const captured = await capture(repo, { include });

    const all = deliveredOf(captured);
    expect(all).toContain('KEEP-AFTER');
    for (const hidden of HIDDEN) {
      expect(all).not.toContain(hidden);
    }
    expect(captured.snapshot.notSentPaths).toEqual(expect.arrayContaining(names));
  });

  it('選んだ後に増えたファイルは、追跡でも未追跡でも中身を載せず、名前だけを返す', async () => {
    write('late-untracked.txt', 'LATE-UNTRACKED\n');
    write('late-tracked.txt', 'LATE-TRACKED\n');
    git('add', 'late-tracked.txt');

    const captured = await capture(repo, { include });

    const all = deliveredOf(captured);
    expect(all).toContain('KEEP-AFTER');
    expect(all).not.toContain('LATE-UNTRACKED');
    expect(all).not.toContain('LATE-TRACKED');
    expect(captured.snapshot.notSentPaths).toEqual(
      expect.arrayContaining(['late-untracked.txt', 'late-tracked.txt']),
    );
  });

  it('選んだファイルがディレクトリに変わっても、配下の選んでいないファイルは載らない', async () => {
    rmSync(path.join(repo, 'keep.txt'));
    write('keep.txt/inner.txt', 'INNER-TRACKED\n');
    git('add', 'keep.txt/inner.txt');
    rmSync(path.join(repo, 'sub/untracked-drop.txt'));
    write('sub/untracked-drop.txt/later.txt', 'LATER-UNTRACKED\n');

    const captured = await capture(repo, { include: ['keep.txt', 'sub/untracked-drop.txt'] });

    const all = deliveredOf(captured);
    // 選んだ`keep.txt`の削除は載る
    expect(all).toContain('keep-before');
    expect(all).not.toContain('INNER-TRACKED');
    expect(all).not.toContain('LATER-UNTRACKED');
    expect(captured.material.changedPaths).toEqual(['keep.txt']);
    expect(captured.snapshot.notSentPaths).toEqual(
      expect.arrayContaining(['keep.txt/inner.txt', 'sub/untracked-drop.txt/later.txt']),
    );
  });

  it('ファイルと、その名前のディレクトリの配下の両方を選べば、両方を送る', async () => {
    rmSync(path.join(repo, 'keep.txt'));
    write('keep.txt/inner.txt', 'INNER-TRACKED\n');
    git('add', 'keep.txt/inner.txt');

    const captured = await capture(repo, { include: ['keep.txt', 'keep.txt/inner.txt'] });

    const all = deliveredOf(captured);
    expect(all).toContain('keep-before');
    expect(all).toContain('INNER-TRACKED');
    expect([...captured.material.changedPaths].sort()).toEqual(['keep.txt', 'keep.txt/inner.txt']);
  });

  it('選んだ未追跡のsymlinkが選んでいないファイルを指していても、その中身は載らない', async () => {
    symlinkSync(path.join('sub', 'drop [1].txt'), path.join(repo, 'link.txt'));

    const captured = await capture(repo, { include: ['keep.txt', 'link.txt'] });

    expect(deliveredOf(captured)).not.toContain('DROP-AFTER');
    expect(captured.snapshot.untrackedOmissions).toEqual([
      expect.objectContaining({ path: 'link.txt', reason: 'unsafe-file-type' }),
    ]);
  });

  it('gitが選んでいないパスを差分の一覧に返したら、材料を作らない', async () => {
    const leaking: GitCommandRunner = {
      run: async (args, cwd, options) => {
        const result = await nodeGitCommandRunner.run(args, cwd, options);
        const isSelectedList = args.includes('--name-only') && args[args.length - 1] !== '--';
        return isSelectedList ? { ...result, stdout: `${result.stdout}other.txt\0` } : result;
      },
    };

    const result = await captureWorkspaceSnapshot(repo, leaking, { include });

    expect(result).toEqual({ ok: false, reason: expect.stringContaining('選んでいないファイル') });
  });

  it('送るファイルが多くても、1回のgitへ渡す引数を上限に収めて全部を送る', async () => {
    const names = Array.from(
      { length: 120 },
      (_unused, index) => `many/${'x'.repeat(60)}-${String(index).padStart(3, '0')}.txt`,
    );
    for (const name of names) {
      write(name, `BODY-${name}\n`);
    }
    git('add', 'many');
    const pathspecChars: number[] = [];
    const recording: GitCommandRunner = {
      run: (args, cwd, options) => {
        const separator = args.indexOf('--');
        if (args[0] === 'diff' && separator >= 0) {
          pathspecChars.push(args.slice(separator + 1).join('').length);
        }
        return nodeGitCommandRunner.run(args, cwd, options);
      },
    };

    const result = await captureWorkspaceSnapshot(repo, recording, { include: names });

    if (!result.ok) {
      throw new Error(result.reason);
    }
    expect([...result.material.changedPaths].sort()).toEqual(names);
    // 分けて取っても、どのファイルも1回だけ載る
    expect(result.material.fullDiff.match(/^diff --git /gm)).toHaveLength(names.length);
    expect(result.material.fullDiff).toContain(`BODY-${names[0]}`);
    expect(result.material.fullDiff).toContain(`BODY-${names[names.length - 1]}`);
    expect(result.material.fullDiff).not.toContain('KEEP-AFTER');
    // 120件のpathspecは合わせて16,000文字を超えるので、1回では渡していない
    expect(Math.max(...pathspecChars)).toBeLessThanOrEqual(16_000);
    expect(pathspecChars.filter((chars) => chars > 0).length).toBeGreaterThan(3);
  });

  describe('サブモジュール', () => {
    const identity = ['-c', 'user.email=test@example.com', '-c', 'user.name=test'];
    let source: string;

    // サブモジュール`vendor`を足してcommitし、その参照を1つ進める
    beforeEach(() => {
      source = mkdtempSync(path.join(tmpdir(), 'so-select-sub-'));
      git('-C', source, 'init', '-q');
      git('-C', source, ...identity, 'commit', '-q', '--allow-empty', '-m', 'sub-1');
      // ローカルのパスからの取得は、新しいgitでは既定で止められている
      git('-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', source, 'vendor');
      git('commit', '-qm', 'サブモジュールを足す', '--', '.gitmodules', 'vendor');
      const inVendor = ['-C', path.join(repo, 'vendor'), ...identity];
      git(...inVendor, 'commit', '-q', '--allow-empty', '-m', 'sub-2');
    });

    afterEach(() => {
      rmSync(source, { recursive: true, force: true });
    });

    /** サブモジュールを、追跡ファイル`vendor/inner.txt`を持つ通常のディレクトリへ置き換える。 */
    const replaceWithDirectory = (): void => {
      git('rm', '--cached', '-q', 'vendor');
      rmSync(path.join(repo, 'vendor', '.git'), { recursive: true, force: true });
      write('vendor/inner.txt', 'INNER-OF-VENDOR\n');
      git('add', 'vendor/inner.txt');
    };

    it('選んだサブモジュールの変更は、ほかのファイルを外しても差分に載る', async () => {
      const both = await capture(repo, { include: ['keep.txt', 'vendor'] });

      expect([...both.material.changedPaths].sort()).toEqual(['keep.txt', 'vendor']);
      expect(both.material.fullDiff).toContain('vendor');
      expect(both.snapshot.notSentPaths).not.toContain('vendor');
      // サブモジュールだけを選んでも「送れる変更がありません」にならない
      const only = await capture(repo, { include: ['vendor'] });
      expect(only.material.changedPaths).toEqual(['vendor']);
    });

    it('通常のディレクトリへ置き換えたサブモジュールは、選んでも送らず、名前を返す', async () => {
      replaceWithDirectory();

      const captured = await capture(repo, { include: ['keep.txt', 'vendor'] });

      // 配下の選んでいないファイルを載せないことを優先し、サブモジュール自体の削除も送らない
      expect(deliveredOf(captured)).not.toContain('INNER-OF-VENDOR');
      expect(captured.material.changedPaths).toEqual(['keep.txt']);
      expect(captured.snapshot.notSentPaths).toEqual(
        expect.arrayContaining(['vendor', 'vendor/inner.txt']),
      );
    });

    it('変更の一覧を取った後で、選んだサブモジュールが通常のディレクトリへ変わったら、材料を作らない', async () => {
      const result = await captureWorkspaceSnapshot(
        repo,
        changingAfterOverview(replaceWithDirectory),
        { include: ['keep.txt', 'vendor'] },
      );

      expect(result).toEqual({
        ok: false,
        reason: expect.stringContaining('選んでいないファイルが差分に入るおそれ'),
      });
    });
  });

  it('変更の一覧を取った後で、選んだファイルがディレクトリに変わっても、配下の中身は載らない', async () => {
    const racing = changingAfterOverview(() => {
      rmSync(path.join(repo, 'keep.txt'));
      write('keep.txt/inner.txt', 'INNER-TRACKED\n');
      git('add', 'keep.txt/inner.txt');
    });

    const result = await captureWorkspaceSnapshot(repo, racing, { include });

    if (!result.ok) {
      throw new Error(result.reason);
    }
    // 選んだ`keep.txt`の削除は載る
    expect(deliveredOf(result)).toContain('keep-before');
    expect(deliveredOf(result)).not.toContain('INNER-TRACKED');
    expect(result.material.changedPaths).toEqual(['keep.txt']);
  });

  it('選んだファイルをgitが差分に返さなかったら、送っていないファイルとして名前を返す', async () => {
    const dropping: GitCommandRunner = {
      run: (args, cwd, options) =>
        nodeGitCommandRunner.run(
          args.map((arg) =>
            arg === ':(top,literal)sub/drop [1].txt' ? ':(top,literal)no-such-file' : arg,
          ),
          cwd,
          options,
        ),
    };

    const result = await captureWorkspaceSnapshot(repo, dropping, {
      include: ['keep.txt', 'sub/drop [1].txt'],
    });

    if (!result.ok) {
      throw new Error(result.reason);
    }
    expect(result.material.changedPaths).toEqual(['keep.txt']);
    expect(result.snapshot.notSentPaths).toContain('sub/drop [1].txt');
  });

  it.each<[string, (args: readonly string[]) => boolean, string]>([
    [
      '作業ディレクトリの位置',
      (args) => args.includes('--show-prefix'),
      '位置を取得できませんでした',
    ],
    [
      '変更されたファイル全部の一覧',
      (args) => args.includes('--raw'),
      '変更されたファイルの一覧を取得できませんでした',
    ],
    [
      '選んだファイルの差分の一覧',
      (args) => args.includes('--name-only'),
      '選んでいないファイルが差分に入るおそれ',
    ],
    [
      '未追跡ファイルの一覧',
      (args) => args[0] === 'ls-files',
      '未追跡ファイルの一覧を取得できませんでした',
    ],
  ])('%sを取れなければ、絞った材料を作らずに理由を返す', async (_name, match, reason) => {
    const result = await captureWorkspaceSnapshot(repo, failingOn(match), { include });

    expect(result).toEqual({ ok: false, reason: expect.stringContaining(reason) });
  });

  it('分けて取る差分の2組目が失敗したら、1組目だけの材料を作らない', async () => {
    // 親子の関係にあるパスは別の組になるので、差分を2回に分けて取る
    rmSync(path.join(repo, 'keep.txt'));
    write('keep.txt/inner.txt', 'INNER-TRACKED\n');
    git('add', 'keep.txt/inner.txt');
    let bodyDiffs = 0;
    const failingSecond: GitCommandRunner = {
      run: (args, cwd, options) => {
        const isBodyDiff =
          args[0] === 'diff' &&
          !args.includes('--name-only') &&
          !args.includes('--binary') &&
          args[args.length - 1] !== '--';
        if (isBodyDiff) {
          bodyDiffs += 1;
          if (bodyDiffs === 2) {
            return Promise.resolve({ code: 1, stdout: '', stderr: 'boom' });
          }
        }
        return nodeGitCommandRunner.run(args, cwd, options);
      },
    };

    const result = await captureWorkspaceSnapshot(repo, failingSecond, {
      include: ['keep.txt', 'keep.txt/inner.txt'],
    });

    expect(bodyDiffs).toBe(2);
    expect(result).toEqual({
      ok: false,
      reason: expect.stringContaining('git diff に失敗しました'),
    });
  });
});

describe('選んだファイルを指すpathspecの組', () => {
  const pathsOf = (group: string[]): string[] =>
    group
      .filter((spec) => spec.startsWith(':(top,literal)'))
      .map((spec) => spec.slice(':(top,literal)'.length));

  it('どのパスにも、その配下を外す指定を同じ組で対にする。サブモジュールにだけは付けない', () => {
    const groups = selectionPathspecGroups(['b.txt', 'vendor', 'a.txt'], new Set(['vendor']));

    expect(groups).toEqual([
      [
        ':(top,literal)a.txt',
        ':(top,exclude,literal)a.txt/',
        ':(top,literal)b.txt',
        ':(top,exclude,literal)b.txt/',
        // 外す指定`vendor/`は、サブモジュール`vendor`自体にも当たる
        ':(top,literal)vendor',
      ],
    ]);
  });

  it('親子の関係にあるパスは別の組へ分け、名前が前方一致するだけのパスは分けない', () => {
    const groups = selectionPathspecGroups(['a', 'a/b', 'a/b/c', 'ab'], new Set());

    for (const group of groups) {
      const paths = pathsOf(group);
      for (const parent of paths) {
        expect(paths.filter((child) => child.startsWith(`${parent}/`))).toEqual([]);
      }
    }
    expect(groups.flatMap(pathsOf).sort()).toEqual(['a', 'a/b', 'a/b/c', 'ab']);
    expect(groups.find((group) => pathsOf(group).includes('a'))).toContain(':(top,literal)ab');
  });

  it('1組の文字数が上限を超えず、どのパスも1回だけ入る', () => {
    const paths = Array.from({ length: 300 }, (_unused, index) => `dir/${'y'.repeat(90)}-${index}`);

    const groups = selectionPathspecGroups(paths, new Set(), 2_000);

    expect(groups.length).toBeGreaterThan(1);
    for (const group of groups) {
      expect(group.join('').length).toBeLessThanOrEqual(2_000);
    }
    expect(groups.flatMap(pathsOf).sort()).toEqual([...paths].sort());
  });

  it('同じパスを2回渡しても1回だけ入れ、0件なら組を作らない', () => {
    expect(selectionPathspecGroups(['a', 'a'], new Set()).flatMap(pathsOf)).toEqual(['a']);
    expect(selectionPathspecGroups([], new Set())).toEqual([]);
  });
});

describe('送っていないファイルの表示', () => {
  const numbered = (count: number): string[] =>
    Array.from({ length: count }, (_unused, index) => `file-${index}.txt`);

  it('会話の項目は10件まで名前を出し、11件目からは件数にまとめる', () => {
    expect(describeNotSentFiles(numbered(10))).toBe(
      `送っていないファイル（差分も内容も渡していません）: ${numbered(10)
        .map((name) => `\`${name}\``)
        .join('、')}`,
    );
    expect(describeNotSentFiles(numbered(11))).toMatch(/`file-9\.txt`、ほか1件$/);
    expect(describeNotSentFiles(numbered(11))).not.toContain('file-10.txt');
  });

  it('依頼文は上限の件数まで名前を出し、超えた分は件数にまとめる', async () => {
    const { snapshot } = await capture(repo, { include });
    const promptFor = (count: number): string =>
      buildSecondOpinionPrompt({
        userRequest: '確認して',
        artifact: {
          kind: 'workspaceChanges',
          snapshot: { ...snapshot, notSentPaths: numbered(count) },
        },
      });

    const atLimit = promptFor(MAX_DIFF_OMISSION_ENTRIES);
    expect(atLimit).toContain(`file-${MAX_DIFF_OMISSION_ENTRIES - 1}.txt`);
    expect(atLimit).not.toContain('ほか');
    const over = promptFor(MAX_DIFF_OMISSION_ENTRIES + 2);
    expect(over).toContain('- ほか2件');
    expect(over).not.toContain(`file-${MAX_DIFF_OMISSION_ENTRIES}.txt`);
  });

  it('名前にバッククォートが入っていても、会話の項目でコードの囲みの外へ出さない', () => {
    const tokens = parseInline(describeNotSentFiles(['a`[開く](https://example.com/x).txt']));

    expect(tokens.filter((token) => token.type === 'link')).toEqual([]);
    expect(tokens.filter((token) => token.type === 'code').map((token) => token.value)).toEqual([
      "a'[開く](https://example.com/x).txt",
    ]);
  });

  it('名前に復帰や行の区切りが入っていても、コードスパンの外へ出さない', () => {
    expect(codeSpan('a\rb\u2028c\u2029d\r\ne')).toBe('`a b c d e`');
  });
});

/** 送られた依頼と、その時点の材料ディレクトリの中身を控える。 */
class FakeSession implements TaskSession {
  readonly sessionId = 'advisor';
  private finished: ((reason: LoopStopReason, state: ChatState) => void) | undefined;

  constructor(
    private readonly host: FakeHost,
    private readonly dir: string,
  ) {}

  private answer(sent: unknown): void {
    this.host.sent.push(JSON.stringify(sent));
    this.host.materials.push(readTree(this.dir));
    this.host.hasAfterTree = existsSync(path.join(this.dir, 'after'));
    // 材料の更新の連絡には、連絡の文をそのまま返す。文中の合図を含むので、相談先が新しい
    // 材料へ切り替えたと確認できた扱いになる
    const text = JSON.stringify(sent);
    const reply = text.includes('レビュー材料を最新の状態へ更新しました') ? text : '意見';
    this.finished?.('maxReached', { ...initialChatState, turnResultText: reply });
  }
  send(text: string): void {
    this.answer(text);
  }
  runLoop(plan: LoopPlan): void {
    this.answer(plan);
  }
  setPromptTransform(): void {}
  onApprovalResolved(): void {}
  compact(): Promise<void> {
    return Promise.resolve();
  }
  note(): void {}
  pauseLoop(): void {}
  resumeLoop(): void {}
  async checkMessagingToolVisible(): Promise<boolean> {
    return true;
  }
  stopLoop(): boolean {
    return true;
  }
  open(): void {}
  decideApproval(): void {}
  reveal(): void {}
  setApprovalHandler(): void {}
  onStateChanged(): void {}
  onFinished(handler: (reason: LoopStopReason, state: ChatState) => void): void {
    this.finished = handler;
  }
  async interrupt(): Promise<void> {}
  dispose(): void {}
}

function readTree(dir: string): string {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => readFileSync(path.join(entry.parentPath, entry.name), 'utf8'))
    .join('\n');
}

class FakeHost implements TaskSessionHost {
  readonly sent: string[] = [];
  readonly materials: string[] = [];
  hasAfterTree = false;
  opened = 0;

  async openTaskSession(input: TaskSessionInput): Promise<TaskSession> {
    this.opened += 1;
    return new FakeSession(this, input.cwd);
  }
}

const noopLog: Logger = { info: () => {}, warn: () => {}, error: () => {}, show: () => {} };

class FakePort implements SecondOpinionPanelPort {
  readonly provider = 'claude';
  readonly parentSessionId = 'parent-select';
  readonly notes = new Map<string, SecondOpinionDisplay>();

  constructor(readonly cwd: string) {}

  lastAssistantResponse(): string {
    return '';
  }
  /** 短い会話は要約せず、記録がそのまま背景になる。AIが編集した差分の本文を含む想定。 */
  conversationTranscript(): string {
    return 'TRANSCRIPT: DROP-AFTER を書き込んだ';
  }
  note(id: string, display: SecondOpinionDisplay): void {
    this.notes.set(id, display);
  }
  setRunning(): void {}
  setAdvisorItem(): void {}
  isParentIdle(): boolean {
    return true;
  }
  onParentStateChanged(): { dispose(): void } {
    return { dispose: () => {} };
  }
  async sendApprovedInstruction(): Promise<'sent' | 'queued'> {
    return 'sent';
  }
}

interface PickerItem {
  label: string;
  description?: string;
  path?: string;
  chooseFiles?: boolean;
}

/** 「送るファイルを選ぶ」を選び、`choose`が返したファイルにチェックを残す。 */
function answerPicks(choose: (items: PickerItem[]) => PickerItem[] | undefined): void {
  __mock.showQuickPickAnswer = (items) => {
    const list = items as PickerItem[];
    if (list.some((item) => item.path !== undefined)) {
      return choose(list);
    }
    return list.find((item) => item.chooseFiles === true) ?? list[0];
  };
}

const onlyKeep = (items: PickerItem[]) => items.filter((item) => item.path === 'keep.txt');

describe('セカンドオピニオンの開始と材料の更新', () => {
  let store: AdvisorSessionStore;
  let host: FakeHost;

  beforeEach(() => {
    __mock.reset();
    __mock.setWorkspaceFolder(repo);
    __mock.showInputBoxAnswer = 'この変更を確認して';
    __mock.setConfig('agent', { 'secondOpinion.afterTree': true });
    store = new AdvisorSessionStore();
    host = new FakeHost();
  });

  afterEach(() => {
    store.closeAll('replaced');
    __mock.reset();
  });

  const start = (
    registry = new SecondOpinionRegistry(),
    port = new FakePort(repo),
    runner: GitCommandRunner = nodeGitCommandRunner,
  ) => startSecondOpinion(port, host, registry, noopLog, runner, () => ['high'], store);

  const delivered = (): string => [...host.sent, ...host.materials].join('\n');
  const shownIn = (port: FakePort): string =>
    [...port.notes.values()].map((note) => note.text).join('\n');

  it('外したファイルは、依頼文にも材料にも載らず、写しと会話の背景も渡さない', async () => {
    answerPicks(onlyKeep);
    const port = new FakePort(repo);

    await start(undefined, port);

    expect(delivered()).toContain('KEEP-AFTER');
    for (const hidden of [...HIDDEN, 'TRANSCRIPT']) {
      expect(delivered()).not.toContain(hidden);
    }
    expect(host.hasAfterTree).toBe(false);
    expect(host.opened).toBe(1);
    // 会話に残る項目にも、送っていないファイルの名前が出る
    expect(shownIn(port)).toContain('送っていないファイル');
    expect(shownIn(port)).toContain('`sub/drop [1].txt`');
    expect(shownIn(port)).not.toContain('keep.txt');
  });

  it('追跡から外したファイルは1行にまとめ、外すと追跡の差分も未追跡の中身も載らない', async () => {
    const dropped = 'sub/drop [1].txt';
    git('rm', '--cached', '-q', dropped);
    let rows: PickerItem[] = [];
    answerPicks((items) => {
      rows = items.filter((item) => item.path === dropped);
      // 「未追跡」と付いた行だけを外す。2行に分かれていると、もう片方の行から中身が渡る
      return items.filter(
        (item) => !(item.path === dropped && item.description?.includes('未追跡') === true),
      );
    });
    const port = new FakePort(repo);

    await start(undefined, port);

    expect(rows).toHaveLength(1);
    expect(delivered()).toContain('KEEP-AFTER');
    expect(delivered()).not.toContain('DROP-AFTER');
    expect(delivered()).not.toContain('drop-before');
    expect(shownIn(port)).toContain(`\`${dropped}\``);
  });

  it('全部を残したときは、写しと会話の背景をこれまでどおり渡す', async () => {
    answerPicks((items) => items);
    const port = new FakePort(repo);

    await start(undefined, port);

    expect(host.sent.join('\n')).toContain('TRANSCRIPT');
    expect(host.hasAfterTree).toBe(true);
    expect(shownIn(port)).not.toContain('送っていないファイル');
  });

  it('選ぶ間に増えたファイルは載せず、名前を依頼文と会話の項目に出す', async () => {
    answerPicks((items) => {
      write('late.txt', 'LATE-FILE\n');
      return onlyKeep(items);
    });
    const port = new FakePort(repo);

    await start(undefined, port);

    expect(delivered()).toContain('KEEP-AFTER');
    expect(delivered()).not.toContain('LATE-FILE');
    expect(host.sent.join('\n')).toContain('late.txt');
    expect(shownIn(port)).toContain('`late.txt`');
  });

  it('選ぶ間にcommitされても、一覧を出した時点からの差分を送る', async () => {
    answerPicks((items) => {
      git('commit', '-qam', '選んでいる間のcommit');
      return onlyKeep(items);
    });

    await start();

    expect(host.opened).toBe(1);
    expect(delivered()).toContain('KEEP-AFTER');
    for (const hidden of HIDDEN) {
      expect(delivered()).not.toContain(hidden);
    }
  });

  it('材料を更新しても、外したファイルは載らない', async () => {
    answerPicks(onlyKeep);
    const registry = new SecondOpinionRegistry();
    await start(registry);
    write('keep.txt', 'KEEP-UPDATED\n');
    write('sub/drop [1].txt', 'DROP-UPDATED\n');

    await updateSecondOpinionMaterial(new FakePort(repo), registry, store, noopLog);

    expect(delivered()).toContain('KEEP-UPDATED');
    expect(delivered()).not.toContain('DROP-UPDATED');
    expect(delivered()).not.toContain('UNTRACKED-DROP');
  });

  it.each([
    ['外した未追跡ファイルを追跡に入れて', () => git('add', 'sub/untracked-drop.txt')],
    ['外した追跡ファイルを追跡から外して', () => git('rm', '--cached', '-q', 'sub/drop [1].txt')],
    [
      '外したファイルを改名して',
      () => {
        git('mv', 'sub/drop [1].txt', 'sub/moved.txt');
        renameSync(
          path.join(repo, 'sub/untracked-drop.txt'),
          path.join(repo, 'sub/untracked-moved.txt'),
        );
      },
    ],
  ])('%sから材料を更新しても、中身は載らない', async (_name, change) => {
    answerPicks(onlyKeep);
    const registry = new SecondOpinionRegistry();
    await start(registry);
    write('keep.txt', 'KEEP-UPDATED\n');
    change();

    await updateSecondOpinionMaterial(new FakePort(repo), registry, store, noopLog);

    expect(delivered()).toContain('KEEP-UPDATED');
    for (const hidden of HIDDEN) {
      expect(delivered()).not.toContain(hidden);
    }
  });

  it('相談を始めた後に増えたファイルは、材料を更新しても載せず、名前を相談先と会話の項目へ伝える', async () => {
    answerPicks(onlyKeep);
    const registry = new SecondOpinionRegistry();
    await start(registry);
    write('keep.txt', 'KEEP-UPDATED\n');
    write('late.txt', 'LATE-FILE\n');
    const port = new FakePort(repo);

    await updateSecondOpinionMaterial(port, registry, store, noopLog);

    expect(delivered()).toContain('KEEP-UPDATED');
    expect(delivered()).not.toContain('LATE-FILE');
    // 更新の連絡（最後に送った文）と、会話に残る更新の項目の両方に名前が出る
    expect(host.sent[host.sent.length - 1]).toContain('late.txt');
    expect(shownIn(port)).toContain('レビュー材料を更新しました');
    expect(shownIn(port)).toMatch(
      /送っていないファイル（差分も内容も渡していません）: [^\n]*`late\.txt`/,
    );
  });

  it.each([
    ['取りやめた', () => undefined],
    ['全部外した', () => []],
  ])('ファイルの選択を%sら相談を始めない', async (_name, choose) => {
    answerPicks(choose);

    await start();

    expect(host.opened).toBe(0);
  });

  it('変更されたファイルの一覧を取れなければ、理由を出して相談を始めない', async () => {
    let asked = false;
    answerPicks((items) => {
      asked = true;
      return items;
    });

    await start(
      undefined,
      undefined,
      failingOn((args) => args[0] === 'ls-files'),
    );

    expect(host.opened).toBe(0);
    expect(asked).toBe(false);
    expect(__mock.messages.errors.join('\n')).toContain(
      '変更されたファイルの一覧を取得できませんでした',
    );
  });

  it('変更が1件も無ければ、ファイルを選ばせずに理由を出して相談を始めない', async () => {
    git('reset', '-q', '--hard');
    git('clean', '-qfd');
    let asked = false;
    answerPicks((items) => {
      asked = true;
      return items;
    });

    await start();

    expect(host.opened).toBe(0);
    expect(asked).toBe(false);
    expect(__mock.messages.errors.join('\n')).toContain('未コミットの変更がありません');
  });
});
