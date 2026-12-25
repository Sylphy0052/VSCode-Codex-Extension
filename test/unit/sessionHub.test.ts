import { randomUUID } from 'node:crypto';
import type { FSWatcher } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatItem } from '../../src/appserver/chatState';
import { buildMcChatUsage, WindowChatUsage } from '../../src/view/missionControlChatUsage';
import type { Logger } from '../../src/log';
import { readTurnPage } from '../../src/view/chatManagerBase';
import { parseAction } from '../../src/view/sessionControlMessage';
import {
  collectSkillUses,
  generateWindowId,
  MAX_SHARED_SKILLS,
  isSharedApprovalDecision,
  isSharedHandoffDecision,
  MAX_SHARED_PURPOSE_CHARS,
  MAX_SHARED_LOCAL_SESSIONS,
  parseSharedLocalSessions,
  parseSharedSkills,
  SessionHubReader,
  SessionHubRequestPort,
  SessionHubRequestWatcher,
  SessionHubWriter,
  sessionHubRoot,
  type SessionHubReply,
  type SessionHubRequest,
  type SessionHubRequestOutcome,
  type SharedSession,
} from '../../src/view/sessionHub';

/**
 * セッション統括の共有ファイル層（Issue #1244 / #1258 / #1461 / #1809）。
 *
 * 実ファイルシステム（一時ディレクトリ）の上で、書き手・読み手・要求の送受信を通す。
 * `fs`をモックすると「renameで置き換える」「消せた側だけが処理する」といった肝の
 * 挙動が検証できないため。
 */

// fake timersで`setTimeout`を差し替えても、実I/Oの完了待ちは本物の時計で行う
const realSetTimeout = globalThis.setTimeout;

function realSleep(ms: number): Promise<void> {
  return new Promise((resolve) => realSetTimeout(resolve, ms));
}

/** 条件が満たされるまで、本物の時計で待つ（fake timers下でも進める）。 */
async function until(cond: () => boolean | Promise<boolean>, timeoutMs = 4000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!(await cond())) {
    if (performance.now() > deadline) {
      throw new Error('条件が満たされないまま時間切れになった');
    }
    await realSleep(10);
  }
}

async function exists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

interface FakeLog extends Logger {
  info: ReturnType<typeof vi.fn<(message: string) => void>>;
  warn: ReturnType<typeof vi.fn<(message: string) => void>>;
}

function makeLog(): FakeLog {
  return {
    info: vi.fn<(message: string) => void>(),
    warn: vi.fn<(message: string) => void>(),
    error: vi.fn<(message: string) => void>(),
    show: vi.fn<() => void>(),
  };
}

function session(threadId: string, overrides: Partial<SharedSession> = {}): SharedSession {
  return {
    threadId,
    title: `title-${threadId}`,
    cwd: '/work',
    provider: 'codex',
    activity: 'idle',
    ...overrides,
  };
}

let root: string;
const disposables: Array<{ dispose(): unknown }> = [];

function track<T extends { dispose(): unknown }>(d: T): T {
  disposables.push(d);
  return d;
}

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'session-hub-test-'));
});

afterEach(async () => {
  vi.useRealTimers();
  for (const d of disposables.splice(0)) {
    await d.dispose();
  }
  await rm(root, { recursive: true, force: true });
});

function sessionsPath(windowId: string): string {
  return path.join(root, 'sessions', `${windowId}.json`);
}

async function putSessionFile(
  windowId: string,
  body: unknown,
  opts: { ageMs?: number } = {},
): Promise<string> {
  await mkdir(path.join(root, 'sessions'), { recursive: true });
  const file = sessionsPath(windowId);
  await writeFile(file, typeof body === 'string' ? body : JSON.stringify(body), 'utf8');
  if (opts.ageMs !== undefined) {
    const t = new Date(Date.now() - opts.ageMs);
    await utimes(file, t, t);
  }
  return file;
}

/** 書き込み途中を拾わせないよう、tmp→renameで置き換える（実際の書き手と同じ）。 */
async function replaceSessionFile(windowId: string, body: unknown): Promise<void> {
  const file = sessionsPath(windowId);
  const tmp = `${file}.tmp-test`;
  await writeFile(tmp, JSON.stringify(body), 'utf8');
  await rename(tmp, file);
}

describe('補助関数', () => {
  it('generateWindowIdはUUID形式で毎回異なる', () => {
    const a = generateWindowId();
    const b = generateWindowId();
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(a).not.toBe(b);
  });

  it('sessionHubRootはglobalStorage配下のsession-hubを指す', () => {
    expect(sessionHubRoot('/g/storage')).toBe(path.join('/g/storage', 'session-hub'));
  });

  it('isSharedApprovalDecisionはacceptとdeclineだけを通す', () => {
    expect(isSharedApprovalDecision('accept')).toBe(true);
    expect(isSharedApprovalDecision('decline')).toBe(true);
    expect(isSharedApprovalDecision('acceptForSession')).toBe(false);
    expect(isSharedApprovalDecision('cancel')).toBe(false);
    expect(isSharedApprovalDecision(undefined)).toBe(false);
  });

  it('isSharedHandoffDecisionは4値だけを通す', () => {
    for (const ok of ['proceed', 'repick', 'reclassify', 'cancel']) {
      expect(isSharedHandoffDecision(ok)).toBe(true);
    }
    expect(isSharedHandoffDecision('abort')).toBe(false);
    expect(isSharedHandoffDecision(1)).toBe(false);
  });

  it('collectSkillUsesは起動時刻を持つskillContextだけを古い順に集める（Issue #2173）', () => {
    const items = [
      { kind: 'skillContext', detail: 'first', skillLaunchedAt: 1 },
      { kind: 'skillContext', detail: 'reinjected' },
      { kind: 'userMessage', detail: '', skillLaunchedAt: 2 },
      { kind: 'skillContext', detail: '', skillLaunchedAt: 3 },
      { kind: 'skillContext', detail: 'second', skillLaunchedAt: 4 },
    ];
    expect(collectSkillUses(items)).toEqual([
      { name: 'first', at: 1 },
      { name: 'second', at: 4 },
    ]);
    expect(collectSkillUses([])).toBeUndefined();
  });

  it('collectSkillUsesは新しい方からMAX_SHARED_SKILLS件に絞る（Issue #2173）', () => {
    const items = Array.from({ length: MAX_SHARED_SKILLS + 5 }, (_, i) => ({
      kind: 'skillContext',
      detail: `s${String(i)}`,
      skillLaunchedAt: i,
    }));
    const uses = collectSkillUses(items) ?? [];
    expect(uses).toHaveLength(MAX_SHARED_SKILLS);
    expect(uses[0]?.name).toBe('s5');
    expect(uses.at(-1)?.name).toBe(`s${String(MAX_SHARED_SKILLS + 4)}`);
  });

  it('parseSharedSkillsは時刻が0以下や未来のものを落とす（Issue #2173）', () => {
    const now = Date.parse('2026-11-26T12:00:00.000Z');
    expect(
      parseSharedSkills(
        [
          { name: 'zero', at: 0 },
          { name: 'past', at: now - 1_000 },
          { name: 'soon', at: now + 30_000 },
          { name: 'future', at: now + 3_600_000 },
        ],
        now,
      ),
    ).toEqual([
      { name: 'past', at: now - 1_000 },
      { name: 'soon', at: now + 30_000 },
    ]);
  });

  it('parseSharedSkillsは新しい方から有効な要素をMAX_SHARED_SKILLS件集めて止める（Issue #2173）', () => {
    const valid = Array.from({ length: MAX_SHARED_SKILLS + 10 }, (_, i) => ({
      name: `s${String(i)}`,
      at: i + 1,
    }));
    // 末尾の壊れた要素は数えず、その手前から上限まで集める
    const skills = parseSharedSkills([...valid, 'junk', { name: 1, at: 2 }], 1_000) ?? [];
    expect(skills).toHaveLength(MAX_SHARED_SKILLS);
    expect(skills[0]?.name).toBe('s10');
    expect(skills.at(-1)?.name).toBe(`s${String(MAX_SHARED_SKILLS + 9)}`);
  });
});

