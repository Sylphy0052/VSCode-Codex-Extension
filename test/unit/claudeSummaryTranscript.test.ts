import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { removeClaudeTranscript } from '../../src/claude/summaryTranscript';

describe('removeClaudeTranscript（Issue #2923）', () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'summary-transcript-'));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const exists = (path: string) =>
    stat(path).then(
      () => true,
      () => false,
    );

  async function record(project: string, sessionId: string): Promise<string> {
    await mkdir(join(root, project), { recursive: true });
    const path = join(root, project, `${sessionId}.jsonl`);
    await writeFile(path, '{}\n');
    return path;
  }

  const resolveIn = (path: string) => async () => ((await exists(path)) ? path : undefined);

  it('指定したセッションの記録を消し、空のフォルダーも片付ける', async () => {
    const path = await record('p', 'a');
    expect(await removeClaudeTranscript(resolveIn(path), 'a', 0)).toBe(true);
    expect(await exists(join(root, 'p'))).toBe(false);
  });

  it('同じフォルダーの他の記録は残す', async () => {
    const path = await record('p', 'a');
    const other = await record('p', 'b');
    await removeClaudeTranscript(resolveIn(path), 'a', 0);
    expect(await exists(path)).toBe(false);
    expect(await exists(other)).toBe(true);
  });

  it('閉じた後に書き直された記録も消す', async () => {
    const path = await record('p', 'a');
    let calls = 0;
    const resolve = async () => {
      calls += 1;
      if (calls === 2) await record('p', 'a');
      return (await exists(path)) ? path : undefined;
    };
    expect(await removeClaudeTranscript(resolve, 'a', 0)).toBe(true);
    expect(await exists(path)).toBe(false);
  });
});

describe('removeClaudeTranscript（消せない場合）', () => {
  it('記録が残っていれば例外にせず false を返す', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'summary-transcript-'));
    try {
      // ディレクトリはrm（非再帰）で消せない
      expect(await removeClaudeTranscript(async () => dir, 'a', 0)).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
