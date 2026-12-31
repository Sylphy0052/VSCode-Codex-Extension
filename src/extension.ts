import { join } from 'node:path';
import type * as vscode from 'vscode';
import { takeBase } from './core/snapshot';
import { startApp } from './host/app';
import { commandOf, createProviders } from './host/providers';
import { configuredPath } from './host/settings';

export function activate(context: vscode.ExtensionContext): void {
  const guard = {
    folder: join(context.globalStorageUri.fsPath, 'antigravity-plan'),
    script: join(context.extensionUri.fsPath, 'dist', 'antigravityHook.js'),
  };
  startApp(context, createProviders(configuredPath, guard), takeBase, (cli) =>
    commandOf(configuredPath, cli),
  );
}

export function deactivate(): void {}
