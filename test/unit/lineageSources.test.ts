import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { claudePaths } from '../../src/claude/cliLocator';
import { ClaudeSessionStore } from '../../src/claude/sessionStore';
import { codexPaths } from '../../src/codex/cliLocator';
import { nodeFileSystem } from '../../src/session/nodeFileSystem';
import { InMemoryMetaCache } from '../../src/session/ports';
import { SessionStore } from '../../src/session/sessionStore';
import { HandoffLedger } from '../../src/view/handoffLedger';
import { lineageSnapshotPath } from '../../src/view/handoffLineage';
import { lineageEntrySources } from '../../src/view/lineageSources';

let storage: string;
beforeEach(async () => {
  storage = await mkdtemp(join(tmpdir(), 'lineage-sources-'));
});
afterEach(async () => {
  await rm(storage, { recursive: true, force: true });
});

const EMPTY = { list: () => [], unreadableSessions: () => new Set<string>() };

function setup(over: Partial<Parameters<typeof lineageEntrySources>[0]> = {}) {
  const warn = vi.fn<(message: string) => void>();
  const sources = lineageEntrySources({
    storage,
    ledger: { refresh: async () => undefined, ...EMPTY },
    readNote: async () => undefined,
    listedPath: () => undefined,
    claudeStore: { resolveTranscriptPathOrThrow: async () => undefined },
    codexStore: { resolveRolloutPathOrThrow: async () => undefined },
    warn,
    ...over,
  });
  return { sources, warn };
}

// フォルダーをファイルとして読むと、権限の有無によらず読み取りに失敗する
describe('年表の記録の取得元（Issue #2742）', () => {
  it('会話記録は、消えていれば無し、残っているのに読めなければ理由を残して例外にする', async () => {
    const file = join(storage, 'a.jsonl');
    const { sources, warn } = setup({ listedPath: () => file });
    expect(await sources.transcript('claude', 'a')).toBeUndefined();
    expect(warn).not.toHaveBeenCalled();
    await mkdir(file);
    await expect(sources.transcript('claude', 'a')).rejects.toThrow('EISDIR');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('会話記録を読めませんでした'));

    const noPath = setup();
    expect(await noPath.sources.transcript('claude', 'a')).toBeUndefined();
  });

  it('会話記録が見つからず、保存先に読めないフォルダーがあれば例外にする', async () => {
    const id = '019fcc9d-e6dd-7390-88cc-7c37b91b27bf';
    const { sources } = setup({
      claudeStore: new ClaudeSessionStore(nodeFileSystem, claudePaths(join(storage, 'claude'))),
      codexStore: new SessionStore(
        nodeFileSystem,
        codexPaths(join(storage, 'codex')),
        new InMemoryMetaCache(),
      ),
    });
    for (const [provider, dir] of [
      ['claude', 'claude/projects'],
      ['codex', 'codex/archived_sessions'],
    ] as const) {
      expect(await sources.transcript(provider, id)).toBeUndefined();
      await mkdir(dirname(join(storage, dir)), { recursive: true });
      // ファイルをフォルダーとして開くと、権限の有無によらず失敗する
      await writeFile(join(storage, dir), '');
      await expect(sources.transcript(provider, id)).rejects.toThrow('読めないフォルダー');
    }
  });

  it('プロファイルの置き場所を開けないときも、会話記録が無いとはしない（Issue #2889）', async () => {
    const id = '019fcc9d-e6dd-7390-88cc-7c37b91b27bf';
    const home = join(storage, 'claude');
    const store = new ClaudeSessionStore(nodeFileSystem, claudePaths(home));
    await mkdir(join(home, 'profiles', 'work', 'projects'), { recursive: true });
    // 記録と関係の無い場所を開けなくても、記録が無いことは言い切れる
    await writeFile(join(home, 'profiles', 'memo'), '');
    expect(await store.resolveTranscriptPathOrThrow(id)).toBeUndefined();

    await rm(join(home, 'profiles'), { recursive: true });
    await writeFile(join(home, 'profiles'), '');
    await expect(store.resolveTranscriptPathOrThrow(id)).rejects.toThrow('読めないフォルダー');
  });

  it('台帳が読めなかった申し送りの会話IDを渡す', async () => {
    const dir = join(storage, 'handoff');
    await mkdir(join(dir, 'b-2026-11-25T00-00-00-000.md'), { recursive: true });
    const { sources } = setup({ ledger: new HandoffLedger(dir, join(storage, 'index.json')) });
    expect(await sources.notes()).toEqual({ entries: [], unreadable: new Set(['b']) });
  });

  it('会話記録から、人の発話と最後の応答を返す', async () => {
    const file = join(storage, 'a.jsonl');
    const line = (type: 'user' | 'assistant', content: unknown) =>
      JSON.stringify({
        type,
        timestamp: '2026-12-23T00:00:00.000Z',
        message: { role: type, content },
      });
    await writeFile(
      file,
      `${line('user', '依頼')}\n${line('assistant', [{ type: 'text', text: '応答' }])}\n`,
    );
    const { sources } = setup({ listedPath: () => file });
    const read = await sources.transcript('claude', 'a');
    expect(read?.items[0]).toMatchObject({ role: 'user', text: '依頼' });
    expect(read?.lastAnswer).toBe('応答');
  });

  it('系列ファイルも、消えているときと読めないときを分ける', async () => {
    const { sources, warn } = setup();
    const ref = { lineageId: 'line', snapshot: 's' };
    expect(await sources.snapshot(ref)).toBeUndefined();
    expect(warn).not.toHaveBeenCalled();
    const path = lineageSnapshotPath(storage, ref);
    await mkdir(dirname(path), { recursive: true });
    await mkdir(path);
    await expect(sources.snapshot(ref)).rejects.toThrow();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('申し送りの索引と本文の失敗は、理由を残して例外にする', async () => {
    const fail = () => Promise.reject(new Error('EACCES'));
    const { sources, warn } = setup({ ledger: { refresh: fail, ...EMPTY }, readNote: fail });
    await expect(sources.notes()).rejects.toThrow('EACCES');
    await expect(sources.readNote('a.md')).rejects.toThrow('EACCES');
    expect(warn.mock.calls.map(([m]) => m)).toEqual([
      expect.stringContaining('申し送りの索引'),
      expect.stringContaining('申し送りを'),
    ]);
  });
});
