import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Logger } from '../../src/log';

/**
 * issue #354・1点目: `initialize` が失敗してもプロセス自体は生きているため`exit`は
 * 発火せず、`ensureStarted()`が`proc !== undefined`だけを見て早期returnする限り、
 * ハンドシェイク未完了の壊れた接続を使い続けてしまう問題を確かめる。
 *
 * `spawn`を差し替えて子プロセスを立てずに検証する（`AppServerConnection`は
 * `node:child_process`を直接importするため、モジュールごとモックする）。
 */
const spawnMock = vi.fn();
vi.mock('node:child_process', () => ({
  spawn: (...args: unknown[]) => spawnMock(...args),
}));

// `vi.mock`はホイストされるため、この静的importは差し替え後の`spawn`を使う
import { AppServerConnection } from '../../src/appserver/connection';
import {
  configureExtensionSkillRoots,
  notifyExtensionSkillRootsChanged,
} from '../../src/provider/extensionSkills';
/**
 * このテストでの受信バッファの1行上限（issue #795）。
 *
 * 実際の既定値（`MAX_APP_SERVER_LINE_BYTES`）は384MBあり、超過させるだけのために
 * その大きさの文字列を作るとテストが重くなる。上限値そのものはここでの関心では
 * ないため、コンストラクタから小さい値を渡して挙動だけを見る。
 */
const TEST_MAX_LINE_BYTES = 1024;
import { createFakeChildProcess as fakeChildProcess } from '../helpers/fakeChildProcess';

function fakeLogger(): Logger {
  return {
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
    show: () => undefined,
  };
}

/** 送信済みの行から`initialize`要求のidを取り出す（`request()`はidを連番で振る）。 */
function initializeRequestId(writes: string[]): number {
  const line = writes.find((w) => w.includes('"method":"initialize"'));
  if (line === undefined) {
    throw new Error('initialize要求が送信されていません');
  }
  return (JSON.parse(line) as { id: number }).id;
}

describe('AppServerConnection.ensureStarted（issue #354・1点目）', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    spawnMock.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('initializeがタイムアウトで失敗したら、プロセスをkillしthis.procを残さない', async () => {
    const proc1 = fakeChildProcess();
    spawnMock.mockReturnValueOnce(proc1.proc);
    const onDisconnect = vi.fn();
    const connection = new AppServerConnection(
      () => 'codex',
      fakeLogger(),
      () => undefined,
      async () => undefined,
      onDisconnect,
    );

    const started = connection.ensureStarted();
    // fake timerでタイムアウトを進める前に拒否のハンドラを付けておく（付け忘れると
    // 進めた瞬間にunhandled rejectionとして先に飛んでしまう）
    const rejected = expect(started).rejects.toThrow(/応答しません/u);
    // REQUEST_TIMEOUT_MS（120秒）が経過するまでinitializeへ応答しない
    await vi.advanceTimersByTimeAsync(120_000);
    await rejected;
    expect(proc1.kill).toHaveBeenCalledTimes(1);
    // 接続断の通知経路（2点目の土台）も一度だけ呼ばれる
    expect(onDisconnect).toHaveBeenCalledTimes(1);
  });

  it('初期化失敗の後、ensureStartedを呼び直すと再度起動を試みる（壊れた接続を使い続けない）', async () => {
    const proc1 = fakeChildProcess();
    const proc2 = fakeChildProcess();
    spawnMock.mockReturnValueOnce(proc1.proc).mockReturnValueOnce(proc2.proc);
    const connection = new AppServerConnection(
      () => 'codex',
      fakeLogger(),
      () => undefined,
      async () => undefined,
    );

    const first = connection.ensureStarted();
    const firstRejected = expect(first).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(120_000);
    await firstRejected;

    // 修正前は`this.proc`が残ったままで、ここが早期returnして再起動しなかった
    const second = connection.ensureStarted();
    const id = initializeRequestId(proc2.writes);
    expect(proc2.writes.map((line) => JSON.parse(line) as unknown)).toContainEqual(
      expect.objectContaining({
        method: 'initialize',
        params: expect.objectContaining({ capabilities: { experimentalApi: true } }),
      }),
    );
    proc2.emitStdout(JSON.stringify({ jsonrpc: '2.0', id, result: {} }));
    await expect(second).resolves.toBeUndefined();

    expect(spawnMock).toHaveBeenCalledTimes(2);
  });

  it('killしたprocのexitイベントが後から届いても、onDisconnectは二重に発火しない（自己レビュー: 再入防止）', async () => {
    const proc1 = fakeChildProcess();
    spawnMock.mockReturnValueOnce(proc1.proc);
    const onDisconnect = vi.fn();
    const connection = new AppServerConnection(
      () => 'codex',
      fakeLogger(),
      () => undefined,
      async () => undefined,
      onDisconnect,
    );

    const started = connection.ensureStarted();
    const rejected = expect(started).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(120_000);
    await rejected;
    expect(onDisconnect).toHaveBeenCalledTimes(1);

    // `proc.kill()`は非同期にexitを発火させる。既にreset済みのため二度目は無視される
    proc1.emitExit(null);
    expect(onDisconnect).toHaveBeenCalledTimes(1);
  });
});

