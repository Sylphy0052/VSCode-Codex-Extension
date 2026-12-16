import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import type { GitCommandRunner } from '../../src/orchestrator/worktree';
import { MissionControlArtifacts } from '../../src/view/missionControlArtifacts';
import type {
  ArtifactList,
  ArtifactUpdate,
} from '../../src/webview/missionControl/artifactProtocol';
import {
  __mock,
  __tabs,
  __watchers,
  TabInputCustom,
  workspace as mockWorkspace,
} from '../mocks/vscode';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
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
    await writeFile(join(root, 'b.png'), PNG);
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
    await writeFile(join(root, 'p.png'), PNG);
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
    const updates: ArtifactUpdate[] = [];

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
      __watchers[0]?.fireChange(vscode.Uri.file(join(root, 'a', 'README.md')));
      await vi.waitFor(() => expect(updates).toHaveLength(1));
      expect(updates[0]).toMatchObject({ editorRef: refs.a, state: 'stale' });
      await rm(join(root, 'a', 'README.md'));
      __watchers[0]?.fireDelete(vscode.Uri.file(join(root, 'a', 'README.md')));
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
      __watchers[1]?.fireChange(vscode.Uri.file(join(root, 'b', 'README.md')));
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

    it('同じファイルを2つのタブで開いて1つ閉じても通知は続き、全部閉じると解除する', async () => {
      await writeFile(join(root, 'a.md'), '# a');
      artifacts = new MissionControlArtifacts(fakeGit('?? a.md\0'));
      artifacts.setNotifier((u) => updates.push(u));
      const l = await list(artifacts);
      const refs: string[] = [];
      for (let i = 0; i < 2; i++) {
        const r = await artifacts.run(selection(), { op: 'open', snapshot: l.snapshot, index: 0 });
        if (r.kind === 'opened') refs.push(r.editorRef);
      }
      const uri = vscode.Uri.file(join(root, 'a.md'));
      const tabs = [
        __tabs.open(new TabInputCustom(uri, MD)),
        __tabs.open(new TabInputCustom(uri, MD)),
      ];
      __tabs.close(tabs[0]!);
      expect(__watchers[0]?.disposed).toBe(false);
      await writeFile(join(root, 'a.md'), '# a2');
      __watchers[0]?.fireChange(uri);
      await vi.waitFor(() => expect(updates.filter((u) => u.state === 'stale')).toHaveLength(2));
      __tabs.close(tabs[1]!);
      expect(__watchers[0]?.disposed).toBe(true);
      expect(
        updates
          .filter((u) => u.state === 'closed')
          .map((u) => u.editorRef)
          .sort(),
      ).toEqual([...refs].sort());
    });

    it('globの特殊文字を含む名前でも通知が届き、他のファイルの変更は無視する', async () => {
      await writeFile(join(root, '[draft].md'), '# d');
      artifacts = new MissionControlArtifacts(fakeGit('?? [draft].md\0'));
      artifacts.setNotifier((u) => updates.push(u));
      const l = await list(artifacts);
      await artifacts.run(selection(), { op: 'open', snapshot: l.snapshot, index: 0 });
      expect((__watchers[0]?.pattern as { pattern: string }).pattern).toBe('*');
      await writeFile(join(root, '[draft].md'), '# d2');
      __watchers[0]?.fireChange(vscode.Uri.file(join(root, 'other.md')));
      await new Promise((r) => setTimeout(r, 30));
      expect(updates).toHaveLength(0);
      __watchers[0]?.fireChange(vscode.Uri.file(join(root, '[draft].md')));
      await vi.waitFor(() => expect(updates).toHaveLength(1));
      expect(updates[0]).toMatchObject({ state: 'stale' });
    });

    it('独自パネルは読めなくなった理由を消失と区別して通知する', async () => {
      await writeFile(join(root, 'a.md'), '![x](https://e.com/a.png)');
      artifacts = new MissionControlArtifacts(fakeGit('?? a.md\0'));
      artifacts.setNotifier((u) => updates.push(u));
      const l = await list(artifacts);
      const r = await artifacts.run(selection(), { op: 'open', snapshot: l.snapshot, index: 0 });
      expect(r).toMatchObject({ kind: 'opened', mode: 'sandbox' });
      await writeFile(join(root, 'a.md'), 'x'.repeat(2 * 1024 * 1024 + 1));
      __watchers[0]?.fireChange(vscode.Uri.file(join(root, 'a.md')));
      await vi.waitFor(() => expect(updates).toHaveLength(1));
      expect(updates[0]).toMatchObject({ state: 'unreadable' });
      expect(updates[0]?.reason).toContain('元の場所: a.md');
    });

    it('標準の表示は消失以外で読めなくなると閉じる（上限超えで検査を外す迂回を防ぐ）', async () => {
      await writeFile(join(root, 'a.md'), '# a');
      artifacts = new MissionControlArtifacts(fakeGit('?? a.md\0'));
      artifacts.setNotifier((u) => updates.push(u));
      const l = await list(artifacts);
      await artifacts.run(selection(), { op: 'open', snapshot: l.snapshot, index: 0 });
      await writeFile(join(root, 'a.md'), 'x'.repeat(2 * 1024 * 1024 + 1));
      __watchers[0]?.fireChange(vscode.Uri.file(join(root, 'a.md')));
      await vi.waitFor(() => expect(updates).toHaveLength(1));
      expect(updates[0]).toMatchObject({ state: 'closed' });
      expect(updates[0]?.reason).toContain('元の場所: a.md');
      expect(__watchers[0]?.disposed).toBe(true);
    });

    it('開く途中でパネルが破棄されたら購読を作らず、開いた独自パネルを閉じる', async () => {
      await writeFile(join(root, 'a.md'), '<script>1</script>');
      artifacts = new MissionControlArtifacts(fakeGit('?? a.md\0'));
      const l = await list(artifacts);
      let calls = 0;
      const dispose = () => {
        if (++calls === 4) artifacts.disposeAll();
        return selection()();
      };
      const r = await artifacts.run(dispose, { op: 'open', snapshot: l.snapshot, index: 0 });
      expect(r).toMatchObject({ kind: 'unavailable', stale: true });
      expect(__watchers).toHaveLength(0);
      expect(__mock.createdPanels.every((p) => p.disposed)).toBe(true);
    });

    it('閉じたプレビューの再読込は closed を返す', async () => {
      await writeFile(join(root, 'a.md'), '# a');
      artifacts = new MissionControlArtifacts(fakeGit('?? a.md\0'));
      const l = await list(artifacts);
      const r = await artifacts.run(selection(), { op: 'open', snapshot: l.snapshot, index: 0 });
      if (r.kind !== 'opened') throw new Error('opened expected');
      artifacts.disposeAll();
      expect(
        await artifacts.run(selection(), { op: 'reload', editorRef: r.editorRef }),
      ).toMatchObject({ kind: 'unavailable', closed: true });
    });
  });

  describe('自己レビューの指摘', () => {
    const MD = 'vscode.markdown.preview.editor';
    const EXTERNAL = '![x](https://e.com/a.png)';
    const updates: ArtifactUpdate[] = [];
    let artifacts: MissionControlArtifacts;
    const asUser = process.getuid?.() !== 0;

    async function openFirst(files: Record<string, string | Buffer>, status: string) {
      for (const [name, body] of Object.entries(files)) await writeFile(join(root, name), body);
      artifacts = new MissionControlArtifacts(fakeGit(status));
      artifacts.setNotifier((u) => updates.push(u));
      const l = await list(artifacts);
      const r = await artifacts.run(selection(), { op: 'open', snapshot: l.snapshot, index: 0 });
      return { l, r };
    }
    const uriOf = (name: string) => vscode.Uri.file(join(root, name));

    beforeEach(() => {
      updates.length = 0;
      __watchers.length = 0;
      __tabs.reset();
    });
    afterEach(() => artifacts.disposeAll());

    it('開く直前に作業ルート外へのリンクへ差し替えられたら開かない', async () => {
      await writeFile(join(root, 'a.md'), '# a');
      const outside = await mkdtemp(join(tmpdir(), 'artifacts-outside-'));
      try {
        await writeFile(join(outside, 'x.md'), '# x');
        artifacts = new MissionControlArtifacts(fakeGit('?? a.md\0'));
        const l = await list(artifacts);
        await rm(join(root, 'a.md'));
        await symlink(join(outside, 'x.md'), join(root, 'a.md'));
        const spy = vi.spyOn(vscode.commands, 'executeCommand');
        const r = await artifacts.run(selection(), { op: 'open', snapshot: l.snapshot, index: 0 });
        expect(r).toMatchObject({ kind: 'unavailable', path: 'a.md' });
        expect(spy).not.toHaveBeenCalled();
      } finally {
        await rm(outside, { recursive: true, force: true });
      }
    });

    it('作業ルート自体がリンク配下でも一覧に出る', async () => {
      const link = `${root}-link`;
      await symlink(root, link);
      try {
        await writeFile(join(root, 'a.md'), '# a');
        artifacts = new MissionControlArtifacts(fakeGit());
        const l = await artifacts.run(() => ({ watch, root: link, output: 'a.md' }), {
          op: 'list',
        });
        expect(l.kind === 'list' && l.list.entries.map((e) => e.path)).toEqual(['a.md']);
      } finally {
        await rm(link, { force: true });
      }
    });

    it('拡張子と先頭バイトが合わない画像は開けない', async () => {
      await writeFile(join(root, 'ok.png'), PNG);
      await writeFile(join(root, 'fake.png'), 'not an image at all');
      await writeFile(join(root, 'g.gif'), 'GIF89a......');
      await writeFile(join(root, 'w.webp'), 'RIFF....WEBP');
      await writeFile(join(root, 'j.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
      await writeFile(join(root, 'bad.webp'), 'RIFF....WAVE');
      artifacts = new MissionControlArtifacts(
        fakeGit('?? ok.png\0?? fake.png\0?? g.gif\0?? w.webp\0?? j.jpg\0?? bad.webp\0'),
      );
      const l = await list(artifacts);
      expect(l.entries.map((e) => e.path)).toEqual(['g.gif', 'j.jpg', 'ok.png', 'w.webp']);
    });

    it('標準で開いたあと外部参照入りに書き換わると、タブを閉じて理由を通知する', async () => {
      const { r } = await openFirst({ 'a.md': '# a' }, '?? a.md\0');
      if (r.kind !== 'opened') throw new Error('opened expected');
      __tabs.open(new TabInputCustom(uriOf('a.md'), MD));
      await writeFile(join(root, 'a.md'), EXTERNAL);
      __watchers[0]?.fireChange(uriOf('a.md'));
      await vi.waitFor(() => expect(updates).toHaveLength(1));
      expect(updates[0]).toMatchObject({ editorRef: r.editorRef, state: 'closed' });
      expect(updates[0]?.reason).toContain('標準の表示を閉じました（元の場所: a.md）');
      expect(vscode.window.tabGroups.all[0]?.tabs).toHaveLength(0);
      expect(__watchers[0]?.disposed).toBe(true);
    });

    it('標準で開いた画像が形式違いへ差し替わると、タブを閉じて理由を通知する', async () => {
      const { r } = await openFirst({ 'a.png': PNG }, '?? a.png\0');
      if (r.kind !== 'opened') throw new Error('opened expected');
      __tabs.open(new TabInputCustom(uriOf('a.png'), 'imagePreview.previewEditor'));
      await writeFile(join(root, 'a.png'), '<svg><script/></svg>');
      __watchers[0]?.fireChange(uriOf('a.png'));
      await vi.waitFor(() => expect(updates).toHaveLength(1));
      expect(updates[0]).toMatchObject({ editorRef: r.editorRef, state: 'closed' });
      expect(updates[0]?.reason).toContain('拡張子と合わない');
      expect(vscode.window.tabGroups.all[0]?.tabs).toHaveLength(0);
    });

    it('「..」で始まる名前のディレクトリ配下は作業ルート内として開く', async () => {
      await mkdir(join(root, '..docs'));
      const { r } = await openFirst({ '..docs/a.md': '# a' }, '?? ..docs/a.md\0');
      expect(r).toMatchObject({ kind: 'opened', path: '..docs/a.md' });
    });

    it('再読込で外部参照入りと分かったら、タブを閉じて解放する', async () => {
      const { r } = await openFirst({ 'a.md': '# a' }, '?? a.md\0');
      if (r.kind !== 'opened') throw new Error('opened expected');
      __tabs.open(new TabInputCustom(uriOf('a.md'), MD));
      await writeFile(join(root, 'a.md'), EXTERNAL);
      const reloaded = await artifacts.run(selection(), { op: 'reload', editorRef: r.editorRef });
      expect(reloaded).toMatchObject({ kind: 'unavailable', closed: true });
      expect(JSON.stringify(reloaded)).toContain('標準の表示を閉じました');
      expect(vscode.window.tabGroups.all[0]?.tabs).toHaveLength(0);
      expect(__watchers[0]?.disposed).toBe(true);
    });

    it('消えたあと同じ内容で戻ると回復を通知し、違う内容ならstale', async () => {
      const { r } = await openFirst({ 'a.md': '# a' }, '?? a.md\0');
      if (r.kind !== 'opened') throw new Error('opened expected');
      await rm(join(root, 'a.md'));
      __watchers[0]?.fireDelete(uriOf('a.md'));
      await vi.waitFor(() => expect(updates.map((u) => u.state)).toEqual(['missing']));
      await writeFile(join(root, 'a.md'), '# a');
      __watchers[0]?.fireCreate(uriOf('a.md'));
      await vi.waitFor(() => expect(updates.map((u) => u.state)).toEqual(['missing', 'ok']));
      await rm(join(root, 'a.md'));
      __watchers[0]?.fireDelete(uriOf('a.md'));
      await vi.waitFor(() => expect(updates).toHaveLength(3));
      await writeFile(join(root, 'a.md'), '# b');
      __watchers[0]?.fireCreate(uriOf('a.md'));
      await vi.waitFor(() => expect(updates.at(-1)?.state).toBe('stale'));
    });

    it('連続した変更は確認を1本にまとめる', async () => {
      const { r } = await openFirst({ 'a.md': '# a' }, '?? a.md\0');
      if (r.kind !== 'opened') throw new Error('opened expected');
      await writeFile(join(root, 'a.md'), '# a2');
      for (let i = 0; i < 5; i++) __watchers[0]?.fireChange(uriOf('a.md'));
      await vi.waitFor(() => expect(updates.length).toBeGreaterThan(0));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(updates.length).toBeLessThanOrEqual(2);
    });

    it('標準のビューを開いたあとに会話が変わったら、開いたタブを閉じる', async () => {
      await writeFile(join(root, 'a.md'), '# a');
      artifacts = new MissionControlArtifacts(fakeGit('?? a.md\0'));
      const l = await list(artifacts);
      let gone = false;
      vi.spyOn(vscode.commands, 'executeCommand').mockImplementation(() => {
        __tabs.open(new TabInputCustom(uriOf('a.md'), MD));
        gone = true;
        return Promise.resolve(undefined);
      });
      const r = await artifacts.run(() => (gone ? undefined : { watch, root, output: '' }), {
        op: 'open',
        snapshot: l.snapshot,
        index: 0,
      });
      expect(r).toMatchObject({ kind: 'unavailable', stale: true });
      expect(vscode.window.tabGroups.all[0]?.tabs).toHaveLength(0);
    });

    it('標準のビューで開く途中に中身が変わったら、開いたタブを閉じる', async () => {
      await writeFile(join(root, 'a.md'), '# a');
      artifacts = new MissionControlArtifacts(fakeGit('?? a.md\0'));
      const l = await list(artifacts);
      vi.spyOn(vscode.commands, 'executeCommand').mockImplementation(async () => {
        __tabs.open(new TabInputCustom(uriOf('a.md'), MD));
        await writeFile(join(root, 'a.md'), '![x](https://e.com/a.png)');
        return undefined;
      });
      const r = await artifacts.run(selection(), { op: 'open', snapshot: l.snapshot, index: 0 });
      expect(r).toMatchObject({ kind: 'unavailable', stale: true });
      expect(JSON.stringify(r)).toContain('開く途中で中身が変わった');
      expect(vscode.window.tabGroups.all[0]?.tabs).toHaveLength(0);
      expect(__watchers).toHaveLength(0);
    });

    it('別の会話の参照が使っているタブは、開く途中で無効になっても閉じない', async () => {
      const { r: first } = await openFirst({ 'a.md': '# a' }, '?? a.md\0');
      expect(first).toMatchObject({ kind: 'opened' });
      __tabs.open(new TabInputCustom(uriOf('a.md'), MD));
      const l = await list(artifacts);
      let gone = false;
      vi.spyOn(vscode.commands, 'executeCommand').mockImplementation(() => {
        gone = true;
        return Promise.resolve(undefined);
      });
      const r = await artifacts.run(() => (gone ? undefined : { watch, root, output: '' }), {
        op: 'open',
        snapshot: l.snapshot,
        index: 0,
      });
      expect(r).toMatchObject({ kind: 'unavailable', stale: true });
      expect(vscode.window.tabGroups.all[0]?.tabs).toHaveLength(1);
    });

    it('全解除で独自パネルも閉じる', async () => {
      const { r } = await openFirst({ 'a.md': EXTERNAL }, '?? a.md\0');
      expect(r).toMatchObject({ kind: 'opened', mode: 'sandbox' });
      const panel = __mock.createdPanels[0];
      expect(panel?.visible).toBe(true);
      artifacts.disposeAll();
      expect(panel?.visible).toBe(false);
      expect(updates).toHaveLength(0);
    });

    it('再読込の途中で解放されたらclosedを返す', async () => {
      const { r } = await openFirst({ 'a.md': '# a' }, '?? a.md\0');
      if (r.kind !== 'opened') throw new Error('opened expected');
      const pending = artifacts.run(selection(), { op: 'reload', editorRef: r.editorRef });
      artifacts.disposeAll();
      expect(await pending).toMatchObject({ kind: 'unavailable', closed: true });
    });

    it.runIf(asUser)('読み取り権限が無いとopenもreloadも読めない理由を返す', async () => {
      const { r } = await openFirst({ 'a.md': '# a', 'b.md': '# b' }, '?? a.md\0?? b.md\0');
      if (r.kind !== 'opened') throw new Error('opened expected');
      const l = await list(artifacts);
      await chmod(join(root, 'b.md'), 0o000);
      const opened = await artifacts.run(selection(), {
        op: 'open',
        snapshot: l.snapshot,
        index: indexOf(l, 'b.md'),
      });
      expect(JSON.stringify(opened)).toContain('読み取れません（元の場所: b.md）');
      await chmod(join(root, 'a.md'), 0o000);
      const reloaded = await artifacts.run(selection(), { op: 'reload', editorRef: r.editorRef });
      expect(reloaded).toMatchObject({ kind: 'unavailable', stale: false });
      expect(JSON.stringify(reloaded)).toContain('読み取れません（元の場所: a.md）');
    });

    it('独自パネルを作れなかったら安全な表示を開けなかったと返す', async () => {
      class Failing extends MissionControlArtifacts {
        protected override openSandbox(): never {
          throw new Error('boom');
        }
      }
      await writeFile(join(root, 'a.md'), EXTERNAL);
      artifacts = new Failing(fakeGit('?? a.md\0'));
      const l = await list(artifacts);
      const r = await artifacts.run(selection(), { op: 'open', snapshot: l.snapshot, index: 0 });
      expect(JSON.stringify(r)).toContain('安全な表示を開けませんでした（元の場所: a.md）');
    });
  });
});
