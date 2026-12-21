import { join } from 'node:path';
import type { ProviderId } from '../provider/id';
import { KeyedStateFile } from '../util/keyedStateFile';
import type { LocalInferenceEndpoint } from './endpoint';

/** 記録の持ち主。Antigravityは`ProviderId`に含まれないので足す（Issue #2671）。 */
export type LocalInferenceOwner = ProviderId | 'antigravity';

/**
 * 保存する件数の上限。捨てられた会話は「ローカルの会話だった」ことが分からなくなるため、
 * 通常の利用では届かない値にする。
 */
const MAX_ENTRIES = 10_000;
const FILE_NAME = 'local-inference-sessions.json';

/** 会話が使うローカル推論。CLI（provider）とは別の識別子で管理する。 */
export interface LocalInferenceSelection {
  endpointId: string;
  modelId: string;
  /** 会話を始めたときのモデルの中身。再開時に、同じ名前で差し替わっていないかを照合する。 */
  modelDigest: string;
  /**
   * Antigravityの会話の隔離HOMEのディレクトリ名（保存領域の`homes/`の下）。会話の履歴がここに
   * あるので、再開・分岐で同じHOMEを使う（Issue #2671）。
   */
  home?: string;
}

/** 隔離HOMEのディレクトリ名として受け付ける形。区切り文字や`..`を含む値を記録から読まない。 */
const HOME_NAME = /^h-[A-Za-z0-9_-]{1,64}$/u;

export function localInferenceSessionsFilePath(globalStorageDir: string): string {
  return join(globalStorageDir, FILE_NAME);
}

function readSelection(value: unknown): LocalInferenceSelection | undefined {
  if (typeof value !== 'object' || value === null) {
    return undefined;
  }
  const { endpointId, modelId, modelDigest, home } = value as Record<string, unknown>;
  if (
    typeof endpointId !== 'string' ||
    typeof modelId !== 'string' ||
    typeof modelDigest !== 'string'
  ) {
    return undefined;
  }
  // 形の合わないHOMEは、ローカルの会話の記録ごと捨てずに、HOMEだけを欠けた扱いにする
  return typeof home === 'string' && HOME_NAME.test(home)
    ? { endpointId, modelId, modelDigest, home }
    : { endpointId, modelId, modelDigest };
}

/** 記録できる隔離HOMEのディレクトリ名か。 */
export function isLocalHomeName(name: string): boolean {
  return HOME_NAME.test(name);
}

/** 会話ごとの推論先。`filePath`が`undefined`ならメモリ上にだけ持つ。 */
export class LocalInferenceSessionStore {
  private readonly file: KeyedStateFile<LocalInferenceSelection>;

  constructor(filePath?: string) {
    this.file = new KeyedStateFile(filePath, readSelection, MAX_ENTRIES);
  }

  get(provider: LocalInferenceOwner, sessionId: string): LocalInferenceSelection | undefined {
    const stored = this.file.get(`${provider}.${sessionId}`);
    return stored === undefined ? undefined : { ...stored };
  }

  /** 保存ファイルがあるのに読めないか。どの会話がローカルだったか分からない状態を表す。 */
  isUnreadable(): boolean {
    return this.file.isUnreadable();
  }

  /**
   * 会話の内容を外部へ送ってはならないか。保存ファイルを読めない間は、ローカルの会話を
   * クラウドと取り違えないよう、すべての会話を対象とみなす。
   */
  mustStayLocal(provider: LocalInferenceOwner, sessionId: string): boolean {
    return this.isUnreadable() || this.get(provider, sessionId) !== undefined;
  }

  /**
   * 保存ファイルを読めない間は断る。書くと`KeyedStateFile`が壊れたファイルを退避して作り直し、
   * 以前のローカルの会話がすべてクラウド扱いになるため。
   */
  async set(
    provider: LocalInferenceOwner,
    sessionId: string,
    selection: LocalInferenceSelection,
  ): Promise<void> {
    this.assertReadable();
    await this.file.set(`${provider}.${sessionId}`, { ...selection });
  }

  /** 分岐・複製した会話へ推論先を引き継ぐ。元がローカルの会話でなければ何もしない。 */
  async copy(provider: LocalInferenceOwner, fromId: string, toId: string): Promise<void> {
    this.assertReadable();
    const selection = this.get(provider, fromId);
    if (selection !== undefined) {
      await this.set(provider, toId, selection);
    }
  }

  async delete(provider: LocalInferenceOwner, sessionId: string): Promise<void> {
    this.assertReadable();
    await this.file.delete(`${provider}.${sessionId}`);
  }

  private assertReadable(): void {
    if (this.isUnreadable()) {
      throw new Error(`ローカル推論の会話の記録（${FILE_NAME}）を読めないため、変更できません`);
    }
  }
}

export type ResolvedLocalInference =
  | { kind: 'cloud' }
  | { kind: 'local'; endpoint: LocalInferenceEndpoint; selection: LocalInferenceSelection }
  /** ローカルの会話だが、接続先の登録が消えている。クラウドの既定で起動してはならない。 */
  | { kind: 'missing-endpoint'; selection: LocalInferenceSelection };

/** 保存値と現在の登録から、会話の推論先を決める。 */
export function resolveLocalInference(
  selection: LocalInferenceSelection | undefined,
  endpoints: readonly LocalInferenceEndpoint[],
): ResolvedLocalInference {
  if (selection === undefined) {
    return { kind: 'cloud' };
  }
  const endpoint = endpoints.find((candidate) => candidate.id === selection.endpointId);
  return endpoint === undefined
    ? { kind: 'missing-endpoint', selection }
    : { kind: 'local', endpoint, selection };
}
