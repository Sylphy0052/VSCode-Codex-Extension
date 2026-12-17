import { describe, expect, it } from 'vitest';
import {
  capabilityKey,
  indexCapabilities,
  launchCapabilities,
  reconcileCapabilities,
  type CapabilityCandidate,
  type CapabilityItem,
  type RuntimeObservation,
} from '../../src/provider/capabilities';

const none: RuntimeObservation = {
  mcpServers: undefined,
  skills: undefined,
  plugins: undefined,
  builtinTools: undefined,
};

function find(
  items: readonly CapabilityItem[],
  kind: CapabilityItem['kind'],
  origin: string,
  name: string,
): CapabilityItem | undefined {
  return items.find((i) => i.kind === kind && i.origin === origin && i.name === name);
}

const serverA: CapabilityCandidate = {
  kind: 'mcpServer',
  origin: 'user',
  name: 'a',
  enabled: true,
};
const serverB: CapabilityCandidate = {
  kind: 'mcpServer',
  origin: 'user',
  name: 'b',
  enabled: true,
};

describe('launchCapabilities', () => {
  it('有効な候補は接続前の確認中、無効な候補は無効として出す', () => {
    const items = launchCapabilities([serverA, { ...serverB, enabled: false }]);
    expect(find(items, 'mcpServer', 'user', 'a')?.state).toBe('pending');
    expect(find(items, 'mcpServer', 'user', 'b')?.state).toBe('disabled');
  });

  it('同名でも提供元が違うskillは別の項目にする', () => {
    const items = launchCapabilities([
      { kind: 'skill', origin: 'user', name: 'review', enabled: true },
      { kind: 'skill', origin: 'project', name: 'review', enabled: false },
    ]);
    expect(items).toHaveLength(2);
    expect(find(items, 'skill', 'user', 'review')?.state).toBe('pending');
    expect(find(items, 'skill', 'project', 'review')?.state).toBe('disabled');
  });
});

describe('reconcileCapabilities', () => {
  it('同名ツールを出す2つのサーバーの片方だけ無効にしても、提供元ごとに状態が分かれる', () => {
    const items = reconcileCapabilities([serverA, { ...serverB, enabled: false }], {
      ...none,
      mcpServers: {
        ok: true,
        value: [
          { name: 'a', state: 'available', tools: ['search'] },
          { name: 'b', state: 'disabled', tools: undefined },
        ],
      },
    });
    expect(find(items, 'tool', 'a', 'search')?.state).toBe('available');
    expect(find(items, 'tool', 'b', 'search')).toBeUndefined();
    expect(find(items, 'mcpServer', 'user', 'b')?.state).toBe('disabled');
  });

  it('同名ツールの片方のサーバーで照会が失敗しても、もう片方のツールは使えるまま', () => {
    const items = reconcileCapabilities([serverA, serverB], {
      ...none,
      mcpServers: {
        ok: true,
        value: [
          { name: 'a', state: 'available', tools: ['search'] },
          { name: 'b', state: 'failed', reason: 'tools/list timed out', tools: undefined },
        ],
      },
    });
    expect(find(items, 'tool', 'a', 'search')?.state).toBe('available');
    expect(find(items, 'mcpServer', 'user', 'b')).toMatchObject({
      state: 'failed',
      reason: 'tools/list timed out',
    });
  });

  it('MCPの照会全体が失敗したら、有効な候補は失敗、無効な候補は無効のまま', () => {
    const items = reconcileCapabilities([serverA, { ...serverB, enabled: false }], {
      ...none,
      mcpServers: { ok: false, reason: 'CLIが応答しない' },
    });
    expect(find(items, 'mcpServer', 'user', 'a')).toMatchObject({
      state: 'failed',
      reason: 'CLIが応答しない',
    });
    expect(find(items, 'mcpServer', 'user', 'b')?.state).toBe('disabled');
  });

  it('起動後の通知が無いサーバーは確認中、候補に無いサーバーは提供元mcpで出す', () => {
    const items = reconcileCapabilities([serverA], {
      ...none,
      mcpServers: { ok: true, value: [{ name: 'extra', state: 'pending', tools: undefined }] },
    });
    expect(find(items, 'mcpServer', 'user', 'a')?.state).toBe('pending');
    expect(find(items, 'mcpServer', 'mcp', 'extra')?.state).toBe('pending');
  });

  it('skillは起動後の名前と照合し、同名の候補はどの提供元も使えるとする', () => {
    const items = reconcileCapabilities(
      [
        { kind: 'skill', origin: 'user', name: 'review', enabled: true },
        { kind: 'skill', origin: 'project', name: 'review', enabled: true },
        { kind: 'skill', origin: 'user', name: 'gone', enabled: true },
      ],
      { ...none, skills: { ok: true, value: ['review', 'surprise'] } },
    );
    expect(find(items, 'skill', 'user', 'review')?.state).toBe('available');
    expect(find(items, 'skill', 'project', 'review')?.state).toBe('available');
    expect(find(items, 'skill', 'user', 'gone')?.state).toBe('pending');
    expect(find(items, 'skill', 'unknown', 'surprise')?.state).toBe('available');
  });

  it('skillの照会が失敗してもMCPの結果は残る', () => {
    const items = reconcileCapabilities(
      [serverA, { kind: 'skill', origin: 'user', name: 'review', enabled: true }],
      {
        ...none,
        mcpServers: { ok: true, value: [{ name: 'a', state: 'available', tools: ['t'] }] },
        skills: { ok: false, reason: 'reload_skillsが失敗' },
      },
    );
    expect(find(items, 'skill', 'user', 'review')?.state).toBe('failed');
    expect(find(items, 'tool', 'a', 't')?.state).toBe('available');
  });

  it('組み込みツールとpluginは候補が無くても出す', () => {
    const items = reconcileCapabilities([], {
      ...none,
      builtinTools: { ok: true, value: ['Bash'] },
      plugins: { ok: true, value: ['dev-bundle'] },
    });
    expect(find(items, 'tool', 'builtin', 'Bash')?.state).toBe('available');
    expect(find(items, 'plugin', 'plugin', 'dev-bundle')?.state).toBe('available');
  });
});

describe('indexCapabilities', () => {
  it('種別・提供元・名前のどれかが違えば別のキーになる', () => {
    const base: CapabilityItem = { kind: 'tool', origin: 'a', name: 'x', state: 'available' };
    const index = indexCapabilities([
      base,
      { ...base, origin: 'b' },
      { ...base, kind: 'skill' },
      { ...base, state: 'failed' },
    ]);
    expect(index.size).toBe(3);
    expect(index.get(capabilityKey(base))?.state).toBe('available');
  });
});