describe('AppServerConnection: 受信バッファの上限（issue #402、1点目）', () => {
  beforeEach(() => {
    spawnMock.mockReset();
  });

  it('改行を含まない出力が上限を超えて届くと、接続を切って再起動できる状態にする', async () => {
    const proc1 = fakeChildProcess();
    const proc2 = fakeChildProcess();
    spawnMock.mockReturnValueOnce(proc1.proc).mockReturnValueOnce(proc2.proc);
    const onDisconnect = vi.fn();
    const connection = new AppServerConnection(
      () => 'codex',
      fakeLogger(),
      () => undefined,
      async () => undefined,
      onDisconnect,
      TEST_MAX_LINE_BYTES,
    );

    const started = connection.ensureStarted();
    const id = initializeRequestId(proc1.writes);
    proc1.emitStdout(JSON.stringify({ jsonrpc: '2.0', id, result: {} }));
    await started;

    // 改行を一切含まない巨大な出力（診断ログの乱れ・バイナリ混入等を模す）
    proc1.proc.stdout.emit('data', Buffer.from('x'.repeat(TEST_MAX_LINE_BYTES + 1)));

    expect(proc1.kill).toHaveBeenCalledTimes(1);
    expect(onDisconnect).toHaveBeenCalledTimes(1);

    // `reset()`により`this.proc`が`undefined`へ戻るため、次の`ensureStarted()`が
    // 新しいプロセスを起動し直す（＝「切って再起動」を確かめる）
    const second = connection.ensureStarted();
    const id2 = initializeRequestId(proc2.writes);
    proc2.emitStdout(JSON.stringify({ jsonrpc: '2.0', id: id2, result: {} }));
    await expect(second).resolves.toBeUndefined();
    expect(spawnMock).toHaveBeenCalledTimes(2);
  });

  it('上限以内の出力（改行なしでも）では接続を切らない', async () => {
    const proc = fakeChildProcess();
    spawnMock.mockReturnValueOnce(proc.proc);
    const onDisconnect = vi.fn();
    const connection = new AppServerConnection(
      () => 'codex',
      fakeLogger(),
      () => undefined,
      async () => undefined,
      onDisconnect,
    );

    const started = connection.ensureStarted();
    const id = initializeRequestId(proc.writes);
    proc.emitStdout(JSON.stringify({ jsonrpc: '2.0', id, result: {} }));
    await started;

    proc.proc.stdout.emit('data', Buffer.from('x'.repeat(1024)));

    expect(proc.kill).not.toHaveBeenCalled();
    expect(onDisconnect).not.toHaveBeenCalled();
  });

  it('同じチャンクに正常な応答と上限超過の未完成行が同居しても、正常な応答は処理される（レビュー指摘・MEDIUM）', async () => {
    const proc = fakeChildProcess();
    spawnMock.mockReturnValueOnce(proc.proc);
    const onDisconnect = vi.fn();
    const connection = new AppServerConnection(
      () => 'codex',
      fakeLogger(),
      () => undefined,
      async () => undefined,
      onDisconnect,
      TEST_MAX_LINE_BYTES,
    );

    const started = connection.ensureStarted();
    const initId = initializeRequestId(proc.writes);
    proc.emitStdout(JSON.stringify({ jsonrpc: '2.0', id: initId, result: {} }));
    await started;

    // `request()`で送った要求の応答を、完成した行として先頭に置く
    const pending = connection.request('thread/fork', { threadId: 'a', lastTurnId: 'b' });
    const forkId = (JSON.parse(proc.writes.at(-1)!.trim()) as { id: number }).id;
    const responseLine = `${JSON.stringify({ jsonrpc: '2.0', id: forkId, result: { ok: true } })}
`;
    // 同じstdoutチャンクの中に、改行を含まない上限超過分（未完成行）を同居させる
    const overflowTail = 'x'.repeat(TEST_MAX_LINE_BYTES + 1);
    proc.proc.stdout.emit('data', Buffer.from(responseLine + overflowTail));

    // overflowより先にmessagesが処理されるため、正常だった応答は失敗へすり替わらない
    await expect(pending).resolves.toEqual({
      jsonrpc: '2.0',
      id: forkId,
      result: { ok: true },
    });
    // その後、上限超過分でreset()（接続断）は起きる
    expect(proc.kill).toHaveBeenCalledTimes(1);
    expect(onDisconnect).toHaveBeenCalledTimes(1);
  });

  it('通知ハンドラが同期的に例外を投げても、overflow時の後始末（切断・再起動）は行われる（レビュー指摘・LOW）', async () => {
    const proc = fakeChildProcess();
    spawnMock.mockReturnValueOnce(proc.proc);
    const onDisconnect = vi.fn();
    const connection = new AppServerConnection(
      () => 'codex',
      fakeLogger(),
      () => {
        throw new Error('boom');
      },
      async () => undefined,
      onDisconnect,
      TEST_MAX_LINE_BYTES,
    );

    const started = connection.ensureStarted();
    const initId = initializeRequestId(proc.writes);
    proc.emitStdout(JSON.stringify({ jsonrpc: '2.0', id: initId, result: {} }));
    await started;

    // 完成した通知行の直後に、改行を含まない上限超過分を同居させる
    const notifyLine = `${JSON.stringify({ jsonrpc: '2.0', method: 'some/event', params: {} })}
`;
    const overflowTail = 'x'.repeat(TEST_MAX_LINE_BYTES + 1);

    // 通知ハンドラの例外はforループ内で起きるため、receive()の外まで伝播する
    // （try/finallyは握り潰さない。ここではfinallyでの後始末だけを確かめる）
    expect(() => {
      proc.proc.stdout.emit('data', Buffer.from(notifyLine + overflowTail));
    }).toThrow('boom');

    // 例外が起きても、finally側の後始末（切断・再起動できる状態にする）は実行される
    expect(proc.kill).toHaveBeenCalledTimes(1);
    expect(onDisconnect).toHaveBeenCalledTimes(1);
  });
});

