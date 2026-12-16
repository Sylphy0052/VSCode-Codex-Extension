import { observeChatInputFocus } from '../../view/chatInputFocusScript';
import { render } from 'preact';
import { App } from './app';
import { createBridge, type VsCodeApi } from './bridge';
import { isBrowserMissionControl, withBrowserOperations } from './browserBridge';

/**
 * Mission Control（Issue #2136）のwebviewの入口。esbuildで`dist/missionControl.js`へ
 * 1ファイルにまとめ、nonce付きの`<script src>`で読む（`missionControlView.ts`）。
 */
declare function acquireVsCodeApi(): VsCodeApi;

const root = document.getElementById('root');
if (root !== null) {
  const api = acquireVsCodeApi();
  observeChatInputFocus(document, window, api);
  const bridge = createBridge(api, window);
  render(
    <App
      bridge={
        isBrowserMissionControl(window)
          ? withBrowserOperations(bridge, document, navigator)
          : bridge
      }
    />,
    root,
  );
}
