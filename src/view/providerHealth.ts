import type { SessionProvider } from '../orchestrator/sessionBridge';
import type { McProviderHealth } from '../webview/missionControl/protocol';

// CLI固有の稼働保証ではなく、提供元全体の公式発表を読む。
// Google Cloudの企業向けサービス一覧から一般のagyの状態は判断できない。
const sources = {
  claude: 'https://status.claude.com',
  codex: 'https://status.openai.com',
  antigravity: undefined,
} satisfies Record<SessionProvider, string | undefined>;

type Observation = Required<Pick<McProviderHealth, 'incident' | 'updatedAt' | 'observedAt'>>;
type FetchError = NonNullable<McProviderHealth['fetchError']>;

async function readSummary(officialUrl: string): Promise<Observation | FetchError> {
  const signal = AbortSignal.timeout(8000);
  try {
    const response = await fetch(officialUrl + '/api/v2/summary.json', {
      signal,
      redirect: 'error',
      credentials: 'omit',
      cache: 'no-store',
    });
    if (response.status === 401 || response.status === 403) return 'auth';
    if (!response.ok) return 'http';
    const body = (await response.json()) as {
      page?: { updated_at?: unknown };
      status?: { indicator?: unknown };
    } | null;
    const time = body?.page?.updated_at;
    if (
      typeof time !== 'string' ||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(time)
    )
      return 'time';
    const updatedAt = Date.parse(time);
    // Date.parseは2月31日などを翌月に繰り上げる。時差を適用する前の日付で確かめる。
    if (
      !Number.isFinite(updatedAt) ||
      new Date(time.slice(0, 10)).getUTCDate() !== Number(time.slice(8, 10))
    )
      return 'time';
    const indicator = body?.status?.indicator;
    if (
      indicator !== 'none' &&
      indicator !== 'minor' &&
      indicator !== 'major' &&
      indicator !== 'critical' &&
      indicator !== 'maintenance'
    )
      return 'format';
    return { updatedAt, observedAt: Date.now(), incident: indicator };
  } catch (error) {
    if (signal.aborted) return 'timeout';
    return error instanceof SyntaxError ? 'format' : 'network';
  }
}

export class ProviderHealth {
  private readonly latest = new Map<SessionProvider, McProviderHealth>();
  private readonly pending = new Map<SessionProvider, Promise<McProviderHealth>>();

  providerHealth(sourceId: SessionProvider, refresh: boolean): Promise<McProviderHealth> {
    const pending = this.pending.get(sourceId);
    if (pending) return pending;
    const officialUrl = sources[sourceId];
    const last: McProviderHealth = this.latest.get(sourceId) ?? { sourceId, officialUrl };
    if (!officialUrl) return Promise.resolve({ ...last, fetchError: 'noSource' });
    if (!refresh) return Promise.resolve(last);

    // 同じ提供元への同時要求は共有し、配信元の古いスナップショットも採用しない。
    const request = readSummary(officialUrl).then((result) => {
      const fetchedAt = Date.now();
      const next: McProviderHealth =
        typeof result === 'string'
          ? { ...last, fetchedAt, fetchError: result }
          : last.updatedAt !== undefined && result.updatedAt < last.updatedAt
            ? { ...last, fetchedAt, fetchError: 'stale' }
            : { sourceId, officialUrl, fetchedAt, ...result };
      this.latest.set(sourceId, next);
      this.pending.delete(sourceId);
      return next;
    });
    this.pending.set(sourceId, request);
    return request;
  }
}
