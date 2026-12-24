import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { McHistoryItem } from '../../src/webview/missionControl/protocol';
import { HISTORY_PREVIEW_MAX } from '../../src/view/historyBodySearch';
import { readWholeRecord } from '../../src/view/historyRecord';
import { SessionOpenings } from '../../src/view/sessionOpening';

const FIRST = '紫陽花の目録';
const LAST = '末尾の目印';
const FILLER = 'a'.repeat(HISTORY_PREVIEW_MAX);

function transcript(provider: 'claude' | 'codex'): string {
  const lines = [
    ['user', FIRST],
    ['assistant', FILLER],
    ['user', LAST],
  ].map(([role, text]) =>
    provider === 'claude'
      ? { type: role, message: { role, content: [{ type: 'text', text }] } }
      : {
          type: 'response_item',
          payload: { type: 'message', role, content: [{ type: 'input_text', text }] },
        },
  );
  return lines.map((line) => JSON.stringify(line)).join('\n') + '\n';
}

// rootは権限を外しても読めるので、権限の場合は確かめられない
const isRoot = process.getuid?.() === 0;

describe.each(['claude', 'codex'] as const)('%sの会話記録を全部読む（Issue #2801）', (provider) => {
  let dir: string;
  let file: string;
  const warn = vi.fn();
  const gone = async (): Promise<string | undefined> => undefined;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'history-record-'));
    file = path.join(dir, 'record.jsonl');
    await fs.writeFile(file, transcript(provider));
    warn.mockClear();
  });

  afterEach(async () => {
    await fs.chmod(file, 0o600).catch(() => {});
    await fs.rm(dir, { recursive: true, force: true });
  });

  /** 64,000字を超える会話を閉じた後の本文検索。 */
  async function search(query: string, listed: string | undefined) {
    const read = vi.fn((_item: McHistoryItem, _whole?: boolean) =>
      readWholeRecord(provider, listed, gone, warn),
    );
    const openings = new SessionOpenings('w', () => [], read, vi.fn());
    openings.ended({
      provider,
      threadId: 't',
      cwd: '/work',
      title: 't',
      process: undefined,
      session: {},
      request: undefined,
      history: () => `利用者\n${FIRST}\n\n応答\n${FILLER}\n\n利用者\n${LAST}`,
      reveal: vi.fn(),
    });
    openings.list([]);
    const result = await openings.searchBodies(query, undefined, 1);
    return {
      excerpts: result.hits.map((hit) => hit.excerpt),
      reasons: result.skipped.map((skip) => skip.reason),
    };
  }

  it('記録の全文を読み、最初の発言の語で一致する', async () => {
    const found = await search(FIRST, file);
    expect(found.excerpts).toEqual([expect.stringContaining(FIRST)]);
    expect(found.reasons).toEqual([]);
  });

  it('一覧の場所から移された記録は、探し直して読む', async () => {
    const body = await readWholeRecord(provider, file + '.moved', async () => file, warn);
    expect(body).toMatchObject({ recorded: true, complete: true, file });
    expect(body.text).toContain(FIRST);
  });

  it.each([
    ['一覧に無い', undefined],
    ['一覧の場所から消えた', 'gone.jsonl'],
  ])('記録が%sときは、控えを検索して範囲を示す', async (_name, listed) => {
    const found = await search(LAST, listed === undefined ? undefined : path.join(dir, listed));
    expect(found.excerpts).toEqual([expect.stringContaining(LAST)]);
    expect(found.reasons).toEqual([expect.stringContaining('直近の発言だけを検索しました')]);
    expect(warn).not.toHaveBeenCalled();
  });

  it.skipIf(isRoot)('閲覧権限が無いときは、控えの抜粋を出さず、読めなかったと示す', async () => {
    await fs.chmod(file, 0o000);
    expect(await search(LAST, file)).toEqual({
      excerpts: [],
      reasons: ['会話記録を読めませんでした'],
    });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('EACCES'));
  });

  it('記録の有無を確かめられないときも、控えの抜粋を出さない', async () => {
    const body = await readWholeRecord(
      provider,
      undefined,
      async () => {
        throw new Error('読めないフォルダーがあります');
      },
      warn,
    );
    expect(body).toMatchObject({ text: '', unreadable: true });
  });
});
