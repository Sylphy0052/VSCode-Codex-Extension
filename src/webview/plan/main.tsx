import { render } from 'preact';
import { vscode } from '../common/vscode';
import '../common/base.css';
import { App } from './App';
import './style.css';

const root = document.getElementById('root');
if (root !== null) {
  const post = (message: unknown): void => vscode.postMessage(message);
  render(<App post={post} save={(state) => vscode.setState(state)} />, root);
}