describe('AppServerConnection: 通常起動後の接続断（issue #354・2点目の土台）', () => {
  beforeEach(() => {
    spawnMock.mockReset();
  });

  it('起動成功後にプロセスが終了すると、onDisconnectが呼ばれる', async () => {
    const proc = fakeChildProcess();
    spawnMock.mockReturnValueOnce(proc.proc);
    const onDisconnect = vi.fn();
    const connection = new AppServerConnection(
      () => 'codex',
      fakeLogger(),
      () => undefined,
      async () => undefined,
      onDisconnect,
    );

    const started = connection.ensureStarted();
    const id = initializeRequestId(proc.writes);
    proc.emitStdout(JSON.stringify({ jsonrpc: '2.0', id, result: {} }));
    await started;
    expect(onDisconnect).not.toHaveBeenCalled();

    proc.emitExit(1);
    expect(onDisconnect).toHaveBeenCalledTimes(1);
  });
});

describe('AppServerConnection: 古い世代のプロセスからの通知を捨てる（issue #419、CRITICAL）', () => {
  beforeEach(() => {
    spawnMock.mockReset();
  });

  it('overflowでreset()した後、新しい接続が繋がってから古いprocのexitが遅れて届いても、新しい接続を落とさない', async () => {
    const proc1 = fakeChildProcess();
    const proc2 = fakeChildProcess();
    spawnMock.mockReturnValueOnce(proc1.proc).mockReturnValueOnce(proc2.proc);
    const onDisconnect = vi.fn();
    const connection = new AppServerConnection(
      () => 'codex',
      fakeLogger(),
      () => undefined,
      async () => undefined,
      onDisconnect,
      TEST_MAX_LINE_BYTES,
    );

    // proc1で起動し、上限超過でreset()させる（issue #402と同じ経路で古い世代を作る）
    const started = connection.ensureStarted();
    const initId1 = initializeRequestId(proc1.writes);
    proc1.emitStdout(JSON.stringify({ jsonrpc: '2.0', id: initId1, result: {} }));
    await started;
    proc1.proc.stdout.emit('data', Buffer.from('x'.repeat(TEST_MAX_LINE_BYTES + 1)));
    expect(onDisconnect).toHaveBeenCalledTimes(1);

    // 新しいプロセス（proc2）で繋ぎ直す
    const second = connection.ensureStarted();
    const initId2 = initializeRequestId(proc2.writes);
    proc2.emitStdout(JSON.stringify({ jsonrpc: '2.0', id: initId2, result: {} }));
    await second;

    // 新しい接続（proc2）越しに要求を出す。まだ応答は届いていない状態にしておく
    const pending = connection.request('thread/fork', { threadId: 'a', lastTurnId: 'b' });
    const forkId = (JSON.parse(proc2.writes.at(-1)!.trim()) as { id: number }).id;

    // 修正前は、古い世代（proc1）のexitが遅れて届くと`connected`だけを見て素通りし、
    // 新しい接続（proc2）を巻き込んでreset()してしまっていた（onDisconnectの二重発火、
    // proc2越しのpendingが「app-serverとの接続が切れました」で誤って棄却される）
    proc1.emitExit(null);

    // 古い世代からの通知は捨てられるため、onDisconnectは増えない
    expect(onDisconnect).toHaveBeenCalledTimes(1);

    // proc2越しのpendingも誤って棄却されておらず、実際の応答で正常に解決される
    proc2.emitStdout(JSON.stringify({ jsonrpc: '2.0', id: forkId, result: { ok: true } }));
    await expect(pending).resolves.toEqual({
      jsonrpc: '2.0',
      id: forkId,
      result: { ok: true },
    });
  });

  /** proc1をproc2へ繋ぎ直すところまで共通で済ませる（各テストは、その後に古い世代の通知を模す）。 */
  async function startAndSwitchToProc2(onDisconnect: () => void): Promise<{
    connection: AppServerConnection;
    proc1: ReturnType<typeof fakeChildProcess>;
    proc2: ReturnType<typeof fakeChildProcess>;
  }> {
    const proc1 = fakeChildProcess();
    const proc2 = fakeChildProcess();
    spawnMock.mockReturnValueOnce(proc1.proc).mockReturnValueOnce(proc2.proc);
    const connection = new AppServerConnection(
      () => 'codex',
      fakeLogger(),
      () => undefined,
      async () => undefined,
      onDisconnect,
      TEST_MAX_LINE_BYTES,
    );

    const started = connection.ensureStarted();
    const initId1 = initializeRequestId(proc1.writes);
    proc1.emitStdout(JSON.stringify({ jsonrpc: '2.0', id: initId1, result: {} }));
    await started;
    proc1.proc.stdout.emit('data', Buffer.from('x'.repeat(TEST_MAX_LINE_BYTES + 1)));

    const second = connection.ensureStarted();
    const initId2 = initializeRequestId(proc2.writes);
    proc2.emitStdout(JSON.stringify({ jsonrpc: '2.0', id: initId2, result: {} }));
    await second;

    return { connection, proc1, proc2 };
  }

  it("古い世代のprocの'error'が遅れて届いても、onDisconnectは増えない（レビュー指摘・MEDIUM）", async () => {
    const onDisconnect = vi.fn();
    const { proc1 } = await startAndSwitchToProc2(onDisconnect);
    expect(onDisconnect).toHaveBeenCalledTimes(1);

    proc1.proc.emit('error', new Error('古いprocが今頃エラーになった'));

    expect(onDisconnect).toHaveBeenCalledTimes(1);
  });

  it('古い世代のprocのstdinエラーが遅れて届いても、onDisconnectは増えない（レビュー指摘・MEDIUM）', async () => {
    const onDisconnect = vi.fn();
    const { proc1 } = await startAndSwitchToProc2(onDisconnect);
    expect(onDisconnect).toHaveBeenCalledTimes(1);

    proc1.proc.stdin.emit('error', new Error('EPIPE'));

    expect(onDisconnect).toHaveBeenCalledTimes(1);
  });

  it('古い世代のprocのstdout出力が遅れて届いても、新しい接続のバッファを汚さない（HIGH 1）', async () => {
    const onDisconnect = vi.fn();
    const { connection, proc1, proc2 } = await startAndSwitchToProc2(onDisconnect);
    expect(onDisconnect).toHaveBeenCalledTimes(1);

    const pending = connection.request('thread/fork', { threadId: 'a', lastTurnId: 'b' });
    const forkId = (JSON.parse(proc2.writes.at(-1)!.trim()) as { id: number }).id;

    // 古い世代（proc1）が吐き残した、改行を含まない断片が遅れて届く。修正前はこれが
    // `this.receive()`へ流れ、proc2用の`this.buffer`へ連結されて応答行を壊すか、
    // その場で再びoverflow判定を踏んでproc2を巻き込んで殺していた
    proc1.proc.stdout.emit('data', Buffer.from('stale-fragment-without-newline'));

    proc2.emitStdout(JSON.stringify({ jsonrpc: '2.0', id: forkId, result: { ok: true } }));
    await expect(pending).resolves.toEqual({
      jsonrpc: '2.0',
      id: forkId,
      result: { ok: true },
    });
    expect(onDisconnect).toHaveBeenCalledTimes(1);
  });

  it('古い世代のprocのstderr出力が遅れて届いても、ログへ出さない（HIGH 1）', async () => {
    const onDisconnect = vi.fn();
    const info = vi.fn();
    const logger: Logger = { ...fakeLogger(), info };
    const proc1 = fakeChildProcess();
    const proc2 = fakeChildProcess();
    spawnMock.mockReturnValueOnce(proc1.proc).mockReturnValueOnce(proc2.proc);
    const connection = new AppServerConnection(
      () => 'codex',
      logger,
      () => undefined,
      async () => undefined,
      onDisconnect,
      TEST_MAX_LINE_BYTES,
    );

    const started = connection.ensureStarted();
    const initId1 = initializeRequestId(proc1.writes);
    proc1.emitStdout(JSON.stringify({ jsonrpc: '2.0', id: initId1, result: {} }));
    await started;
    proc1.proc.stdout.emit('data', Buffer.from('x'.repeat(TEST_MAX_LINE_BYTES + 1)));

    const second = connection.ensureStarted();
    const initId2 = initializeRequestId(proc2.writes);
    proc2.emitStdout(JSON.stringify({ jsonrpc: '2.0', id: initId2, result: {} }));
    await second;
    info.mockClear();

    // 古い世代（proc1）の診断ログが遅れて届く。修正前はここがそのままログへ出ていた
    proc1.proc.stderr.emit('data', Buffer.from('old generation diagnostic\n'));

    expect(info).not.toHaveBeenCalled();
  });
});

