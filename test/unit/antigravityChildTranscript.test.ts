/**
 * Antigravityの子の会話の全文（Issue #2714）。
 * 記録の形は、agy 1.6.2が残した`transcript_full.jsonl`と`messages/*.json`に合わせる。
 */
import { mkdir, mkdtemp, rename, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  parseChildTranscript,
  readAntigravityChild,
  type AntigravityChildRead,
} from '../../src/antigravity/childTranscript';
import type { ChatItem } from '../../src/appserver/chatState';
import { nodeFileSystem } from '../../src/session/nodeFileSystem';
import { runAntigravityChildHistory } from '../../src/view/antigravityChildHistory';

const id = (n: number): string => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`;
const PARENT = id(1);
const CHILD = id(2);
const OTHER = id(3);

let nextIndex = 0;
beforeEach(() => {
  nextIndex = 0;
});

const step = (source: string, type: string, rest: object = {}): string =>
  `${JSON.stringify({ step_index: nextIndex++, source, type, status: 'DONE', created_at: 't', ...rest })}\n`;
const planner = (rest: object): string => step('MODEL', 'PLANNER_RESPONSE', rest);
const delivered = (sender: string, content: string): string =>
  step('SYSTEM', 'SYSTEM_MESSAGE', {
    content: `前置き\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-23T00:00:00Z sender=${sender} priority=MESSAGE_PRIORITY_HIGH content=${content}\n</SYSTEM_MESSAGE>`,
  });
const send = (Recipient: string, Message: string): object => ({
  tool_calls: [{ name: 'send_message', args: { Recipient, Message } }],
});
const brief = (items: ChatItem[] | undefined) =>
  items?.map(({ kind, text, detail }) => [kind, text, detail]);

describe('子の記録を項目の列にする', () => {
  it('親の依頼・子の発言・親への報告・ツールを、記録の順に並べる', () => {
    const text = [
      delivered(PARENT, '2行の\n依頼'),
      planner({ content: '報告しない独り言' }),
      planner({ tool_calls: [{ name: 'run_command', args: { CommandLine: 'ls -la' } }] }),
      step('MODEL', 'GENERIC', { content: 'a.txt' }),
      planner(send(PARENT, '調べ終えた')),
    ].join('');
    expect(brief(parseChildTranscript(text, PARENT))).toEqual([
      ['userMessage', '2行の\n依頼', ''],
      ['agentMessage', '報告しない独り言', ''],
      ['commandExecution', '', 'ls -la'],
      ['mcpToolCall', 'a.txt', '結果'],
      ['agentMessage', '調べ終えた', ''],
    ]);
  });

  it('親でない相手との連絡は、依頼や親への報告として扱わない', () => {
    const text = [
      delivered(OTHER, '別の会話から'),
      delivered('system', '知らせ'),
      planner(send(OTHER, '別の会話へ')),
    ].join('');
    expect(brief(parseChildTranscript(text, PARENT))).toEqual([
      ['subAgentActivity', '別の会話から', '会話00000003からの連絡'],
      ['subAgentActivity', '知らせ', 'Antigravityからの連絡'],
      ['subAgentActivity', '別の会話へ', '会話00000003への連絡'],
    ]);
  });

  it('思考と会話の要約は、本文をどの項目にも残さない', () => {
    const text = [
      planner({ thinking: '秘密の思考', content: '公開の発言' }),
      step('SYSTEM', 'CHECKPOINT', { content: '秘密の要約' }),
    ].join('');
    const items = parseChildTranscript(text, PARENT);
    expect(items?.map((item) => item.kind)).toEqual([
      'reasoning',
      'agentMessage',
      'subAgentActivity',
    ]);
    expect(JSON.stringify(items)).not.toContain('秘密');
  });

  it('利用者が直接送った依頼は囲みを外し、囲みが無ければそのまま出す', () => {
    const text = [
      step('USER_EXPLICIT', 'USER_INPUT', {
        content: '<USER_REQUEST>\n直接の依頼\n</USER_REQUEST>\n<METADATA>環境</METADATA>',
      }),
      step('USER_EXPLICIT', 'USER_INPUT', { content: '素の依頼' }),
    ].join('');
    expect(brief(parseChildTranscript(text, PARENT))).toEqual([
      ['userMessage', '直接の依頼', ''],
      ['userMessage', '素の依頼', ''],
    ]);
  });

  it('失敗したツールの結果は、失敗と示して理由も出す', () => {
    const text = step('MODEL', 'GENERIC', { status: 'ERROR', content: '出力', error: '理由' });
    expect(brief(parseChildTranscript(text, PARENT))).toEqual([
      ['mcpToolCall', '出力\n理由', '結果（失敗）'],
    ]);
  });

  it('知らない状態の結果は、状態の名前を添えて出す', () => {
    const text = step('MODEL', 'GENERIC', { status: 'PAUSED', content: '途中' });
    expect(brief(parseChildTranscript(text, PARENT))).toEqual([
      ['mcpToolCall', '途中', '結果（PAUSED）'],
    ]);
  });

  it('連絡の本文に囲みと同じ文字があっても、本文を欠かさない', () => {
    const body = 'a\n</SYSTEM_MESSAGE>\n<SYSTEM_MESSAGE>\n[Message] b';
    expect(brief(parseChildTranscript(delivered(PARENT, body), PARENT))).toEqual([
      ['userMessage', body, ''],
    ]);
  });

  it('知らないツールは、名前と引数を落とさない', () => {
    const text = planner({ tool_calls: [{ name: 'new_tool', args: { X: '値' } }] });
    const [item] = parseChildTranscript(text, PARENT) ?? [];
    expect(item?.detail).toBe('new_tool');
    expect(item?.text).toContain('値');
  });

  it('書き込み途中の最後の行だけは待ち、途中の壊れた行は全体を断る', () => {
    const line = planner({ content: '発言' });
    expect(brief(parseChildTranscript(`${line}{"step_index":1,"sou`, PARENT))).toEqual([
      ['agentMessage', '発言', ''],
    ]);
    expect(parseChildTranscript(`{"step_index":1,"sou\n${line}`, PARENT)).toBeUndefined();
  });

  it.each([
    ['知らない送り手', { source: 'NEW_SOURCE' }],
    ['番号が無い', { step_index: undefined }],
    ['本文が文字列でない', { content: ['発言'] }],
    ['ツールの呼出しが配列でない', { tool_calls: {} }],
    ['ツールの名前が無い', { tool_calls: [{ args: {} }] }],
    ['ツールの引数が文字列', { tool_calls: [{ name: 'run_command', args: 'ls' }] }],
    ['モデルの知らない種類', { type: 'NEW_TYPE' }],
    ['利用者の知らない種類', { source: 'USER_EXPLICIT', type: 'NEW_TYPE' }],
    ['システムの知らない種類', { source: 'SYSTEM', type: 'NEW_TYPE' }],
    ['結果の行にあるツールの呼出し', { type: 'GENERIC', tool_calls: [{ name: 'x', args: {} }] }],
  ])('想定と違う形（%s）が1行でもあれば、全体を断る', (_name, patch) => {
    const text = planner({ content: '読める発言' }) + planner({ content: '発言', ...patch });
    expect(parseChildTranscript(text, PARENT)).toBeUndefined();
  });
});

