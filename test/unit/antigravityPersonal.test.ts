import { beforeEach, expect, it, vi } from 'vitest';
import { pickPersonalInstruction } from '../../src/antigravity/skills';
const files = vi.hoisted(() => ({ pick: vi.fn(), list: vi.fn(), read: vi.fn(), stat: vi.fn() }));
vi.mock('vscode', () => ({ window: { showQuickPick: files.pick } }));
vi.mock('node:fs/promises', () => ({ lstat: files.stat, readFile: files.read }));
vi.mock('../../src/provider/extensionSkills', () => ({
  UserSkillStore: class {
    list = files.list;
  },
}));
beforeEach(() => {
  vi.resetAllMocks();
  files.list.mockResolvedValue(['demo']);
  files.stat.mockImplementation(async (path: string) => ({
    isDirectory: () => !path.endsWith('.md'),
    isFile: () => path.endsWith('.md'),
    size: 100,
  }));
  files.read.mockResolvedValue('選択した内容');
});

it.each([
  [0, '.codex/AGENTS.md'],
  [1, '.claude/CLAUDE.md'],
  [2, '.codex/skills/demo/SKILL.md'],
  [3, '.claude/skills/demo/SKILL.md'],
] as const)('選択した項目だけを下書きにする　%i', async (index, suffix) => {
  files.pick.mockImplementationOnce((items) => items[index]).mockResolvedValueOnce('demo');
  expect(await pickPersonalInstruction()).toContain('選択した内容');
  expect(files.read).toHaveBeenCalledOnce();
  expect(files.read.mock.calls[0]![0].replaceAll('\\', '/')).toMatch(suffix);
});
it.each(['ファイルなし', '上限超過', '候補なし', '取消'])(
  '個人設定の本文を読まない　%s',
  async (scenario) => {
    const skill = scenario === '候補なし' || scenario === '取消';
    files.pick.mockImplementationOnce((items) => items[skill ? 2 : 0]);
    if (scenario === '候補なし') files.list.mockResolvedValue([]);
    if (scenario === 'ファイルなし') files.stat.mockRejectedValue(new Error('ENOENT'));
    if (scenario === '上限超過')
      files.stat.mockResolvedValue({
        isDirectory: () => true,
        isFile: () => true,
        size: 256 * 1024 + 1,
      });
    if (scenario === '取消') expect(await pickPersonalInstruction()).toBeUndefined();
    else await expect(pickPersonalInstruction()).rejects.toThrow();
    expect(files.read).not.toHaveBeenCalled();
  },
);
