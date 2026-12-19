/**
 * 議論（Issue #2622）の設定の読み取りと、参加者の組の決定。`vscode`に依存しない。
 */

import { CLAUDE_EFFORTS } from '../claude/types';
import { FALLBACK_EFFORTS, isEffortToken } from '../codex/modelCatalog';
import type { Provider } from '../orchestrator/workflow';

import type { DebateTier } from './types';

export interface DebateMember {
  provider: Provider;
  model: string;
  effort: string;
}

export interface DebateSettings {
  participants: readonly [DebateMember, DebateMember];
  maxRounds: number;
  turnTimeoutSeconds: number;
}

export const DEBATE_MIN_ROUNDS = 2;
export const DEBATE_MAX_ROUNDS = 5;
const DEFAULT_ROUNDS = 3;
const MIN_TIMEOUT_SECONDS = 60;
const MAX_TIMEOUT_SECONDS = 1800;
const DEFAULT_TIMEOUT_SECONDS = 600;
/** 元の参加者のeffortを置き換え先で使えないときの値。 */
export const FALLBACK_EFFORT = 'high';

/**
 * 既定の組。FableとAstraは拡張全体では扱わない（Issue #1803）が、この機能の既定値としてだけ使う
 * （2026-12-19に利用者が承認）。役割の対応表（`rolePresets.ts`）へは足さない。
 */
export const DEFAULT_DEBATE_PARTICIPANTS: readonly [DebateMember, DebateMember] = [
  { provider: 'claude', model: 'fable', effort: 'high' },
  { provider: 'codex', model: 'gpt-6.3-astra', effort: 'high' },
];

export const PROVIDER_LABEL: Readonly<Record<Provider, string>> = {
  claude: 'Claude Code',
  codex: 'Codex',
};

/** CLIの引数として安全な形だけを通す。名前が実在するかはCLIが決める。 */
export const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/[\]-]{0,99}$/u;

type Parsed<T> = { ok: true; value: T } | { ok: false; reason: string };

/** 設定の値を読む。直せない値は既定へ黙って変えず、理由を返す。 */
export function parseDebateSettings(raw: {
  participants?: unknown;
  maxRounds?: unknown;
  turnTimeoutSeconds?: unknown;
}): Parsed<DebateSettings> {
  const participants = parseParticipants(raw.participants);
  if (!participants.ok) return participants;
  const maxRounds = raw.maxRounds ?? DEFAULT_ROUNDS;
  if (!isIntegerBetween(maxRounds, DEBATE_MIN_ROUNDS, DEBATE_MAX_ROUNDS)) {
    return {
      ok: false,
      reason: `設定agent.debate.maxRoundsは${DEBATE_MIN_ROUNDS}〜${DEBATE_MAX_ROUNDS}の整数にしてください`,
    };
  }
  const turnTimeoutSeconds = raw.turnTimeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS;
  if (!isIntegerBetween(turnTimeoutSeconds, MIN_TIMEOUT_SECONDS, MAX_TIMEOUT_SECONDS)) {
    return {
      ok: false,
      reason: `設定agent.debate.turnTimeoutSecondsは${MIN_TIMEOUT_SECONDS}〜${MAX_TIMEOUT_SECONDS}の整数にしてください`,
    };
  }
  return { ok: true, value: { participants: participants.value, maxRounds, turnTimeoutSeconds } };
}

function isIntegerBetween(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

function parseParticipants(value: unknown): Parsed<readonly [DebateMember, DebateMember]> {
  if (value === undefined) return { ok: true, value: DEFAULT_DEBATE_PARTICIPANTS };
  const fail = (detail: string): { ok: false; reason: string } => ({
    ok: false,
    reason: `設定agent.debate.participantsが正しくありません（${detail}）`,
  });
  if (!Array.isArray(value) || value.length !== 2) return fail('2件を指定してください');
  const members: DebateMember[] = [];
  for (const [index, item] of (value as unknown[]).entries()) {
    const entry = (typeof item === 'object' && item !== null ? item : {}) as Record<
      string,
      unknown
    >;
    const { provider, model, effort } = entry;
    const at = `${index + 1}件目の`;
    if (provider !== 'claude' && provider !== 'codex') {
      return fail(`${at}providerはclaudeかcodexです`);
    }
    if (typeof model !== 'string' || !MODEL_RE.test(model)) {
      return fail(`${at}modelにモデル名を指定してください`);
    }
    if (typeof effort !== 'string' || !acceptsEffort(provider, effort, isEffortToken)) {
      return fail(`${at}effortが${PROVIDER_LABEL[provider]}で使えない値です`);
    }
    members.push({ provider, model, effort });
  }
  const [first, second] = members;
  if (first === undefined || second === undefined) return fail('2件を指定してください');
  return { ok: true, value: [first, second] };
}

/** Claude Codeの値は決まっている。Codexはモデルごとに違うので、判定を呼び出し側が選ぶ。 */
export function acceptsEffort(
  provider: Provider,
  effort: string,
  codexAccepts: (effort: string) => boolean,
): boolean {
  return provider === 'claude'
    ? (CLAUDE_EFFORTS as readonly string[]).includes(effort)
    : codexAccepts(effort);
}

/** 段を当てはめた組。`deep`ではモデルだけを差し替え、effortは設定のままにする。 */
export function applyTier(
  participants: readonly [DebateMember, DebateMember],
  tier: DebateTier,
  deepModels: Readonly<Record<Provider, string>>,
): readonly [DebateMember, DebateMember] {
  if (tier === 'top') return participants;
  const deepen = (member: DebateMember): DebateMember => ({
    ...member,
    model: deepModels[member.provider],
  });
  return [deepen(participants[0]), deepen(participants[1])];
}

/**
 * 使えないプロバイダーの参加者を、もう片方のプロバイダーへ置き換える。モデルは置き換え先の
 * プロバイダーの参加者の値、effortは元の参加者の値（使えなければ`high`）。
 * 置き換え先も使えないときは`undefined`。
 *
 * @param configured 段を当てはめた後の、元の組
 */
export function substituteMember(
  member: DebateMember,
  configured: readonly DebateMember[],
  tierDefaults: readonly DebateMember[],
  usable: ReadonlySet<Provider>,
): DebateMember | undefined {
  const provider: Provider = member.provider === 'claude' ? 'codex' : 'claude';
  if (!usable.has(provider)) return undefined;
  const sameProvider = (m: DebateMember): boolean => m.provider === provider;
  // 2件とも同じプロバイダーの設定では置き換え先の値が無いため、既定の組から取る
  const source = configured.find(sameProvider) ?? tierDefaults.find(sameProvider);
  if (source === undefined) return undefined;
  const effort = acceptsEffort(provider, member.effort, (e) => FALLBACK_EFFORTS.includes(e))
    ? member.effort
    : FALLBACK_EFFORT;
  return { provider, model: source.model, effort };
}

export function describeMember(member: DebateMember): string {
  return `${PROVIDER_LABEL[member.provider]} ${member.model}（effort ${member.effort}）`;
}
