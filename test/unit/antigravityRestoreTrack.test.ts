import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  CheckpointStore,
  WorkspaceCheckpoints,
  type OperationState,
} from '../../src/chat/workspaceCheckpoints';
import {
  AntigravityRestoreTrack,
  forkAtMeta,
  toolStatusOf,
  verifiedState,
} from '../../src/antigravity/restoreTrack';
import { buildRestorePlan } from '../../src/restore/plan';
import { readCurrent } from '../../src/restore/files';

const agent = (messageId: string) => ({
  sessionUpdate: 'agent_message_chunk',
  messageId,
  content: { type: 'text', text: 'ok' },
});
const userChunk = (text: string) => ({
  sessionUpdate: 'user_message_chunk',
  content: { type: 'text', text },
});
const tool = (fields: Record<string, unknown>) => ({ sessionUpdate: 'tool_call', ...fields });
const toolUpdate = (fields: Record<string, unknown>) => ({
  sessionUpdate: 'tool_call_update',
  ...fields,
});
const users = (track: AntigravityRestoreTrack) =>
  track.items().filter((i) => i.kind === 'userMessage');

describe('toolStatusOf', () => {
  it('ACPの状態を記録器の状態へそろえる', () => {
    expect(toolStatusOf('pending')).toBe('inProgress');
    expect(toolStatusOf('in_progress')).toBe('inProgress');
    expect(toolStatusOf('completed')).toBe('completed');
    expect(toolStatusOf('failed')).toBe('failed');
    expect(toolStatusOf('cancelled')).toBe('failed');
    expect(toolStatusOf('')).toBeUndefined();
  });
});

describe('forkAtMeta', () => {
  it('agyが読む入れ子の形で応答IDを渡す（ドット区切りのキーは無視される）', () => {
    expect(forkAtMeta('step-3')).toEqual({
      _meta: { jetbrains: { air: { fork: { messageId: 'step-3' } } } },
    });
  });
});

describe('AntigravityRestoreTrack', () => {
  it('先頭の発言は新しい会話、2つ目以降は直前のターンの応答IDで切る', () => {
    const track = new AntigravityRestoreTrack();
    track.sent('一', false);
    track.update(agent('step-1'), false);
    track.sent('二', false);
    track.update({ sessionUpdate: 'agent_thought_chunk', messageId: 'step-2' }, false);
    track.update(agent('step-3'), false);
    track.sent('三', false);
    const [first, second, third] = users(track);
    expect(track.pointOf(first?.id ?? '')).toEqual({ kind: 'first', text: '一' });
    expect(track.pointOf(second?.id ?? '')).toEqual({
      kind: 'fork',
      messageId: 'step-1',
      text: '二',
    });
    expect(track.pointOf(third?.id ?? '')).toEqual({
      kind: 'fork',
      messageId: 'step-3',
      text: '三',
    });
    expect(track.lastMessageId()).toBe('step-3');
  });

  it('応答中に送った発言と、直前の発言に応答が無い発言は切れない', () => {
    const track = new AntigravityRestoreTrack();
    track.sent('一', false);
    track.update(agent('step-1'), false);
    track.sent('割り込み', true);
    track.sent('二', false);
    track.sent('三', false);
    const [, midTurn, second, third] = users(track);
    expect(track.pointOf(midTurn?.id ?? '')).toBeUndefined();
    // 「割り込み」の後に応答が無いので、「二」の直前で切る位置が分からない
    expect(track.pointOf(second?.id ?? '')).toBeUndefined();
    expect(track.pointOf(third?.id ?? '')).toBeUndefined();
    expect(track.pointOf('unknown')).toBeUndefined();
  });

  it('編集の通知をファイル変更の項目にし、更新ごとに新しい配列を返す', () => {
    const track = new AntigravityRestoreTrack();
    track.sent('直して', false);
    track.update(
      tool({
        toolCallId: 't1',
        kind: 'edit',
        status: 'in_progress',
        title: 'File a.txt',
        locations: [{ path: '/w/a.txt' }],
      }),
      false,
    );
    const running = track.items();
    expect(running[1]).toMatchObject({
      id: 'agy-tool:t1',
      kind: 'fileChange',
      status: 'inProgress',
      detail: 'File a.txt',
      fileChangePaths: ['/w/a.txt'],
    });
    track.update(toolUpdate({ toolCallId: 't1', status: 'pending' }), false);
    track.update(
      toolUpdate({
        toolCallId: 't1',
        status: 'completed',
        content: [{ type: 'diff', path: '/w/b.txt', oldText: 'old', newText: 'new' }],
      }),
      false,
    );
    const done = track.items();
    expect(done).not.toBe(running);
    expect(done).toHaveLength(2);
    expect(done[1]).toMatchObject({
      status: 'completed',
      detail: 'File a.txt',
      fileChangePaths: ['/w/a.txt', '/w/b.txt'],
    });
    expect(track.originsOf('agy-tool:t1')).toEqual([{ path: '/w/b.txt', oldText: 'old' }]);
  });

  it('読むだけのツールは並べず、コマンドと種類の分からないツールは件数用に並べる', () => {
    const track = new AntigravityRestoreTrack();
    track.update(tool({ toolCallId: 'r', kind: 'read', status: 'completed' }), false);
    track.update(tool({ toolCallId: 'x', kind: 'execute', status: 'completed' }), false);
    track.update(tool({ toolCallId: 'o', kind: 'other', status: 'completed' }), false);
    track.update(tool({ toolCallId: 'c', kind: 'edit', status: 'cancelled' }), false);
    expect(track.items().map((i) => [i.kind, i.status])).toEqual([
      ['commandExecution', 'completed'],
      ['mcpToolCall', 'completed'],
      ['fileChange', 'failed'],
    ]);
  });

  it('履歴の再生では続くユーザーの通知を1つの発言にまとめ、生の通知は無視する', () => {
    const track = new AntigravityRestoreTrack();
    track.update(userChunk('前半'), true);
    track.update(userChunk('後半'), true);
    track.update(agent('step-1'), true);
    track.update(userChunk('次'), true);
    track.update(userChunk('生の通知'), false);
    expect(users(track).map((i) => i.text)).toEqual(['前半後半', '次']);
    const second = users(track)[1];
    expect(track.pointOf(second?.id ?? '')).toMatchObject({ kind: 'fork', messageId: 'step-1' });
  });
});

