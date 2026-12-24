import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readReportAnswer } from '../../src/htmlReport';
import {
  buildHandoffPointerMarkdown,
  handoffPointerFileName,
  type HandoffPointerInput,
} from '../../src/view/handoff';
import { type HandoffLedgerEntry, parseHandoffText } from '../../src/view/handoffLedger';
import type { LineageRecord } from '../../src/view/handoffLineage';
import {
  LINEAGE_SNAPSHOT_READS_MAX,
  type LineageEntrySources,
  parseNoteAnswer,
  readLineageDetail,
  readLineageEntries,
} from '../../src/view/lineageEntries';
import type { RelationLink } from '../../src/view/sessionLinks';
import { LINEAGE_ROW_TEXT_MAX } from '../../src/webview/missionControl/lineageTimeline';

const AT = Date.UTC(2026, 11, 23);
const input = (over: Partial<HandoffPointerInput> = {}): HandoffPointerInput => ({
  provider: 'claude',
  sessionId: 'a',
  transcriptPath: '/tmp/a.jsonl',
  cwd: '/tmp',
  gitBranch: 'feature/12/x',
  model: undefined,
  trigger: { kind: 'manual' },
  turnFailed: false,
  busy: false,
  recentUserMessages: [],
  turnEditedFiles: [],
  createdAt: new Date(AT),
  ...over,
});
const auto = (over: Partial<HandoffPointerInput> = {}) =>
  input({ trigger: { kind: 'threshold', remainingPercent: 10 }, ...over });

/** メモリ上の記録。読んだものを`log`へ残す。 */
class World {
  readonly log: string[] = [];
  readonly notes = new Map<string, string>();
  readonly unreadable = new Set<string>();
  readonly snapshots = new Map<string, LineageRecord[]>();
  readonly links = new Map<string, { parents: RelationLink[]; children: RelationLink[] }>();
  readonly titles = new Map<string, string>();
  readonly transcripts = new Map<string, { user?: string; auto?: string; answer?: string }>();
  reportText: string | undefined;

  private of(id: string) {
    const links = this.links.get(id) ?? { parents: [], children: [] };
    this.links.set(id, links);
    return links;
  }
  handoff(parent: string, child: string, at: number, extra: Partial<RelationLink> = {}): void {
    const link = { kind: 'handoff', provider: 'claude', at } as const;
    const children = this.of(parent).children.map((c) => ({ ...c, abandoned: true as const }));
    this.links.set(parent, {
      ...this.of(parent),
      children: [...children, { ...link, peer: child, ...extra }],
    });
    this.of(child).parents.push({ ...link, peer: parent });
  }
  note(over: HandoffPointerInput): string {
    const name = handoffPointerFileName(over.sessionId, over.createdAt);
    this.notes.set(name, buildHandoffPointerMarkdown(over));
    return name;
  }
  sources(): LineageEntrySources {
    return {
      relations: (id) => Promise.resolve({ ...this.of(id), partial: false }),
      notes: () =>
        Promise.resolve({
          entries: [...this.notes].map(([n, text]): HandoffLedgerEntry =>
            parseHandoffText(n, text),
          ),
          unreadable: this.unreadable,
        }),
      readNote: (name) => Promise.resolve(this.notes.get(name)),
      snapshot: ({ snapshot }) => {
        this.log.push(`snapshot:${snapshot}`);
        return Promise.resolve(this.snapshots.get(snapshot));
      },
      title: (ref) => this.titles.get(ref),
      transcript: (_provider, id) => {
        this.log.push(`transcript:${id}`);
        const t = this.transcripts.get(id);
        const item = (text: string | undefined, isAuto: boolean) =>
          text === undefined ? [] : [{ role: 'user' as const, at: undefined, text, auto: isAuto }];
        return Promise.resolve(
          t && {
            items: [...item(t.auto, true), ...item(t.user, false)],
            parent: undefined,
            ...(t.answer === undefined ? {} : { lastAnswer: t.answer }),
          },
        );
      },
      report: (_provider, id, from, to) => {
        this.log.push(`report:${id}:${from}:${to}`);
        return Promise.resolve(this.reportText);
      },
    };
  }
}
const said = (sessionId: string, text: string, source: 'human' | 'auto' = 'human') =>
  ({ kind: 'user', id: 'U1', gen: 1, sessionId, at: undefined, text, source }) as const;

