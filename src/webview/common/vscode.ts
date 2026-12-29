interface VsCodeApi {
  postMessage(message: unknown): void;
  getState(): unknown;
  setState(state: unknown): void;
}
declare function acquireVsCodeApi(): VsCodeApi;

/** 1つの画面で1回しか取れないので、ここだけで取る。 */
export const vscode = acquireVsCodeApi();
