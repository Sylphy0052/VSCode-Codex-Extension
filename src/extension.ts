import * as vscode from 'vscode';
import { startApp } from './host/app';
import { createProviders } from './host/providers';

export function activate(context: vscode.ExtensionContext): void {
  const configured = (cli: string): string | undefined =>
    vscode.workspace.getConfiguration('agentSessions').get(`${cli}.path`);
  startApp(context, createProviders(configured));
}

export function deactivate(): void {}