describe('verifiedState', () => {
  const cwd = '/w';
  const bodies = new Map([
    ['h-before', Buffer.from('line\nbefore\n')],
    ['h-after', Buffer.from('line\nafter\n')],
  ]);
  const bodyOf = (hash: string) => bodies.get(hash);
  const state = (before: string | null): OperationState => ({
    view: {
      checkpointId: 'c',
      at: 0,
      complete: true,
      files: [],
    } as unknown as OperationState['view'],
    before: new Map([['a.txt', before]]),
    after: new Map([['a.txt', 'h-after']]),
  });

  it('差分の変更前が記録した本文に含まれれば、そのまま返す', () => {
    const s = state('h-before');
    expect(verifiedState(s, [{ path: '/w/a.txt', oldText: 'before\n' }], cwd, bodyOf)).toBe(s);
  });

  it('記録した本文が書き込み後の内容なら、間に合わなかったとして使えなくする', () => {
    const result = verifiedState(
      state('h-after'),
      [{ path: '/w/a.txt', oldText: 'before\n' }],
      cwd,
      bodyOf,
    );
    expect(result?.view).toMatchObject({ complete: false, incomplete: 'beforeLate' });
  });

  it('変更前に無かったと記録したファイルに差分の変更前があれば、使えなくする', () => {
    const result = verifiedState(state(null), [{ path: 'a.txt', oldText: 'x' }], cwd, bodyOf);
    expect(result?.view).toMatchObject({ complete: false, incomplete: 'beforeLate' });
  });

  it('新規作成・記録に無いパス・本文を手放した場合・未完了の記録は変えない', () => {
    const s = state('h-after');
    expect(verifiedState(s, [{ path: '/w/a.txt', oldText: '' }], cwd, bodyOf)).toBe(s);
    expect(verifiedState(s, [{ path: '/w/z.txt', oldText: 'x' }], cwd, bodyOf)).toBe(s);
    const gone = state('h-gone');
    expect(verifiedState(gone, [{ path: '/w/a.txt', oldText: 'x' }], cwd, bodyOf)).toBe(gone);
    const running = { ...s, view: { ...s.view, complete: false } };
    expect(verifiedState(running, [{ path: '/w/a.txt', oldText: 'x' }], cwd, bodyOf)).toBe(running);
    expect(verifiedState(undefined, [], cwd, bodyOf)).toBeUndefined();
  });
});

describe('記録器と復元の計画へのつなぎ', () => {
  let root: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-restore-'));
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('agyの通知順のまま記録すると、選んだ発言の直前の内容へ戻す計画になる', () => {
    const file = path.join(root, 'probe.txt');
    fs.writeFileSync(file, 'before\n');
    const track = new AntigravityRestoreTrack();
    const checkpoints = new WorkspaceCheckpoints(
      new CheckpointStore({ maxBytes: 1024 * 1024, ttlMs: 60_000 }),
    );
    const observe = (busy: boolean) =>
      checkpoints.observe(root, { items: track.items(), busy }, 1000);
    observe(false);
    track.sent('書き換えて', false);
    observe(true);
    track.update(
      tool({ toolCallId: 't1', kind: 'edit', status: 'in_progress', locations: [{ path: file }] }),
      false,
    );
    observe(true);
    track.update(toolUpdate({ toolCallId: 't1', status: 'pending' }), false);
    observe(true);
    fs.writeFileSync(file, 'after\n');
    track.update(
      toolUpdate({
        toolCallId: 't1',
        status: 'completed',
        content: [{ type: 'diff', path: file, oldText: 'before\n', newText: 'after\n' }],
      }),
      false,
    );
    observe(true);
    observe(false);

    const target = users(track)[0];
    const plan = buildRestorePlan(track.items(), target?.id ?? '', {
      stateOf: (id) =>
        verifiedState(checkpoints.stateOf(id, 1000), track.originsOf(id), root, (h) =>
          checkpoints.bodyOf(h),
        ),
      bodyOf: (h) => checkpoints.bodyOf(h),
      read: (p) => readCurrent(root, p),
    });
    expect(plan.blocked).toEqual([]);
    expect(plan.targets.map((t) => [t.path, t.content?.toString()])).toEqual([
      ['probe.txt', 'before\n'],
    ]);
  });
});
