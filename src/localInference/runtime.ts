/**
 * 推論の実行環境へ問い合わせる境界（Issue #2422）。
 *
 * モデルの取得・削除（#2434）、導入済みと読み込み済みの
 * 区別（#2436）、VRAMの使用量（#2437）も同じ境界を使う。サーバーの起動・停止は、応答の無い相手も
 * 扱うため`server.ts`が担う。操作に対応していないことは`unsupported`、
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

/** 取得中のファイル1つの進み具合。全体の量は、取得の前に調べた版の容量から求める。 */
export interface PullProgress {
  digest: string;
  completedBytes: number;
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
  /**
   * モデルを取得する。`signal`で中断すると、途中のデータは実行環境に残り、次の取得で続きから始まる。
   */
  pullModel(
    modelId: string,
    onProgress: (progress: PullProgress) => void,
    signal?: AbortSignal,
  ): Promise<RuntimeResult<void>>;
  /** 使用中かどうかは見ずに消す。呼ぶ前に確かめる。 */
  deleteModel(modelId: string, signal?: AbortSignal): Promise<RuntimeResult<void>>;
}
