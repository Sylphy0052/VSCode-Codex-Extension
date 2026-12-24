import { appendFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { dayFileName, workHistoryDir } from '../../src/view/workHistory';
import { recallLineage } from '../../src/view/lineageRecall';
import {
  READ_TAIL_MAX,
  SESSION_LINK_LINE_MAX,
  backfillHandoffLinksFromWorkHistory,
  appendSessionLink,
  isValidSessionId,
  readHandoffIn,
  readRelationLinks,
  readSessionLinks,
  readTailText,
  recordForkLinks,
  recordHandoffLinks,
  recordMessageLink,
  sessionLinksPath,
} from '../../src/view/sessionLinks';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'session-links-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('sessionLinks', () => {
  it('sessionIdは英数字とハイフンだけを許す', () => {
    expect(isValidSessionId('019a-AB-12')).toBe(true);
    for (const bad of ['', '../x', 'a/b', 'a.b', 'a b', 'a\\b']) {
      expect(isValidSessionId(bad)).toBe(false);
      expect(sessionLinksPath(dir, bad)).toBeUndefined();
    }
  });

  it.each(['codex', 'claude'] as const)(
    '%sの親子をhandoffOut/handoffInで書いて読む',
    async (provider) => {
      await recordHandoffLinks(dir, {
        provider,
        parent: 'p-1',
        child: 'c-1',
        at: 10,
        trigger: 'manual',
        lineageId: 'L1',
        snapshot: 'snap-1',
        issues: ['https://example.com/o/r/issues/1'],
      });
      const out = await readSessionLinks(dir, 'p-1');
      expect(out).toEqual([
        expect.objectContaining({ kind: 'handoffOut', child: 'c-1', provider, lineageId: 'L1' }),
      ]);
      const into = await readHandoffIn(dir, 'c-1');
      expect(into).toMatchObject({ parent: 'p-1', provider, lineageId: 'L1', snapshot: 'snap-1' });
    },
  );

  it('不正なsessionIdは書かず、ファイルも作らない', async () => {
    await recordHandoffLinks(dir, { provider: 'codex', parent: '../evil', child: 'c-1' });
    expect(await readSessionLinks(dir, '../evil')).toEqual([]);
    const files = await readdir(join(dir, 'handoff', 'sessions'));
    expect(files).toEqual(['c-1.jsonl']);
  });

  it('issuesで上限を超えるhandoffOutはissuesを捨てて親子を残す', async () => {
    const ok = await appendSessionLink(dir, 'iss-p', {
      kind: 'handoffOut',
      at: 1,
      child: 'iss-c',
      provider: 'claude',
      trigger: 'manual',
      snapshot: 'x'.repeat(1500),
      lineageId: 'y'.repeat(1500),
      issues: Array.from({ length: 20 }, (_, i) => `https://e.com/${'u'.repeat(290)}${String(i)}`),
    });
    expect(ok).toBe(true);
    const out = await readSessionLinks(dir, 'iss-p');
    expect(out[0]).toMatchObject({ kind: 'handoffOut', child: 'iss-c' });
    expect((out[0] as { issues?: string[] }).issues).toBeUndefined();
  });

  it('readTailTextは先頭の欠けた行を捨て、末尾の行と多バイト文字を壊さず残す', async () => {
    const p = join(dir, 'tail.txt');
    await writeFile(p, 'AAAA\nBBBB\nCCCC\n');
    // 末尾10バイト: 'BBBB\nCCCC\n'の手前の改行がちょうど読み始めの直前なので先頭行は捨てない
    expect(await readTailText(p, 10)).toBe('BBBB\nCCCC\n');
    // 途中から読み始めるときは欠けた先頭行を捨てる
    expect(await readTailText(p, 8)).toBe('CCCC\n');
    expect(await readTailText(p, 7)).toBe('CCCC\n');
    // 多バイト文字の途中で切れても置換文字は混ざらない
    await writeFile(p, 'あいう\nえお\n');
    const out = await readTailText(p, 10);
    expect(out).toBe('えお\n');
    expect(out).not.toContain('�');
    // 改行が1つも無いときは空
    await writeFile(p, 'x'.repeat(100));
    expect(await readTailText(p, 10)).toBe('');
    // 上限以下なら全体をそのまま返す
    await writeFile(p, 'AB\nあ\n');
    expect(await readTailText(p, 100)).toBe('AB\nあ\n');
    await writeFile(p, '');
    expect(await readTailText(p, 100)).toBe('');
  });

  it('1行の上限を超える記録は書かない', async () => {
    const ok = await appendSessionLink(dir, 'a-1', {
      kind: 'handoffIn',
      at: 1,
      parent: 'x'.repeat(SESSION_LINK_LINE_MAX),
      provider: 'codex',
    });
    expect(ok).toBe(false);
    expect(await readSessionLinks(dir, 'a-1')).toEqual([]);
  });

  it('作り直しでは同じ親の後のhandoffOutを正とする', async () => {
    await recordHandoffLinks(dir, { provider: 'claude', parent: 'p-1', child: 'c-1', at: 1 });
    await recordHandoffLinks(dir, { provider: 'claude', parent: 'p-1', child: 'c-2', at: 2 });
    const out = await readSessionLinks(dir, 'p-1');
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ kind: 'handoffOut', child: 'c-2' });
  });

  it('answerの重複はquestionIdで除く', async () => {
    const answer = {
      kind: 'msgIn' as const,
      at: 1,
      msgKind: 'answer' as const,
      peer: 'session:s-2',
      questionId: 'q-1',
      preview: 'a',
      bodyBytes: 1,
    };
    await appendSessionLink(dir, 's-1', answer);
    await appendSessionLink(dir, 's-1', { ...answer, at: 2 });
    await appendSessionLink(dir, 's-1', { ...answer, at: 3, questionId: 'q-2' });
    const records = await readSessionLinks(dir, 's-1');
    expect(records.map((r) => r.at)).toEqual([1, 3]);
  });

  it('previewは200字・1行に丸め、壊れた行は読み飛ばす', async () => {
    await appendSessionLink(dir, 's-1', {
      kind: 'msgOut',
      at: 1,
      msgKind: 'message',
      peer: 'run:t1',
      preview: `a\n${'あ'.repeat(300)}`,
      bodyBytes: 5,
    });
    const path = sessionLinksPath(dir, 's-1') as string;
    const raw = await readFile(path, 'utf8');
    await import('node:fs/promises').then((fs) => fs.writeFile(path, `not json\n${raw}`));
    const records = await readSessionLinks(dir, 's-1');
    expect(records).toHaveLength(1);
    const r = records[0];
    expect(r?.kind === 'msgOut' && Array.from(r.preview).length).toBe(200);
    expect(r?.kind === 'msgOut' && r.preview.includes('\n')).toBe(false);
  });

  it('3種のメッセージをmsgOut/msgInで書き、本文は先頭200字・バイト数付き', async () => {
    for (const msgKind of ['message', 'question', 'answer'] as const) {
      await recordMessageLink(dir, {
        sessionId: 's-1',
        direction: 'out',
        msgKind,
        peer: 'session:codex:w:t',
        questionId: msgKind === 'message' ? undefined : 'q-1',
        body: 'あ'.repeat(300),
        at: 1,
      });
    }
    await recordMessageLink(dir, {
      sessionId: 's-1',
      direction: 'in',
      msgKind: 'message',
      peer: 'run:T1',
      body: 'hi',
      at: 2,
    });
    const records = await readSessionLinks(dir, 's-1');
    expect(records.map((r) => r.kind)).toEqual(['msgOut', 'msgOut', 'msgOut', 'msgIn']);
    const first = records[0];
    expect(first?.kind === 'msgOut' && first.bodyBytes).toBe(900);
    expect(first?.kind === 'msgOut' && Array.from(first.preview).length).toBe(200);
    const last = records[3];
    expect(last?.kind === 'msgIn' && last.peer).toBe('run:T1');
  });

  it('不正なsessionIdにはメッセージを書かない', async () => {
    await recordMessageLink(dir, {
      sessionId: '../x',
      direction: 'in',
      msgKind: 'message',
      peer: 'run:T1',
      body: 'hi',
    });
    expect(await readdir(dir)).toEqual([]);
  });

  it('同じquestionIdのanswerは重複を除いて読む', async () => {
    for (let i = 0; i < 2; i++) {
      await recordMessageLink(dir, {
        sessionId: 's-2',
        direction: 'in',
        msgKind: 'answer',
        peer: 'session:codex:w:t',
        questionId: 'q-1',
        body: '回答',
      });
    }
    expect(await readSessionLinks(dir, 's-2')).toHaveLength(1);
  });
});