describe('SessionHubWriter', () => {
  it('write()は自ウィンドウのセッションを共有ファイルへ書く', async () => {
    const windowId = randomUUID();
    const writer = new SessionHubWriter(
      root,
      windowId,
      () => [session('t1', { activity: 'running', loop: { running: true, paused: false } })],
      makeLog(),
    );
    await writer.write();
    const written = JSON.parse(await readFile(sessionsPath(windowId), 'utf8')) as {
      windowId: string;
      updatedAt: number;
      sessions: SharedSession[];
    };
    expect(written.windowId).toBe(windowId);
    expect(typeof written.updatedAt).toBe('number');
    expect(written.sessions).toEqual([
      session('t1', { activity: 'running', loop: { running: true, paused: false } }),
    ]);
    // 一時ファイルは残さない
    expect(await readdir(path.join(root, 'sessions'))).toEqual([`${windowId}.json`]);
  });

  it('ローカルのモデルで動く会話の一覧を書く。渡さなければ書かない（Issue #2434）', async () => {
    const windowId = randomUUID();
    const local = {
      provider: 'antigravity' as const,
      threadId: 'a1',
      title: 'agy',
      activity: 'idle' as const,
      localBaseUrl: 'http://127.0.0.1:9',
      modelId: 'm1',
    };
    await new SessionHubWriter(
      root,
      windowId,
      () => [],
      makeLog(),
      () => [],
      undefined,
      () => [local],
    ).write();
    const written = JSON.parse(await readFile(sessionsPath(windowId), 'utf8')) as {
      localSessions?: unknown;
    };
    expect(written.localSessions).toEqual([local]);
    const plain = randomUUID();
    await new SessionHubWriter(root, plain, () => [], makeLog()).write();
    expect(JSON.parse(await readFile(sessionsPath(plain), 'utf8'))).not.toHaveProperty(
      'localSessions',
    );
  });

  it('書き込みに失敗してもwarnを残して例外にしない', async () => {
    // rootが通常ファイルなので、sessionsのmkdirがENOTDIRになる
    const blocker = path.join(root, 'blocker');
    await writeFile(blocker, 'x');
    const log = makeLog();
    const writer = new SessionHubWriter(blocker, randomUUID(), () => [], log);
    await expect(writer.write()).resolves.toBeUndefined();
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn.mock.calls[0]?.[0]).toContain('共有ファイルの書き込みに失敗');
  });

  it('会話の一覧を集める処理が投げてもwarnを残して例外にしない', async () => {
    const log = makeLog();
    const writer = new SessionHubWriter(
      root,
      randomUUID(),
      () => [],
      log,
      () => [],
      undefined,
      () => {
        throw new Error('boom');
      },
    );
    await expect(writer.write()).resolves.toBeUndefined();
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn.mock.calls[0]?.[0]).toContain('boom');
  });

  it('実行中のwrite()は印だけ付けて戻り、終わった直後に最新の状態でもう1回書く', async () => {
    const windowId = randomUUID();
    let n = 0;
    const getSessions = vi.fn(() => {
      n += 1;
      return [session(`gen-${n}`)];
    });
    const writer = new SessionHubWriter(root, windowId, getSessions, makeLog());
    const first = writer.write();
    const second = writer.write(); // 実行中なので待たずに戻る
    await second;
    expect(getSessions).toHaveBeenCalledTimes(1);
    await first;
    expect(getSessions).toHaveBeenCalledTimes(2);
    const written = JSON.parse(await readFile(sessionsPath(windowId), 'utf8')) as {
      sessions: SharedSession[];
    };
    expect(written.sessions.map((s) => s.threadId)).toEqual(['gen-2']);
  });

  it('dispose()は実行中の書き込みを待ってからファイルを消し、以後は書かない', async () => {
    const windowId = randomUUID();
    const getSessions = vi.fn(() => [session('t1')]);
    const writer = new SessionHubWriter(root, windowId, getSessions, makeLog());
    const inflight = writer.write();
    await writer.dispose();
    await inflight;
    expect(await exists(sessionsPath(windowId))).toBe(false);
    getSessions.mockClear();
    await writer.write();
    expect(getSessions).not.toHaveBeenCalled();
    expect(await exists(sessionsPath(windowId))).toBe(false);
  });

  it('dispose()は消すファイルが無くても失敗しない', async () => {
    const writer = new SessionHubWriter(root, randomUUID(), () => [], makeLog());
    await expect(writer.dispose()).resolves.toBeUndefined();
  });

  it('requestWrite()は最初の1件をすぐ書き、以降は間隔ごとにまとめる', async () => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
    });
    vi.setSystemTime(10_000_000);
    const windowId = randomUUID();
    const getSessions = vi.fn(() => [session('t1')]);
    const writer = track(new SessionHubWriter(root, windowId, getSessions, makeLog()));

    writer.requestWrite();
    expect(getSessions).toHaveBeenCalledTimes(1); // 即時
    await until(() => exists(sessionsPath(windowId)));
    await realSleep(30); // writeLoopの完了を待つ

    writer.requestWrite(); // 1秒以内なのでタイマー予約
    writer.requestWrite(); // 予約済みなので何もしない
    expect(getSessions).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(999);
    expect(getSessions).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(getSessions).toHaveBeenCalledTimes(2); // まとめた1回だけ
  });

  it('start()は即時に書き、heartbeatで書き直し、dispose()で止まる', async () => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
    });
    vi.setSystemTime(20_000_000);
    const windowId = randomUUID();
    const getSessions = vi.fn(() => [session('t1')]);
    const writer = new SessionHubWriter(root, windowId, getSessions, makeLog());
    writer.start();
    expect(getSessions).toHaveBeenCalledTimes(1);
    await until(() => exists(sessionsPath(windowId)));
    await realSleep(30);

    vi.advanceTimersByTime(15_000);
    expect(getSessions).toHaveBeenCalledTimes(2);
    await realSleep(30);

    // 予約中のrequestWriteもdisposeで取り消される
    writer.requestWrite();
    await writer.dispose();
    getSessions.mockClear();
    vi.advanceTimersByTime(60_000);
    expect(getSessions).not.toHaveBeenCalled();
    expect(await exists(sessionsPath(windowId))).toBe(false);
  });
});

