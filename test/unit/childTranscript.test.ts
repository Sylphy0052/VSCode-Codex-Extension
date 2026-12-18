import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { childItemsFromThreadRead } from '../../src/appserver/childThread';
import { readClaudeChildItems } from '../../src/claude/childTranscript';
import { createTranscriptBuilder, transcriptItems } from '../../src/claude/transcript';
import type { FileSystemPort } from '../../src/session/ports';

/** 子の記録の読み出し（Issue #2438）。記録はすべてこのテストで作った架空のもの。 */

const PARENT = 'e71f0acf-2b5b-4ea5-b6c7-24ca8d7668f9';
const ROOT = '/fake/projects/proj';
const SUB = `${ROOT}/${PARENT}/subagents`;

const side = (type: 'user' | 'assistant', text: string, sidechain = true): string =>
  JSON.stringify({
    type,
    isSidechain: sidechain,
    userType: 'external',
    timestamp: '2026-08-06T20:13:18.257Z',
    sessionId: PARENT,
    message: { role: type, content: [{ type: 'text', text }] },
  });

interface FakeFile {
  text: string;
  size?: number;
  isFile?: boolean;
  /** 実体の場所（リンクのとき）。 */
  realTo?: string;
}

function makeFs(files: Record<string, FakeFile>, dirs: Record<string, string[]>): FileSystemPort {
  const fs = {
    readTextFile: async (p: string) => files[p]?.text,
    listDirectory: async (d: string) => dirs[d],
    realPath: async (p: string) => {
      if (dirs[p] !== undefined) {
        return p;
      }
      const f = files[p];
      return f === undefined ? undefined : (f.realTo ?? p);
    },
    fileInfo: async (p: string) => {
      const f = files[p];
      return f === undefined
        ? undefined
        : { isFile: f.isFile ?? true, size: f.size ?? f.text.length };
    },
    forEachLine: async (p: string, onLine: (line: string) => void) => {
      const f = files[p];
      if (f === undefined) {
        return false;
      }
      for (const line of f.text.split('\n')) {
        onLine(line);
      }
      return true;
    },
  };
  return fs as unknown as FileSystemPort;
}

const meta = (toolUseId: string): FakeFile => ({ text: JSON.stringify({ toolUseId }) });

function baseFiles(): Record<string, FakeFile> {
  return {
    [`${SUB}/agent-aaa.meta.json`]: meta('toolu_A'),
    [`${SUB}/agent-aaa.jsonl`]: {
      text: [
        side('user', 'Aへの依頼'),
        JSON.stringify({ type: 'system', subtype: 'api_request', isSidechain: true }),
        side('assistant', 'Aの返答'),
      ].join('\n'),
    },
    [`${SUB}/agent-bbb.meta.json`]: meta('toolu_B'),
    [`${SUB}/agent-bbb.jsonl`]: { text: side('user', 'Bへの依頼') },
  };
}

const ports = (fs: FileSystemPort) => ({
  fs,
  resolveTranscriptPath: async () => `${ROOT}/${PARENT}.jsonl`,
});

