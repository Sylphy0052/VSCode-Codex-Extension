import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import { Acp } from '../../src/antigravity/acp';
import { ConversationContent, permission } from '../../src/antigravity/content';
import { MAX_IMAGE_BYTES } from '../../src/provider/imageRefs';

const mocks = vi.hoisted(() => ({
  spawn: vi.fn(),
  warning: vi.fn(),
  open: vi.fn(),
  read: vi.fn(),
  save: vi.fn(),
  writeFile: vi.fn(),
}));
vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof import('node:child_process')>()),
  spawn: mocks.spawn,
}));
vi.mock('vscode', () => ({
  window: {
    showOpenDialog: mocks.open,
    showWarningMessage: mocks.warning,
    showSaveDialog: mocks.save,
  },
}));
vi.mock('../../src/session/nodeFileSystem', () => ({
  nodeFileSystem: { readBase64File: mocks.read },
}));
vi.mock('node:fs/promises', async (original) => ({
  ...(await original<typeof import('node:fs/promises')>()),
  writeFile: mocks.writeFile,
}));

afterEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
});

function connection() {
  const proc = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
  });
  mocks.spawn.mockReturnValueOnce(proc);
  const closed = vi.fn();
  const acp = new Acp('agy', 'workspace', { update: vi.fn(), permission, closed });
  const messages: unknown[] = [];
  proc.stdin.on('data', (data: Buffer) => messages.push(JSON.parse(data.toString())));
  const reply = (fields: object) =>
    proc.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...fields }) + '\n');
  return { acp, closed, messages, reply };
}

it('ACPに接続し、停止に応答があれば接続を維持する', async () => {
  vi.useFakeTimers();
  const { acp, closed, messages, reply } = connection();
  const init = acp.initialize();
  expect(messages[0]).toMatchObject({ method: 'initialize', id: 1 });
  reply({ id: 1, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  expect(await init).toEqual({ loadSession: true });
  const turn = acp.request('session/prompt', { sessionId: 'a' });
  acp.cancel('a');
  expect(messages[2]).toMatchObject({ method: 'session/cancel', params: { sessionId: 'a' } });
  reply({ id: 2, result: { stopReason: 'cancelled' } });
  expect(await turn).toEqual({ stopReason: 'cancelled' });
  vi.advanceTimersByTime(11000);
  expect(closed).not.toHaveBeenCalled();
  acp.dispose();
});

it('停止に応答がなければ保留中の送信を終了する', async () => {
  vi.useFakeTimers();
  const { acp, closed } = connection();
  const turn = acp.request('session/prompt', { sessionId: 'a' });
  acp.cancel('a');
  vi.advanceTimersByTime(10000);
  await expect(turn).rejects.toThrow('停止の応答');
  expect(closed).toHaveBeenCalledOnce();
});

it.each([undefined, '拒否'])('確認画面の操作が%sなら拒否する', async (answer) => {
  mocks.warning.mockResolvedValueOnce(answer);
  const { acp, messages, reply } = connection();
  reply({
    id: 'p',
    method: 'session/request_permission',
    params: {
      toolCall: { title: 'edit' },
      options: [
        { kind: 'allow_once', optionId: 'yes' },
        { kind: 'reject_once', optionId: 'no' },
      ],
    },
  });
  await vi.waitFor(() =>
    expect(messages[0]).toMatchObject({
      id: 'p',
      result: { outcome: { outcome: 'selected', optionId: 'no' } },
    }),
  );
  acp.dispose();
});

function image(bytes: number) {
  return { type: 'image', data: Buffer.alloc(bytes).toString('base64'), mimeType: 'image/png' };
}

it('画像は1枚10MiB、会話合計50MiBまで受け取る', () => {
  let errors = 0;
  const content = new ConversationContent((event) => {
    if (event.type === 'error') errors++;
  });
  content.update({ sessionUpdate: 'agent_message_chunk', content: image(MAX_IMAGE_BYTES + 1) });
  expect(content.imageCount).toBe(0);
  const block = image(MAX_IMAGE_BYTES);
  content.update({
    sessionUpdate: 'tool_call_update',
    content: Array.from({ length: 5 }, () => ({ type: 'content', content: block })),
  });
  content.update({ sessionUpdate: 'agent_message_chunk', content: image(1) });
  expect(content.imageCount).toBe(5);
  expect(errors).toBe(2);
});

it('保存先が競合したら上書きせず、成功を通知しない', async () => {
  const post = vi.fn();
  const content = new ConversationContent(post);
  content.update({ sessionUpdate: 'agent_message_chunk', content: image(4) });
  mocks.save.mockResolvedValue({ scheme: 'file', fsPath: 'new.png' });
  mocks.writeFile.mockRejectedValueOnce(new Error('EEXIST'));
  await expect(content.save(0)).rejects.toThrow('EEXIST');
  expect(mocks.writeFile).toHaveBeenCalledWith('new.png', Buffer.alloc(4), { flag: 'wx' });
  expect(post).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'status' }));
  await content.save(0);
  expect(post).toHaveBeenLastCalledWith({ type: 'status', text: '「new.png」に保存しました。' });
});

