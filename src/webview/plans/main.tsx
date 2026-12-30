import { render } from 'preact';
import { vscode } from '../common/vscode';
import '../common/base.css';
import { App } from './App';
import './style.css';

const root = document.getElementById('root');
if (root !== null) render(<App post={(message) => vscode.postMessage(message)} />, root);
