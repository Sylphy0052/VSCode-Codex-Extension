import { describe, expect, it } from 'vitest';
import { checkWebMessage, WEB_DENIED_MESSAGE } from '../../src/view/missionControlWebPolicy';

describe('checkWebMessage', () => {
  it.each([
    { type: 'ready' },
    { type: 'launch', seq: 1 },
    { type: 'localServer', seq: 1, endpointId: 'gpu', action: 'start' },
    { type: 'templates', seq: 1, repoKey: 'r' },
    { type: 'templateSave', seq: 1, repoKey: 'r', template: {} },
    { type: 'lifecycle', seq: 1, op: 'archive', targets: [] },
    { type: 'runTaskOp', seq: 1, op: 'retry', runId: 'r', taskId: 't' },
    { type: 'runOp', seq: 1, op: 'pause', runId: 'r' },
    { type: 'runOp', seq: 1, op: 'unpause', runId: 'r' },
    {
      type: 'previews',
      seq: 1,
      conversationKey: 'k',
      expectedRevision: 0,
      request: { op: 'list' },
    },
    { type: 'documentLinks', seq: 1, request: { op: 'refresh', snapshot: 's' } },
    { type: 'artifacts', seq: 1, request: { op: 'list' } },
    { type: 'artifacts', seq: 1, request: { op: 'reload', editorRef: 'e' } },
    { type: 'control', seq: 1, action: 'send', text: 'hi' },
    { type: 'control', seq: 1, action: 'answerQuestion', pendingRequestId: 'p', answers: {} },
    { type: 'control', seq: 1, action: 'changeSetting', setting: 'model', value: 'x' },
    // 参照資料は一覧・挿入・共有の取消だけ（Issue #2416）
    { type: 'references', seq: 1, usableBy: { provider: 'claude', threadId: 't' } },
    { type: 'referenceCite', seq: 1, id: 'x', revision: 1 },
    {
      type: 'referenceRevoke',
      seq: 1,
      id: 'x',
      revision: 1,
      usableBy: { provider: 'claude', threadId: 't' },
    },
    // Gitの読み取り・確認・適用と、ページ内に出す差分（Issue #2519）
    { type: 'gitChange', seq: 1, target: {}, request: { action: 'read' } },
    {
      type: 'gitChange',
      seq: 1,
      conversationKey: 'k',
      request: { action: 'preview', token: 't', selection: { op: 'stage', index: 0 } },
    },
    { type: 'gitChange', seq: 1, conversationKey: 'k', request: { action: 'apply', token: 't' } },
    { type: 'reviewDiff', seq: 1, path: 'a', windowId: 'w', provider: 'claude', threadId: 't' },
    // Issue・PR/MRの一覧と本文の読み取り（Issue #2519）
    { type: 'forgeListing', seq: 1, folder: '/w/r' },
    { type: 'forgeIssueBody', seq: 1, folder: '/w/r', number: 1 },
    // Antigravityの会話のやり取りの読み取り（Issue #2712）
    { type: 'antigravityTurns', seq: 1, threadId: 'a1', cwd: '/w/r', limit: 50 },
    // Antigravityの子の会話の読み取り（Issue #2714）
    {
      type: 'antigravityChildHistory',
      seq: 1,
      threadId: 'a1',
      cwd: '/w/r',
      childId: 'c',
      limit: 50,
    },
  ])('許可する: $type $action $op', (message) => {
    expect(checkWebMessage(message)).toEqual({ allowed: true });
  });

  it.each([
    { type: 'runCommand', seq: 2, command: 'x' },
    { type: 'reloadWindow', seq: 2 },
    { type: 'runStart', seq: 2 },
    { type: 'pickFolder', seq: 2 },
    { type: 'openDiff', seq: 2, path: 'a' },
    { type: 'todoDelete', seq: 2, id: 'x' },
    { type: 'templateDelete', seq: 2, id: 'x', scope: 'personal', revision: 1 },
    // requestの無いもの・型に無い操作（commit・pushなど）は受けない（Issue #2519）
    { type: 'gitChange', seq: 2 },
    { type: 'gitChange', seq: 2, request: { action: 'commit' } },
    { type: 'gitChange', seq: 2, request: { action: 'push' } },
    { type: 'gitChange', seq: 2, request: ['read'] },
    // 下見はステージ・解除・ブランチ作成と切替だけ
    {
      type: 'gitChange',
      seq: 2,
      request: { action: 'preview', token: 't', selection: { op: 'commit' } },
    },
    { type: 'gitChange', seq: 2, request: { action: 'preview', token: 't' } },
    { type: 'lifecycle', seq: 2, op: 'delete', targets: [] },
    // 停止の確認はVS Codeに出る（Issue #2435）
    { type: 'localServer', seq: 2, endpointId: 'gpu', action: 'stop', generation: 'g' },
    { type: 'localServer', seq: 2, endpointId: 'gpu' },
    // 取得・削除の確認はVS Codeに出る（Issue #2434）
    { type: 'manageModels', seq: 2, endpointId: 'gpu' },
    { type: 'runTaskOp', seq: 2, op: 'stop', runId: 'r', taskId: 't' },
    { type: 'runOp', seq: 2, op: 'switch', runId: 'r' },
    { type: 'runOp', seq: 2, op: 'suspend', runId: 'r' },
    { type: 'runOp', seq: 2, op: 'resume', runId: 'r' },
    { type: 'runOp', seq: 2, op: 'finish', runId: 'r' },
    {
      type: 'previews',
      seq: 2,
      conversationKey: 'k',
      expectedRevision: 0,
      request: { op: 'open', snapshot: 's', index: 0 },
    },
    { type: 'previews', seq: 2, conversationKey: 'k', expectedRevision: 0 },
    { type: 'devServers', seq: 2, conversationKey: 'k', request: { op: 'list' } },
    { type: 'candidates', seq: 2, request: { kind: 'list' } },
    {
      type: 'takeover',
      seq: 2,
      windowId: 'w',
      provider: 'claude',
      threadId: 't',
      request: { op: 'status' },
    },
    {
      type: 'restore',
      seq: 2,
      windowId: 'w',
      provider: 'claude',
      threadId: 't',
      request: { op: 'list' },
    },
    { type: 'previews', seq: 2, conversationKey: 'k', expectedRevision: 0, request: [] },
    { type: 'documentLinks', seq: 2, request: { op: 'pick' } },
    { type: 'documentLinks', seq: 2, request: { op: 'open', snapshot: 's', edge: 0, side: 'to' } },
    { type: 'artifacts', seq: 2, request: { op: 'open', snapshot: 's', index: 0 } },
    { type: 'artifacts', seq: 2 },
    // 会話を指定しない一覧・取消は全件を返すので受けない
    { type: 'references', seq: 2 },
    { type: 'referenceRevoke', seq: 2, id: 'x', revision: 1 },
    { type: 'referenceSave', seq: 2, reference: {} },
    { type: 'referenceFromHandoff', seq: 2, name: 'h.md' },
    { type: 'referenceDelete', seq: 2, id: 'x', revision: 1 },
    { type: 'roundtableStart', seq: 2, request: {} },
    { type: 'roundtableCancel', seq: 2, discussionId: 'rt-1' },
    { type: 'unknownType', seq: 2 },
    { type: 'toString', seq: 2 },
  ])('拒否して共通の応答を返す: $type $op', (message) => {
    expect(checkWebMessage(message)).toEqual({
      allowed: false,
      reply: { type: 'reply', seq: 2, ok: false, error: WEB_DENIED_MESSAGE },
    });
  });

  it.each([
    { action: 'clear' },
    { action: 'rewind', messageId: 'm' },
    { action: 'changeSetting', setting: 'approvalLevel', value: 'full' },
    { action: 'fork' },
    { action: 'handoff' },
    { action: 'unknownAction' },
  ])('会話の操作の拒否はcontrolResultで返す: $action', (action) => {
    expect(checkWebMessage({ type: 'control', seq: 3, ...action })).toEqual({
      allowed: false,
      reply: { type: 'controlResult', seq: 3, ok: false, error: WEB_DENIED_MESSAGE },
    });
  });

  it('番号の無い拒否と、形の崩れたメッセージには応答しない', () => {
    expect(checkWebMessage({ type: 'reloadWindow' })).toEqual({ allowed: false, reply: undefined });
    expect(checkWebMessage(null)).toEqual({ allowed: false, reply: undefined });
    expect(checkWebMessage('ready')).toEqual({ allowed: false, reply: undefined });
  });
});
