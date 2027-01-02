/** MCPサーバーのツールの一覧の控え。本体を起動せずに、CLIへ一覧を答えるのに使う。 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { isRecord, type Raw } from '../adapters/raw';
import { readJson, replace } from '../files';
import { keyOf, type OnDemandServer } from './servers';

/** 本体が答えた一覧。ツールの定義は、知らない欄も含めてそのまま持つ。 */
export interface Listing {
  tools: readonly Raw[];
  instructions?: string;
}

export const isTools = (value: unknown): value is Raw[] =>
  Array.isArray(value) && value.every((each) => isRecord(each) && typeof each['name'] === 'string');

export class Ledger {
  constructor(private readonly folder: string) {}

  /** 無いか、壊れていればundefined。取り直せば元に戻る。 */
  read(server: OnDemandServer): Listing | undefined {
    let saved: unknown;
    try {
      saved = readJson(this.path(server));
    } catch {
      return undefined;
    }
    if (!isRecord(saved) || !isTools(saved['tools'])) return undefined;
    const { tools, instructions } = saved;
    return { tools, ...(typeof instructions === 'string' ? { instructions } : {}) };
  }

  write(server: OnDemandServer, listing: Listing): void {
    mkdirSync(this.folder, { recursive: true, mode: 0o700 });
    replace(this.path(server), JSON.stringify({ ...listing, takenAt: new Date().toISOString() }));
  }

  private path(server: OnDemandServer): string {
    return join(this.folder, `${keyOf(server)}.json`);
  }
}