describe('readRelationLinks（Issue #2399）', () => {
  it('作り直した引き継ぎ先と分岐を全部返し、重複と自分自身は1件にまとめる', async () => {
    await recordHandoffLinks(dir, { provider: 'claude', parent: 'p', child: 'c1', at: 1 });
    await recordHandoffLinks(dir, { provider: 'claude', parent: 'p', child: 'c2', at: 2 });
    expect(
      await recordForkLinks(dir, { provider: 'claude', parent: 'p', child: 'f1', at: 3 }),
    ).toBe(true);
    await recordForkLinks(dir, { provider: 'claude', parent: 'p', child: 'f1', at: 4 });
    expect(await recordForkLinks(dir, { provider: 'claude', parent: 'p', child: 'p', at: 5 })).toBe(
      true,
    );
    await recordHandoffLinks(dir, { provider: 'claude', parent: 'root', child: 'p', at: 0 });
    const links = await readRelationLinks(dir, 'p');
    expect(links.parents).toEqual([{ kind: 'handoff', peer: 'root', provider: 'claude', at: 0 }]);
    expect(links.children).toEqual([
      { kind: 'handoff', peer: 'c1', provider: 'claude', at: 1, abandoned: true },
      { kind: 'handoff', peer: 'c2', provider: 'claude', at: 2 },
      { kind: 'fork', peer: 'f1', provider: 'claude', at: 4 },
    ]);
    expect(await readRelationLinks(dir, 'f1')).toEqual({
      parents: [{ kind: 'fork', peer: 'p', provider: 'claude', at: 4 }],
      children: [],
      partial: false,
    });
    // 既存の年表には分岐の記録を混ぜない
    expect((await readSessionLinks(dir, 'p')).map((r) => r.kind)).toEqual([
      'handoffOut',
      'handoffIn',
    ]);
  });

  it('Antigravityの分岐を、CLIの名前を付けて両側に残す（Issue #2721）', async () => {
    const provider = 'antigravity';
    expect(await recordForkLinks(dir, { provider, parent: 'p', child: 'f', at: 1 })).toBe(true);
    expect(await readRelationLinks(dir, 'p')).toEqual({
      parents: [],
      children: [{ kind: 'fork', peer: 'f', provider, at: 1 }],
      partial: false,
    });
    expect((await readRelationLinks(dir, 'f')).parents).toEqual([
      { kind: 'fork', peer: 'p', provider, at: 1 },
    ]);
  });

  it('壊れた分岐の記録と、相手のidがパスにならない記録は読まない', async () => {
    const path = sessionLinksPath(dir, 'x');
    if (path === undefined) throw new Error('パスが無い');
    await mkdir(join(dir, 'handoff', 'sessions'), { recursive: true });
    await writeFile(
      path,
      [
        JSON.stringify({ kind: 'forkIn', at: 1, peer: '../evil', provider: 'claude' }),
        JSON.stringify({ kind: 'forkIn', at: 1, peer: 'ok', provider: 'other' }),
        JSON.stringify({ kind: 'forkOut', at: 1, provider: 'codex' }),
        '{',
      ].join('\n'),
    );
    expect(await readRelationLinks(dir, 'x')).toEqual({
      parents: [],
      children: [],
      partial: false,
    });
  });

  it('分岐先の記録を書けなければfalseを返す', async () => {
    expect(
      await recordForkLinks(dir, { provider: 'codex', parent: 'p', child: '../evil', at: 1 }),
    ).toBe(false);
  });

  it('読む上限を超えた記録は、古い行を読めなかったことを返す', async () => {
    const path = sessionLinksPath(dir, 'big');
    if (path === undefined) throw new Error('パスが無い');
    await mkdir(join(dir, 'handoff', 'sessions'), { recursive: true });
    const old = JSON.stringify({ kind: 'forkIn', at: 1, peer: 'old', provider: 'claude' });
    await writeFile(path, `${old}\n${'x'.repeat(READ_TAIL_MAX)}\n`);
    expect(await readRelationLinks(dir, 'big')).toEqual({
      parents: [],
      children: [],
      partial: true,
    });
  });
});

