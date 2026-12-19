import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { ClaudeLocalSessions } from '../../src/localInference/claudeSessions';
import type { LocalLaunch, LocalLaunchResult } from '../../src/localInference/launch';
import { LocalInferenceSessionStore } from '../../src/localInference/sessionStore';
import { TranscriptModelScanner } from '../../src/localInference/transcriptModel';

const ENDPOINT = { id: 'gpu', label: 'GPUサーバー', baseUrl: 'http://127.0.0.1:11434' };
const LAUNCH: LocalLaunch = {
  endpoint: ENDPOINT,
  modelId: 'gpt-oss:20b',
  modelDigest: 'sha256:aaa',
  contextTokens: 65_536,
};
const CLOUD_HISTORY = { hasCloud: true };

function setup(
  options: {
    result?: LocalLaunchResult;
    store?: LocalInferenceSessionStore;
    managed?: string;
  } = {},
) {
  const endpoints = [{ ...ENDPOINT }];
  const prepare = vi.fn(() =>
    Promise.resolve(options.result ?? ({ ok: true, launch: LAUNCH } as const)),
  );
  const sessions = new ClaudeLocalSessions({
    endpoints: () => endpoints,
    configDir: '/fake/claude-home',
    prepare,
    managedRefusal: () => Promise.resolve(options.managed),
  });
  const store = options.store ?? new LocalInferenceSessionStore();
  sessions.setStore(store);
  return { sessions, store, prepare, endpoints };
}

/** 記録はあるが読めない状態。どの会話がローカルだったか分からない。 */
function unreadableStore(): LocalInferenceSessionStore {
  const path = join(mkdtempSync(join(tmpdir(), 'local-sessions-')), 'sessions.json');
  writeFileSync(path, '{broken');
  return new LocalInferenceSessionStore(path);
}

