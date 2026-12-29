import type * as vscode from 'vscode';
import { startApp } from './host/app';

export function activate(context: vscode.ExtensionContext): void {
  startApp(context, new Map());
}
