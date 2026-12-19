import type { InstalledModel, RunningModel, RuntimeResult } from './runtime';

/**
 * 導入済みのモデルの、読み込みの状態（Issue #2436）。
 *
 * - `loading`: この拡張機能が読み込みを頼み、まだ終わっていない
 * - `resident`: 同じ中身のモデルが読み込み済み
 * - `otherVersion`: 同じ名前の、中身の違うモデルが読み込み済み
 * - `installed`: 稼働中の一覧に無い
 * - `unknown`: 稼働中の一覧を取れない、または中身を比べられない
 */
export type LocalModelStatus = 'loading' | 'resident' | 'otherVersion' | 'installed' | 'unknown';

export interface LocalModelState {
  id: string;
  digest: string | undefined;
  status: LocalModelStatus;
}

/** 読み込みを頼んだモデル。同じ推論先を別の名前で登録していても同じものとみなす。 */
export interface LoadingModel {
  baseUrl: string;
  modelId: string;
  digest: string;
}

/** この拡張機能が頼んだ読み込みのうち、終わっていないもの。 */
export class ModelLoadTracker {
  private readonly active = new Set<LoadingModel>();

  /** `run`が終わるまで読み込み中として扱う。失敗・取り消しでも記録を残さない。 */
  async track<T>(target: LoadingModel, run: () => Promise<T>): Promise<T> {
    const entry = { ...target };
    this.active.add(entry);
    try {
      return await run();
    } finally {
      this.active.delete(entry);
    }
  }

  isLoading(baseUrl: string, model: Pick<InstalledModel, 'id' | 'digest'>): boolean {
    return [...this.active].some(
      (entry) =>
        entry.baseUrl === baseUrl &&
        entry.modelId === model.id &&
        (model.digest === undefined || isSameDigest(entry.digest, model.digest)),
    );
  }
}

/** 会話の開始・再開と、状態の表示で共有する記録。 */
export const modelLoads = new ModelLoadTracker();

/** 一覧によって`sha256:`の有無が違っても、同じ中身なら同じとみなす。 */
export function isSameDigest(a: string, b: string): boolean {
  const bare = (digest: string): string => digest.replace(/^sha256:/, '');
  return bare(a) === bare(b);
}

function statusOf(
  model: InstalledModel,
  running: RuntimeResult<readonly RunningModel[]>,
): LocalModelStatus {
  if (running.status !== 'ok') {
    return 'unknown';
  }
  const sameName = running.data.filter((candidate) => candidate.id === model.id);
  if (sameName.length === 0) {
    return 'installed';
  }
  const { digest } = model;
  if (digest === undefined) {
    return 'unknown';
  }
  if (sameName.some((item) => item.digest !== undefined && isSameDigest(item.digest, digest))) {
    return 'resident';
  }
  return sameName.some((item) => item.digest === undefined) ? 'unknown' : 'otherVersion';
}

/** 導入済みの一覧に、稼働中の一覧と読み込みの記録を突き合わせる。 */
export function resolveModelStates(
  installed: readonly InstalledModel[],
  running: RuntimeResult<readonly RunningModel[]>,
  isLoading: (model: InstalledModel) => boolean,
): LocalModelState[] {
  return installed.map((model) => ({
    id: model.id,
    digest: model.digest,
    status: isLoading(model) ? 'loading' : statusOf(model, running),
  }));
}