describe('readClaudeChildItems', () => {
  const dirs = {
    [ROOT]: [],
    [SUB]: ['agent-aaa.meta.json', 'agent-aaa.jsonl', 'agent-bbb.meta.json'],
  };

  it('toolUseIdが一致する記録を選び、依頼を利用者の発言として読む', async () => {
    const result = await readClaudeChildItems(ports(makeFs(baseFiles(), dirs)), PARENT, 'toolu_A');
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.items.map((i) => [i.kind, i.text])).toEqual([
        ['userMessage', 'Aへの依頼'],
        ['agentMessage', 'Aの返答'],
      ]);
    }
  });

  it('別の子の記録を取り違えない', async () => {
    const result = await readClaudeChildItems(ports(makeFs(baseFiles(), dirs)), PARENT, 'toolu_B');
    expect(result.ok && result.items.map((i) => i.text)).toEqual(['Bへの依頼']);
  });

  it('一致する記録が無ければfailed', async () => {
    expect(await readClaudeChildItems(ports(makeFs(baseFiles(), dirs)), PARENT, 'toolu_X')).toEqual(
      { ok: false, code: 'failed' },
    );
  });

  it('subagentsの外を指すリンクの記録は読まない', async () => {
    const files = baseFiles();
    files[`${SUB}/agent-aaa.jsonl`] = {
      text: side('user', '外の本文'),
      realTo: '/elsewhere/x.jsonl',
    };
    expect(await readClaudeChildItems(ports(makeFs(files, dirs)), PARENT, 'toolu_A')).toEqual({
      ok: false,
      code: 'failed',
    });
  });

  it('subagents自体が外を指すリンクなら、中の記録を読まない', async () => {
    const outside = '/elsewhere/subagents';
    const files: Record<string, FakeFile> = {
      [SUB]: { text: '', realTo: outside },
      [`${outside}/agent-aaa.meta.json`]: meta('toolu_A'),
      [`${outside}/agent-aaa.jsonl`]: { text: side('user', '外の本文') },
    };
    const linked = { [ROOT]: [], [outside]: ['agent-aaa.meta.json', 'agent-aaa.jsonl'] };
    expect(await readClaudeChildItems(ports(makeFs(files, linked)), PARENT, 'toolu_A')).toEqual({
      ok: false,
      code: 'failed',
    });
  });

  it('記録の本体が64MBを超えるときは読まない', async () => {
    const files = baseFiles();
    const body = files[`${SUB}/agent-aaa.jsonl`] as FakeFile;
    const readWith = async (size: number) => {
      files[`${SUB}/agent-aaa.jsonl`] = { ...body, size };
      return (await readClaudeChildItems(ports(makeFs(files, dirs)), PARENT, 'toolu_A')).ok;
    };
    expect(await readWith(64 * 1024 * 1024)).toBe(true);
    expect(await readWith(64 * 1024 * 1024 + 1)).toBe(false);
  });

  it('書き込み途中で末尾の行が切れていても、読めた行までを返す', async () => {
    const files = baseFiles();
    const body = files[`${SUB}/agent-aaa.jsonl`] as FakeFile;
    files[`${SUB}/agent-aaa.jsonl`] = { text: `${body.text}\n{"type":"assistant","mess` };
    const result = await readClaudeChildItems(ports(makeFs(files, dirs)), PARENT, 'toolu_A');
    expect(result.ok && result.items.map((i) => i.text)).toEqual(['Aへの依頼', 'Aの返答']);
  });

  it('本体を読み切れなければ、途中までの本文を返さずfailedにする', async () => {
    const fs = makeFs(baseFiles(), dirs);
    fs.forEachLine = async (_path, onLine) => {
      onLine(side('user', '途中まで'));
      return false;
    };
    expect(await readClaudeChildItems(ports(fs), PARENT, 'toolu_A')).toEqual({
      ok: false,
      code: 'failed',
    });
  });

  it('メタが大きすぎる・通常のファイルでないときは読まない', async () => {
    const big = baseFiles();
    big[`${SUB}/agent-aaa.meta.json`] = { ...meta('toolu_A'), size: 70 * 1024 };
    expect((await readClaudeChildItems(ports(makeFs(big, dirs)), PARENT, 'toolu_A')).ok).toBe(
      false,
    );
    const notFile = baseFiles();
    notFile[`${SUB}/agent-aaa.meta.json`] = { ...meta('toolu_A'), isFile: false };
    expect((await readClaudeChildItems(ports(makeFs(notFile, dirs)), PARENT, 'toolu_A')).ok).toBe(
      false,
    );
  });

  it('親のセッションIDの形が不正なら場所を引かずにfailed', async () => {
    let asked = false;
    const result = await readClaudeChildItems(
      {
        fs: makeFs(baseFiles(), dirs),
        resolveTranscriptPath: async () => {
          asked = true;
          return `${ROOT}/x.jsonl`;
        },
      },
      '../escape',
      'toolu_A',
    );
    expect(result).toEqual({ ok: false, code: 'failed' });
    expect(asked).toBe(false);
    expect(path.isAbsolute(SUB)).toBe(true);
  });
});

describe('createTranscriptBuilder の sidechain', () => {
  const lines = [side('user', '子の依頼'), side('assistant', '子の返答')];

  it('既定ではsidechainの行を捨てる', () => {
    expect(transcriptItems(lines).items).toEqual([]);
  });

  it('sidechain指定では子の行を項目にする', () => {
    const builder = createTranscriptBuilder({ sidechain: true });
    for (const line of lines) {
      builder.push(line);
    }
    expect(builder.result().items.map((i) => i.text)).toEqual(['子の依頼', '子の返答']);
  });
});

describe('childItemsFromThreadRead', () => {
  const read = (id: string, parentThreadId: string | undefined) => ({
    thread: { id, parentThreadId, turns: [] },
  });

  it('親子が一致すれば項目を返す', () => {
    expect(childItemsFromThreadRead(read('c1', 'p1'), 'c1', 'p1')).toMatchObject({ ok: true });
  });

  it('parentThreadIdが違う・無い・threadのidが違うときはdenied', () => {
    expect(childItemsFromThreadRead(read('c1', 'other'), 'c1', 'p1')).toMatchObject({
      ok: false,
      code: 'denied',
    });
    expect(childItemsFromThreadRead(read('c1', undefined), 'c1', 'p1')).toMatchObject({
      code: 'denied',
    });
    expect(childItemsFromThreadRead(read('c2', 'p1'), 'c1', 'p1')).toMatchObject({
      code: 'denied',
    });
    expect(childItemsFromThreadRead(read('c1', 'p1'), 'c1', undefined)).toMatchObject({
      code: 'denied',
    });
  });

  it('threadが無い応答はfailed', () => {
    expect(childItemsFromThreadRead({}, 'c1', 'p1')).toEqual({ ok: false, code: 'failed' });
  });
});
