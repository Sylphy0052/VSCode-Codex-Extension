/**
 * 議論（Issue #2622）の参加者へ問う口。参加者ごとに新しい会話を1つ開き、同じ会話へ続けて送る。
 *
 * 最初の発言が失敗した参加者は、もう片方のプロバイダーの新しい会話へ1回だけ置き換える。
 * `runDiscussion`は失敗した参加者をその場で離脱にするので、識別子を保ったままこの口の中で行う。
 */

import type { AskReply, DiscussionAskPort } from '../discussion/engine';
import type { Provider } from '../orchestrator/workflow';
import {
  openWithin,
  type ReadOnlySession,
  type ReadOnlyTurnResult,
} from '../readOnlySession/readOnlySession';

import type { DebateMember } from './members';

export interface DebateReplacement {
  ref: string;
  from: DebateMember;
  to: DebateMember;
  reason: string;
}

export interface DebateAskPort extends DiscussionAskPort {
  /** 参加者の今の組。 */
  memberOf(ref: string): DebateMember | undefined;
  replacements(): readonly DebateReplacement[];
  deniedCount(): number;
}

export interface DebateAskPortDeps {
  members: ReadonlyMap<string, DebateMember>;
  usable: ReadonlySet<Provider>;
  timeoutMs: number;
  open(ref: string, member: DebateMember): Promise<ReadOnlySession>;
  /** 置き換え先。無ければ`undefined`。 */
  substitute(member: DebateMember, usable: ReadonlySet<Provider>): DebateMember | undefined;
  /** 記録へ書く失敗の理由を伏せ字・短縮する。 */
  describeFailure(reason: string): string;
}

interface Seat {
  member: DebateMember;
  session: ReadOnlySession | undefined;
  answered: boolean;
}

export function createDebateAskPort(deps: DebateAskPortDeps): DebateAskPort {
  const seats = new Map<string, Seat>(
    [...deps.members].map(([ref, member]) => [
      ref,
      { member, session: undefined, answered: false },
    ]),
  );
  const opened: ReadOnlySession[] = [];
  const replaced: DebateReplacement[] = [];
  /** 途中で失敗したプロバイダー。置き換え先にしない。 */
  const failed = new Set<Provider>();

  const turn = async (
    ref: string,
    seat: Seat,
    text: string,
    signal: AbortSignal,
  ): Promise<ReadOnlyTurnResult> => {
    try {
      if (seat.session === undefined) {
        const result = await openWithin(deps.open(ref, seat.member), deps.timeoutMs, signal);
        if (result.kind === 'cancelled') {
          return { ok: false, kind: 'cancelled', reason: '会話を開くのを待つ間に取り消された' };
        }
        if (result.kind === 'timeout') {
          // 回答の`timeout`と違って`failed`で返し、置き換えの対象にする（Issue #2881）
          return {
            ok: false,
            kind: 'failed',
            reason: `会話が${deps.timeoutMs / 1000}秒以内に開かなかった`,
          };
        }
        seat.session = result.session;
        opened.push(seat.session);
      }
    } catch (error) {
      return {
        ok: false,
        kind: 'failed',
        reason: `会話を開けなかった: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    const result = await seat.session.ask(text, { timeoutMs: deps.timeoutMs, signal });
    if (result.ok) seat.answered = true;
    return result;
  };

  const toReply = (result: ReadOnlyTurnResult): AskReply =>
    result.ok
      ? { ok: true, text: result.text }
      : { ok: false, error: deps.describeFailure(result.reason) };

  return {
    async ask(ref, text, signal) {
      const seat = seats.get(ref);
      if (seat === undefined) return { ok: false, error: '参加者が見つからない' };
      const first = await turn(ref, seat, text, signal);
      // 回答の期限切れは相手が動いているので置き換えない。会話を開く処理の期限切れは、CLIの起動が
      // 固まっていて相手が動いていないので、`failed`として置き換える（Issue #2881）。
      // 答えたことのある参加者は、置き換えるとそれまでの議論を知らない会話になるので、離脱として扱う
      if (first.ok || first.kind !== 'failed' || seat.answered || signal.aborted) {
        return toReply(first);
      }
      if (replaced.some((r) => r.ref === ref)) return toReply(first);
      failed.add(seat.member.provider);
      const usable = new Set([...deps.usable].filter((provider) => !failed.has(provider)));
      const next = deps.substitute(seat.member, usable);
      if (next === undefined) return toReply(first);
      replaced.push({
        ref,
        from: seat.member,
        to: next,
        reason: deps.describeFailure(first.reason),
      });
      seat.member = next;
      seat.session = undefined;
      return toReply(await turn(ref, seat, text, signal));
    },
    memberOf: (ref) => seats.get(ref)?.member,
    replacements: () => replaced,
    deniedCount: () => opened.reduce((sum, session) => sum + session.deniedCount(), 0),
  };
}
