import { describe, expect, it, vi } from 'vitest';
import { ClaudeStreamSession, ControlTimeoutError } from '../../src/claude/streamSession';
import type { Logger } from '../../src/log';

const fakeLogger: Logger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  show: () => undefined,
};

interface FakeProc {
  killed: boolean;
  stdin: { write: (line: string) => void; destroyed: boolean; writable: boolean };
}

function fakeProc(written: string[]): FakeProc {
  return {
    killed: false,
    stdin: { write: (line) => written.push(line), destroyed: false, writable: true },
  };
}

/** `claudeStreamSessionReloadSkills.test.ts`と同じく、書き込みを記録するだけのプロセスを差し込む。 */
function createSession(): { session: ClaudeStreamSession; written: string[] } {
  const written: string[] = [];
  const session = new ClaudeStreamSession(
    () => 'claude',
    fakeLogger,
    () => undefined,
  );
  (session as unknown as { proc: FakeProc }).proc = fakeProc(written);
  return { session, written };
}

interface Internals {
  skillsWaiting: Map<string, unknown>;
  outgoing: Map<string, unknown>;
  configurationWaiting: Map<string, unknown>;
}

function internals(session: ClaudeStreamSession): Internals {
  return session as unknown as Internals;
}

describe('ClaudeStreamSession.readCapabilities（Issue #2404）', () => {
  it('プロセスが無ければ起動せず、確認できない旨を返す', async () => {
    const session = new ClaudeStreamSession(
      () => 'claude',
      fakeLogger,
      () => undefined,
    );
    const view = await session.readCapabilities();
    expect(view.launch.ok).toBe(false);
    expect(view.runtime.ok).toBe(false);
  });

  it('応答が無く時間切れになっても、待機とoutgoingが残らない', async () => {
    vi.useFakeTimers();
    try {
      const { session } = createSession();
      const pending = session.readCapabilities();
      expect(internals(session).skillsWaiting.size).toBe(1);
      await vi.advanceTimersByTimeAsync(10_000);
      const view = await pending;

      expect(internals(session).skillsWaiting.size).toBe(0);
      expect(internals(session).configurationWaiting.size).toBe(0);
      expect(internals(session).outgoing.size).toBe(0);
      expect(view.launch.ok).toBe(false);
      if (!view.launch.ok) {
        expect(view.launch.reason).toContain('MCPサーバーの照会が時間切れになりました');
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('reloadSkills(timeoutMs)は時間切れでundefinedを返し、待機を消す', async () => {
    vi.useFakeTimers();
    try {
      const { session } = createSession();
      const pending = session.reloadSkills(1_000);
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(pending).resolves.toBeUndefined();
      expect(internals(session).skillsWaiting.size).toBe(0);
      expect(internals(session).outgoing.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('照会の間にプロセスが入れ替わったら結果を捨てる', async () => {
    vi.useFakeTimers();
    try {
      const { session } = createSession();
      const pending = session.readCapabilities();
      (session as unknown as { proc: FakeProc }).proc = fakeProc([]);
      await vi.advanceTimersByTimeAsync(10_000);
      const view = await pending;
      expect(view.runtime.ok).toBe(false);
      if (!view.runtime.ok) {
        expect(view.runtime.reason).toContain('起動し直しました');
      }
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('ClaudeStreamSession.readCapabilities のプラグイン由来スキル（Issue #2660）', () => {
  /** 書き込まれた制御要求のうち、subtypeが一致するもののrequest_id。 */
  function requestId(written: string[], subtype: string): string {
    for (const raw of written) {
      const msg = JSON.parse(raw) as { request_id?: string; request?: { subtype?: string } };
      if (msg.request?.subtype === subtype && msg.request_id !== undefined) {
        return msg.request_id;
      }
    }
    throw new Error(`${subtype}の要求が書き込まれていない`);
  }

  function success(id: string, response: unknown): string {
    return `${JSON.stringify({
      type: 'control_response',
      response: { subtype: 'success', request_id: id, response },
    })}\n`;
  }

  it('reload_skillsで接頭辞なし・initで接頭辞付きのスキルを、使えると出す', async () => {
    const { session, written } = createSession();
    session.receive(
      `${JSON.stringify({
        type: 'system',
        subtype: 'init',
        tools: [],
        skills: ['anthropic-skills:pdf', 'a:dup', 'b:dup'],
        plugins: [],
      })}\n`,
    );
    const pending = session.readCapabilities();
    session.receive(success(requestId(written, 'mcp_status'), { mcpServers: [] }));
    session.receive(
      success(requestId(written, 'reload_skills'), {
        skills: [
          { name: 'pdf', description: 'PDF' },
          { name: 'dup', description: 'D' },
        ],
      }),
    );
    const view = await pending;

    expect(view.runtime.ok).toBe(true);
    if (!view.runtime.ok) {
      return;
    }
    const skills = view.runtime.items
      .filter((i) => i.kind === 'skill')
      .map((i) => `${i.name}=${i.state}`);
    // 別プラグインの同名（a:dup・b:dup）は候補のdupへ寄せず、dupは確認中のまま
    expect(skills).toEqual(
      expect.arrayContaining([
        'pdf=available',
        'dup=pending',
        'a:dup=available',
        'b:dup=available',
      ]),
    );
    expect(skills).not.toContain('anthropic-skills:pdf=available');
  });
});

describe('ClaudeStreamSession のモデル一覧（Issue #2427）', () => {
  function line(response: unknown): string {
    return `${JSON.stringify({
      type: 'control_response',
      response: { subtype: 'success', request_id: 'init-1', response },
    })}\n`;
  }

  it('初期化応答のmodelsを読み、getAvailableModelsとリスナーへ渡す', () => {
    const { session } = createSession();
    const seen: string[][] = [];
    session.setOnModels((models) => seen.push(models.map((m) => m.slug)));
    expect(session.getAvailableModels()).toBeUndefined();

    session.receive(
      line({
        commands: [],
        models: [
          { value: 'opus', displayName: 'Opus', supportsEffort: true },
          { value: 'haiku', displayName: 'Haiku' },
        ],
      }),
    );

    expect(session.getAvailableModels()?.map((m) => m.slug)).toEqual(['opus', 'haiku']);
    expect(seen).toEqual([['opus', 'haiku']]);
  });

  it('modelsが無い応答では一覧を変えず、リスナーも呼ばない', () => {
    const { session } = createSession();
    const listener = vi.fn();
    session.setOnModels(listener);
    session.receive(line({ commands: [] }));
    expect(session.getAvailableModels()).toBeUndefined();
    expect(listener).not.toHaveBeenCalled();
  });
});

describe('ClaudeStreamSession.switchModel（Issue #2426）', () => {
  const respond = (session: ClaudeStreamSession, response: Record<string, unknown>): void => {
    const [requestId] = [...internals(session).outgoing.keys()];
    (
      session as unknown as { handleControlResponse: (r: Record<string, unknown>) => void }
    ).handleControlResponse({ requestId, ...response });
  };

  it('CLIが受け付けるまで待つ', async () => {
    const { session, written } = createSession();
    const pending = session.switchModel('opus', 1_000);
    await vi.waitFor(() => expect(written).toHaveLength(1));
    expect(written[0]).toContain('"set_model"');
    respond(session, { ok: true });
    await expect(pending).resolves.toBe('applied');
  });

  it('CLIが断ったら、その理由で失敗する', async () => {
    const { session, written } = createSession();
    const pending = session.switchModel('opus', 1_000);
    const failed = expect(pending).rejects.toThrow('使えないモデル');
    await vi.waitFor(() => expect(written).toHaveLength(1));
    respond(session, { ok: false, error: '使えないモデル' });
    await failed;
  });

  it.each(['suspended', 'stopping'])('CLIが%sなら要求を出さず、次の起動に任せる', async (stage) => {
    const { session, written } = createSession();
    (session as unknown as { lifecycle: string }).lifecycle = stage;
    await expect(session.switchModel('opus', 1_000)).resolves.toBe('nextLaunch');
    expect(written).toEqual([]);
  });

  it('先に出したget_usageの応答を待つ間は時間切れにせず、上限を過ぎたら時間切れにする', async () => {
    vi.useFakeTimers();
    try {
      const { session, written } = createSession();
      session.refreshSessionCost();
      const pending = session.switchModel('opus', 1_000);
      // 数え直しの直前に届いても、そこから`timeoutMs`は待つ
      await vi.advanceTimersByTimeAsync(5_990);
      respond(session, { ok: true, payload: {} });
      await vi.advanceTimersByTimeAsync(900);
      respond(session, { ok: true });
      await expect(pending).resolves.toBe('applied');
      expect(written).toHaveLength(2);

      session.refreshSessionCost();
      const failed = expect(session.switchModel('opus', 1_000)).rejects.toBeInstanceOf(
        ControlTimeoutError,
      );
      await vi.advanceTimersByTimeAsync(44_900);
      expect(internals(session).configurationWaiting.size).toBe(1);
      await vi.advanceTimersByTimeAsync(100);
      await failed;
    } finally {
      vi.useRealTimers();
    }
  });

  it('応答が無ければ、断られたのとは別の例外にする', async () => {
    const { session } = createSession();
    await expect(session.switchModel('opus', 10)).rejects.toBeInstanceOf(ControlTimeoutError);
    expect(internals(session).configurationWaiting.size).toBe(0);
  });
});
