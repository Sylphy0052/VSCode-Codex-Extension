import { join } from 'node:path';
import * as vscode from 'vscode';
import { takeBase } from './core/snapshot';
import { startApp } from './host/app';
import { commandOf, createProviders } from './host/providers';

export function activate(context: vscode.ExtensionContext): void {
  const configured = (cli: string): string | undefined =>
    vscode.workspace.getConfiguration('agentSessions').get(`${cli}.path`);
  const guard = {
    folder: join(context.globalStorageUri.fsPath, 'antigravity-plan'),
    script: join(context.extensionUri.fsPath, 'dist', 'antigravityHook.js'),
  };
  startApp(context, createProviders(configured, guard), takeBase, (cli) =>
    commandOf(configured, cli),
  );
}

export function deactivate(): void {}