describe('AppServerConnection: LOWレビュー指摘の後始末（issue #419）', () => {
  beforeEach(() => {
    spawnMock.mockReset();
  });

  it('spawn()自体が同期的に投げても、starting待ちが固定化されず再起動を試みられる', async () => {
    spawnMock.mockImplementationOnce(() => {
      throw new Error('EACCES: permission denied');
    });
    const connection = new AppServerConnection(
      () => 'codex',
      fakeLogger(),
      () => undefined,
      async () => undefined,
    );

    // 修正前は`this.starting`が失敗したPromiseのまま残り、以降の`ensureStarted()`が
    // 同じ失敗を返し続けるだけで、再度`spawn()`を試みなくなっていた
    await expect(connection.ensureStarted()).rejects.toThrow('EACCES');

    const proc = fakeChildProcess();
    spawnMock.mockReturnValueOnce(proc.proc);
    const second = connection.ensureStarted();
    const id = initializeRequestId(proc.writes);
    proc.emitStdout(JSON.stringify({ jsonrpc: '2.0', id, result: {} }));
    await expect(second).resolves.toBeUndefined();

    expect(spawnMock).toHaveBeenCalledTimes(2);
  });

  it('initialize待ち中にoverflowが起きても、同じプロセスへkillWithEscalationを二重に掛けない', async () => {
    const proc = fakeChildProcess();
    spawnMock.mockReturnValueOnce(proc.proc);
    const connection = new AppServerConnection(
      () => 'codex',
      fakeLogger(),
      () => undefined,
      async () => undefined,
      () => undefined,
      TEST_MAX_LINE_BYTES,
    );

    const started = connection.ensureStarted();
    const rejected = expect(started).rejects.toThrow();

    // `initialize`の応答がまだ無い間に、改行を含まない出力が上限を超えて届く。
    // `receive()`のoverflow処理が先にkillWithEscalation()+reset()を済ませる
    proc.proc.stdout.emit('data', Buffer.from('x'.repeat(TEST_MAX_LINE_BYTES + 1)));
    await rejected;

    // 修正前は、上のoverflow処理と`start()`のcatch節の両方がkillWithEscalation()を
    // 呼び、同じプロセスへ`kill()`が2回（3秒タイマーと`once('exit', ...)`リスナも
    // 2組）残っていた
    expect(proc.kill).toHaveBeenCalledTimes(1);
  });
});

