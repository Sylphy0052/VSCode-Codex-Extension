import { expect, it, vi } from 'vitest';
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { matchingFile } from '../../src/antigravity/restore';
import { ConversationContent } from '../../src/antigravity/content';

vi.mock('vscode', () => ({}));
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
    ],
  });
  expect(content.edit(1)).toBeUndefined();
  content.update(update);
  expect(content.edit(1)).toEqual(edit);
  expect(post).toHaveBeenLastCalledWith(
    expect.objectContaining({ edits: [{ index: 1, path: 'a' }] }),
  );
  for (let i = 0; i < 20; i++) content.update(update);
  expect(content.edit(1)).toBeUndefined();
});