describe('SessionHubReader', () => {
  const selfId = randomUUID();

  function makeReader(log: Logger = makeLog()) {
    const reader = track(new SessionHubReader(root, selfId, log));
    const internals = reader as unknown as {
      reconcileAll(): Promise<void>;
      cleanupStaleSessionFiles(): Promise<void>;
      watcher: FSWatcher | undefined;
    };
    return { reader, internals };
  }

  function fileBody(windowId: string, sessions: unknown[], updatedAt = Date.now()) {
    return { windowId, updatedAt, sessions };
  }

  it('他ウィンドウのセッションを読み、windowIdは中身ではなくファイル名から採る', async () => {
    const { reader, internals } = makeReader();
    const other = randomUUID();
    await putSessionFile(other, fileBody('../../evil', [session('t1')]));
    await internals.reconcileAll();
    const others = reader.getOthers();
    expect(others).toHaveLength(1);
    expect(others[0]?.windowId).toBe(other);
    expect(others[0]?.sessions.map((s) => s.threadId)).toEqual(['t1']);
  });

  it('ローカルのモデルで動く会話の一覧を読み、形の合わない要素は捨て、URLは正規化する（Issue #2434）', async () => {
    const { reader, internals } = makeReader();
    const other = randomUUID();
    const base = { provider: 'antigravity', title: 'agy', activity: 'idle' };
    await putSessionFile(other, {
      ...fileBody(other, []),
      localSessions: [
        { ...base, threadId: 'ok', localBaseUrl: 'http://localhost:9/', modelId: 'm1' },
        { ...base, threadId: 'remote', localBaseUrl: 'http://example.com:9' },
        { ...base, threadId: 'codex', provider: 'codex' },
        { ...base, threadId: 'bad', activity: 'unknown' },
        { ...base },
        'junk',
      ],
    });
    await internals.reconcileAll();
    const locals = reader.getOthers()[0]?.localSessions ?? [];
    expect(locals.map((s) => [s.threadId, s.localBaseUrl, s.modelId])).toEqual([
      // 既存の会話（`localBaseUrl`）と同じ正規化。末尾の`/`を落とす
      ['ok', 'http://localhost:9', 'm1'],
      // 読めないURLは捨てずに、接続先を特定できない会話として残す
      ['remote', undefined, undefined],
    ]);
  });

  it('ローカルのモデルで動く会話の文字列を信用せず、型違いは捨て、長さを200文字で切る（Issue #2434）', () => {
    const base = { provider: 'antigravity', activity: 'running' };
    const long = 'x'.repeat(201);
    const parsed = parseSharedLocalSessions([
      { ...base, threadId: long, title: long, modelId: long },
      { ...base, threadId: 't-num', title: 1, modelId: 123, localBaseUrl: 9 },
      { ...base, threadId: '' },
      { ...base, threadId: ' \u0000 ' },
    ]);
    expect(parsed).toEqual([
      {
        provider: 'antigravity',
        threadId: 'x'.repeat(200),
        title: 'x'.repeat(200),
        activity: 'running',
        localBaseUrl: undefined,
        modelId: 'x'.repeat(200),
      },
      // 型の違う`title`・`modelId`・URLは捨てるが、会話そのものは使用中として残す
      {
        provider: 'antigravity',
        threadId: 't-num',
        title: 'Antigravity',
        activity: 'running',
        localBaseUrl: undefined,
        modelId: undefined,
      },
    ]);
  });

  it(`ローカルのモデルで動く会話は${MAX_SHARED_LOCAL_SESSIONS}件までにし、超えた分は接続先もモデルも不明な1件にまとめる（Issue #2434）`, () => {
    const valid = (i: number, activity = 'idle') => ({
      provider: 'antigravity',
      threadId: `t${i}`,
      title: 'agy',
      activity,
      localBaseUrl: 'http://127.0.0.1:9',
      modelId: 'm1',
    });
    // 形の合わない要素が先頭に並んでも、後ろの会話を落とさない
    const junk = Array.from({ length: MAX_SHARED_LOCAL_SESSIONS }, () => 'junk');
    const fits = Array.from({ length: MAX_SHARED_LOCAL_SESSIONS }, (_, i) => valid(i));
    expect(parseSharedLocalSessions([...junk, ...fits])).toHaveLength(MAX_SHARED_LOCAL_SESSIONS);

    const over = [...fits, valid(100), valid(101, 'running')];
    const parsed = parseSharedLocalSessions(over);
    expect(parsed).toHaveLength(MAX_SHARED_LOCAL_SESSIONS);
    expect(parsed.at(-2)?.threadId).toBe(`t${MAX_SHARED_LOCAL_SESSIONS - 2}`);
    // 上限の最後の1件と、超えた2件の計3件をまとめる。接続先とモデルが無いので、全推論先・全モデルで使用中に数える
    expect(parsed.at(-1)).toEqual({
      provider: 'antigravity',
      threadId: 'overflow',
      title: 'ほか3件の会話',
      activity: 'running',
    });
  });

  it('localSessionsの無い古い版のファイルも読める', async () => {
    const { reader, internals } = makeReader();
    const other = randomUUID();
    await putSessionFile(other, fileBody(other, [session('t1')]));
    await internals.reconcileAll();
    expect(reader.getOthers()[0]?.localSessions).toEqual([]);
  });

  it('自分のファイル・形の合わないファイル名・json以外は読まない', async () => {
    const { reader, internals } = makeReader();
    await putSessionFile(selfId, fileBody(selfId, [session('mine')]));
    await putSessionFile('not-a-uuid', fileBody('x', [session('bad-name')]));
    const ok = randomUUID();
    await putSessionFile(ok, fileBody(ok, [session('ok')]));
    await writeFile(path.join(root, 'sessions', `${randomUUID()}.txt`), 'junk');
    await internals.reconcileAll();
    expect(reader.getOthers().map((o) => o.windowId)).toEqual([ok]);
  });

  it('壊れたファイル・必須項目の欠けたファイルは無視し、他のウィンドウは読める', async () => {
    const { reader, internals } = makeReader();
    const broken = randomUUID();
    const notObject = randomUUID();
    const missing = randomUUID();
    const noSessions = randomUUID();
    const good = randomUUID();
    await putSessionFile(broken, '{not json');
    await putSessionFile(notObject, 'null');
    await putSessionFile(missing, { updatedAt: Date.now(), sessions: [] });
    await putSessionFile(noSessions, { windowId: noSessions, updatedAt: Date.now() });
    await putSessionFile(good, fileBody(good, []));
    await internals.reconcileAll();
    expect(reader.getOthers().map((o) => o.windowId)).toEqual([good]);
  });

  it('形の合わないセッション要素だけを落とし、不正なloopは外して取り込む', async () => {
    const { reader, internals } = makeReader();
    const other = randomUUID();
    await putSessionFile(
      other,
      fileBody(other, [
        session('ok-with-loop', { loop: { running: true, paused: true } }),
        session('bad-loop', { loop: { running: 'yes' } as never }),
        session('no-cwd', { cwd: undefined }),
        { threadId: 't', title: 'x', provider: 'codex', activity: 'exploding' },
        { threadId: 't', title: 'x', provider: 'gemini', activity: 'idle' },
        { threadId: 1, title: 'x', provider: 'codex', activity: 'idle' },
        null,
        'str',
      ]),
    );
    await internals.reconcileAll();
    const sessions = reader.getOthers()[0]?.sessions ?? [];
    expect(sessions.map((s) => s.threadId)).toEqual(['ok-with-loop', 'bad-loop', 'no-cwd']);
    expect(sessions[0]?.loop).toEqual({ running: true, paused: true });
    expect(sessions[1]?.loop).toBeUndefined();
  });

  it('返事待ちの印（taskManaged・handoffKept・unread）はtrueだけを通す（Issue #2171）', async () => {
    const { reader, internals } = makeReader();
    const other = randomUUID();
    await putSessionFile(
      other,
      fileBody(other, [
        session('marked', { taskManaged: true, handoffKept: true, unread: true }),
        session('junk', { taskManaged: 'yes', handoffKept: 1, unread: 'true' } as never),
      ]),
    );
    await internals.reconcileAll();
    const sessions = reader.getOthers()[0]?.sessions ?? [];
    expect(sessions[0]).toMatchObject({ taskManaged: true, handoffKept: true, unread: true });
    expect(sessions[1]?.taskManaged).toBeUndefined();
    expect(sessions[1]?.handoffKept).toBeUndefined();
    expect(sessions[1]?.unread).toBeUndefined();
  });

  it('目的の要約とブランチ名は1行へ畳んで長さを切り、文字列以外は落とす（Issue #2172）', async () => {
    const { reader, internals } = makeReader();
    const other = randomUUID();
    await putSessionFile(
      other,
      fileBody(other, [
        session('ok', { purpose: `行1\n行2${'あ'.repeat(200)}`, branch: 'feature/1/x' }),
        session('junk', { purpose: 1, branch: '  ' } as never),
      ]),
    );
    await internals.reconcileAll();
    const sessions = reader.getOthers()[0]?.sessions ?? [];
    expect(sessions[0]?.purpose?.startsWith('行1 行2')).toBe(true);
    expect(sessions[0]?.purpose?.length).toBe(MAX_SHARED_PURPOSE_CHARS);
    expect(sessions[0]?.branch).toBe('feature/1/x');
    expect(sessions[1]?.purpose).toBeUndefined();
    expect(sessions[1]?.branch).toBeUndefined();
  });

  it('目的の要約とブランチ名から行区切り・C1制御文字・双方向制御文字・不可視文字を除く（Issue #2172）', async () => {
    const { reader, internals } = makeReader();
    const other = randomUUID();
    const lineSep = String.fromCodePoint(0x2028);
    const paraSep = String.fromCodePoint(0x2029);
    const nel = String.fromCodePoint(0x85);
    const rlo = String.fromCodePoint(0x202e);
    const zwsp = String.fromCodePoint(0x200b);
    await putSessionFile(
      other,
      fileBody(other, [
        session('ok', {
          purpose: `A${lineSep}B${nel}C${rlo}D${zwsp}E`,
          branch: `x${paraSep}y${rlo}z`,
        }),
      ]),
    );
    await internals.reconcileAll();
    const s = reader.getOthers()[0]?.sessions[0];
    expect(s?.purpose).toBe('A B CDE');
    expect(s?.branch).toBe('x yz');
  });

  it('起動したskillは要素ごとに確かめ、名前を1行へ均す（Issue #2173）', async () => {
    const { reader, internals } = makeReader();
    const other = randomUUID();
    const rlo = String.fromCodePoint(0x202e);
    await putSessionFile(
      other,
      fileBody(other, [
        session('ok', {
          skills: [
            { name: `a${rlo}b\nc`, at: 10 },
            { name: 1, at: 20 },
            { name: 'x', at: -1 },
            { name: 'y', at: 9e15 },
            'junk',
            { name: 'z', at: 30 },
          ] as never,
        }),
        session('junk', { skills: 'nope' as never }),
      ]),
    );
    await internals.reconcileAll();
    const sessions = reader.getOthers()[0]?.sessions ?? [];
    expect(sessions[0]?.skills).toEqual([
      { name: 'ab c', at: 10 },
      { name: 'z', at: 30 },
    ]);
    expect(sessions[1]?.skills).toBeUndefined();
  });

  it('自動選択の履歴の時刻は、正しい数値だけを取り込む（Issue #2761）', async () => {
    const { reader, internals } = makeReader();
    const other = randomUUID();
    await putSessionFile(
      other,
      fileBody(other, [
        session('ok', { autoModelAt: 40 }),
        session('junk', { autoModelAt: '40' as never }),
      ]),
    );
    await internals.reconcileAll();
    const sessions = reader.getOthers()[0]?.sessions ?? [];
    expect(sessions.map((s) => s.autoModelAt)).toEqual([40, undefined]);
  });

  it('ローカル推論の接続先は、この端末のURLだけを取り込む（Issue #2435）', async () => {
    const { reader, internals } = makeReader();
    const other = randomUUID();
    await putSessionFile(
      other,
      fileBody(other, [
        session('ok', { localBaseUrl: 'http://127.0.0.1:11434' }),
        session('remote', { localBaseUrl: 'http://192.0.2.1:11434' }),
        session('junk', { localBaseUrl: 1 as never }),
        session('cloud'),
      ]),
    );
    await internals.reconcileAll();
    const sessions = reader.getOthers()[0]?.sessions ?? [];
    expect(sessions.map((s) => s.localBaseUrl)).toEqual([
      'http://127.0.0.1:11434',
      undefined,
      undefined,
      undefined,
    ]);
  });

  it('stale（mtimeまたはupdatedAtが45秒超）のウィンドウは除外する', async () => {
    const { reader, internals } = makeReader();
    const oldMtime = randomUUID();
    const oldUpdated = randomUUID();
    const fresh = randomUUID();
    await putSessionFile(oldMtime, fileBody(oldMtime, [session('a')]), { ageMs: 60_000 });
    await putSessionFile(oldUpdated, fileBody(oldUpdated, [session('b')], Date.now() - 60_000));
    await putSessionFile(fresh, fileBody(fresh, [session('c')]));
    await internals.reconcileAll();
    expect(reader.getOthers().map((o) => o.windowId)).toEqual([fresh]);
  });

  it('消えたファイルはキャッシュから外れ、ディレクトリ自体が無ければ空になる', async () => {
    const { reader, internals } = makeReader();
    const a = randomUUID();
    const b = randomUUID();
    await putSessionFile(a, fileBody(a, [session('a')]));
    await putSessionFile(b, fileBody(b, [session('b')]));
    await internals.reconcileAll();
    expect(reader.getOthers()).toHaveLength(2);

    await rm(sessionsPath(a));
    await internals.reconcileAll();
    expect(reader.getOthers().map((o) => o.windowId)).toEqual([b]);

    await rm(path.join(root, 'sessions'), { recursive: true });
    await internals.reconcileAll();
    expect(reader.getOthers()).toEqual([]);
  });

  it('中身（updatedAtを除く）が変わらなければ発火せず、変われば発火する', async () => {
    const { reader, internals } = makeReader();
    const fired = vi.fn();
    reader.onDidChange(fired);
    // readdirの並び順に依らず並べ替えて比べるため、複数ウィンドウで通す
    const ids = [randomUUID(), randomUUID(), randomUUID()];
    for (const id of ids) {
      await putSessionFile(id, fileBody(id, [session(`t-${id}`)]));
    }
    await internals.reconcileAll();
    expect(fired).toHaveBeenCalledTimes(1);

    // heartbeatだけ（updatedAtの更新）は発火しない
    await replaceSessionFile(
      ids[0] as string,
      fileBody(ids[0] as string, [session(`t-${ids[0]}`)], Date.now() + 1),
    );
    await internals.reconcileAll();
    expect(fired).toHaveBeenCalledTimes(1);

    // activityが変われば発火する
    await replaceSessionFile(
      ids[0] as string,
      fileBody(ids[0] as string, [session(`t-${ids[0]}`, { activity: 'running' })]),
    );
    await internals.reconcileAll();
    expect(fired).toHaveBeenCalledTimes(2);
    expect(reader.getOthers().find((o) => o.windowId === ids[0])?.sessions[0]?.activity).toBe(
      'running',
    );
  });

  it('補助処理の計測だけが変わっても別ウィンドウへ通知し、全体を1回ずつ合算する', async () => {
    const { reader, internals } = makeReader();
    const fired = vi.fn();
    reader.onDidChange(fired);
    const id = randomUUID();
    const remote = new WindowChatUsage();
    await putSessionFile(id, { ...fileBody(id, []), chatUsage: remote.rows() });
    await internals.reconcileAll();
    expect(fired).toHaveBeenCalledTimes(1);

    remote.record(
      '[auxUsage] {"provider":"codex","purpose":"sessionPurpose","launches":0,"skipped":1,"waitMs":500,"runMs":0}',
    );
    remote.record(
      '[auxUsage] {"provider":"codex","purpose":"sessionPurpose","launches":1,"retries":1,"waitMs":10,"runMs":20,"totalInput":8,"output":0}',
    );
    await replaceSessionFile(id, { ...fileBody(id, []), chatUsage: remote.rows() });
    await internals.reconcileAll();
    expect(fired).toHaveBeenCalledTimes(2);

    const local = new WindowChatUsage();
    local.record('[turnUsage] {"provider":"codex","input":10,"cacheRead":10,"output":1}');
    local.record('[turnUsage] {"provider":"codex","totalInput":null,"output":2}');
    const result = buildMcChatUsage([local.rows(), reader.getOthers()[0]?.chatUsage, undefined]);
    expect(result.unavailableWindows).toBe(1);
    expect(result.rows).toMatchObject([
      { kind: 'main', records: 2, metrics: { totalInput: { known: 20, missing: 1 } } },
      { kind: 'aux', purpose: '', launches: 1, retries: 1, records: 2, skipped: 1 },
      {
        kind: 'aux',
        purpose: 'sessionPurpose',
        metrics: {
          waitMs: { known: 510, missing: 0 },
          runMs: { known: 20, missing: 0 },
          totalInput: { known: 8, missing: 0 },
          output: { known: 0, missing: 0 },
        },
      },
    ]);
  });

  it('変化の無いファイルは再読込せず、キャッシュの中身を保つ', async () => {
    const { reader, internals } = makeReader();
    const id = randomUUID();
    const file = await putSessionFile(id, fileBody(id, [session('t1')]));
    await internals.reconcileAll();
    const before = reader.getOthers()[0];
    // mtime/size/inoが同じ間は中身を読み直さない。キャッシュ済みのオブジェクトがそのまま返る
    await internals.reconcileAll();
    expect(reader.getOthers()[0]).toBe(before);
    expect(await exists(file)).toBe(true);
  });

  it('start()は既存の一覧を読み、監視で追加されたウィンドウを拾う', async () => {
    const { reader } = makeReader();
    const first = randomUUID();
    await putSessionFile(first, fileBody(first, [session('a')]));
    const fired = vi.fn();
    reader.onDidChange(fired);
    reader.start();
    await until(() => reader.getOthers().length === 1);
    expect(fired).toHaveBeenCalled();

    const second = randomUUID();
    await putSessionFile(second, fileBody(second, [session('b')]));
    await until(() => reader.getOthers().length === 2);
    expect(
      reader
        .getOthers()
        .map((o) => o.windowId)
        .sort(),
    ).toEqual([first, second].sort());
  });

  it('一時ファイルやjson以外の通知では読み直さない', async () => {
    const { reader } = makeReader();
    const internals = reader as unknown as {
      scheduleReload(filename: string | Buffer | null): void;
      pendingNames: Set<string>;
      pendingFullScan: boolean;
    };
    internals.scheduleReload(`${randomUUID()}.json.tmp-1`);
    internals.scheduleReload('readme.txt');
    expect(internals.pendingNames.size).toBe(0);
    expect(internals.pendingFullScan).toBe(false);
    // Bufferで届く場合も文字列へ直して扱う（reloadは走らせず積むだけ確認するためdispose後に積む前の状態を見る）
    const id = randomUUID();
    await putSessionFile(id, fileBody(id, [session('buf')]));
    internals.scheduleReload(Buffer.from(`${id}.json`, 'utf8'));
    await until(() => reader.getOthers().length === 1);
  });

  it('監視のerrorはwarnに残し、ディレクトリを作れないときもwarnで済ます', async () => {
    const log = makeLog();
    const { reader, internals } = makeReader(log);
    reader.start();
    await until(() => internals.watcher !== undefined);
    internals.watcher?.emit('error', new Error('boom'));
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('監視が止まりました'));

    const blocker = path.join(root, 'blocker');
    await writeFile(blocker, 'x');
    const badLog = makeLog();
    const bad = track(new SessionHubReader(blocker, selfId, badLog));
    bad.start();
    await until(() => badLog.warn.mock.calls.some((c) => String(c[0]).includes('監視開始に失敗')));
    expect(bad.getOthers()).toEqual([]);
  });

  it('dispose()後は発火せず、監視も止まる', async () => {
    const { reader } = makeReader();
    const fired = vi.fn();
    reader.onDidChange(fired);
    reader.start();
    reader.dispose();
    const id = randomUUID();
    await putSessionFile(id, fileBody(id, [session('late')]));
    await realSleep(500);
    expect(fired).not.toHaveBeenCalled();
    expect(reader.getOthers()).toEqual([]);
  });

  it('1時間より古いsessionsのjsonとtmpだけを掃除する', async () => {
    const { reader, internals } = makeReader();
    const oldId = randomUUID();
    const freshId = randomUUID();
    const hour = 60 * 60 * 1000;
    await putSessionFile(oldId, fileBody(oldId, []), { ageMs: hour + 60_000 });
    await putSessionFile(freshId, fileBody(freshId, []));
    const oldTmp = path.join(root, 'sessions', `${oldId}.json.tmp-9`);
    const freshTmp = path.join(root, 'sessions', `${freshId}.json.tmp-9`);
    const unrelated = path.join(root, 'sessions', 'notes.txt');
    for (const f of [oldTmp, freshTmp, unrelated]) {
      await writeFile(f, 'x');
    }
    const past = new Date(Date.now() - hour - 60_000);
    await utimes(oldTmp, past, past);
    await utimes(unrelated, past, past);

    await internals.cleanupStaleSessionFiles();
    expect(await exists(sessionsPath(oldId))).toBe(false);
    expect(await exists(oldTmp)).toBe(false);
    expect(await exists(sessionsPath(freshId))).toBe(true);
    expect(await exists(freshTmp)).toBe(true);
    expect(await exists(unrelated)).toBe(true); // 無関係のファイルには触れない

    // ディレクトリが無くても落ちない。破棄後は何もしない
    await rm(path.join(root, 'sessions'), { recursive: true });
    await expect(internals.cleanupStaleSessionFiles()).resolves.toBeUndefined();
    reader.dispose();
    await expect(internals.cleanupStaleSessionFiles()).resolves.toBeUndefined();
  });
});

