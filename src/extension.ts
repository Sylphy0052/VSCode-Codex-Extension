import { join } from 'node:path';
import * as vscode from 'vscode';
import { startApp } from './host/app';
import { createProviders } from './host/providers';

export function activate(context: vscode.ExtensionContext): void {
  const configured = (cli: string): string | undefined =>
    vscode.workspace.getConfiguration('agentSessions').get(`${cli}.path`);
  const guard = {
    folder: join(context.globalStorageUri.fsPath, 'antigravity-plan'),
    script: join(context.extensionUri.fsPath, 'dist', 'antigravityHook.js'),
  };
  startApp(context, createProviders(configured, guard));
}

export function deactivate(): void {}