/**
 * Issue #1106: 保留中のサーバ要求（承認カードなど）の処理が終わる前に接続が切れて張り直されると、
 * 旧要求への応答が新接続へ書かれてしまう。idは接続ごとに振り直されるため、新側が同じidで出した
 * 別の要求への回答として解釈されうる（誤承認）。
 */
describe('AppServerConnection のサーバ要求への応答（Issue #1106）', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    spawnMock.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const SERVER_REQUEST_ID = 4242;

  /** サーバからの要求1件を、応答を保留したまま受けている接続を作る。 */
  async function connectionWithPendingServerRequest(): Promise<{
    connection: AppServerConnection;
    proc1: ReturnType<typeof fakeChildProcess>;
    settle: { resolve: (value: unknown) => void; reject: (reason: Error) => void };
  }> {
    const proc1 = fakeChildProcess();
    spawnMock.mockReturnValueOnce(proc1.proc);
    let settle: { resolve: (value: unknown) => void; reject: (reason: Error) => void } | undefined;
    const connection = new AppServerConnection(
      () => 'codex',
      fakeLogger(),
      () => undefined,
      async () =>
        await new Promise<unknown>((resolve, reject) => {
          settle = { resolve, reject };
        }),
    );

    const started = connection.ensureStarted();
    proc1.emitStdout(
      JSON.stringify({ jsonrpc: '2.0', id: initializeRequestId(proc1.writes), result: {} }),
    );
    await started;

    // 承認要求が届く。`onServerRequest` は保留のまま（人の操作を待っている状態）
    proc1.emitStdout(
      JSON.stringify({
        jsonrpc: '2.0',
        id: SERVER_REQUEST_ID,
        method: 'applyPatchApproval',
        params: {},
      }),
    );
    await vi.advanceTimersByTimeAsync(0);
    if (settle === undefined) {
      throw new Error('onServerRequestが呼ばれていません');
    }
    return { connection, proc1, settle };
  }

  /** 接続を張り直す。 */
  async function reconnect(
    connection: AppServerConnection,
    proc1: ReturnType<typeof fakeChildProcess>,
  ): Promise<ReturnType<typeof fakeChildProcess>> {
    const proc2 = fakeChildProcess();
    spawnMock.mockReturnValueOnce(proc2.proc);
    proc1.emitExit(1, null);
    const restarted = connection.ensureStarted();
    proc2.emitStdout(
      JSON.stringify({ jsonrpc: '2.0', id: initializeRequestId(proc2.writes), result: {} }),
    );
    await restarted;
    return proc2;
  }

  /** 旧要求のidを含む行が書かれているか。 */
  function wroteResponseFor(writes: string[]): boolean {
    return writes.some((line) => {
      const parsed = JSON.parse(line) as { id?: unknown; method?: unknown };
      return parsed.id === SERVER_REQUEST_ID && parsed.method === undefined;
    });
  }

  it('再接続後に成功応答が出ても、新接続へは書かない', async () => {
    const { connection, proc1, settle } = await connectionWithPendingServerRequest();
    const proc2 = await reconnect(connection, proc1);

    settle.resolve({ decision: 'approved' });
    await vi.advanceTimersByTimeAsync(0);

    expect(wroteResponseFor(proc2.writes)).toBe(false);
    connection.dispose();
  });

  it('再接続後にエラー応答になっても、新接続へは書かない', async () => {
    const { connection, proc1, settle } = await connectionWithPendingServerRequest();
    const proc2 = await reconnect(connection, proc1);

    settle.reject(new Error('承認に失敗'));
    await vi.advanceTimersByTimeAsync(0);

    expect(wroteResponseFor(proc2.writes)).toBe(false);
    connection.dispose();
  });

  it('接続が切り替わっていなければ、従来どおり同じ接続へ応答を書く', async () => {
    const { connection, proc1, settle } = await connectionWithPendingServerRequest();

    settle.resolve({ decision: 'approved' });
    await vi.advanceTimersByTimeAsync(0);

    expect(wroteResponseFor(proc1.writes)).toBe(true);
    connection.dispose();
  });
});