/** 要求ファイルを直接置く（受信側の読み取り口を試すため）。 */
async function putRequest(
  windowId: string,
  overrides: Record<string, unknown> = {},
  fileName?: string,
): Promise<{ requestId: string; file: string }> {
  const requestId = randomUUID();
  const dir = path.join(root, 'requests', windowId);
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, fileName ?? `${requestId}.json`);
  const body = {
    requestId,
    kind: 'open',
    from: randomUUID(),
    issuedAt: Date.now(),
    provider: 'codex',
    threadId: 'thread-1',
    ...overrides,
  };
  await writeFile(
    file,
    typeof overrides.__raw === 'string' ? overrides.__raw : JSON.stringify(body),
  );
  return { requestId: String(body.requestId), file };
}

function replyPath(requestId: string): string {
  return path.join(root, 'replies', `${requestId}.json`);
}

describe('SessionHubRequestWatcher', () => {
  const target = randomUUID();

  function makeWatcher(
    onRequest: (
      r: SessionHubRequest,
    ) => Promise<SessionHubRequestOutcome> | SessionHubRequestOutcome,
    log: Logger = makeLog(),
  ) {
    return track(new SessionHubRequestWatcher(root, target, onRequest, log));
  }

  it('届いていた要求を実行し、結果を応答ファイルへ書いて要求を消す', async () => {
    const handler = vi.fn((): SessionHubRequestOutcome => ({
      ok: true,
      payload: { capturedAt: 1, turns: [] },
    }));
    const log = makeLog();
    const { requestId, file } = await putRequest(target, {
      kind: 'send',
      text: 'hello',
      approvalRequestId: 'ap-1',
      decision: 'accept',
      limit: 5,
      sideQuestionId: 'sq',
      handoffRequestId: 'hr',
      handoffDecision: 'repick',
      handoffModel: 'm',
      handoffEffort: 'e',
      ignoredExtra: 'zzz',
    });
    makeWatcher(handler, log).start();
    await until(() => exists(replyPath(requestId)));

    expect(handler).toHaveBeenCalledTimes(1);
    const req = (handler.mock.calls[0] as unknown as [SessionHubRequest])[0];
    expect(req).toMatchObject({
      requestId,
      kind: 'send',
      provider: 'codex',
      threadId: 'thread-1',
      text: 'hello',
      approvalRequestId: 'ap-1',
      decision: 'accept',
      limit: 5,
      sideQuestionId: 'sq',
      handoffRequestId: 'hr',
      handoffDecision: 'repick',
      handoffModel: 'm',
      handoffEffort: 'e',
    });
    expect(req).not.toHaveProperty('ignoredExtra');
    expect(await exists(file)).toBe(false);
    const reply = JSON.parse(await readFile(replyPath(requestId), 'utf8')) as SessionHubReply;
    expect(reply.requestId).toBe(requestId);
    expect(reply.ok).toBe(true);
    expect(reply.payload).toEqual({ capturedAt: 1, turns: [] });
    expect(log.info).toHaveBeenCalledWith(expect.stringContaining('sendの要求を受け付けました'));
  });

  it('名前の変更と巻き戻しの要求は名前と発言のidを渡す（Issue #2160）', async () => {
    const handler = vi.fn((): SessionHubRequestOutcome => ({ ok: true }));
    const rename = await putRequest(target, { kind: 'rename', name: '新しい名前' });
    const rewind = await putRequest(target, { kind: 'rewind', messageId: 'u-1' });
    makeWatcher(handler).start();
    await until(() => exists(replyPath(rewind.requestId)));
    await until(() => exists(replyPath(rename.requestId)));
    const reqs = handler.mock.calls.map((c) => (c as unknown as [SessionHubRequest])[0]);
    expect(reqs.find((r) => r.kind === 'rename')).toMatchObject({ name: '新しい名前' });
    expect(reqs.find((r) => r.kind === 'rewind')).toMatchObject({ messageId: 'u-1' });
  });

  it('利用者の発言の印は、trueのときだけ渡す（Issue #2862）', async () => {
    const handler = vi.fn((): SessionHubRequestOutcome => ({ ok: true }));
    const marked = await putRequest(target, { kind: 'send', text: '印あり', fromUser: true });
    const old = await putRequest(target, { kind: 'send', text: '古い版' });
    const broken = await putRequest(target, { kind: 'send', text: '不正な値', fromUser: 'true' });
    makeWatcher(handler).start();
    for (const { requestId } of [marked, old, broken]) {
      await until(() => exists(replyPath(requestId)));
    }
    const reqs = handler.mock.calls.map((c) => (c as unknown as [SessionHubRequest])[0]);
    expect(reqs.find((r) => r.text === '印あり')?.fromUser).toBe(true);
    expect(reqs.find((r) => r.text === '古い版')?.fromUser).toBeUndefined();
    expect(reqs.find((r) => r.text === '不正な値')?.fromUser).toBeUndefined();
  });

  it('start後に置かれた要求もfs.watchで拾い、同期ハンドラの結果も返せる', async () => {
    const handler = vi.fn((): SessionHubRequestOutcome => ({ ok: false, error: 'nope' }));
    makeWatcher(handler).start();
    await realSleep(100); // 監視が張られるのを待つ
    const { requestId } = await putRequest(target, { kind: 'interrupt' });
    await until(() => exists(replyPath(requestId)));
    const reply = JSON.parse(await readFile(replyPath(requestId), 'utf8')) as SessionHubReply;
    expect(reply).toMatchObject({ requestId, ok: false, error: 'nope' });
  });

  it('ハンドラが例外を投げたらok:falseで応答する', async () => {
    const { requestId } = await putRequest(target, { kind: 'interrupt' });
    makeWatcher(() => Promise.reject(new Error('kaboom'))).start();
    await until(() => exists(replyPath(requestId)));
    const reply = JSON.parse(await readFile(replyPath(requestId), 'utf8')) as SessionHubReply;
    expect(reply.ok).toBe(false);
    expect(reply.error).toContain('kaboom');
  });

  it('期限切れ・壊れた・形の不正な要求は実行せず、要求ファイルは消す', async () => {
    const handler = vi.fn((): SessionHubRequestOutcome => ({ ok: true }));
    const log = makeLog();
    const expired = await putRequest(target, { issuedAt: Date.now() - 120_000 });
    const broken = await putRequest(target, { __raw: '{oops' });
    const unsafe = await putRequest(target, { requestId: '../escape' });
    const notObject = await putRequest(target, { __raw: '[]' });
    const badProvider = await putRequest(target, { provider: 'other' });
    const txt = path.join(root, 'requests', target, 'ignore.txt');
    await writeFile(txt, 'x');
    const valid = await putRequest(target, { kind: 'open' });

    makeWatcher(handler, log).start();
    await until(() => exists(replyPath(valid.requestId)));
    for (const bad of [expired, broken, unsafe, notObject, badProvider]) {
      await until(async () => !(await exists(bad.file)));
    }

    expect(handler).toHaveBeenCalledTimes(1);
    expect((handler.mock.calls[0] as unknown as [SessionHubRequest])[0].requestId).toBe(
      valid.requestId,
    );
    expect(log.info).toHaveBeenCalledWith(expect.stringContaining('期限切れの要求を捨てました'));
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('要求の解析に失敗'));
    expect(await exists(replyPath(expired.requestId))).toBe(false);
    expect(await exists(txt)).toBe(true);
  });

  it('応答ファイルを書けなくてもwarnで済ます', async () => {
    const log = makeLog();
    const { requestId, file } = await putRequest(target, { kind: 'open' });
    // 応答の置き場所をディレクトリで塞ぐ（renameがEISDIRで失敗する）
    await mkdir(replyPath(requestId), { recursive: true });
    makeWatcher(() => ({ ok: true }), log).start();
    await until(() =>
      log.warn.mock.calls.some((c) => String(c[0]).includes('応答の書き込みに失敗')),
    );
    expect(await exists(file)).toBe(false);
  });

  it('dispose()後に届いた要求は実行しない', async () => {
    const handler = vi.fn((): SessionHubRequestOutcome => ({ ok: true }));
    const watcher = makeWatcher(handler);
    watcher.start();
    await realSleep(100);
    watcher.dispose();
    const { file } = await putRequest(target, { kind: 'open' });
    await realSleep(300);
    expect(handler).not.toHaveBeenCalled();
    expect(await exists(file)).toBe(true);
  });

  it('取り残された要求・応答と、閉じたウィンドウ宛てのディレクトリを掃除する', async () => {
    const minute2 = 120_000;
    const old = new Date(Date.now() - minute2);
    const ownDir = path.join(root, 'requests', target);
    await mkdir(ownDir, { recursive: true });
    await mkdir(path.join(root, 'replies'), { recursive: true });
    const staleOwn = path.join(ownDir, 'stale.txt');
    const freshOwn = path.join(ownDir, 'fresh.txt');
    const staleReply = path.join(root, 'replies', 'stale.json');
    const freshReply = path.join(root, 'replies', 'fresh.json');
    for (const f of [staleOwn, freshOwn, staleReply, freshReply]) {
      await writeFile(f, 'x');
    }
    await utimes(staleOwn, old, old);
    await utimes(staleReply, old, old);

    const abandoned = path.join(root, 'requests', randomUUID());
    const mixed = path.join(root, 'requests', randomUUID());
    const empty = path.join(root, 'requests', randomUUID());
    for (const d of [abandoned, mixed, empty]) {
      await mkdir(d, { recursive: true });
    }
    await writeFile(path.join(abandoned, 'a.json'), 'x');
    await writeFile(path.join(abandoned, 'b.json'), 'x');
    await utimes(path.join(abandoned, 'a.json'), old, old);
    await utimes(path.join(abandoned, 'b.json'), old, old);
    await writeFile(path.join(mixed, 'old.json'), 'x');
    await writeFile(path.join(mixed, 'new.json'), 'x');
    await utimes(path.join(mixed, 'old.json'), old, old);

    makeWatcher(() => ({ ok: true })).start();
    await until(async () => !(await exists(abandoned)));

    expect(await exists(staleOwn)).toBe(false);
    expect(await exists(freshOwn)).toBe(true);
    expect(await exists(staleReply)).toBe(false);
    expect(await exists(freshReply)).toBe(true);
    expect(await exists(mixed)).toBe(true); // 新しい要求が残っているので消さない
    expect(await exists(empty)).toBe(true); // 空は消さない
    expect(await exists(ownDir)).toBe(true);
  });

  it('監視のerrorと、ディレクトリを作れない開始失敗はwarnに残す', async () => {
    const log = makeLog();
    const watcher = makeWatcher(() => ({ ok: true }), log);
    watcher.start();
    const internals = watcher as unknown as { watcher: FSWatcher | undefined };
    await until(() => internals.watcher !== undefined);
    internals.watcher?.emit('error', new Error('gone'));
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('要求の監視が止まりました'));

    const blocker = path.join(root, 'blocker');
    await writeFile(blocker, 'x');
    const badLog = makeLog();
    track(new SessionHubRequestWatcher(blocker, target, () => ({ ok: true }), badLog)).start();
    await until(() => badLog.warn.mock.calls.some((c) => String(c[0]).includes('監視開始に失敗')));
  });
});