let world: World;
beforeEach(() => {
  world = new World();
});
const rows = (...refs: string[]) => readLineageEntries(refs, world.sources());
const detail = (ref: string) => readLineageDetail(ref, world.sources());

describe('parseNoteAnswer（Issue #2742）', () => {
  it('手動の申し送りから、見出しを含む応答の本文だけを取る', () => {
    const nextSteps = '1段落目\n\n## 応答の中の見出し\n\n- 項目';
    expect(parseNoteAnswer(buildHandoffPointerMarkdown(input({ nextSteps })))).toEqual({
      text: nextSteps,
      clipped: false,
    });
    const long = parseNoteAnswer(
      buildHandoffPointerMarkdown(input({ nextSteps: 'あ'.repeat(5000) })),
    );
    expect(long).toEqual({ text: 'あ'.repeat(4000), clipped: true });
  });

  it('自動の申し送りから1行を取り、途中を省いた抜粋に印を付ける', () => {
    const answer = (nextSteps: string) =>
      parseNoteAnswer(buildHandoffPointerMarkdown(auto({ nextSteps })));
    expect(answer('終わった\n次へ')).toEqual({ text: '終わった 次へ', clipped: false });
    expect(answer('あ'.repeat(900))?.clipped).toBe(true);
  });

  it('応答の欄が無ければ返さない', () => {
    expect(parseNoteAnswer(buildHandoffPointerMarkdown(input()))).toBeUndefined();
    expect(parseNoteAnswer(buildHandoffPointerMarkdown(auto()))).toBeUndefined();
  });
});

