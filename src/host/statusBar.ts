import * as vscode from 'vscode';
import type { ToSidebar } from '../shared/model';
import type { BoardWatch } from './boardWatch';

/** 要対応と作業中の件数。サイドバーを一度も開いていなくても出る。 */
export function createStatusBar(watch: BoardWatch): vscode.Disposable {
  const item = vscode.window.createStatusBarItem(
    'agentSessions.status',
    vscode.StatusBarAlignment.Left,
  );
  item.name = 'Agent Sessions';
  item.command = 'agentSessions.openNow';
  watch.listen((state) => {
    item.text = textOf(state);
    item.tooltip =
      state.type === 'board'
        ? '開いている全部のリポジトリの分。押すと「いま」を開く'
        : `会話の一覧を読めない: ${state.text}`;
    item.accessibilityInformation = { label: `Agent Sessions、${textOf(state, '、')}` };
    item.show();
  });
  return item;
}

function textOf(state: ToSidebar, separator = ' · '): string {
  if (state.type === 'failed') return '会話の一覧を読めない';
  const { attention, running } = state.board;
  return [`要対応 ${attention.length}`, `作業中 ${running}`].join(separator);
}
