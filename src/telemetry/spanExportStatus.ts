// 画面（webview）からも読む型。Nodeに依るモジュールをここから読み込まない（Issue #2433）

/** 決まった語だけを持つ。例外の文や応答の本文は、宛先の情報を含みうるので入れない。 */
export type ExportErrorCode = 'timeout' | 'network' | 'rejected' | 'queueFull' | `http${number}`;

export interface SpanExporterStatus {
  readonly state: 'disabled' | 'invalidEndpoint' | 'enabled';
  /** 実際に送るURL。送信先が使えないときは無い */
  readonly url?: string | undefined;
  /** 送れた区間・捨てた区間の数（このウィンドウで、今の設定にしてから） */
  readonly sent: number;
  readonly dropped: number;
  readonly queuedRuns: number;
  readonly lastResult?:
    | { readonly at: number; readonly ok: true }
    | { readonly at: number; readonly ok: false; readonly error: ExportErrorCode }
    | undefined;
}