describe('readLineageEntries（Issue #2742）', () => {
  it('申し送りがあれば依頼と応答をそこから取り、系列ファイルも会話記録も読まない', async () => {
    const snapshot = world.note(auto({ requests: ['直して'], nextSteps: '直した' })).slice(0, -3);
    world.handoff('a', 'b', 20, { trigger: 'threshold', lineageId: 'l', snapshot });
    world.titles.set('claude:a', '題名');
    const [a] = await rows('claude:a');
    expect(a).toEqual({
      ref: 'claude:a',
      startedAt: undefined,
      endedAt: 20,
      trigger: 'コンテキスト残量の閾値',
      request: { text: '直して', source: 'note', clipped: false },
      answer: { text: '直した', source: 'note', clipped: false },
      issue: 12,
      note: `${snapshot}.md`,
    });
    expect(world.log).toEqual([]);
  });

  it('申し送りに依頼が無ければ、新しい系列ファイル1枚から人の最初の発話を取る', async () => {
    world.handoff('a', 'b', 10, { lineageId: 'l', snapshot: 's1' });
    world.handoff('b', 'c', 20, { lineageId: 'l', snapshot: 's2' });
    world.snapshots.set('s2', [
      said('a', '自動の文', 'auto'),
      said('a', 'aの依頼'),
      said('a', 'aの2つ目'),
      said('b', 'bの依頼'),
    ]);
    world.titles.set('claude:c', 'cの題名');
    const found = await rows('claude:a', 'claude:b', 'claude:c');
    expect(found.map((e) => [e.request?.text, e.request?.source])).toEqual([
      ['aの依頼', 'lineage'],
      ['bの依頼', 'lineage'],
      ['cの題名', 'title'],
    ]);
    expect(world.log).toEqual(['snapshot:s2']);
    expect(found.map((e) => [e.startedAt, e.endedAt])).toEqual([
      [undefined, 10],
      [10, 20],
      [20, undefined],
    ]);
  });

  it('見つからなくても、読む系列ファイルは上限の枚数で止まる', async () => {
    const ids = Array.from({ length: LINEAGE_SNAPSHOT_READS_MAX + 4 }, (_, i) => `s${i}`);
    ids.slice(1).forEach((id, i) => {
      world.handoff(ids[i] ?? '', id, i, { lineageId: 'l', snapshot: `f${i}` });
    });
    const found = await rows(...ids.map((id) => `claude:${id}`));
    expect(world.log).toHaveLength(LINEAGE_SNAPSHOT_READS_MAX);
    expect(found.every((e) => e.request === undefined && e.answer === undefined)).toBe(true);
  });

  it('作り直したときは、残った引き継ぎの申し送りを選ぶ', async () => {
    const first = world.note(auto({ requests: ['前'], createdAt: new Date(AT) })).slice(0, -3);
    const last = world
      .note(auto({ requests: ['後'], createdAt: new Date(AT + 1000) }))
      .slice(0, -3);
    world.handoff('a', 'old', 1, { lineageId: 'l', snapshot: last });
    world.handoff('a', 'new', 2, { lineageId: 'l', snapshot: first });
    expect((await rows('claude:a'))[0]).toMatchObject({
      endedAt: 2,
      request: { text: '前' },
      note: `${first}.md`,
    });
  });

  it('資格情報を伏せてから縮め、切った文に印を付ける', async () => {
    world.titles.set('claude:a', 'あ'.repeat(LINEAGE_ROW_TEXT_MAX + 1));
    world.titles.set('claude:b', `パスワード: hunter2-value`);
    const [a, b] = await rows('claude:a', 'claude:b');
    expect(a?.request).toEqual({
      text: 'あ'.repeat(LINEAGE_ROW_TEXT_MAX) + '…',
      source: 'title',
      clipped: true,
    });
    expect(b?.request?.text).not.toContain('hunter2');
  });

  it('索引で切れた依頼は、申し送りの本文を伏せてから縮める', async () => {
    // 索引は300字で切るので、資格情報の途中で切れると伏せる条件に合わない
    const token = `ghp_${'A1b2C3d4'.repeat(5)}`;
    const request = `${'あ'.repeat(285)} ${token} 続き`;
    world.note(auto({ requests: [request] }));
    const [a] = await rows('claude:a');
    expect(a?.request?.source).toBe('note');
    expect(a?.request?.text).toContain('あ'.repeat(285));
    expect(a?.request?.text).not.toContain('ghp_A1');
  });

  it('読めない記録があった会話にだけ印を付け、ほかの記録で埋める', async () => {
    world.titles.set('claude:a', '題名');
    world.note(auto({ sessionId: 'b', requests: ['依頼'], nextSteps: '抜粋' }));
    const fail = () => Promise.reject(new Error('EACCES'));
    const refs = ['claude:a', 'claude:b'];

    const noIndex = await readLineageEntries(refs, { ...world.sources(), notes: fail });
    expect(noIndex.map((e) => [e.request?.text, e.unread])).toEqual([
      ['題名', true],
      [undefined, true],
    ]);

    const noNote = await readLineageEntries(refs, { ...world.sources(), readNote: fail });
    expect(noNote.map((e) => [e.request?.text, e.answer, e.unread])).toEqual([
      ['題名', undefined, undefined],
      ['依頼', undefined, true],
    ]);

    world.handoff('a', 'b', 1, { lineageId: 'l', snapshot: 's' });
    const noSnapshot = await readLineageEntries(refs, { ...world.sources(), snapshot: fail });
    expect(noSnapshot.map((e) => e.unread)).toEqual([true, undefined]);
    // 参照先のファイルが消えているだけなら「記録なし」
    expect((await rows(...refs)).map((e) => e.unread)).toEqual([undefined, undefined]);
  });

  it('申し送り1枚だけを読めなければ、その会話にだけ印を付ける', async () => {
    world.unreadable.add('a');
    expect((await rows('claude:a', 'claude:b')).map((e) => e.unread)).toEqual([true, undefined]);
  });

  it('新しい系列ファイルを読めなくても、古い1枚で依頼が見つかれば印を付けない', async () => {
    world.handoff('a', 'b', 10, { lineageId: 'l', snapshot: 's1' });
    world.handoff('b', 'c', 20, { lineageId: 'l', snapshot: 's2' });
    world.snapshots.set('s1', [said('a', 'aの依頼')]);
    const sources = world.sources();
    const found = await readLineageEntries(['claude:a', 'claude:b', 'claude:c'], {
      ...sources,
      snapshot: (ref) =>
        ref.snapshot === 's2' ? Promise.reject(new Error('EACCES')) : sources.snapshot(ref),
    });
    expect(found.map((e) => [e.request?.text, e.unread])).toEqual([
      ['aの依頼', undefined],
      [undefined, true],
      [undefined, undefined],
    ]);
  });

  it('見えない文字を挟んだ資格情報は、途中でも直前でも伏せる', async () => {
    const [head, tail] = ['ghp_A1b2', 'C3d4E5f6'.repeat(5)];
    for (const hidden of ['\u0000', '\u200b', '\u200d', '\u00ad', '\u2062', '\ufe0f']) {
      // 途中 / 直前の語につながる形 / それだけで条件に合う長さの後 に挟む
      for (const text of [
        `鍵 ${head}${hidden}${tail}`,
        `鍵 id${hidden}${head}${tail}`,
        `鍵 ${head}${tail}${hidden}${tail}`,
      ]) {
        world.titles.set('claude:a', text);
        const [a] = await rows('claude:a');
        expect(a?.request?.text).toMatch(/^鍵 /u);
        expect(a?.request?.text).not.toContain('C3d4');
      }
    }
  });

  it('資格情報でなければ、見えない文字だけを取り除き、絵文字のつなぎは残す', async () => {
    world.titles.set('claude:a', '\u001b[31merror\u001b[0m を直す 👩\u200d💻');
    expect((await rows('claude:a'))[0]?.request?.text).toBe('[31merror[0m を直す 👩\u200d💻');
  });

  it('Issue番号は、ブランチ・題名・作ったIssueのURLの順に取る', async () => {
    const url = (n: number) => `https://example.com/o/r/issues/${n}`;
    world.handoff('t', 'x', 1, { issues: [url(7)] });
    world.titles.set('claude:t', '#5を直す');
    world.handoff('u', 'y', 1, { issues: [url(7), url(8), 'https://example.com/o/r/pull/9'] });
    world.titles.set('antigravity:g', '#3の続き');
    const found = await rows('claude:t', 'claude:u', 'claude:x', 'antigravity:g');
    expect(found.map((e) => e.issue)).toEqual([5, 8, undefined, 3]);
  });

  it('Antigravityの会話には、記録があれば分岐した時刻を出す（Issue #2721）', async () => {
    const parent = { kind: 'fork', peer: 'p', at: 7 } as const;
    world.links.set('g', {
      parents: [
        { ...parent, provider: 'claude', at: 3 },
        { ...parent, provider: 'antigravity' },
      ],
      children: [],
    });
    const found = await rows('antigravity:g', 'antigravity:p');
    expect(found.map((e) => e.startedAt)).toEqual([7, undefined]);
  });
});