it('パスの通知や選択の取消では読まず、選択したローカル画像だけを表示する', async () => {
  const post = vi.fn();
  const content = new ConversationContent(post);
  content.update({
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: '![image](file:///other.png)' },
  });
  mocks.open.mockResolvedValueOnce(undefined);
  await content.preview('s');
  mocks.open.mockResolvedValueOnce([{ scheme: 'https', fsPath: '/other.png' }]);
  await expect(content.preview('s')).rejects.toThrow('ローカル');
  expect(mocks.read).not.toHaveBeenCalled();
  mocks.open.mockResolvedValueOnce([{ scheme: 'file', fsPath: '/selected.jpg' }]);
  mocks.read.mockResolvedValueOnce('AQID');
  await content.preview('s');
  expect(mocks.read).toHaveBeenCalledWith('/selected.jpg', MAX_IMAGE_BYTES);
  expect(post).toHaveBeenLastCalledWith({
    type: 'image',
    index: 0,
    url: 'data:image/jpeg;base64,AQID',
  });
});

it('再開時は過去の失敗をログに残し、進行中の失敗だけを通知する', () => {
  const post = vi.fn();
  const content = new ConversationContent(post);
  const failure = { sessionUpdate: 'tool_call_update', title: 'edit', status: 'failed' };
  content.update(failure, true);
  // 見出しは引用の発生場所に使う（Issue #2401）
  expect(post).toHaveBeenCalledWith({
    type: 'chunk',
    role: 'tool',
    text: 'edit\nfailed',
    title: 'edit',
  });
  expect(post).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
  content.update(failure);
  expect(post).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
});

it('子の操作は親の発言を区切らず、失敗も親のエラーにしない。別の発言は区切る', () => {
  const post = vi.fn();
  const content = new ConversationContent(post);
  const say = (text: string, messageId: string) =>
    content.update({
      sessionUpdate: 'agent_message_chunk',
      messageId,
      content: { type: 'text', text },
    });
  const child = {
    sessionUpdate: 'tool_call_update',
    toolCallId: '0a1b2c3d-1111-4222-8333-444455556666:call_1',
    title: 'run',
    status: 'failed',
  };
  say('前半', 'm1');
  content.update(child);
  say('後半', 'm1');
  content.update(child);
  say('次', 'm2');
  const childChunk = {
    type: 'chunk',
    role: 'tool',
    text: 'run\nfailed',
    title: 'run',
    isChild: true,
  };
  expect(post.mock.calls.map(([event]) => event)).toEqual([
    { type: 'chunk', role: 'agent', text: '前半' },
    childChunk,
    { type: 'chunk', role: 'agent', text: '後半' },
    childChunk,
    { type: 'end' },
    { type: 'chunk', role: 'agent', text: '次' },
  ]);
});

it('画像には、子の操作が返したものだけ子の印を付ける', () => {
  const post = vi.fn();
  const content = new ConversationContent(post);
  const update = (toolCallId: string) =>
    content.update({
      sessionUpdate: 'tool_call_update',
      toolCallId,
      content: [{ type: 'content', content: image(4) }],
    });
  update('0a1b2c3d-1111-4222-8333-444455556666:call_1');
  update('call_2');
  const images = post.mock.calls.map(([event]) => event).filter(({ type }) => type === 'image');
  expect(images.map(({ isChild }) => isChild)).toEqual([true, undefined]);
});

it('選択した画像を読み込めない場合は理由を示し、画像を追加しない', async () => {
  const post = vi.fn();
  const content = new ConversationContent(post);
  mocks.open.mockResolvedValueOnce([{ scheme: 'file', fsPath: '/missing.png' }]);
  mocks.read.mockResolvedValueOnce(undefined);
  await expect(content.preview('s')).rejects.toThrow('画像を読み込めません');
  expect(content.imageCount).toBe(0);
  expect(post).not.toHaveBeenCalled();
});
