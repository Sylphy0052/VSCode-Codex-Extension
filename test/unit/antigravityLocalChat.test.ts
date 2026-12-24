import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  AntigravityLocalSessions,
  describeAntigravityLocal,
} from '../../src/antigravity/localChat';
import type { LocalLaunch, LocalLaunchResult } from '../../src/localInference/launch';
import { LocalInferenceSessionStore } from '../../src/localInference/sessionStore';

const ENDPOINT = { id: 'ollama', label: '手元のOllama', baseUrl: 'http://127.0.0.1:11434' };
const LAUNCH: LocalLaunch = {
  endpoint: ENDPOINT,
  modelId: 'qwen3:1.7b',
  modelDigest: 'd1',
  contextTokens: 16_384,
  serverVersion: '0.13.0',
};

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'agy-local-chat-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function setup(store = new LocalInferenceSessionStore()) {
  const digests: (string | undefined)[] = [];
  const state: { prepared: LocalLaunchResult } = { prepared: { ok: true, launch: LAUNCH } };
  const sessions = new AntigravityLocalSessions({
    endpoints: () => [ENDPOINT],
    storageDir: dir,
    prepare: (_choice, deps) => {
      digests.push(deps.expectedDigest);
      return Promise.resolve(state.prepared);
    },
  });
  sessions.setStore(store);
  return { sessions, store, digests, state };
}

/** 記録済みのローカルの会話を1つ作る。 */
async function recorded(sessions: AntigravityLocalSessions, id: string, history = 'hist') {
  const home = join(sessions.paths.homesDir, 'h-abc123');
  await mkdir(home, { recursive: true });
  await writeFile(join(home, 'history.txt'), history);
  await sessions.record(id, { launch: LAUNCH }, home);
  return home;
}