describe('AppServerConnection: skills/extraRoots/setの再送（issue #1825）', () => {
  const extraRootsWrites = (writes: string[]): string[] =>
    writes.filter((w) => w.includes('"method":"skills/extraRoots/set"'));

  beforeEach(() => {
    spawnMock.mockReset();
    configureExtensionSkillRoots(() => ['/ext/plugin']);
  });

  afterEach(() => {
    configureExtensionSkillRoots(() => []);
  });

  it('握手前は送らず、握手後は変更のたびに送り、reset後は送らない', async () => {
    const proc = fakeChildProcess();
    spawnMock.mockReturnValueOnce(proc.proc);
    const connection = new AppServerConnection(
      () => 'codex',
      fakeLogger(),
      () => undefined,
      async () => undefined,
    );

    const started = connection.ensureStarted();
    // initializeの応答前（握手前）
    notifyExtensionSkillRootsChanged();
    expect(extraRootsWrites(proc.writes)).toHaveLength(0);

    proc.emitStdout(
      JSON.stringify({ jsonrpc: '2.0', id: initializeRequestId(proc.writes), result: {} }),
    );
    // 握手直後に1回送る（応答は待たずに数える）
    await vi.waitFor(() => expect(extraRootsWrites(proc.writes)).toHaveLength(1));
    const first = JSON.parse(extraRootsWrites(proc.writes)[0] ?? '') as {
      id: number;
      params: unknown;
    };
    expect(first.params).toEqual({ extraRoots: ['/ext/plugin/skills'] });
    proc.emitStdout(JSON.stringify({ jsonrpc: '2.0', id: first.id, result: {} }));
    await started;

    notifyExtensionSkillRootsChanged();
    await vi.waitFor(() => expect(extraRootsWrites(proc.writes)).toHaveLength(2));

    // 接続断の後は、再接続するまで送らない
    proc.emitExit(1);
    notifyExtensionSkillRootsChanged();
    await Promise.resolve();
    expect(extraRootsWrites(proc.writes)).toHaveLength(2);
  });
});

