// 開発サーバーの要求と応答（Issue #2430）。起動はスクリプト名とポートだけを渡し、実行内容は拡張が
// `package.json`から読み直す。停止は起動ごとのIDで指す。
export type DevServerRequest =
  { op: 'list' } | { op: 'start'; script: string; port: number } | { op: 'stop'; id: string };

export interface DevServerItem {
  id: string;
  script: string;
  /** 実行したコマンド。表示用。 */
  command: string;
  port: number;
  state: 'starting' | 'running' | 'stopping' | 'ended';
  /** 応答を確かめたURL。稼働中だけある。 */
  url?: string | undefined;
  note?: string | undefined;
  /** 出力の末尾。 */
  log: string;
  /** 起動した会話。表示用。 */
  owner: string;
  /** この会話から止められる。 */
  canStop: boolean;
}

export interface DevServerView {
  /** 作業フォルダー。 */
  place: string;
  scripts: { name: string; command: string }[];
  servers: DevServerItem[];
  /** スクリプトを出せない理由。 */
  notice?: string | undefined;
}

export type DevServerResult =
  | {
      kind: 'view';
      view: DevServerView;
      message?: string | undefined;
      /** ポートが使用中だったときに提案する番号。 */
      suggestedPort?: number | undefined;
    }
  | { kind: 'unavailable'; reason: string };
