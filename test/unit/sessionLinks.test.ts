import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  SESSION_LINK_LINE_MAX,
  appendSessionLink,
  isValidSessionId,
  readHandoffIn,
  readSessionLinks,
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