describe('ClaudeLocalSessions', () => {
  it('記録の無い会話はクラウドで起動し、内容の持ち出しも妨げない', async () => {
    const { sessions, prepare } = setup();

    expect(await sessions.prepareExisting('s1', CLOUD_HISTORY)).toEqual({ ok: true });
    expect(sessions.resolve({ kind: 'resume', sessionId: 's1', sourceId: undefined })).toBe(
      'cloud',
    );
    expect(sessions.mustStayLocal('s1')).toBe(false);
    expect(prepare).not.toHaveBeenCalled();
  });

  it('記録のある会話は、照合するまで起動させない', () => {
    const { sessions, store } = setup();
    return store
      .set('claude', 's1', {
        endpointId: 'gpu',
        modelId: LAUNCH.modelId,
        modelDigest: LAUNCH.modelDigest,
      })
      .then(() => {
        expect(
          sessions.resolve({ kind: 'resume', sessionId: 's1', sourceId: undefined }),
        ).toHaveProperty('refusal');
        // 分岐元がローカルのときも、分岐先をクラウドで起動しない
        expect(sessions.resolve({ kind: 'fork', sessionId: 'new', sourceId: 's1' })).toHaveProperty(
          'refusal',
        );
      });
  });

  it('再開は、記録したモデルの中身と照合してから同じ推論先で起動する', async () => {
    const first = setup();
    await first.sessions.adopt('s1', LAUNCH);
    const { sessions, prepare } = setup({ store: first.store });

    expect(await sessions.prepareExisting('s1', CLOUD_HISTORY)).toEqual({
      ok: true,
      launch: LAUNCH,
    });
    expect(prepare).toHaveBeenCalledWith(
      expect.objectContaining({ endpointId: 'gpu', modelId: LAUNCH.modelId }),
      expect.objectContaining({ expectedDigest: 'sha256:aaa' }),
    );
    expect(sessions.resolve({ kind: 'resume', sessionId: 's1', sourceId: undefined })).toEqual(
      LAUNCH,
    );
  });

  it('照合に失敗した会話は断り、クラウドへ切り替えない', async () => {
    const { sessions, store } = setup({ result: { ok: false, message: '届きません' } });
    await store.set('claude', 's1', { endpointId: 'gpu', modelId: 'm', modelDigest: 'd' });

    expect(await sessions.prepareExisting('s1', CLOUD_HISTORY)).toEqual({
      ok: false,
      message: '届きません',
      suspected: false,
    });
    // 利用者が外部を許した扱いにしても、記録がある限り起動しない
    sessions.allowCloud('s1');
    expect(
      sessions.resolve({ kind: 'resume', sessionId: 's1', sourceId: undefined }),
    ).toHaveProperty('refusal');
    expect(sessions.mustStayLocal('s1')).toBe(true);
  });

  it('管理設定が推論先を決めている環境では、問い合わせる前に断る', async () => {
    const { sessions, prepare } = setup({ managed: '管理設定があります' });

    expect(await sessions.prepare({ endpointId: 'gpu', modelId: 'm' })).toEqual({
      ok: false,
      message: '管理設定があります',
    });
    expect(prepare).not.toHaveBeenCalled();
  });

  it('記録が無くても、履歴にローカルのモデルがあれば利用者が決めるまで断る', async () => {
    const { sessions } = setup();
    const history = { local: 'gpt-oss:20b', hasCloud: true };

    expect(await sessions.prepareExisting('s1', history)).toMatchObject({
      ok: false,
      suspected: true,
    });
    expect(sessions.mustStayLocal('s1')).toBe(true);
    expect(
      sessions.resolve({ kind: 'resume', sessionId: 's1', sourceId: undefined }),
    ).toHaveProperty('refusal');

    sessions.allowCloud('s1');
    expect(await sessions.prepareExisting('s1', history)).toEqual({ ok: true });
    expect(sessions.resolve({ kind: 'resume', sessionId: 's1', sourceId: undefined })).toBe(
      'cloud',
    );
  });

  it('記録を読めない間は、履歴がクラウドと分かる会話だけを起動する', async () => {
    const { sessions } = setup({ store: unreadableStore() });

    expect(
      sessions.resolve({ kind: 'resume', sessionId: 's1', sourceId: undefined }),
    ).toHaveProperty('refusal');
    expect(await sessions.prepareExisting('s1', { hasCloud: false })).toMatchObject({ ok: false });
    expect(await sessions.prepareExisting('s2', CLOUD_HISTORY)).toEqual({ ok: true });
    expect(sessions.resolve({ kind: 'resume', sessionId: 's2', sourceId: undefined })).toBe(
      'cloud',
    );
    expect(sessions.resolve({ kind: 'new', sessionId: 's3', sourceId: undefined })).toBe('cloud');
  });

  it('記録を保存できなければ、ローカルの会話を始めない', async () => {
    const { sessions } = setup({ store: unreadableStore() });

    await expect(sessions.adopt('s1', LAUNCH)).rejects.toThrow();
    expect(sessions.resolve({ kind: 'new', sessionId: 's1', sourceId: undefined })).not.toEqual(
      LAUNCH,
    );
  });

  it('起動中に接続先の登録が変わったら、次の起動を断る', async () => {
    const { sessions, endpoints } = setup();
    await sessions.adopt('s1', LAUNCH);
    const launch = { kind: 'resume', sessionId: 's1', sourceId: undefined } as const;
    expect(sessions.resolve(launch)).toEqual(LAUNCH);

    endpoints[0] = { ...ENDPOINT, baseUrl: 'http://192.0.2.1:11434' };
    expect(sessions.resolve(launch)).toHaveProperty('refusal');
    endpoints.length = 0;
    expect(sessions.resolve(launch)).toHaveProperty('refusal');
  });

  it('分岐先へ推論先を引き継ぎ、記録にも残す', async () => {
    const { sessions, store } = setup();
    await sessions.adopt('s1', LAUNCH);

    expect(await sessions.prepareFork('s1', 'f1', { hasCloud: false })).toEqual({
      ok: true,
      launch: LAUNCH,
    });
    expect(store.get('claude', 'f1')).toEqual(store.get('claude', 's1'));
    expect(sessions.resolve({ kind: 'fork', sessionId: 'f1', sourceId: 's1' })).toEqual(LAUNCH);
  });

  it('分岐先を記録できなければ、例外にせず断る', async () => {
    const { sessions, store } = setup();
    await sessions.adopt('s1', LAUNCH);
    store.set = () => Promise.reject(new Error('書けません'));
    expect(await sessions.prepareFork('s1', 'f1', CLOUD_HISTORY)).toMatchObject({
      ok: false,
      message: expect.stringContaining('書けません') as string,
    });
  });

  it('途中で記録が消えても、照合済みの会話をローカルとして扱い続ける', async () => {
    const { sessions, store } = setup();
    await sessions.adopt('s1', LAUNCH);
    await store.delete('claude', 's1');
    expect(sessions.selectionOf('s1')).toEqual({
      endpointId: 'gpu',
      modelId: LAUNCH.modelId,
      modelDigest: LAUNCH.modelDigest,
    });
    expect(sessions.mustStayLocal('s1')).toBe(true);
  });

  it('記録を読めず、履歴でも分からない会話は、読めるようになるまで疑いを残す', async () => {
    const { sessions } = setup({ store: unreadableStore() });
    expect(await sessions.prepareExisting('s1', { hasCloud: false })).toMatchObject({ ok: false });
    expect(sessions.isSuspected('s1')).toBe(true);
    sessions.setStore(new LocalInferenceSessionStore());
    expect(await sessions.prepareExisting('s1', { hasCloud: false })).toEqual({ ok: true });
    expect(sessions.isSuspected('s1')).toBe(false);
  });

  it('照合の途中の例外と取り消しは、起動しない結果として返す', async () => {
    const { sessions, prepare } = setup();
    const choice = { endpointId: 'gpu', modelId: 'm' };
    prepare.mockRejectedValueOnce(new Error('切断'));
    expect(await sessions.prepare(choice)).toMatchObject({
      ok: false,
      message: expect.stringContaining('切断') as string,
    });
    expect(await sessions.prepare(choice, undefined, AbortSignal.abort())).toMatchObject({
      ok: false,
      message: expect.stringContaining('取り消し') as string,
    });
  });

  it('分岐元を照合できなければ、分岐先を記録しない', async () => {
    const { sessions, store } = setup({ result: { ok: false, message: '届きません' } });
    await store.set('claude', 's1', { endpointId: 'gpu', modelId: 'm', modelDigest: 'd' });

    expect(await sessions.prepareFork('s1', 'f1', CLOUD_HISTORY)).toMatchObject({ ok: false });
    expect(store.get('claude', 'f1')).toBeUndefined();
  });
});

describe('TranscriptModelScanner', () => {
  const scan = (...lines: unknown[]) => {
    const scanner = new TranscriptModelScanner();
    for (const line of lines) {
      scanner.push(typeof line === 'string' ? line : JSON.stringify(line));
    }
    return scanner.result();
  };
  const assistant = (model: string) => ({ type: 'assistant', message: { model, content: [] } });

  it('応答のモデルをローカルとクラウドに分ける', () => {
    expect(scan(assistant('claude-sonnet-5-5'))).toEqual({ hasCloud: true });
    expect(scan(assistant('gpt-oss:20b'))).toMatchObject({ local: 'gpt-oss:20b', hasCloud: false });
    expect(scan(assistant('claude-sonnet-5-5'), assistant('gpt-oss:20b'))).toMatchObject({
      local: 'gpt-oss:20b',
      hasCloud: true,
    });
  });

  it('発言の本文にあるモデル名や、壊れた行は数えない', () => {
    expect(
      scan(
        { type: 'user', message: { role: 'user', content: '"model":"gpt-oss:20b"' } },
        '{"type":"assistant","message":{"model":"gpt-oss',
        assistant('<synthetic>'),
      ),
    ).toEqual({ hasCloud: false });
  });
});
