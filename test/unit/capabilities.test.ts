import { describe, expect, it } from 'vitest';
import {
  buildCapabilitiesView,
  capabilityKey,
  indexCapabilities,
  launchCapabilities,
  reconcileCapabilities,
  type CapabilityCandidate,
  type CapabilityItem,
  type CapabilityList,
  type RuntimeObservation,
} from '../../src/provider/capabilities';
import {
  readCapabilitiesView,
  sanitizeCapabilitiesView,
} from '../../src/provider/capabilitiesSanitize';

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

  it('CLIが知らせない種別の候補は、指定した理由を添えて未対応にする', () => {
    const reason = 'このCLIはMCPの登録状態を知らせない（未対応）';
    const items = reconcileCapabilities(
      [
        serverA,
        { ...serverB, enabled: false },
        { kind: 'skill', origin: 'user', name: 'review', enabled: true },
      ],
      { ...none, skills: { ok: true, value: ['review'] }, unsupportedReason: reason },
    );
    expect(find(items, 'mcpServer', 'user', 'a')).toMatchObject({ state: 'unsupported', reason });
    expect(find(items, 'mcpServer', 'user', 'b')?.state).toBe('disabled');
    // 知らせが届いた種別には理由を使わない
    expect(find(items, 'skill', 'user', 'review')).toEqual({
      kind: 'skill',
      origin: 'user',
      name: 'review',
      state: 'available',
    });
  });

  it('理由を指定しなければ、知らせの無い候補は従来どおり「起動後の一覧にまだ出ていない」', () => {
    const items = reconcileCapabilities([serverA], none);
    expect(find(items, 'mcpServer', 'user', 'a')).toMatchObject({
      state: 'pending',
      reason: '起動後の一覧にまだ出ていない',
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

describe('sanitizeCapabilitiesView / readCapabilitiesView', () => {
  const list = (items: CapabilityItem[], warnings: string[] = []): CapabilityList => ({
    ok: true,
    phase: 'runtime',
    items,
    warnings,
  });

  it('改行と制御文字を除き、名前を200字・理由を500字で切る', () => {
    const view = sanitizeCapabilitiesView({
      launch: list([]),
      runtime: list([
        {
          name: `a\nb\u0000c${'x'.repeat(300)}`,
          origin: 'o\r\np',
          kind: 'skill',
          state: 'failed',
          reason: `r\n${'y'.repeat(600)}`,
        },
      ]),
      capturedAt: 1,
    });
    const item = view.runtime.ok ? view.runtime.items[0] : undefined;
    expect(item?.name.includes('\n')).toBe(false);
    expect(item?.name.includes('\u0000')).toBe(false);
    expect(item?.name.length).toBeLessThanOrEqual(201);
    expect(item?.origin).not.toMatch(/[\r\n]/);
    expect(item?.reason?.length).toBeLessThanOrEqual(501);
  });

  it('トークン状の文字列を伏せる（理由・警告・失敗理由とも）', () => {
    const token = `ghp_${'a'.repeat(36)}`;
    const view = sanitizeCapabilitiesView({
      launch: { ok: false, phase: 'launch', reason: `失敗 ${token}` },
      runtime: list(
        [{ name: 'n', origin: 'o', kind: 'mcpServer', state: 'failed', reason: token }],
        [`警告 ${token}`],
      ),
      capturedAt: 1,
    });
    expect(JSON.stringify(view)).not.toContain(token);
  });

  it('項目が500件を超えたら切り、警告を足す', () => {
    const items: CapabilityItem[] = Array.from({ length: 501 }, (_, i) => ({
      name: `n${i}`,
      origin: 'o',
      kind: 'tool',
      state: 'available',
    }));
    const view = sanitizeCapabilitiesView({
      launch: list(items),
      runtime: list([]),
      capturedAt: 1,
    });
    expect(view.launch.ok && view.launch.items).toHaveLength(500);
    expect(view.launch.ok && view.launch.warnings).toContain(
      '表示件数の上限（500件）を超えたため、一部を省きました',
    );
  });

  it('壊れた項目を捨てたら件数を警告に足し、capturedAtが不正なら全体を捨てる', () => {
    const raw = {
      launch: { ok: true, items: [{ name: 1 }], warnings: [] },
      runtime: { ok: true, items: [], warnings: [] },
      capturedAt: 5,
    };
    const view = readCapabilitiesView(raw);
    expect(view?.launch.ok && view.launch.warnings).toContain('形式が不正な項目を1件省きました');
    expect(readCapabilitiesView({ ...raw, capturedAt: 0 })).toBeUndefined();
    expect(readCapabilitiesView({ ...raw, capturedAt: Number.NaN })).toBeUndefined();
  });

  it('トークンの途中に不可視文字を挟んでも伏せる', () => {
    const token = `ghp_${'a'.repeat(18)}\u200b${'a'.repeat(18)}`;
    const view = sanitizeCapabilitiesView({
      launch: list([{ name: token, origin: 'o', kind: 'tool', state: 'available', reason: token }]),
      runtime: list([], [token]),
      capturedAt: 1,
    });
    expect(JSON.stringify(view)).not.toContain('a'.repeat(30));
  });

  it('名前が空になった項目は「（名前なし）」にする', () => {
    const view = sanitizeCapabilitiesView({
      launch: list([{ name: '\u200b\n', origin: 'o', kind: 'tool', state: 'available' }]),
      runtime: list([]),
      capturedAt: 1,
    });
    expect(view.launch.ok && view.launch.items[0]?.name).toBe('（名前なし）');
  });

  it('buildCapabilitiesViewは全部失敗で警告が空でも既定の理由を返す', () => {
    const view = buildCapabilitiesView({
      candidates: [],
      warnings: [],
      observation: none,
      capturedAt: 1,
      allFailed: true,
    });
    expect(!view.launch.ok && view.launch.reason).toBe(
      'スキル・ツールの一覧を取得できませんでした',
    );
  });
});
