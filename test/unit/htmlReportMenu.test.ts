import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { Uri, type ExtensionContext } from 'vscode';
import { runReportId } from '../../src/htmlReport';
import { setupHtmlReport } from '../../src/view/htmlReportMenu';

const menu = vi.hoisted(() => ({
  register: vi.fn<(_id: string, _show: () => Promise<void>) => void>(),
  select: vi.fn<(items: { action: string }[]) => { action: string } | undefined>(),
  execute: vi.fn(),
}));

vi.mock('vscode', async (original) => {
  const vscode = await original<typeof import('../mocks/vscode')>();
  return {
    ...vscode,
    commands: { ...vscode.commands, registerCommand: menu.register, executeCommand: menu.execute },
    window: { ...vscode.window, showQuickPick: menu.select },
    workspace: { ...vscode.workspace, onDidChangeConfiguration: vi.fn() },
  };
});

it('HTMLが通常ファイルのときだけ開く操作を出し、保存待ちだけでもその場所を表示する', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'report-menu-'));
  try {
    // Kanbanを選択中は会話タブを参照しない。
    const context: Partial<ExtensionContext> = {
      globalStorageUri: Uri.file(dir),
      subscriptions: [],
    };
    const args = [context, dir, {}, {}, {}, {}] as Parameters<typeof setupHtmlReport>;
    const target = setupHtmlReport(...args);
    target.kanban = () => ({ runId: 'run' });
    const show = menu.register.mock.calls[0]![1];
    const path = join(dir, 'html-reports', runReportId('run'));
    const file = join(path, 'report.html');
    const queued = join(path, 'queued-' + 'a'.repeat(36) + '.json');
    await mkdir(path, { recursive: true });
    await writeFile(queued, '[]');
    menu.select.mockImplementation((items) => items.find((item) => item.action === 'reveal'));
    const actions = async () => {
      await show();
      return menu.select.mock.lastCall![0].map((item) => item.action);
    };
    const before = await actions();
    expect(before).toContain('reveal');
    expect(before).not.toContain('open');
    expect(menu.execute).toHaveBeenCalledWith('revealFileInOS', { fsPath: queued });
    await mkdir(file);
    expect(await actions()).not.toContain('open');
    await rm(file, { recursive: true });
    await writeFile(file, '報告');
    expect(await actions()).toContain('open');
    expect(menu.execute).toHaveBeenLastCalledWith('revealFileInOS', { fsPath: file });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