describe('AppServerConnection.restart（Issue #2427）', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    spawnMock.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('子プロセスを止めて接続断を通知し、次のensureStartedで新しい子プロセスを起動する', async () => {
    const proc1 = fakeChildProcess();
    const proc2 = fakeChildProcess();
    spawnMock.mockReturnValueOnce(proc1.proc).mockReturnValueOnce(proc2.proc);
    const onDisconnect = vi.fn();
    const connection = new AppServerConnection(
      () => 'codex',
      fakeLogger(),
      () => undefined,
      async () => undefined,
      onDisconnect,
    );
    const first = connection.ensureStarted();
    proc1.emitStdout(
      JSON.stringify({ jsonrpc: '2.0', id: initializeRequestId(proc1.writes), result: {} }),
    );
    await first;

    connection.restart();
    expect(proc1.kill).toHaveBeenCalled();
    expect(onDisconnect).toHaveBeenCalledTimes(1);
    // 古い子プロセスの遅れたexitは、新しい接続を巻き込まない
    proc1.emitExit(null, 'SIGTERM');
    expect(onDisconnect).toHaveBeenCalledTimes(1);

    const second = connection.ensureStarted();
    proc2.emitStdout(
      JSON.stringify({ jsonrpc: '2.0', id: initializeRequestId(proc2.writes), result: {} }),
    );
    await second;
    expect(spawnMock).toHaveBeenCalledTimes(2);
  });
});