describe('Antigravityのローカルの会話の推論先（Issue #2671）', () => {
  it('新しい会話は照合した推論先を返し、HOMEは起動時に作る', async () => {
    const { sessions, digests } = setup();
    await expect(
      sessions.prepareNew({ endpointId: 'ollama', modelId: 'qwen3:1.7b' }),
    ).resolves.toEqual({ ok: true, local: { launch: LAUNCH } });
    expect(digests).toEqual([undefined]);
  });

  it('照合できなければ、理由を返して始めない', async () => {
    const { sessions, state } = setup();
    state.prepared = { ok: false, message: 'モデルが見つかりません' };
    await expect(
      sessions.prepareNew({ endpointId: 'ollama', modelId: 'qwen3:1.7b' }),
    ).resolves.toEqual({ ok: false, message: 'モデルが見つかりません' });
  });

  it('記録の無い会話は、クラウドの会話として開いてよい', async () => {
    const { sessions } = setup();
    await expect(sessions.prepareExisting('cloud-1', 'load')).resolves.toEqual({ ok: true });
  });

  it('記録を読めない間は、ローカルだったか分からないので開かない', async () => {
    const file = join(dir, 'sessions.json');
    await writeFile(file, '{壊れている');
    const { sessions } = setup(new LocalInferenceSessionStore(file));
    const result = await sessions.prepareExisting('s1', 'load');
    expect(result.ok).toBe(false);
  });

  it('記録の後は、記録ファイルの中身から消えてもクラウドとして開かない', async () => {
    const { sessions, store } = setup();
    await recorded(sessions, 's1');
    await store.delete('antigravity', 's1');
    const result = await sessions.prepareExisting('s1', 'load');
    expect(result.ok).toBe(false);
  });

  it('再開では、記録した中身で照合し、同じ隔離HOMEを返す', async () => {
    const { sessions, digests } = setup();
    const home = await recorded(sessions, 's1');
    await expect(sessions.prepareExisting('s1', 'load')).resolves.toEqual({
      ok: true,
      local: { launch: LAUNCH, homeDir: home },
    });
    expect(digests).toEqual(['d1']);
  });

  it('文脈の上限が16,384トークンに満たない推論先では、新しい会話も再開も始めない', async () => {
    const { sessions, state } = setup();
    await recorded(sessions, 's1');
    state.prepared = { ok: true, launch: { ...LAUNCH, contextTokens: 16_383 } };
    const fresh = await sessions.prepareNew({ endpointId: 'ollama', modelId: 'qwen3:1.7b' });
    const resumed = await sessions.prepareExisting('s1', 'load');
    for (const result of [fresh, resumed]) {
      expect(result.ok).toBe(false);
      expect(result.ok ? '' : result.message).toContain('16,384トークン以上');
      expect(result.ok ? '' : result.message).toContain('agent.localInference.contextLength');
    }
    expect(sessions.mustStayLocal('s1')).toBe(true);
  });

  it.each<[string, boolean]>([
    ['0.12.5', false],
    ['0.11.10', false],
    ['0.12.6', true],
    ['0.13.0', true],
    ['1.0.0', true],
    ['0.34.4', true],
    ['v0.12.6', true],
    ['0.12.6-rc1', true],
  ])('Ollamaの版%sで会話を始めてよいか: %s', async (version, isAllowed) => {
    const { sessions, state } = setup();
    await recorded(sessions, 's1');
    state.prepared = { ok: true, launch: { ...LAUNCH, serverVersion: version } };
    const fresh = await sessions.prepareNew({ endpointId: 'ollama', modelId: 'qwen3:1.7b' });
    const resumed = await sessions.prepareExisting('s1', 'load');
    for (const result of [fresh, resumed]) {
      expect(result.ok).toBe(isAllowed);
      if (!isAllowed) expect(result.ok ? '' : result.message).toContain('0.12.6以上');
    }
  });

  it.each(['dev', '', '0.12', undefined])(
    'Ollamaの版を読めない（%s）ときは、古いかもしれないので始めない',
    async (version) => {
      const { sessions, state } = setup();
      const launch: LocalLaunch = { ...LAUNCH };
      if (version === undefined) delete launch.serverVersion;
      else launch.serverVersion = version;
      state.prepared = { ok: true, launch };
      const result = await sessions.prepareNew({ endpointId: 'ollama', modelId: 'qwen3:1.7b' });
      expect(result.ok).toBe(false);
      expect(result.ok ? '' : result.message).toContain('版を確かめられない');
    },
  );

  it('再開の照合に失敗したら、開かない', async () => {
    const { sessions, state } = setup();
    await recorded(sessions, 's1');
    state.prepared = { ok: false, message: 'モデルの中身が変わっています' };
    await expect(sessions.prepareExisting('s1', 'load')).resolves.toEqual({
      ok: false,
      message: 'モデルの中身が変わっています',
    });
  });

  it('分岐では、元の履歴を写した別の隔離HOMEを返し、元のHOMEは変えない', async () => {
    const { sessions } = setup();
    const home = await recorded(sessions, 's1', '元の履歴');
    const result = await sessions.prepareExisting('s1', 'fork');
    if (!result.ok || result.local?.homeDir === undefined) throw new Error('分岐できない');
    const copied = result.local.homeDir;
    expect(copied).not.toBe(home);
    await expect(readFile(join(copied, 'history.txt'), 'utf8')).resolves.toBe('元の履歴');
    await writeFile(join(copied, 'history.txt'), '分岐後');
    await expect(readFile(join(home, 'history.txt'), 'utf8')).resolves.toBe('元の履歴');
  });

  it('隔離HOMEの記録が無い・消えたローカルの会話は、開かない', async () => {
    const { sessions, store } = setup();
    await store.set('antigravity', 'no-home', {
      endpointId: 'ollama',
      modelId: 'qwen3:1.7b',
      modelDigest: 'd1',
    });
    expect((await sessions.prepareExisting('no-home', 'load')).ok).toBe(false);
    await store.set('antigravity', 'gone', {
      endpointId: 'ollama',
      modelId: 'qwen3:1.7b',
      modelDigest: 'd1',
      home: 'h-gone00',
    });
    expect((await sessions.prepareExisting('gone', 'load')).ok).toBe(false);
  });

  it('記録は、保存領域の中の隔離HOMEだけを受け付ける', async () => {
    const { sessions, store } = setup();
    await expect(sessions.record('s1', { launch: LAUNCH }, join(dir, 'h-outside'))).rejects.toThrow(
      '保存領域の外',
    );
    await expect(
      sessions.record('s1', { launch: LAUNCH }, join(sessions.paths.homesDir, 'x', 'h-abc')),
    ).rejects.toThrow('保存領域の外');
    expect(store.get('antigravity', 's1')).toBeUndefined();
    expect(sessions.mustStayLocal('s1')).toBe(false);
  });

  it('記録した会話は、外部へ渡してはならない会話になる', async () => {
    const { sessions, store } = setup();
    await recorded(sessions, 's1');
    expect(store.get('antigravity', 's1')).toEqual({
      endpointId: 'ollama',
      modelId: 'qwen3:1.7b',
      modelDigest: 'd1',
      home: 'h-abc123',
    });
    expect(sessions.mustStayLocal('s1')).toBe(true);
    // CodexやClaudeの同じIDの会話とは混ざらない
    expect(store.get('codex', 's1')).toBeUndefined();
  });

  it('始められなかった会話の隔離HOMEを片付ける。保存領域の外は消さない', async () => {
    const { sessions } = setup();
    const home = await recorded(sessions, 's1');
    const outside = join(dir, 'keep');
    await mkdir(outside);
    await sessions.discardHome(outside);
    await sessions.discardHome(home);
    expect(await readdir(dir)).toContain('keep');
    expect(await readdir(sessions.paths.homesDir)).toEqual([]);
  });
});