describe('子の記録を読む', () => {
  let home: string;
  let brain: string;
  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'agy-transcript-'));
    brain = join(home, '.gemini', 'antigravity-cli', 'brain');
  });
  afterEach(() => rm(home, { recursive: true, force: true }));

  const folder = (conversation: string, name: string): string =>
    join(brain, conversation, '.system_generated', name);
  const put = async (file: string, value: unknown): Promise<void> => {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, typeof value === 'string' ? value : JSON.stringify(value));
  };
  const transcript = (text: string): Promise<void> =>
    put(join(folder(CHILD, 'logs'), 'transcript_full.jsonl'), text);
  const report = (n: number, value: unknown): Promise<void> =>
    put(join(folder(PARENT, 'messages'), `${id(n)}.json`), value);
  const read = (parent = PARENT, child = CHILD): Promise<AntigravityChildRead> =>
    readAntigravityChild(nodeFileSystem, home, parent, child);

  it('親に届いた、この子の連絡だけを抜粋として返す', async () => {
    await transcript(planner(send(PARENT, '報告')));
    await report(50, { sender: CHILD, content: '報告' });
    await report(51, { sender: OTHER, content: '別の子の報告' });
    await report(54, { sender: 'user', stepPayload: 'CA4=' });
    await report(52, {
      sender: 'system',
      content: '手を空けた',
      sourceMetadata: { conversationId: CHILD },
    });
    await report(53, {
      sender: 'system',
      content: '別の子が手を空けた',
      sourceMetadata: { conversationId: OTHER },
    });
    const result = await read();
    expect(result).toMatchObject({ ok: true, isReportsComplete: true });
    expect(result.ok && result.reports).toEqual(['報告']);
  });

  it('親に届いた連絡が壊れているか多すぎるときは、照合が一部だけと返す', async () => {
    await transcript(planner({ content: '発言' }));
    await report(50, '{');
    expect(await read()).toMatchObject({ ok: true, isReportsComplete: false });
    await rm(folder(PARENT, 'messages'), { recursive: true });
    await Promise.all(
      Array.from({ length: 501 }, (_, n) => report(1_000 + n, { sender: OTHER, content: '' })),
    );
    expect(await read()).toMatchObject({ ok: true, isReportsComplete: false });
  });

  it('親への連絡のフォルダーは、無ければ0件、読めなければ照合が一部だけと返す', async () => {
    await transcript(planner({ content: '発言' }));
    await mkdir(folder(PARENT, 'subagents'), { recursive: true });
    expect(await read()).toMatchObject({ ok: true, reports: [], isReportsComplete: true });
    const messages = folder(PARENT, 'messages');
    await symlink(join(home, '無い'), messages);
    expect(await read()).toMatchObject({ ok: true, isReportsComplete: false });
    await rm(messages);
    await put(messages, 'フォルダーでない');
    expect(await read()).toMatchObject({ ok: true, isReportsComplete: false });
    await rm(messages);
    const outside = join(home, 'outside');
    await put(join(outside, `${id(50)}.json`), { sender: CHILD, content: '外の連絡' });
    await symlink(outside, messages);
    expect(await read()).toMatchObject({ ok: true, reports: [], isReportsComplete: false });
  });

  it.each([
    ['送り手', { sender: 1, content: '報告' }],
    ['本文', { sender: CHILD, content: ['報告'] }],
  ])('親に届いた連絡の%sの形が違うときは、照合が一部だけと返す', async (_name, value) => {
    await transcript(planner({ content: '発言' }));
    await report(50, value);
    expect(await read()).toMatchObject({ ok: true, reports: [], isReportsComplete: false });
  });

  it('大きすぎる記録は、読まずに専用の理由を返す', async () => {
    await transcript(planner({ content: '発言' }));
    const file = join(folder(CHILD, 'logs'), 'transcript_full.jsonl');
    await truncate(file, 16 * 1024 * 1024 + 1);
    expect(await read()).toEqual({ ok: false, code: 'tooLarge' });
    const outside = join(home, 'outside.jsonl');
    await rename(file, outside);
    await symlink(outside, file);
    expect(await read()).toEqual({ ok: false, code: 'unreadable' });
  });

  it('記録が無い・IDの形でない・場所がリンクのときは、読めないと返す', async () => {
    const unreadable = { ok: false, code: 'unreadable' };
    expect(await read()).toEqual(unreadable);
    await transcript(planner({ content: '発言' }));
    expect(await read()).toMatchObject({ ok: true });
    expect(await read(PARENT, `../${CHILD}`)).toEqual(unreadable);
    expect(await read('..', CHILD)).toEqual(unreadable);

    const logs = folder(CHILD, 'logs');
    const outside = join(home, 'outside');
    await rename(logs, outside);
    await symlink(outside, logs);
    expect(await read()).toEqual(unreadable);

    await rm(logs);
    await mkdir(logs);
    await symlink(join(outside, 'transcript_full.jsonl'), join(logs, 'transcript_full.jsonl'));
    expect(await read()).toEqual(unreadable);
  });

  it('知らない形の記録は、形式が違うと返す', async () => {
    await transcript(step('NEW_SOURCE', 'X'));
    expect(await read()).toEqual({ ok: false, code: 'format' });
  });
});

