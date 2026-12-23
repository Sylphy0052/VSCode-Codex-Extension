import { describe, expect, it } from 'vitest';
import { readMcpServerStatusCapabilities } from '../../src/codex/capabilitiesSource';
import { reconcileCapabilities } from '../../src/provider/capabilities';

describe('readMcpServerStatusCapabilities', () => {
  it('dataが無ければundefined', () => {
    expect(readMcpServerStatusCapabilities({})).toBeUndefined();
  });

  it('runtimeStatusごとに状態を決める', () => {
    const result = readMcpServerStatusCapabilities(
      {
        data: [
          { name: 'a', runtimeStatus: 'connected', tools: { t1: {}, t2: {} }, pluginId: 'p@m' },
          { name: 'b', runtimeStatus: 'disabled' },
          { name: 'c', runtimeStatus: 'starting' },
          { name: 'd', runtimeStatus: 'notStarted' },
          { name: 'e', runtimeStatus: 'authenticationRequired' },
          { name: 'f', runtimeStatus: 'failed', toolsError: 'boom' },
          { name: 'g', runtimeStatus: 'cancelled' },
          { name: 'h', runtimeStatus: null, serverInfo: { name: 'h' }, tools: { x: {} } },
          { name: 'i', runtimeStatus: null, serverInfo: null },
          { name: 'j', runtimeStatus: null, serverInfo: null, toolsError: 'startup failed' },
        ],
      },
      new Map([['b', false]]),
    );
    expect(result?.plugins).toEqual(['p@m']);
    expect(result?.candidates[0]).toEqual({
      kind: 'mcpServer',
      origin: 'plugin:p@m',
      name: 'a',
      enabled: true,
    });
    expect(result?.candidates[1]).toEqual({
      kind: 'mcpServer',
      origin: 'config',
      name: 'b',
      enabled: false,
    });
    expect(result?.observed).toEqual([
      { name: 'a', state: 'available', tools: ['t1', 't2'] },
      { name: 'b', state: 'disabled', tools: undefined },
      { name: 'c', state: 'pending', tools: undefined },
      { name: 'd', state: 'pending', tools: undefined },
      { name: 'e', state: 'failed', reason: '認証が必要です', tools: undefined },
      { name: 'f', state: 'failed', reason: 'boom', tools: undefined },
      { name: 'g', state: 'failed', reason: 'cancelled', tools: undefined },
      { name: 'h', state: 'available', tools: ['x'] },
      { name: 'i', state: 'pending', reason: '実行時の状態なし', tools: undefined },
      { name: 'j', state: 'failed', reason: 'startup failed', tools: undefined },
    ]);
  });

  it('connectedでもtoolsErrorがあれば失敗にする', () => {
    const result = readMcpServerStatusCapabilities({
      data: [
        { name: 'a', runtimeStatus: 'connected', toolsError: 'list failed', tools: { t: {} } },
      ],
    });
    expect(result?.observed[0]).toEqual({
      name: 'a',
      state: 'failed',
      reason: 'list failed',
      tools: undefined,
    });
  });

  it('同名ツールを持つ2サーバーで片方が失敗しても他方は使える', () => {
    const parsed = readMcpServerStatusCapabilities({
      data: [
        { name: 's1', runtimeStatus: 'connected', toolsError: 'x', tools: { same: {} } },
        { name: 's2', runtimeStatus: 'connected', tools: { same: {} } },
      ],
    });
    expect(parsed).toBeDefined();
    const items = reconcileCapabilities(parsed?.candidates ?? [], {
      mcpServers: { ok: true, value: parsed?.observed ?? [] },
      skills: undefined,
      plugins: undefined,
      builtinTools: undefined,
    });
    const tools = items.filter((i) => i.kind === 'tool');
    expect(tools).toEqual([{ name: 'same', origin: 's2', kind: 'tool', state: 'available' }]);
    expect(items.find((i) => i.name === 's1')?.state).toBe('failed');
    expect(items.find((i) => i.name === 's2')?.state).toBe('available');
  });
});
