/**
 * 旧版（2026.*）が残した、引き継ぎの記録を読む。書き換えない。
 *
 * handoff/sessions/<会話>.jsonl            引き継ぎの親子と時刻
 * handoff/lineage/<系列>/<控え>.jsonl      系列の始めから、その引き継ぎまでの発言
 * handoff/<会話>-<時刻>.md, -prompt.md     申し送りと、次の会話へ渡した文
 * local-inference-sessions.json            手元のモデルで動かした会話
 */
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isCliId, type CliId } from '../../shared/model';
import { isRecord, text, type Raw } from '../adapters/raw';
import { isMissing } from '../files';
import { isId } from '../letters';

/** 会話を始めた引き継ぎ。 */
export interface OldLink {
  /** 引き継ぎ元の、CLIの側の会話の番号。 */
  parent: string;
  cli?: CliId;
  /** 引き継いだ時刻。分からなければ無い。 */
  at?: number;
  /** 発言の控えのある系列と、控えの名前。 */
  lineage?: string;
  snapshot?: string;
}
export interface OldWord {
  sessionId: string;
  isUser: boolean;
  /** 拡張機能やCLIが、利用者の代わりに送った文か。 */
  isAuto: boolean;
  at?: string;
  text: string;
}

/** パスに使う名前。区切りと`..`を通さない。 */
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;
const NOTE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}$/;
const PROMPT = '-prompt';

async function readText(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

/** 1行に1件の記録。書きかけで壊れた行だけを飛ばす。無ければundefined。 */
async function readLines(path: string): Promise<Raw[] | undefined> {
  const lines = (await readText(path))?.split('\n').filter((line) => line.trim() !== '');
  const rows = lines?.flatMap((line) => {
    try {
      const row: unknown = JSON.parse(line);
      return isRecord(row) ? [row] : [];
    } catch {
      return [];
    }
  });
  if (rows?.length === 0 && lines?.length !== 0) throw new Error('引き継ぎの記録が壊れている');
  return rows;
}

export class OldRecords {
  constructor(private readonly folder: string) {}

  /** この会話の引き継ぎ元。引き継いで始めた会話でなければundefined。 */
  async linkOf(sessionId: string): Promise<OldLink | undefined> {
    if (!isId(sessionId)) return undefined;
    const rows = await readLines(join(this.folder, 'handoff', 'sessions', `${sessionId}.jsonl`));
    const row = rows?.find(({ kind }) => kind === 'handoffIn');
    const parent = text(row?.['parent']);
    if (row === undefined || !isId(parent)) return undefined;
    const [at, cli] = [row['at'], text(row['provider'])];
    const [lineage, snapshot] = [text(row['lineageId']), text(row['snapshot'])];
    return {
      parent,
      ...(isCliId(cli) ? { cli } : {}),
      ...(typeof at === 'number' && Number.isFinite(at) ? { at } : {}),
      ...(NAME.test(lineage) && NAME.test(snapshot) ? { lineage, snapshot } : {}),
    };
  }

  /** 引き継ぎのときに残した、系列の始めからの発言。境目も、会話の番号だけの空の文で返す。 */
  async wordsOf({ lineage, snapshot }: OldLink): Promise<OldWord[]> {
    if (lineage === undefined || snapshot === undefined) return [];
    const path = join(this.folder, 'handoff', 'lineage', lineage, `${snapshot}.jsonl`);
    return ((await readLines(path)) ?? []).map((row) => ({
      sessionId: text(row['sessionId']),
      isUser: row['kind'] === 'user',
      isAuto: row['source'] === 'auto',
      ...(typeof row['at'] === 'string' ? { at: row['at'] } : {}),
      text: text(row['text']),
    }));
  }

  /** 引き継ぎのときの申し送りと、次の会話へ渡した文。渡した文を先に返す。 */
  async notesOf({ parent, snapshot }: OldLink): Promise<string[]> {
    const name = snapshot ?? (await this.lastNote(parent));
    if (name === undefined) return [];
    const paths = [`${name}${PROMPT}.md`, `${name}.md`].map((file) =>
      join(this.folder, 'handoff', file),
    );
    const notes = await Promise.all(paths.map(readText));
    return notes.filter((note) => note !== undefined);
  }

  /** 手元のモデルで動かした会話が混じるか。中身を外のモデルへ渡さない約束だった。 */
  async hasLocal(sessionIds: string[]): Promise<boolean> {
    const saved = await readText(join(this.folder, 'local-inference-sessions.json'));
    if (saved === undefined) return false;
    const file: unknown = JSON.parse(saved);
    const entries = isRecord(file) ? file['entries'] : undefined;
    if (!isRecord(entries)) throw new Error('手元のモデルで動かした会話の記録が壊れている');
    // 名前は`<CLI>.<会話>`
    const local = new Set(Object.keys(entries).map((key) => key.slice(key.indexOf('.') + 1)));
    return sessionIds.some((id) => local.has(id));
  }

  private async lastNote(sessionId: string): Promise<string | undefined> {
    let files: string[];
    try {
      files = await readdir(join(this.folder, 'handoff'));
    } catch (error) {
      if (isMissing(error)) return undefined;
      throw error;
    }
    return files
      .filter((file) => file.startsWith(`${sessionId}-`) && file.endsWith('.md'))
      .map((file) => file.slice(0, -'.md'.length).replace(PROMPT, ''))
      .filter((name) => NOTE_TIME.test(name.slice(sessionId.length + 1)))
      .sort()
      .at(-1);
  }
}