describe('Mission Controlからの読み取りの要求', () => {
  const request = { threadId: PARENT, cwd: '/w', childId: CHILD, limit: 50 };
  const run = (message: Record<string, unknown>, port: () => Promise<AntigravityChildRead>) => {
    const warn = vi.fn();
    const called = vi.fn(port);
    return runAntigravityChildHistory(message, called, { warn }).then((reply) => ({
      reply,
      warn,
      called,
    }));
  };
  const found = (text: string, reports: string[], isReportsComplete = true) => {
    const items = parseChildTranscript(text, PARENT);
    if (items === undefined) throw new Error('記録の形が違う');
    return () => Promise.resolve({ ok: true as const, items, reports, isReportsComplete });
  };

  it('親に届いた発言と、子の記録だけの発言を分け、思考は件数だけを返す', async () => {
    const text = [
      planner({ thinking: '思考', content: '報告しない発言' }),
      planner(send(PARENT, '報告した発言')),
    ].join('');
    const { reply } = await run(request, found(text, ['報告した発言']));
    expect(reply).toMatchObject({
      ok: true,
      childHistory: {
        ok: true,
        page: {
          messages: [
            { role: 'agent', text: '報告しない発言', inParent: false },
            { role: 'agent', text: '報告した発言', inParent: true },
          ],
          coverage: { total: 2, omittedReasoning: 1 },
        },
      },
    });
    expect(JSON.stringify(reply)).not.toContain('originIncomplete');
  });

  it('送っていない発言と届かなかった連絡は、届いた連絡の1行と同じ文でも、親に届いたとは扱わない', async () => {
    const text = [
      planner({ content: '完了' }),
      planner(send(PARENT, '完了')),
      planner(send(PARENT, '結果\n完了')),
    ].join('');
    const { reply } = await run(request, found(text, ['結果\n完了']));
    expect(reply).toMatchObject({
      childHistory: {
        page: {
          messages: [
            { text: '完了', inParent: false },
            { text: '完了', inParent: false },
            { text: '結果\n完了', inParent: true },
          ],
        },
      },
    });
  });

  it('照合が一部だけのときは、その印を付ける', async () => {
    const { reply } = await run(request, found(planner({ content: '発言' }), [], false));
    expect(reply).toMatchObject({
      childHistory: { page: { coverage: { originIncomplete: true } } },
    });
  });

  it('件数を超えたら、続きの位置から古い発言を読める', async () => {
    const port = found(planner({ content: '古い' }) + planner({ content: '新しい' }), []);
    const { reply } = await run({ ...request, limit: 1 }, port);
    const page =
      reply.ok && reply.childHistory.ok ? reply.childHistory.page : expect.fail('読めない');
    expect(page.messages.map((m) => m.text)).toEqual(['新しい']);
    const next = await run({ ...request, limit: 1, cursor: page.nextCursor }, port);
    expect(next.reply).toMatchObject({ childHistory: { page: { messages: [{ text: '古い' }] } } });
  });

  it.each([
    ['会話ID', { threadId: '' }],
    ['作業フォルダー', { cwd: 1 }],
    ['子のID', { childId: undefined }],
    ['続きの位置', { cursor: {} }],
    ['件数', { limit: '50' }],
  ])('%sの形が違う要求は、読みに行かずに断る', async (_name, patch) => {
    const { reply, called } = await run({ ...request, ...patch }, found('', []));
    expect(reply).toMatchObject({ ok: false });
    expect(called).not.toHaveBeenCalled();
  });

  it('読めない理由は定型文で返し、例外の文を応答にもログにも出さない', async () => {
    const denied = await run(request, () => Promise.resolve({ ok: false, code: 'denied' }));
    expect(denied.reply).toMatchObject({ ok: true, childHistory: { ok: false, code: 'denied' } });
    const failed = await run(request, () => Promise.reject(new Error('/home/x/秘密')));
    expect(failed.reply).toMatchObject({ ok: true, childHistory: { ok: false, code: 'failed' } });
    expect(JSON.stringify([failed.reply, failed.warn.mock.calls])).not.toContain('秘密');
  });
});
