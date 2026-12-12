import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { configureExtensionSkillRoots } from '../../src/provider/extensionSkills';
import { pickSkill } from '../../src/antigravity/skills';

const pick = vi.hoisted(() => vi.fn());
vi.mock('vscode', () => ({ window: { showQuickPick: pick } }));
const bundled = join(process.cwd(), 'resources', 'skills-plugin');
afterEach(() => {
  configureExtensionSkillRoots(() => []);
  pick.mockReset();
});

it('選んだ同梱Skillの本文だけを、確認できる下書きにする', async () => {
  configureExtensionSkillRoots(() => [bundled]);
  pick.mockImplementationOnce((items) =>
    items.find((item: { label: string }) => item.label === 'codex-ext:gitlab-review'),
  );
  const text = await pickSkill(bundled);
  expect(text).toContain('【codex-ext:gitlab-review】');
  expect(text).toContain('name: gitlab-review');
  expect(text).not.toContain(bundled);
});

it('キャンセルしたら入力に追加しない', async () => {
  configureExtensionSkillRoots(() => [bundled]);
  pick.mockResolvedValueOnce(undefined);
  expect(await pickSkill(bundled)).toBeUndefined();
});

it('選択中に候補が無効になった場合は読み込まない', async () => {
  configureExtensionSkillRoots(() => [bundled]);
  pick.mockImplementationOnce((items) => {
    configureExtensionSkillRoots(() => []);
    return items[0];
  });
  await expect(pickSkill(bundled)).rejects.toThrow('選び直して');
  await expect(pickSkill(bundled)).rejects.toThrow('Skillがありません');
});
