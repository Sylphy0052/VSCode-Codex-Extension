import { afterEach, describe, expect, it } from 'vitest';
import { window } from '../mocks/vscode';
import { typeLoginCommand } from '../../src/view/loginTerminal';

/** ログインのコマンドを入力するターミナル（Issue #29・#2427）。 */
describe('typeLoginCommand', () => {
  const target = window as unknown as Record<string, unknown>;

  afterEach(() => {
    delete target['createTerminal'];
  });

  it('毎回新しいターミナルを開き、コマンドは入力するだけで実行しない', () => {
    const sent: Array<{ terminal: number; text: string; addNewLine: boolean | undefined }> = [];
    let created = 0;
    target['createTerminal'] = () => {
      const id = created++;
      return {
        show: () => undefined,
        sendText: (text: string, addNewLine?: boolean) => {
          sent.push({ terminal: id, text, addNewLine });
        },
      };
    };
    typeLoginCommand('claude auth login');
    typeLoginCommand('claude auth login');
    expect(created).toBe(2);
    expect(sent).toEqual([
      { terminal: 0, text: 'claude auth login', addNewLine: false },
      { terminal: 1, text: 'claude auth login', addNewLine: false },
    ]);
  });
});
