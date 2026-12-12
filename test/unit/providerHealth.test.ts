import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProviderHealth } from '../../src/view/providerHealth';

function summary(indicator: string, time: string | null = '2026-12-10T00:00:00Z'): Response {
  return Response.json({ page: { updated_at: time }, status: { indicator } });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('提供元の状態（#2395）', () => {
  it.each([
    ['claude', 'https://status.claude.com'],
    ['codex', 'https://status.openai.com'],
  ] as const)('%sの最終成功と失敗理由を別々に残す', async (provider, url) => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(summary('none'))
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(summary('major', null))
      .mockResolvedValueOnce(summary('unknown'))
      .mockResolvedValueOnce(summary('critical', '2026-12-09T00:00:00Z'))
      .mockResolvedValueOnce(summary('major', '2026-12-11T00:00:00Z'));
    vi.stubGlobal('fetch', fetch);
    const health = new ProviderHealth();
    expect(await health.providerHealth(provider, false)).toEqual({
      sourceId: provider,
      officialUrl: url,
    });
    expect(fetch).not.toHaveBeenCalled();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(100);
    const first = health.providerHealth(provider, true);
    expect(health.providerHealth(provider, true)).toBe(first);
    expect(await first).toMatchObject({ incident: 'none', observedAt: 100 });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith(url + '/api/v2/summary.json', {
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
      signal: expect.any(AbortSignal),
    });
    clock.mockReturnValue(200);
    for (const fetchError of ['network', 'auth', 'time', 'format', 'stale']) {
      const failed = await health.providerHealth(provider, true);
      expect(failed).toMatchObject({
        incident: 'none',
        observedAt: 100,
        fetchedAt: 200,
        fetchError,
      });
      expect(await health.providerHealth(provider, false)).toEqual(failed);
    }
    const recovered = await health.providerHealth(provider, true);
    expect(recovered).toMatchObject({ incident: 'major', observedAt: 200 });
    expect(recovered.fetchError).toBeUndefined();
  });

  it('存在しない日付の障害を採用せず、翌月の正しい更新を受け取る', async () => {
    const health = new ProviderHealth();
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(summary('none', '2026-02-28T10:00:00Z'))
        .mockResolvedValueOnce(summary('critical', '2026-02-31T10:00:00Z'))
        .mockResolvedValueOnce(summary('minor', '2026-03-01T00:00:00+09:00')),
    );
    const first = await health.providerHealth('codex', true);
    expect(await health.providerHealth('codex', true)).toMatchObject({
      incident: 'none',
      observedAt: first.observedAt,
      fetchError: 'time',
    });
    const recovered = await health.providerHealth('codex', true);
    expect(recovered.incident).toBe('minor');
    expect(recovered.fetchError).toBeUndefined();
  });

  it('Antigravityは情報源未登録のため外部照会を行わない', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const health = new ProviderHealth();
    for (const refresh of [false, true]) {
      expect(await health.providerHealth('antigravity', refresh)).toStrictEqual({
        sourceId: 'antigravity',
        officialUrl: undefined,
        fetchError: 'noSource',
      });
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it('別の提供元の障害をタイムアウトした行に適用しない', async () => {
    const health = new ProviderHealth();
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(summary('critical')).mockRejectedValueOnce(new Error()),
    );
    vi.spyOn(AbortSignal, 'timeout')
      .mockReturnValueOnce(new AbortController().signal)
      .mockReturnValueOnce(AbortSignal.abort());
    const [claude, codex] = await Promise.all([
      health.providerHealth('claude', true),
      health.providerHealth('codex', true),
    ]);
    expect(claude.incident).toBe('critical');
    expect(codex.fetchError).toBe('timeout');
    expect(codex.incident).toBeUndefined();
    expect(codex.observedAt).toBeUndefined();
  });
});