describe('readLineageDetail（Issue #2742）', () => {
  it('会話記録があれば、人の最初の発話と最後の応答をそこから取る', async () => {
    world.note(auto({ requests: ['申し送りの依頼'], nextSteps: '抜粋' }));
    world.transcripts.set('a', { auto: '自動', user: '元の依頼\n2行目', answer: '全文\n2行目' });
    expect(await detail('claude:a')).toMatchObject({
      request: { text: '元の依頼\n2行目', source: 'transcript', clipped: false },
      answer: { text: '全文\n2行目', source: 'transcript', clipped: false },
    });
  });

  it('会話記録かHTML報告を読めなければ、ほかの記録で埋めたうえで印を付ける', async () => {
    world.note(auto({ requests: ['依頼'], nextSteps: '抜粋' }));
    const fail = () => Promise.reject(new Error('EIO'));
    expect(await readLineageDetail('claude:a', { ...world.sources(), transcript: fail })).toEqual(
      expect.objectContaining({
        answer: { text: '抜粋', source: 'note', clipped: false },
        unread: true,
      }),
    );
    const none = await readLineageDetail('claude:z', { ...world.sources(), report: fail });
    expect(none).toMatchObject({ ref: 'claude:z', unread: true });
    expect(none.answer).toBeUndefined();
    expect((await detail('claude:z')).unread).toBeUndefined();
  });

  it('会話記録が無ければ申し送り、それも無ければHTML報告から応答を取る', async () => {
    world.note(auto({ requests: ['依頼'], nextSteps: '抜粋' }));
    world.reportText = '報告の応答…（後略）';
    expect(await detail('claude:a')).toMatchObject({
      request: { text: '依頼', source: 'note' },
      answer: { text: '抜粋', source: 'note' },
    });
    expect((await detail('claude:z')).answer).toEqual({
      text: '報告の応答…（後略）',
      source: 'report',
      clipped: true,
    });
  });

  it('HTML報告は、前の会話から移ってから最初に引き継ぐまでの期間だけを見る', async () => {
    world.handoff('a', 'b', 10);
    world.handoff('b', 'old', 20);
    world.handoff('b', 'new', 30);
    await detail('claude:b');
    expect(world.log).toContain('report:b:10:20');
  });

  it('作り直しで別の会話が同時に動きえたら、HTML報告を使わない', async () => {
    world.handoff('a', 'old', 10);
    world.handoff('a', 'new', 20);
    world.reportText = '別の会話の応答かもしれない';
    expect((await detail('claude:new')).answer).toBeUndefined();
    expect((await detail('claude:old')).answer).toBeUndefined();
  });

  it('どこにも無ければ項目を持たず、形の合わない参照では何も読まない', async () => {
    const empty = await detail('claude:none');
    expect([empty.request, empty.answer]).toEqual([undefined, undefined]);
    world.log.length = 0;
    expect((await detail('claude:../evil')).answer).toBeUndefined();
    expect(world.log).toEqual([]);
  });
});

