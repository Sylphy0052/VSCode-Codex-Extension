import { render } from 'preact';
import { vscode } from '../common/vscode';
import '../common/base.css';
import { App, type Saved } from './App';
import './style.css';

const root = document.getElementById('root');
if (root !== null) {
  const saved = (vscode.getState() ?? {}) as Saved;
  render(
    <App
      saved={saved}
      post={(message) => vscode.postMessage(message)}
      save={(state) => vscode.setState(state)}
    />,
    root,
  );
}
