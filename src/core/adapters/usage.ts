/** 3つのCLIの利用枠（Claude Code 2.1.358・Codex 0.179.0・Antigravity 1.6.5で確かめた形）。会話は作らない。 */
import { execFile } from 'node:child_process';
import type { Usage, UsageWindow } from '../../shared/model';
import type { AntigravityOptions } from './antigravity';
import type { ClaudeOptions } from './claude';
import { askClaude } from './claudeCatalog';
import type { CodexOptions } from './codex';
import { greetCodex } from './codexHistory';
import { findCommand } from './command';
import { isRecord, list, pageOf, record, text, type Raw } from './raw';
import { withRpc } from './rpc';

const LIMIT_MS = 30_000;

const toUsage = (windows: UsageWindow[], missing: string): Usage => ({
  windows,
  readAt: new Date().toISOString(),
  ...(windows.length === 0 ? { missing } : {}),
});
const toWindow = (name: string, usedPercent: number, resetsAt: string): UsageWindow => ({
  name,
  usedPercent: Math.min(100, Math.max(0, usedPercent)),
  ...(resetsAt === '' ? {} : { resetsAt }),
});
/** 読めない枠を0件とみなすと、枠が無いように見える。 */
function numberIn(raw: Raw, ...keys: string[]): number {
  const value = keys.map((key) => raw[key]).find((each) => typeof each === 'number');
  if (typeof value !== 'number') throw new Error('利用枠の返事の形が変わっていて読めない');
  return value;
}

const CLAUDE_WINDOWS: Record<string, string> = {
  five_hour: '5時間',
  seven_day: '1週間',
  seven_day_opus: '1週間（Opus）',
  seven_day_sonnet: '1週間（Sonnet）',
  extra_usage: '追加の利用',
};

export async function usageClaude(options: ClaudeOptions, cwd: string): Promise<Usage> {
  // 使い方の傾向も頼むと、過去の会話を全部数えるので10秒以上かかる
  const [found] = await askClaude(options, cwd, [{ subtype: 'get_usage', skip_behaviors: true }]);
  return toClaudeUsage(record(found));
}

export function toClaudeUsage(found: Raw): Usage {
  if (typeof found['rate_limits_available'] !== 'boolean') {
    throw new Error('利用枠の返事の形が変わっていて読めない');
  }
  if (!found['rate_limits_available']) {
    const plan = text(found['subscription_type']);
    const now = plan === '' ? '' : `（今の契約: ${plan}）`;
    return toUsage([], `Claude Codeは、claude.aiの契約で使うときだけ利用枠を返す${now}`);
  }
  const windows = Object.entries(record(found['rate_limits'])).flatMap(([key, window]) =>
    // 契約に無い枠は空で、使わない設定の枠は無効として届く
    isRecord(window) &&
    window['is_enabled'] !== false &&
    (key in CLAUDE_WINDOWS || typeof window['utilization'] === 'number')
      ? [
          toWindow(
            CLAUDE_WINDOWS[key] ?? key,
            numberIn(window, 'utilization_precise', 'utilization'),
            text(window['resets_at']),
          ),
        ]
      : [],
  );
  return toUsage(windows, 'Claude Codeが、今は利用枠を返していない');
}

export function usageCodex(options: CodexOptions, cwd: string): Promise<Usage> {
  return withRpc({ ...options, args: ['app-server'], cwd }, async (rpc) => {
    await greetCodex(rpc);
    return toCodexUsage(await rpc.call('account/rateLimits/read', {}));
  });
}

const spanName = (minutes: number): string => {
  const [unit, name] =
    minutes % 10_080 === 0
      ? [10_080, '週間']
      : minutes % 1_440 === 0
        ? [1_440, '日']
        : minutes % 60 === 0
          ? [60, '時間']
          : [1, '分'];
  return `${minutes / unit}${name}`;
};

export function toCodexUsage(found: Raw): Usage {
  if (!isRecord(found['rateLimits'])) {
    throw new Error('利用枠の返事の形が変わっていて読めない');
  }
  const main = found['rateLimits'];
  const byId = Object.values(record(found['rateLimitsByLimitId'])).filter(isRecord);
  const limits = byId.length === 0 ? [main] : byId;
  const windows = limits.flatMap((limit) => {
    // 特定のモデルだけの枠には、名前が付く。無ければ、主な枠と見分けられるように番号を出す
    const { limitId, limitName } = limit;
    const label = limitId === main['limitId'] ? '' : text(limitName) || text(limitId);
    return [limit['primary'], limit['secondary']].filter(isRecord).map((window) => {
      const minutes = window['windowDurationMins'];
      const span = typeof minutes === 'number' && minutes > 0 ? spanName(minutes) : '期間は不明';
      const resetsAt = window['resetsAt'];
      return toWindow(
        label === '' ? span : `${label} ${span}`,
        numberIn(window, 'usedPercent'),
        typeof resetsAt === 'number' ? new Date(resetsAt * 1000).toISOString() : '',
      );
    });
  });
  return toUsage(windows, 'Codexが、今の契約では利用枠を返していない');
}

type Run = NonNullable<AntigravityOptions['run']>;
const runOnce: Run = (command, args, cwd) =>
  new Promise((resolve, reject) => {
    const options = { cwd, timeout: LIMIT_MS, maxBuffer: 10 * 1024 * 1024 };
    execFile(findCommand(command) ?? command, args, options, (error, stdout) => {
      if (error === null) resolve(stdout);
      else reject(new Error(`Antigravityが利用枠を返さなかった: ${error.message}`));
    });
  });

export async function usageAntigravity(options: AntigravityOptions, cwd: string): Promise<Usage> {
  const out = await (options.run ?? runOnce)(options.command(), ['usage', '--json'], cwd);
  let found: unknown;
  try {
    found = JSON.parse(out);
  } catch {
    throw new Error('利用枠の返事の形が変わっていて読めない');
  }
  return toAntigravityUsage(record(found));
}

const ANTIGRAVITY_SPANS: Record<string, string> = { weekly: '1週間', '5h': '5時間' };
export function toAntigravityUsage(found: Raw): Usage {
  const groups = pageOf(record(record(found['command'])['data']), 'groups');
  const windows = groups.flatMap((group) =>
    list(group['buckets']).map((bucket) => {
      const span = text(bucket['window']);
      const name = ANTIGRAVITY_SPANS[span] ?? (span || text(bucket['name']));
      return toWindow(
        `${text(group['name'])} ${name}`.trim(),
        (1 - numberIn(bucket, 'remaining_fraction')) * 100,
        text(bucket['reset_time']),
      );
    }),
  );
  return toUsage(windows, 'Antigravityが、今は利用枠を返していない');
}
