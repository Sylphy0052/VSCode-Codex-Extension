import { render } from 'preact';
import { vscode } from '../common/vscode';
import '../common/base.css';
import { App, type Saved } from './App';
import './style.css';

const root = document.getElementById('root');
if (root !== null) {
  const saved = (vscode.getState() ?? {}) as Saved;
  const post = (message: unknown): void => vscode.postMessage(message);
  render(<App saved={saved} post={post} save={(state) => vscode.setState(state)} />, root);
}