describe('ローカルの会話の記録のHOME（Issue #2671）', () => {
  it.each(['../x', 'h-a/b', '/abs', 'h-', 'x-abc', 7])(
    '形の合わないHOMEは読まず、推論先の記録は残す: %j',
    async (home) => {
      const file = join(dir, 'sessions.json');
      const selection = { endpointId: 'e', modelId: 'm', modelDigest: 'd', home: 'h-ok' };
      await new LocalInferenceSessionStore(file).set('antigravity', 's1', selection);
      // 保存の形式はそのままに、HOMEだけを書き換えた記録を読ませる
      const saved = JSON.parse(await readFile(file, 'utf8')) as {
        entries: Record<string, { v: Record<string, unknown> }>;
      };
      const entry = saved.entries['antigravity.s1'];
      if (entry === undefined) throw new Error('記録が無い');
      entry.v.home = home;
      await writeFile(file, JSON.stringify(saved));
      const store = new LocalInferenceSessionStore(file);
      expect(store.get('antigravity', 's1')).toEqual({
        endpointId: 'e',
        modelId: 'm',
        modelDigest: 'd',
      });
    },
  );
});

describe('会話の履歴の置き場所（Issue #2721）', () => {
  it('ローカルの会話は記録した隔離HOME、記録の無い会話はクラウドとする', async () => {
    const { sessions } = setup();
    const home = await recorded(sessions, 's1');
    expect(sessions.conversationsDirOf('s1')).toBe(
      join(home, '.gemini', 'antigravity-cli', 'conversations'),
    );
    expect(sessions.conversationsDirOf('s2')).toBe(
      join(homedir(), '.gemini', 'antigravity-cli', 'conversations'),
    );
  });

  it('HOMEの欠けた記録と、読めない記録ファイルでは、クラウドとせず分からないとする', async () => {
    const store = new LocalInferenceSessionStore();
    await store.set('antigravity', 's1', { endpointId: 'e', modelId: 'm', modelDigest: 'd' });
    expect(setup(store).sessions.conversationsDirOf('s1')).toBeUndefined();
    const file = join(dir, 'broken.json');
    await writeFile(file, '{');
    expect(setup(new LocalInferenceSessionStore(file)).sessions.conversationsDirOf('s1')).toBe(
      undefined,
    );
  });
});

describe('ローカルの会話の説明（Issue #2671）', () => {
  it('届く先と文脈の上限を示し、作業フォルダーの設定は有るものだけ告げる', async () => {
    expect(describeAntigravityLocal(LAUNCH, dir)).not.toContain('作業フォルダーの設定');
    await mkdir(join(dir, '.gemini'));
    await writeFile(join(dir, '.mcp.json'), '{}');
    const text = describeAntigravityLocal(LAUNCH, dir);
    expect(text).toContain('手元のOllama');
    expect(text).toContain('qwen3:1.7b');
    expect(text).toContain('16,384トークン');
    expect(text).toContain('作業フォルダーの設定（.gemini、.mcp.json）');
  });
});