/**
 * 送信側が待っている応答を、任意の中身で返す（`parsePayload`等の読み取り口を試すため）。
 * 要求が置かれたら`build`が返す文字列をそのまま応答ファイルにする。
 */
function respondWith(
  windowId: string,
  build: (requestId: string) => string,
  opts: { garbageFirst?: boolean } = {},
): void {
  const dir = path.join(root, 'requests', windowId);
  void (async () => {
    for (let i = 0; i < 400; i += 1) {
      const names = await readdir(dir).catch(() => [] as string[]);
      const name = names.find((n) => n.endsWith('.json'));
      if (name !== undefined) {
        const requestId = name.slice(0, -'.json'.length);
        const file = replyPath(requestId);
        await mkdir(path.dirname(file), { recursive: true });
        if (opts.garbageFirst === true) {
          await writeFile(file, '{"requestId": 1}');
          await realSleep(200);
        }
        const tmp = `${file}.tmp-r`;
        await writeFile(tmp, build(requestId));
        await rename(tmp, file);
        return;
      }
      await realSleep(5);
    }
  })();
}

describe('SessionHubRequestPort', () => {
  const selfId = randomUUID();
  const target = randomUUID();

  function makePort(log: Logger = makeLog()) {
    return new SessionHubRequestPort(root, selfId, log);
  }

  it('宛先のwindowIdの形が不正なら要求を送らない', async () => {
    const log = makeLog();
    const reply = await makePort(log).request('../x', {
      kind: 'open',
      provider: 'codex',
      threadId: 't',
    });
    expect(reply.ok).toBe(false);
    expect(reply.error).toContain('宛先のウィンドウを特定できません');
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(await exists(path.join(root, 'requests'))).toBe(false);
  });

  it('要求ファイルを書けなければok:falseで返す', async () => {
    const blocker = path.join(root, 'blocker');
    await writeFile(blocker, 'x');
    const log = makeLog();
    const reply = await new SessionHubRequestPort(blocker, selfId, log).request(target, {
      kind: 'open',
      provider: 'codex',
      threadId: 't',
    });
    expect(reply).toMatchObject({ ok: false, error: '要求を送れませんでした' });
    expect(log.warn).toHaveBeenCalledWith(
      expect.stringContaining('要求の送信に失敗しました（open）'),
    );
  });

  it('モデルの自動選択の依頼と履歴が、別ウィンドウとの往復で欠けない（Issue #2426）', async () => {
    const autoModel = {
      settings: { light: 'a', heavy: 'b', budget: { amount: 0.5, currency: 'USD' } },
      history: [{ at: 1, kind: 'stop' as const, reason: '上限超え' }],
    };
    const handler = vi.fn((): SessionHubRequestOutcome => ({
      ok: true,
      payload: {
        settings: {
          model: 'a',
          effort: '',
          models: [],
          approvalLevel: 'ask',
          approvalScope: 'session',
          planMode: false,
          editable: true,
          autoModel,
        },
      },
    }));
    track(new SessionHubRequestWatcher(root, target, handler, makeLog())).start();
    const reply = await makePort().request(target, {
      kind: 'changeSetting',
      provider: 'claude',
      threadId: 'thread-9',
      setting: 'autoModel',
      settingValue: { light: 'a', heavy: 'b', amount: 0.5 },
    });
    const request = (handler.mock.calls[0] as unknown as [SessionHubRequest])[0];
    expect(request.settingValue).toEqual({ light: 'a', heavy: 'b', amount: 0.5 });
    expect(reply.payload?.settings?.autoModel).toEqual(autoModel);
  });

  it('受信側と往復し、応答の中身を受け取って応答ファイルを消す', async () => {
    const handler = vi.fn((): SessionHubRequestOutcome => ({
      ok: true,
      payload: {
        approvals: [
          {
            requestId: 'ap-1',
            kind: 'commandExecution',
            title: 'run',
            detail: 'ls',
            paths: ['/a'],
            decidable: true,
          },
        ],
      },
    }));
    track(new SessionHubRequestWatcher(root, target, handler, makeLog())).start();
    const reply = await makePort().request(target, {
      kind: 'approvalDetail',
      provider: 'claude',
      threadId: 'thread-9',
      text: 'hi',
    });
    expect(reply.ok).toBe(true);
    expect(reply.payload?.approvals).toEqual([
      {
        requestId: 'ap-1',
        kind: 'commandExecution',
        title: 'run',
        detail: 'ls',
        paths: ['/a'],
        decidable: true,
      },
    ]);
    const req = (handler.mock.calls[0] as unknown as [SessionHubRequest])[0];
    expect(req).toMatchObject({
      kind: 'approvalDetail',
      from: selfId,
      provider: 'claude',
      threadId: 'thread-9',
      text: 'hi',
    });
    expect(await exists(replyPath(reply.requestId))).toBe(false);
  });

  it('応答が無ければ5秒で打ち切り、要求ファイルを取り下げる', async () => {
    const reply = await makePort().request(target, {
      kind: 'interrupt',
      provider: 'codex',
      threadId: 't',
    });
    expect(reply.ok).toBe(false);
    expect(reply.error).toContain('応答がありませんでした');
    expect(await readdir(path.join(root, 'requests', target))).toEqual([]);
  }, 15_000);

  it('読めない応答は無視して待ち続け、後から来た正しい応答を採る', async () => {
    respondWith(target, (requestId) => JSON.stringify({ requestId, ok: true, error: 'warned' }), {
      garbageFirst: true,
    });
    const reply = await makePort().request(target, {
      kind: 'open',
      provider: 'codex',
      threadId: 't',
    });
    expect(reply).toMatchObject({ ok: true, error: 'warned' });
    expect(reply.payload).toBeUndefined();
  });

  it('脇道の質問の応答は長さを切り詰め、不正なstatusは捨てる', async () => {
    respondWith(target, (requestId) =>
      JSON.stringify({
        requestId,
        ok: true,
        payload: {
          sideQuestion: {
            id: 'q1',
            status: 'done',
            question: 'q'.repeat(3000),
            answer: 'a'.repeat(9000),
            error: 'e'.repeat(3000),
          },
        },
      }),
    );
    const reply = await makePort().request(target, {
      kind: 'sideQuestionResult',
      provider: 'codex',
      threadId: 't',
      sideQuestionId: 'q1',
    });
    const sq = reply.payload?.sideQuestion;
    expect(sq?.id).toBe('q1');
    expect(sq?.status).toBe('done');
    expect(sq?.question).toHaveLength(2000);
    expect(sq?.answer).toHaveLength(8000);
    expect(sq?.error).toHaveLength(2000);
  });

  it('使えるスキル・ツールの応答を読み、壊れた項目は落とす（Issue #2404）', async () => {
    respondWith(target, (requestId) =>
      JSON.stringify({
        requestId,
        ok: true,
        payload: {
          capabilities: {
            launch: {
              ok: true,
              phase: 'launch',
              warnings: ['w', 1],
              items: [
                { name: 'a', origin: 'user', kind: 'skill', state: 'pending', reason: 'r' },
                { name: 'bad', origin: 'user', kind: 'weird', state: 'pending' },
                { name: 'c', origin: 'x', kind: 'tool', state: 'nope' },
              ],
            },
            runtime: { ok: false, phase: 'runtime', reason: '止まっている' },
            capturedAt: 5,
          },
        },
      }),
    );
    const reply = await makePort().request(target, {
      kind: 'capabilities',
      provider: 'codex',
      threadId: 't',
    });
    expect(reply.payload?.capabilities).toEqual({
      launch: {
        ok: true,
        phase: 'launch',
        warnings: ['w', '形式が不正な項目を2件省きました'],
        items: [{ name: 'a', origin: 'user', kind: 'skill', state: 'pending', reason: 'r' }],
      },
      runtime: { ok: false, phase: 'runtime', reason: '止まっている' },
      capturedAt: 5,
    });
  });

  const goodList = { ok: true, phase: 'launch', items: [], warnings: [] };
  const runtimeList = { ...goodList, phase: 'runtime' };
  it.each([
    ['capturedAtが0', { launch: goodList, runtime: runtimeList, capturedAt: 0 }],
    ['capturedAtがNaN相当（null）', { launch: goodList, runtime: runtimeList, capturedAt: null }],
    ['launchが無い', { runtime: runtimeList, capturedAt: 5 }],
  ])(
    'capabilitiesが読めない応答（%s）は、ok:falseと理由を返す（Issue #2404）',
    async (_n, capabilities) => {
      respondWith(target, (requestId) =>
        JSON.stringify({ requestId, ok: true, payload: { capabilities } }),
      );
      const reply = await makePort().request(target, {
        kind: 'capabilities',
        provider: 'codex',
        threadId: 't',
      });
      expect(reply.ok).toBe(false);
      expect(reply.error).toBe('応答の形式が不正です');
    },
  );

  it('子の全文の応答を読み、壊れた形は空の成功にせずok:falseにする（Issue #2438）', async () => {
    const page = {
      messages: [{ id: 'a', role: 'agent', text: '本文', truncated: false, inParent: false }],
      coverage: { start: 0, end: 1, total: 1, omittedReasoning: 0, requestMissing: false },
    };
    respondWith(target, (requestId) =>
      JSON.stringify({ requestId, ok: true, payload: { childHistory: { ok: true, page } } }),
    );
    const good = await makePort().request(target, {
      kind: 'childHistory',
      provider: 'claude',
      threadId: 't',
      childId: 'c1',
    });
    expect(good.ok).toBe(true);
    expect(good.payload?.childHistory).toEqual({ ok: true, page });
  });

  it('子の全文の応答が壊れた形なら、空の成功にせずok:falseにする（Issue #2438）', async () => {
    respondWith(target, (requestId) =>
      JSON.stringify({
        requestId,
        ok: true,
        payload: { childHistory: { ok: true, page: { messages: 'x' } } },
      }),
    );
    const broken = await makePort().request(target, {
      kind: 'childHistory',
      provider: 'claude',
      threadId: 't',
      childId: 'c1',
    });
    expect(broken.ok).toBe(false);
    expect(broken.payload?.childHistory).toBeUndefined();
  });

  it('capabilitiesの無い通常の応答はok:trueのまま返す', async () => {
    respondWith(target, (requestId) =>
      JSON.stringify({ requestId, ok: true, payload: { rewindFiles: [] } }),
    );
    const reply = await makePort().request(target, {
      kind: 'rewindPreview',
      provider: 'claude',
      threadId: 't',
      messageId: 'u-1',
    });
    expect(reply.ok).toBe(true);
    expect(reply.error).toBeUndefined();
  });

  it('巻き戻しで戻るファイルを応答から読む（Issue #2160）', async () => {
    respondWith(target, (requestId) =>
      JSON.stringify({ requestId, ok: true, payload: { rewindFiles: [] } }),
    );
    const empty = await makePort().request(target, {
      kind: 'rewindPreview',
      provider: 'claude',
      threadId: 't',
      messageId: 'u-1',
    });
    expect(empty.payload).toEqual({ rewindFiles: [] });
  });

  it('直近のやり取りは人の発言のidだけを形を確かめて読む（Issue #2160）', async () => {
    respondWith(target, (requestId) =>
      JSON.stringify({
        requestId,
        ok: true,
        payload: {
          capturedAt: 1,
          turns: [
            { role: 'user', text: 'a', truncated: false, id: 'u-1' },
            { role: 'agent', text: 'b', truncated: false, id: 'x' },
            { role: 'user', text: 'c', truncated: false, id: 'bad\nid' },
          ],
        },
      }),
    );
    const turns = await makePort().request(target, {
      kind: 'recentTurns',
      provider: 'claude',
      threadId: 't',
    });
    expect(turns.payload?.turns?.map((t) => t.id)).toEqual(['u-1', undefined, undefined]);
  });

  it('直近のやり取りはツールの行の実行時間だけを形を確かめて読む（#2412）', async () => {
    respondWith(target, (requestId) =>
      JSON.stringify({
        requestId,
        ok: true,
        payload: {
          capturedAt: 1,
          turns: [
            { role: 'tool', text: 'a', truncated: false, timing: { state: 'done', activeMs: 7 } },
            { role: 'tool', text: 'b', truncated: false, timing: { state: 'weird' } },
            { role: 'user', text: 'c', truncated: false, timing: { state: 'done', activeMs: 1 } },
          ],
        },
      }),
    );
    const turns = await makePort().request(target, {
      kind: 'recentTurns',
      provider: 'codex',
      threadId: 't',
    });
    expect(turns.payload?.turns?.map((t) => t.timing)).toEqual([
      { state: 'done', activeMs: 7 },
      undefined,
      undefined,
    ]);
  });

  it('直近のやり取りはファイル変更の行の復元点だけを形を確かめて読む（#2419）', async () => {
    const checkpoint = { files: [{ path: 'a.txt' }], complete: true };
    respondWith(target, (requestId) =>
      JSON.stringify({
        requestId,
        ok: true,
        payload: {
          capturedAt: 1,
          turns: [
            { role: 'diff', text: 'a', truncated: false, checkpoint },
            { role: 'diff', text: 'b', truncated: false, checkpoint: { files: 'x' } },
            { role: 'tool', text: 'c', truncated: false, checkpoint },
          ],
        },
      }),
    );
    const turns = await makePort().request(target, {
      kind: 'recentTurns',
      provider: 'codex',
      threadId: 't',
    });
    expect(turns.payload?.turns?.map((t) => t.checkpoint)).toEqual([
      checkpoint,
      undefined,
      undefined,
    ]);
  });

  it('直近のやり取りはツールの行の子の印だけを形を確かめて読む（#2424）', async () => {
    const good = { id: 'agent1', eventId: 'e1', root: true, status: 'running' };
    respondWith(target, (requestId) =>
      JSON.stringify({
        requestId,
        ok: true,
        payload: {
          capturedAt: 1,
          turns: [
            {
              role: 'tool',
              text: 'a',
              truncated: false,
              children: [
                good,
                { id: 'x\ny', eventId: 'e' },
                { id: 'c', eventId: 'e2', status: 'weird' },
              ],
            },
            { role: 'user', text: 'b', truncated: false, children: [good] },
            { role: 'diff', text: 'c', truncated: false, children: [good] },
          ],
        },
      }),
    );
    const turns = await makePort().request(target, {
      kind: 'recentTurns',
      provider: 'claude',
      threadId: 't',
    });
    expect(turns.payload?.turns?.map((t) => t.children)).toEqual([
      [good, { id: 'c', eventId: 'e2' }],
      undefined,
      [good],
    ]);
  });

  it('脇道の質問の応答は不正なstatusならpayloadごと捨てる', async () => {
    respondWith(target, (requestId) =>
      JSON.stringify({
        requestId,
        ok: true,
        payload: { sideQuestion: { id: 'q2', status: 'weird', question: 'x' } },
      }),
    );
    const bad = await makePort().request(target, {
      kind: 'sideQuestion',
      provider: 'codex',
      threadId: 't',
    });
    expect(bad.ok).toBe(true);
    expect(bad.payload).toBeUndefined();
  });

  it('直近のやり取りは件数・文字数を上限で切り、形の合わない要素を落とす', async () => {
    const entries: unknown[] = [
      null,
      'str',
      { role: 'system', text: 'x' },
      { role: 'user', text: 5 },
      { role: 'user', text: 'u'.repeat(10_500) },
      { role: 'agent', text: 'short', truncated: true },
      { role: 'agent', text: 'plain' },
    ];
    for (let i = 0; i < 70; i += 1) {
      entries.push({ role: 'user', text: `n${i}` });
    }
    respondWith(target, (requestId) =>
      JSON.stringify({ requestId, ok: true, payload: { turns: entries, capturedAt: 123 } }),
    );
    const reply = await makePort().request(target, {
      kind: 'recentTurns',
      provider: 'codex',
      threadId: 't',
      limit: 10,
    });
    const turns = reply.payload?.turns ?? [];
    expect(turns).toHaveLength(60);
    expect(turns[0]).toEqual({ role: 'user', text: 'u'.repeat(10_000), truncated: true });
    expect(turns[1]).toEqual({ role: 'agent', text: 'short', truncated: true });
    expect(turns[2]).toEqual({ role: 'agent', text: 'plain', truncated: false });
    expect(reply.payload?.capturedAt).toBe(123);
  });

  it('ツール呼び出し・diffと範囲を読む（Issue #2157）', async () => {
    const turns = [
      { role: 'user', text: 'q' },
      { role: 'tool', text: 'out', title: '$ ls', truncated: false },
      { role: 'diff', text: '+a', title: 'update a.ts', truncated: false },
    ];
    respondWith(target, (requestId) =>
      JSON.stringify({ requestId, ok: true, payload: { turns, turnStart: 7, turnTotal: 10 } }),
    );
    const reply = await makePort().request(target, {
      kind: 'recentTurns',
      provider: 'codex',
      threadId: 't',
      limit: 3,
      before: 10,
    });
    expect(reply.payload?.turns?.map((t) => [t.role, t.title])).toEqual([
      ['user', undefined],
      ['tool', '$ ls'],
      ['diff', 'update a.ts'],
    ]);
    expect([reply.payload?.turnStart, reply.payload?.turnTotal]).toEqual([7, 10]);
  });

  it('要素を落とした応答では範囲を捨てる（Issue #2157）', async () => {
    const turns = [
      { role: 'user', text: 'q' },
      { role: 'tool', text: 'out', title: '$ ls', truncated: false },
      { role: 'diff', text: '+a', title: 'update a.ts', truncated: false },
    ];
    respondWith(target, (requestId) =>
      JSON.stringify({
        requestId,
        ok: true,
        payload: { turns: [...turns, { role: 'system', text: 'x' }], turnStart: 6, turnTotal: 10 },
      }),
    );
    const broken = await makePort().request(target, {
      kind: 'recentTurns',
      provider: 'codex',
      threadId: 't',
      limit: 4,
    });
    expect(broken.payload?.turns).toHaveLength(3);
    expect(broken.payload?.turnStart).toBeUndefined();
    expect(broken.payload?.turnTotal).toBeUndefined();
  });

  it('turnsのcapturedAtが数値でなければ省く', async () => {
    respondWith(target, (requestId) =>
      JSON.stringify({ requestId, ok: true, payload: { turns: [], capturedAt: 'now' } }),
    );
    const reply = await makePort().request(target, {
      kind: 'recentTurns',
      provider: 'codex',
      threadId: 't',
    });
    expect(reply.payload).toEqual({ turns: [], capturedAt: undefined });
  });

  it('引き継ぎ確認の応答は理由・候補を上限で切り、既定値へ倒す', async () => {
    const reasons: unknown[] = [1, null];
    for (let i = 0; i < 50; i += 1) {
      reasons.push(`r${i}`);
    }
    reasons.push('z'.repeat(3000));
    const models: unknown[] = [
      null,
      { label: 'no slug' },
      { slug: 'a', label: 'A', efforts: ['low', 3] },
    ];
    models.push({ slug: 'b', label: '' });
    models.push({ slug: 'c', efforts: 'nope' });
    for (let i = 0; i < 120; i += 1) {
      models.push({ slug: `m${i}` });
    }
    respondWith(target, (requestId) =>
      JSON.stringify({
        requestId,
        ok: true,
        payload: { handoff: { requestId: 'h1', model: 'gpt', reasons, models } },
      }),
    );
    const reply = await makePort().request(target, {
      kind: 'handoffDetail',
      provider: 'codex',
      threadId: 't',
    });
    const handoff = reply.payload?.handoff;
    expect(handoff).toMatchObject({
      requestId: 'h1',
      model: 'gpt',
      effort: '',
      trigger: '',
      canReclassify: false,
    });
    expect(handoff?.reasons).toHaveLength(40);
    expect(handoff?.reasons[0]).toBe('r0');
    expect(handoff?.models).toHaveLength(100);
    expect(handoff?.models.slice(0, 3)).toEqual([
      { slug: 'a', label: 'A', efforts: ['low'] },
      { slug: 'b', label: 'b', efforts: [] },
      { slug: 'c', label: 'c', efforts: [] },
    ]);
  });

  it('引き継ぎ確認の長い理由は切り詰め、effort・trigger・canReclassifyは読める', async () => {
    respondWith(target, (requestId) =>
      JSON.stringify({
        requestId,
        ok: true,
        payload: {
          handoff: {
            requestId: 'h2',
            model: '',
            effort: 'high',
            trigger: 'ctx',
            canReclassify: true,
            reasons: ['z'.repeat(3000)],
            models: 'not-array',
          },
        },
      }),
    );
    const reply = await makePort().request(target, {
      kind: 'handoffDetail',
      provider: 'codex',
      threadId: 't',
    });
    const handoff = reply.payload?.handoff;
    expect(handoff?.effort).toBe('high');
    expect(handoff?.trigger).toBe('ctx');
    expect(handoff?.canReclassify).toBe(true);
    expect(handoff?.reasons[0]).toHaveLength(2000);
    expect(handoff?.models).toEqual([]);
  });

  it('必須項目の欠けた引き継ぎ確認はpayloadごと捨てる', async () => {
    respondWith(target, (requestId) =>
      JSON.stringify({ requestId, ok: true, payload: { handoff: { requestId: 'h3' } } }),
    );
    const reply = await makePort().request(target, {
      kind: 'handoffDetail',
      provider: 'codex',
      threadId: 't',
    });
    expect(reply.ok).toBe(true);
    expect(reply.payload).toBeUndefined();
  });

  it('承認待ちの応答は読めない要素を落とし、decidableはtrueのときだけ許す', async () => {
    respondWith(target, (requestId) =>
      JSON.stringify({
        requestId,
        ok: true,
        payload: {
          approvals: [
            null,
            { requestId: 1, kind: 'x' },
            { requestId: 'a', kind: 7 },
            {
              requestId: 'b',
              kind: 'fileChange',
              paths: ['/p', 3],
              title: 't',
              detail: 'd',
              decidable: 'yes',
            },
            { requestId: 'c', kind: 'commandExecution', decidable: true },
          ],
        },
      }),
    );
    const reply = await makePort().request(target, {
      kind: 'approvalDetail',
      provider: 'codex',
      threadId: 't',
    });
    expect(reply.payload?.approvals).toEqual([
      {
        requestId: 'b',
        kind: 'fileChange',
        title: 't',
        detail: 'd',
        paths: ['/p'],
        decidable: false,
      },
      {
        requestId: 'c',
        kind: 'commandExecution',
        title: '',
        detail: '',
        paths: [],
        decidable: true,
      },
    ]);
  });

  it('payloadが無い・形が合わない応答はpayloadなしで返す', async () => {
    respondWith(target, (requestId) =>
      JSON.stringify({ requestId, ok: false, error: 'denied', payload: { approvals: 'nope' } }),
    );
    const reply = await makePort().request(target, {
      kind: 'approvalDetail',
      provider: 'codex',
      threadId: 't',
    });
    expect(reply).toMatchObject({ ok: false, error: 'denied' });
    expect(reply.payload).toBeUndefined();
  });
});