describe('readReportAnswer（Issue #2742）', () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'report-answer-'));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });
  const key = (id: string) =>
    createHash('sha256')
      .update(JSON.stringify(['claude', id]))
      .digest('hex');
  const event = (id: string, second: number, result: string) => ({
    id,
    title: 't',
    result,
    at: new Date(second * 1000).toISOString(),
  });

  it('引き継ぎで共有した報告から、期間内の最後の会話の応答だけを返す', async () => {
    await mkdir(join(root, key('a')));
    await writeFile(
      join(root, key('a'), 'source.json'),
      JSON.stringify({
        summary: 's',
        events: [
          event('chat:1', 1, 'aの応答'),
          event('chat:2', 5, 'bの応答'),
          event('run:1', 6, 'runの結果'),
          event('chat:3', 9, 'cの応答'),
        ],
      }),
    );
    await writeFile(join(root, `${key('b')}.link`), key('a'));
    const read = (id: string, from: number, to: number) =>
      readReportAnswer(root, 'claude', id, from * 1000, to * 1000);
    expect(await read('b', 2, 8)).toBe('bの応答');
    expect(await read('a', -Infinity, 2)).toBe('aの応答');
    expect(await read('b', 2, 4)).toBeUndefined();
    expect(await read('none', -Infinity, Infinity)).toBeUndefined();
    await writeFile(join(root, `${key('evil')}.link`), '../../etc');
    expect(await read('evil', -Infinity, Infinity)).toBeUndefined();
    // 壊れた報告は、無い報告と区別する
    await writeFile(join(root, key('a'), 'source.json'), '{"events":');
    // 解析の例外の文（本文の一部を引用する）を足していないことまで見る
    await expect(read('a', -Infinity, 2)).rejects.toMatchObject({
      message: '報告の記録を解析できません',
    });
    await writeFile(join(root, key('a'), 'source.json'), '{}');
    await expect(read('a', -Infinity, 2)).rejects.toThrow('形が正しくありません');
  });
});
