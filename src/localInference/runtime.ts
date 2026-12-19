/**
 * 推論の実行環境へ問い合わせる境界（Issue #2422）。
 *
 * 後続の機能（モデルの取得・削除 #2434、サーバーの起動・停止 #2435、導入済みと読み込み済みの
 * 区別 #2436、VRAMの使用量 #2437）も同じ境界を使う。操作に対応していないことは`unsupported`、
 * 対応しているが値が取れないことは項目の`undefined`で表し、両者を混ぜない。
 */
export type RuntimeResult<T> =
  | { status: 'ok'; data: T }
  /** この実行環境、またはこの版の拡張機能が対応していない操作。 */
  | { status: 'unsupported'; message: string }
  | { status: 'failed'; message: string };

export interface InstalledModel {
  id: string;
  /** モデルの中身を表す値。同じ名前のまま差し替わったことを見分ける。 */
  digest: string | undefined;
  sizeBytes: number | undefined;
}

export interface RunningModel {
  id: string;
  digest: string | undefined;
  contextLength: number | undefined;
  vramBytes: number | undefined;
  /** 解放の予定時刻（ISO 8601）。 */
  expiresAt: string | undefined;
}

export interface ModelDetail {
  capabilities: readonly string[] | undefined;
  /** 推論を別のサーバーへ送るモデル（Ollamaのクラウドモデルなど）の送り先。 */
  remoteHost: string | undefined;
}

export interface RuntimeStatus {
  version: string;
  /** 実行環境のクラウド機能が無効か。確認できなければ`undefined`。 */
  isCloudDisabled: boolean | undefined;
}

export interface LocalInferenceRuntime {
  status(signal?: AbortSignal): Promise<RuntimeResult<RuntimeStatus>>;
  listInstalled(signal?: AbortSignal): Promise<RuntimeResult<InstalledModel[]>>;
  listRunning(signal?: AbortSignal): Promise<RuntimeResult<RunningModel[]>>;
  describeModel(modelId: string, signal?: AbortSignal): Promise<RuntimeResult<ModelDetail>>;
  /** モデルをメモリへ読み込む。文脈の上限（`RunningModel.contextLength`）は読み込むまで分からない。 */
  loadModel(modelId: string, signal?: AbortSignal): Promise<RuntimeResult<void>>;
  /** 以下は後続のIssueで実装する。それまでは`unsupported`を返す。 */
  pullModel(modelId: string): Promise<RuntimeResult<void>>;
  deleteModel(modelId: string): Promise<RuntimeResult<void>>;
  startServer(): Promise<RuntimeResult<void>>;
  stopServer(): Promise<RuntimeResult<void>>;
}
