import { join } from 'node:path';
import type { ProviderId } from '../provider/id';
import { KeyedStateFile } from '../util/keyedStateFile';
import type { LocalInferenceEndpoint } from './endpoint';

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
  /** 会話を始めたときのモデルの中身。取得できなかった会話では`undefined`。 */
  modelDigest?: string;
}

export function localInferenceSessionsFilePath(globalStorageDir: string): string {
  return join(globalStorageDir, FILE_NAME);
}

function readSelection(value: unknown): LocalInferenceSelection | undefined {
  if (typeof value !== 'object' || value === null) {
    return undefined;
  }
  const { endpointId, modelId, modelDigest } = value as Record<string, unknown>;
  if (typeof endpointId !== 'string' || typeof modelId !== 'string') {
    return undefined;
  }
  return {
    endpointId,
    modelId,
    ...(typeof modelDigest === 'string' ? { modelDigest } : {}),
  };
}

/** 会話ごとの推論先。`filePath`が`undefined`ならメモリ上にだけ持つ。 */
export class LocalInferenceSessionStore {
  private readonly file: KeyedStateFile<LocalInferenceSelection>;

  constructor(filePath?: string) {
    this.file = new KeyedStateFile(filePath, readSelection, MAX_ENTRIES);
  }

  get(provider: ProviderId, sessionId: string): LocalInferenceSelection | undefined {
    const stored = this.file.get(`${provider}.${sessionId}`);
    return stored === undefined ? undefined : { ...stored };
  }

  async set(
    provider: ProviderId,
    sessionId: string,
    selection: LocalInferenceSelection,
  ): Promise<void> {
    await this.file.set(`${provider}.${sessionId}`, { ...selection });
  }

  /** 分岐・複製した会話へ推論先を引き継ぐ。元がローカルの会話でなければ何もしない。 */
  async copy(provider: ProviderId, fromId: string, toId: string): Promise<void> {
    const selection = this.get(provider, fromId);
    if (selection !== undefined) {
      await this.set(provider, toId, selection);
    }
  }

  async delete(provider: ProviderId, sessionId: string): Promise<void> {
    await this.file.delete(`${provider}.${sessionId}`);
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