describe('backfillHandoffLinksFromWorkHistory', () => {
  async function history(
    rows: Array<{ at: number; parent: string; child: string }>,
  ): Promise<void> {
    await mkdir(workHistoryDir(dir), { recursive: true });
    for (const row of rows) {
      await appendFile(
        join(workHistoryDir(dir), dayFileName(row.at)),
        `${JSON.stringify({
          v: 1,
          kind: 'session',
          at: row.at,
          event: 'handoff',
          windowId: 'w',
          provider: 'claude',
          threadId: row.parent,
          childThreadId: row.child,
        })}\n`,
      );
    }
  }
  async function lineCount(): Promise<number> {
    let n = 0;
    for (const name of await readdir(join(dir, 'handoff', 'sessions'))) {
      if (name.endsWith('.jsonl')) {
        n += (await readFile(join(dir, 'handoff', 'sessions', name), 'utf8'))
          .split('\n')
          .filter(Boolean).length;
      }
    }
    return n;
  }
  const now = Date.UTC(2026, 11, 12, 3);

  it('親子を写し、2回走らせても行数が変わらない', async () => {
    await history([
      { at: Date.UTC(2026, 10, 28), parent: 'h1', child: 'h2' },
      { at: Date.UTC(2026, 10, 29), parent: 'h2', child: 'h3' },
    ]);
    expect(await backfillHandoffLinksFromWorkHistory(dir, now)).toBe(4);
    const before = await lineCount();
    expect(before).toBe(4);
    expect(await backfillHandoffLinksFromWorkHistory(dir, now)).toBe(0);
    expect(await lineCount()).toBe(before);
    const out = await readSessionLinks(dir, 'h1');
    expect(out[0]).toMatchObject({ kind: 'handoffOut', child: 'h2', trigger: 'unknown' });
    expect((out[0] as { lineageId?: string }).lineageId).toBeUndefined();
  });

  it('書込みに失敗した回は完了日を進めない', async () => {
    await history([{ at: Date.UTC(2026, 10, 28), parent: 'f1', child: 'f2' }]);
    // 子の記録ファイルだけがディレクトリで塞がれ、追記は失敗するが完了日は書ける状態
    const blocked = join(dir, 'handoff', 'sessions', 'f2.jsonl');
    await mkdir(blocked, { recursive: true });
    expect(await backfillHandoffLinksFromWorkHistory(dir, now)).toBe(1);
    await expect(
      readFile(join(dir, 'handoff', 'sessions', 'work-history-backfill.json'), 'utf8'),
    ).rejects.toThrow();
    await rm(blocked, { recursive: true });
    expect(await backfillHandoffLinksFromWorkHistory(dir, now)).toBe(1);
    expect(await readSessionLinks(dir, 'f2')).toHaveLength(1);
  });

  it('作り直しは後の子が正で、再実行しても前の子を足し直さない', async () => {
    await history([
      { at: Date.UTC(2026, 10, 28), parent: 'r1', child: 'r2' },
      { at: Date.UTC(2026, 10, 28, 1), parent: 'r1', child: 'r3' },
    ]);
    await backfillHandoffLinksFromWorkHistory(dir, now);
    const before = await lineCount();
    expect(before).toBe(4);
    await rm(join(dir, 'handoff', 'sessions', 'work-history-backfill.json'));
    await backfillHandoffLinksFromWorkHistory(dir, now);
    expect(await lineCount()).toBe(before);
    const out = await readSessionLinks(dir, 'r1');
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ kind: 'handoffOut', child: 'r3' });
  });

  it('完了日より前の行は次回読まない', async () => {
    await history([{ at: Date.UTC(2026, 10, 28), parent: 'c1', child: 'c2' }]);
    await backfillHandoffLinksFromWorkHistory(dir, now);
    await history([{ at: Date.UTC(2026, 10, 29), parent: 'c2', child: 'c3' }]);
    expect(await backfillHandoffLinksFromWorkHistory(dir, now)).toBe(0);
    expect(await readSessionLinks(dir, 'c3')).toHaveLength(0);
  });

  it('写した系列で年表が出る', async () => {
    await history([
      { at: Date.UTC(2026, 10, 28), parent: 'k1', child: 'k2' },
      { at: Date.UTC(2026, 10, 29), parent: 'k2', child: 'k3' },
    ]);
    await backfillHandoffLinksFromWorkHistory(dir, now);
    const r = await recallLineage(dir, { callerSessionId: 'k3' });
    expect(r.ok).toBe(true);
    for (const id of ['k1', 'k2', 'k3']) {
      expect(r.text).toContain(id);
    }
    expect(r.text).toContain('unknown');
  });
});
