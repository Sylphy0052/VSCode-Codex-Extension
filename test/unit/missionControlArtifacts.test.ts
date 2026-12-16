import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import type { GitCommandRunner } from '../../src/orchestrator/worktree';
import { MissionControlArtifacts } from '../../src/view/missionControlArtifacts';
import type { ArtifactList } from '../../src/webview/missionControl/artifactProtocol';
import {
  __mock,
  __tabs,
  __watchers,
  TabInputCustom,
  workspace as mockWorkspace,
} from '../mocks/vscode';

let root: string;
const watch = {};
const selection =
  (output = '') =>
  () => ({ watch, root, output });

function fakeGit(status = ''): GitCommandRunner {
  return {
    run: (args) =>
      Promise.resolve(
        args.includes('rev-parse')
          ? { code: 0, stdout: `${root}\n`, stderr: '' }
          : { code: 0, stdout: status, stderr: '' },
      ),
  };
}

async function list(artifacts: MissionControlArtifacts, output = '') {
  const result = await artifacts.run(selection(output), { op: 'list' });
  if (result.kind !== 'list') throw new Error('list expected');
  return result.list;
}

const indexOf = (l: ArtifactList, name: string) => l.entries.findIndex((e) => e.path === name);

describe('MissionControlArtifacts', () => {
  beforeEach(async () => {
    __mock.reset();
    root = await mkdtemp(join(tmpdir(), 'artifacts-test-'));
    mockWorkspace.textDocuments.length = 0;
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  });

  it('一覧は作業ルート内・対応形式・通常ファイルだけにする', async () => {
    await mkdir(join(root, 'docs'));
    await writeFile(join(root, 'a.md'), '# a');
    await writeFile(join(root, 'b.png'), 'png');
    await writeFile(join(root, 'docs', 'c.svg'), '<svg/>');
    await writeFile(join(root, 'note.txt'), 'x');
    await writeFile(join(root, 'big.md'), 'x'.repeat(2 * 1024 * 1024 + 1));
    await symlink(join(root, 'a.md'), join(root, 'link.md'));
    mockWorkspace.textDocuments.push({
      uri: vscode.Uri.file(join(root, 'a.md')),
      getText: () => '',
    });
    const artifacts = new MissionControlArtifacts(
      fakeGit('?? b.png\0?? note.txt\0?? link.md\0?? big.md\0'),
    );
    const result = await list(
      artifacts,
      '出力: docs/c.svg と /etc/passwd.md と ../outside.md と gone.md',
    );
    expect(result.entries.map((e) => e.path)).toEqual(['a.md', 'b.png', 'docs/c.svg']);
    expect(result.entries[0]?.sources).toEqual(['editor']);
  });

  it('Git管理外なら変更一覧を飛ばして理由を返す', async () => {
    const git: GitCommandRunner = {
      run: () => Promise.resolve({ code: 128, stdout: '', stderr: 'not a git repository' }),
    };
    const result = await list(new MissionControlArtifacts(git));
    expect(result.notes.join()).toContain('Git管理外');
  });

  it('標準のビューで隣に開く', async () => {
    await writeFile(join(root, 'a.md'), '# a\n[x](https://e.com)');
    await writeFile(join(root, 'p.png'), 'png');
    const spy = vi.spyOn(vscode.commands, 'executeCommand');
    const artifacts = new MissionControlArtifacts(fakeGit('?? p.png\0?? a.md\0'));
    const l = await list(artifacts);
    const md = await artifacts.run(selection(), {
      op: 'open',
      snapshot: l.snapshot,
      index: indexOf(l, 'a.md'),
    });
    expect(md).toMatchObject({ kind: 'opened', mode: 'standard' });
    expect(spy).toHaveBeenCalledWith(
      'vscode.openWith',
      expect.anything(),
      'vscode.markdown.preview.editor',
      expect.objectContaining({ preserveFocus: true }),
    );
    await artifacts.run(selection(), {
      op: 'open',
      snapshot: l.snapshot,
      index: indexOf(l, 'p.png'),
    });
    expect(spy).toHaveBeenLastCalledWith(
      'vscode.openWith',
      expect.anything(),
      'imagePreview.previewEditor',
      expect.anything(),
    );
    expect(__mock.createdPanels).toHaveLength(0);
  });

  it('外部参照のあるMarkdownとSVGは独自パネルで開く', async () => {
    await writeFile(join(root, 'a.md'), '![x](https://e.com/a.png)');
    await writeFile(join(root, 's.svg'), '<svg><script>1</script></svg>');
    const spy = vi.spyOn(vscode.commands, 'executeCommand');
    const artifacts = new MissionControlArtifacts(fakeGit('?? a.md\0?? s.svg\0'));
    const l = await list(artifacts);
    for (const name of ['a.md', 's.svg']) {
      const r = await artifacts.run(selection(), {
        op: 'open',
        snapshot: l.snapshot,
        index: indexOf(l, name),
      });
      expect(r).toMatchObject({ kind: 'opened', mode: 'sandbox' });
    }
    expect(spy).not.toHaveBeenCalled();
    expect(__mock.createdPanels).toHaveLength(2);
    const html = __mock.createdPanels[0]?.webview.html ?? '';
    expect(html).toContain("default-src 'none'");
    expect(html).not.toContain('<img src="https');
  });

  it('標準のビューが失敗したsvgは独自パネルへ落とす', async () => {
    await writeFile(join(root, 's.svg'), '<svg/>');
    vi.spyOn(vscode.commands, 'executeCommand').mockRejectedValue(new Error('no'));
    const artifacts = new MissionControlArtifacts(fakeGit('?? s.svg\0'));
    const l = await list(artifacts);
    const r = await artifacts.run(selection(), { op: 'open', snapshot: l.snapshot, index: 0 });
    expect(r).toMatchObject({ kind: 'opened', mode: 'sandbox' });
  });

  it('版が違えば開かずstaleを返す', async () => {
    await writeFile(join(root, 'a.md'), '# a');
    const spy = vi.spyOn(vscode.commands, 'executeCommand');
    const artifacts = new MissionControlArtifacts(fakeGit('?? a.md\0'));
    const l = await list(artifacts);
    await writeFile(join(root, 'a.md'), '# changed');
    const r = await artifacts.run(selection(), { op: 'open', snapshot: l.snapshot, index: 0 });
    expect(r).toMatchObject({ kind: 'unavailable', stale: true, path: 'a.md' });
    expect(spy).not.toHaveBeenCalled();
  });

  it('消えたファイルは元の場所つきの理由を返す', async () => {
    await writeFile(join(root, 'a.md'), '# a');
    const artifacts = new MissionControlArtifacts(fakeGit('?? a.md\0'));
    const l = await list(artifacts);
    await rm(join(root, 'a.md'));
    const r = await artifacts.run(selection(), { op: 'open', snapshot: l.snapshot, index: 0 });
    expect(r).toMatchObject({ kind: 'unavailable', path: 'a.md' });
    expect(JSON.stringify(r)).toContain('見つかりません（元の場所: a.md）');
  });

  it('古いsnapshotと範囲外の番号は開かない', async () => {
    await writeFile(join(root, 'a.md'), '# a');
    const artifacts = new MissionControlArtifacts(fakeGit('?? a.md\0'));
    const l = await list(artifacts);
    expect(await artifacts.run(selection(), { op: 'open', snapshot: 'x', index: 0 })).toMatchObject(
      { kind: 'unavailable', stale: true },
    );
    expect(
      await artifacts.run(selection(), { op: 'open', snapshot: l.snapshot, index: 5 }),
    ).toMatchObject({ kind: 'unavailable', stale: true });
  });

  describe('購読', () => {
    const MD = 'vscode.markdown.preview.editor';
    let artifacts: MissionControlArtifacts;
    const updates: { editorRef: string; state: string }[] = [];

    async function openBoth() {
      await mkdir(join(root, 'a'));
      await mkdir(join(root, 'b'));
      await writeFile(join(root, 'a', 'README.md'), '# a');
      await writeFile(join(root, 'b', 'README.md'), '# b');
      artifacts = new MissionControlArtifacts(fakeGit('?? a/README.md\0?? b/README.md\0'));
      artifacts.setNotifier((u) => updates.push(u));
      const l = await list(artifacts);
      const open = async (name: string) => {
        const r = await artifacts.run(selection(), {
          op: 'open',
          snapshot: l.snapshot,
          index: indexOf(l, name),
        });
        if (r.kind !== 'opened') throw new Error('opened expected');
        return r.editorRef;
      };
      return { a: await open('a/README.md'), b: await open('b/README.md') };
    }

    beforeEach(() => {
      updates.length = 0;
      __watchers.length = 0;
      __tabs.reset();
    });
    afterEach(() => artifacts.disposeAll());

    it('同名のREADME.mdは別々に監視し、変わった方のeditorRefにだけ通知する', async () => {
      const refs = await openBoth();
      expect(__watchers).toHaveLength(2);
      await writeFile(join(root, 'a', 'README.md'), '# a2');
      __watchers[0]?.fireChange();
      await vi.waitFor(() => expect(updates).toHaveLength(1));
      expect(updates[0]).toMatchObject({ editorRef: refs.a, state: 'stale' });
      await rm(join(root, 'a', 'README.md'));
      __watchers[0]?.fireDelete();
      await vi.waitFor(() => expect(updates).toHaveLength(2));
      expect(updates[1]).toMatchObject({ editorRef: refs.a, state: 'missing' });
      expect(updates.some((u) => u.editorRef === refs.b)).toBe(false);
    });

    it('再読込で版が揃い、通知は止まる', async () => {
      const refs = await openBoth();
      await writeFile(join(root, 'b', 'README.md'), '# b2');
      expect(await artifacts.run(selection(), { op: 'reload', editorRef: refs.b })).toMatchObject({
        kind: 'reloaded',
      });
      __watchers[1]?.fireChange();
      await new Promise((r) => setTimeout(r, 30));
      expect(updates).toHaveLength(0);
    });

    it('タブを閉じると監視を解除する', async () => {
      await openBoth();
      const tabs = [join(root, 'a', 'README.md'), join(root, 'b', 'README.md')].map((p) =>
        __tabs.open(new TabInputCustom(vscode.Uri.file(p), MD)),
      );
      __tabs.close(tabs[0]!);
      expect(__watchers.map((w) => w.disposed)).toEqual([true, false]);
      __tabs.close(tabs[1]!);
      expect(__watchers.every((w) => w.disposed)).toBe(true);
    });

    it('独自パネルを閉じると監視を解除し、全解除で残りも外す', async () => {
      await writeFile(join(root, 'x.md'), '<script>1</script>');
      await writeFile(join(root, 'y.md'), '# y');
      artifacts = new MissionControlArtifacts(fakeGit('?? x.md\0?? y.md\0'));
      const l = await list(artifacts);
      for (const index of [0, 1])
        await artifacts.run(selection(), { op: 'open', snapshot: l.snapshot, index });
      __mock.createdPanels[0]?.dispose();
      expect(__watchers.map((w) => w.disposed)).toEqual([true, false]);
      artifacts.disposeAll();
      expect(__watchers.every((w) => w.disposed)).toBe(true);
    });
  });
});
