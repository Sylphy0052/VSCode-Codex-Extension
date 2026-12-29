import { render } from 'preact';
import { vscode } from '../common/vscode';
import '../common/base.css';
import { App, type Saved } from './App';
import './style.css';

const root = document.getElementById('root');
if (root !== null) {
  const post = (message: unknown): void => vscode.postMessage(message);
  const drafts = (vscode.getState() as Partial<Saved> | undefined)?.drafts ?? {};
  render(<App post={post} drafts={drafts} save={(state) => vscode.setState(state)} />, root);
}
