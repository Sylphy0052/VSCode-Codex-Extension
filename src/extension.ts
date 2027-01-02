import { join } from 'node:path';
import type * as vscode from 'vscode';
import { takeBase } from './core/snapshot';
import { startApp } from './host/app';
import { commandOf, createProviders } from './host/providers';
import { configuredPath } from './host/settings';

let shutDown: (() => Promise<void>) | undefined;

export function activate(context: vscode.ExtensionContext): void {
  const guard = {
    folder: join(context.globalStorageUri.fsPath, 'antigravity-plan'),
    script: join(context.extensionUri.fsPath, 'dist', 'antigravityHook.js'),
  };
  shutDown = startApp(context, createProviders(configuredPath, guard), takeBase, (cli) =>
    commandOf(configuredPath, cli),
  );
}

/** VS Codeは、返した約束を待ってから、拡張機能のプロセスを終える（長くても5秒）。 */
export async function deactivate(): Promise<void> {
  await shutDown?.();
  shutDown = undefined;
}
