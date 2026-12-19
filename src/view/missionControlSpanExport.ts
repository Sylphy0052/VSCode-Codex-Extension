import * as vscode from 'vscode';
import {
  EXCLUDED_ITEMS,
  EXPORTED_ITEMS,
  isPlaintextRemote,
  parseEndpoint,
} from '../telemetry/otlp';
import type { SpanExporterConfig } from '../telemetry/spanExporter';
import type { SpanExporterStatus } from '../telemetry/spanExportStatus';
import type { McSpanExport } from '../webview/missionControl/protocol';

/** 処理記録の出力の設定（Issue #2433）。`package.json`のキーと合わせる。 */
export const SPAN_EXPORT_SECTION = 'agent.openTelemetry';

export interface SpanExportChange {
  readonly enabled: boolean;
  readonly endpoint: string;
}

export interface McSpanExportPort {
  status(): McSpanExport;
  /** 失敗したら理由の文、変えたか取り消したなら`undefined`。 */
  set(change: SpanExportChange): Promise<string | undefined>;
}

export function readSpanExportConfig(): SpanExporterConfig {
  const config = vscode.workspace.getConfiguration(SPAN_EXPORT_SECTION);
  const endpoint = config.get<unknown>('endpoint');
  return {
    enabled: config.get<unknown>('enabled') === true,
    endpoint: typeof endpoint === 'string' ? endpoint : '',
  };
}

/** 画面から届いた変更を確かめる。形が合わなければ理由の文を返す。 */
export function parseSpanExportChange(message: Record<string, unknown>): SpanExportChange | string {
  const { enabled, endpoint } = message;
  if (typeof enabled !== 'boolean' || typeof endpoint !== 'string') {
    return '処理記録の出力の設定を読み取れませんでした';
  }
  if (enabled && parseEndpoint(endpoint) === undefined) {
    return '送信先は http:// か https:// で始まるURLにしてください。利用者名・パスワード・クエリーは付けられません';
  }
  return { enabled, endpoint: endpoint.trim() };
}

/** 有効にする前に見せる確認の本文。 */
export function spanExportConfirmation(url: string): string {
  return [
    `送信先: ${url}`,
    ...(isPlaintextRemote(url) ? ['この送信先はhttpのため、通信は暗号化されません。'] : []),
    '',
    '送る項目:',
    ...EXPORTED_ITEMS.map((item) => `・${item}`),
    '',
    EXCLUDED_ITEMS,
    '開いているすべてのウィンドウの会話が対象です。',
  ].join('\n');
}

export function createSpanExportPort(status: () => SpanExporterStatus): McSpanExportPort {
  return {
    status: () => ({ ...status(), items: EXPORTED_ITEMS, excluded: EXCLUDED_ITEMS }),
    async set(change) {
      const url = change.enabled ? parseEndpoint(change.endpoint) : undefined;
      if (change.enabled) {
        if (url === undefined) return '送信先のURLを確かめてください';
        const accept = '有効にする';
        const answer = await vscode.window.showWarningMessage(
          '処理記録をこの送信先へ送りますか？',
          { modal: true, detail: spanExportConfirmation(url) },
          accept,
        );
        if (answer !== accept) return undefined;
      }
      const config = vscode.workspace.getConfiguration(SPAN_EXPORT_SECTION);
      const target = vscode.ConfigurationTarget.Global;
      try {
        // 確かめた送信先を先に書く。有効にする方が先だと、前の送信先へ送りうる
        if (change.enabled) await config.update('endpoint', change.endpoint, target);
        await config.update('enabled', change.enabled, target);
      } catch (e: unknown) {
        return `設定を変えられませんでした: ${e instanceof Error ? e.message : String(e)}`;
      }
      return undefined;
    },
  };
}
