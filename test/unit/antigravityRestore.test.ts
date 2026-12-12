import { expect, it, vi } from 'vitest';
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { matchingFile, restoreEdit } from '../../src/antigravity/restore';
import { ConversationContent } from '../../src/antigravity/content';

const host = vi.hoisted(() => ({
  open: vi.fn(),
  confirm: vi.fn(),
  show: vi.fn(),
  diff: vi.fn(),
  register: vi.fn(),
  autoSave: vi.fn(),
}));
vi.mock('vscode', () => ({
  Uri: { file: (x: string) => x, parse: (x: string) => x },
  Range: class {},
  workspace: {
    openTextDocument: host.open,
    registerTextDocumentContentProvider: host.register,
    getConfiguration: () => ({ get: host.autoSave }),
  },
  window: { showWarningMessage: host.confirm, showTextDocument: host.show },
  commands: { executeCommand: host.diff },
}));
it('ファイル全体が一致し、対象が作業場所の中にある場合だけ復元候補にする', async () => {
  const root = process.cwd();
  const edit = { path: 'README.md', oldText: '前', newText: await readFile('README.md', 'utf8') };
  expect(await matchingFile(root, edit)).toBe(join(root, edit.path));
  expect(await matchingFile(root, { ...edit, newText: edit.newText.slice(2) })).toBeUndefined();
  expect(await matchingFile(join(root, 'src'), { ...edit, path: '../README.md' })).toBeUndefined();
  expect(await matchingFile(root, { ...edit, path: '.git/config' })).toBeUndefined();
  expect(await matchingFile(root, { ...edit, oldText: '\0' })).toBeUndefined();
});

it('履歴・失敗・新規作成と削除に復元操作を出さず、本文はホストに保持する', () => {
  const post = vi.fn();
  const content = new ConversationContent(post);
  const edit = { path: 'a', oldText: '変更前', newText: '変更後' };
  const update = {
    sessionUpdate: 'tool_call_update',
    status: 'completed',
    content: [{ type: 'diff', ...edit }],
  };
  content.update(update, true);
  content.update({ ...update, status: 'failed' });
  content.update({
    ...update,
    content: [
      { type: 'diff', path: 'a', newText: '追加' },
      { type: 'diff', path: 'a', oldText: '削除' },
      { type: 'diff', ...edit, oldText: '' },
      { type: 'diff', ...edit, newText: '' },
    ],
  });
  expect(content.edit(1)).toBeUndefined();
  content.update(update);
  expect(content.edit(1)).toEqual(edit);
  expect(post).toHaveBeenLastCalledWith(
    expect.objectContaining({ edits: [{ index: 1, path: 'a' }] }),
  );
  content.update({ ...update, sessionUpdate: 'tool_call' });
  content.update(update);
  expect(content.edit(2)).toBeUndefined();
  for (let i = 0; i < 20; i++) content.update({ ...update, toolCallId: 't' + i });
  expect(content.edit(1)).toBeUndefined();
});

it.each(['取消', '編集中', '版変更', '保存設定変更', '再照合失敗', '編集失敗', '成功'])(
  '復元の確認と再検査　%s',
  async (scenario) => {
    vi.clearAllMocks();
    const root = process.cwd();
    const edit = {
      path: 'README.md',
      oldText: '元'.repeat(1200),
      newText: await readFile('README.md', 'utf8'),
    };
    const doc = {
      version: 1,
      isDirty: false,
      isClosed: false,
      getText: () => edit.newText,
      positionAt: (n: number) => n,
    };
    host.open.mockResolvedValue(doc);
    const replace = vi.fn(),
      dispose = vi.fn();
    const apply = vi.fn((callback) => {
      callback({ replace });
      return scenario !== '編集失敗';
    });
    host.show.mockResolvedValue({ document: doc, edit: apply });
    host.autoSave.mockReturnValue('off');
    host.register.mockReturnValue({ dispose });
    host.confirm.mockImplementation(() => {
      expect(host.diff).toHaveBeenCalledOnce();
      const preview = host.register.mock.calls[0]![1];
      expect(preview.provideTextDocumentContent({ path: '/before' })).toBe(edit.oldText);
      if (scenario === '編集中') doc.isDirty = true;
      if (scenario === '版変更') doc.version++;
      if (scenario === '保存設定変更') host.autoSave.mockReturnValue('afterDelay');
      if (scenario === '再照合失敗') edit.newText = '異なる内容';
      return scenario === '取消' ? undefined : '変更を戻す';
    });
    const run = restoreEdit(root, edit, () => true);
    if (scenario === '成功' || scenario === '取消') await run;
    else await expect(run).rejects.toThrow(scenario === '編集失敗' ? '変更できません' : '中止');
    expect(dispose).toHaveBeenCalledOnce();
    if (scenario === '成功' || scenario === '編集失敗')
      expect(replace).toHaveBeenCalledWith(expect.anything(), edit.oldText);
    else expect(apply).not.toHaveBeenCalled();
  },
);
