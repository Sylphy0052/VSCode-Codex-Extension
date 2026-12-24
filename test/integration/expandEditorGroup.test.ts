import * as assert from 'node:assert';
import * as vscode from 'vscode';

/**
 * 「チャットタブで開く」が使うコマンドの動き（Issue #2825）。
 *
 * `src/view/chatManagerBase.ts`の`expandEditorGroup`は、続けて呼んでも広がったままになることを
 * 前提にしている。VS Code側の動きが変わったら気付けるように、実物で幅を確かめる。
 */
suite('エディターグループを広げるコマンド', () => {
  const EXPAND = 'workbench.action.minimizeOtherEditors';
  const TOGGLE = 'workbench.action.toggleMaximizeEditorGroup';

  /** 右のグループの幅が全体に占める割合。 */
  const rightShare = async (): Promise<number> => {
    const layout = await vscode.commands.executeCommand<{ groups: Array<{ size?: number }> }>(
      'vscode.getEditorLayout',
    );
    const sizes = layout.groups.map((group) => group.size ?? 0);
    assert.strictEqual(sizes.length, 2);
    return (sizes[1] ?? 0) / sizes.reduce((sum, size) => sum + size, 0);
  };

  const open = async (viewColumn: vscode.ViewColumn): Promise<void> => {
    const document = await vscode.workspace.openTextDocument({ content: String(viewColumn) });
    await vscode.window.showTextDocument(document, { viewColumn, preview: false });
  };

  setup(async () => {
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await open(vscode.ViewColumn.One);
    await open(vscode.ViewColumn.Two);
    await vscode.commands.executeCommand('workbench.action.evenEditorWidths');
  });

  teardown(async () => {
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  });

  test('続けて呼んでも、左右に分けた幅へ戻らない', async () => {
    const even = await rightShare();
    await vscode.commands.executeCommand(EXPAND);
    const once = await rightShare();
    await vscode.commands.executeCommand(EXPAND);
    const twice = await rightShare();
    assert.ok(once > even + 0.05, `1回目で広がらない: ${String(even)} → ${String(once)}`);
    assert.ok(twice >= once - 0.01, `2回目で戻る: ${String(once)} → ${String(twice)}`);
  });

  test('利用者が最大化しているときに呼んでも、左右に分けた幅へ戻らない', async () => {
    const even = await rightShare();
    await vscode.commands.executeCommand(TOGGLE);
    await vscode.commands.executeCommand(EXPAND);
    const share = await rightShare();
    assert.ok(share > even + 0.05, `最大化中に呼ぶと戻る: ${String(even)} → ${String(share)}`);
  });
});