describe('会話を範囲指定で遡る（Issue #2157）', () => {
  it('他ウィンドウの会話も、session-hub越しにbeforeを辿って先頭まで届く（ツール・diff・長文混じり）', async () => {
    expect(parseAction({ action: 'recentTurns', limit: 50, before: 80 })).toEqual({
      kind: 'recentTurns',
      limit: 50,
      before: 80,
    });
    const items: ChatItem[] = [];
    for (let i = 0; i < 160; i += 1) {
      const base = { id: `i${i}`, detail: 'ls', status: undefined, turnId: undefined, diffs: [] };
      if (i % 5 === 0) {
        items.push({ ...base, kind: 'reasoning', text: '考え中' } as ChatItem);
      } else if (i % 7 === 0) {
        items.push({
          ...base,
          kind: 'fileChange',
          text: '',
          diffs: [{ path: `a${i}.ts`, kind: 'update', movePath: undefined, diff: `+${i}` }],
        } as ChatItem);
      } else if (i % 11 === 0) {
        items.push({ ...base, kind: 'commandExecution', text: `out${i}` } as ChatItem);
      } else {
        // 長文（8,000字超）を混ぜて1回分の本文の上限（120,000字）に掛ける
        const text = i % 3 === 0 ? `m${i} ${'x'.repeat(9_000)}` : `m${i}`;
        items.push({
          ...base,
          kind: i % 2 === 0 ? 'userMessage' : 'agentMessage',
          text,
        } as ChatItem);
      }
    }
    const target = randomUUID();
    track(
      new SessionHubRequestWatcher(
        root,
        target,
        (req) => {
          const page = readTurnPage({ items }, req.limit ?? 1, req.before);
          return {
            ok: true,
            payload: { turns: page.turns, turnStart: page.start, turnTotal: page.total },
          };
        },
        makeLog(),
      ),
    ).start();
    const port = new SessionHubRequestPort(root, randomUUID(), makeLog());
    const pages: Array<[number | undefined, number]> = [];
    let before: number | undefined;
    const all: string[] = [];
    let total: number | undefined;
    for (let n = 0; n < 20; n += 1) {
      const reply = await port.request(target, {
        kind: 'recentTurns',
        provider: 'codex',
        threadId: 't',
        limit: 50,
        before,
      });
      expect(reply.ok).toBe(true);
      const start = reply.payload?.turnStart;
      total = reply.payload?.turnTotal;
      const got = reply.payload?.turns ?? [];
      pages.push([start, got.length]);
      all.unshift(...got.map((t) => `${t.role}:${(t.title ?? t.text).slice(0, 8)}`));
      expect(start).toBeDefined();
      if (start === 0) {
        break;
      }
      before = start;
    }
    const expected = readTurnPage({ items }, 1).total;
    expect(total).toBe(expected);
    expect(expected).toBeGreaterThan(100);
    expect(all).toHaveLength(expected);
    expect(all[0]).toMatch(/^agent:m1/);
    // 長文で件数が減ったページがある
    expect(pages.some(([, len]) => len < 50)).toBe(true);
  });
});
