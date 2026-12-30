/** ふつうの会話で、AIが計画の承認を求めた。計画を利用者へ出し、答えが決まるまで変更を止める。 */
import { randomUUID } from 'node:crypto';
import type { AgentEvent, AgentSession } from '../agent';
import type { Asks } from '../asks';
import { OTHER_OWNER } from '../owner';
import type { Talk } from '../talk';
import type { Turn } from '../turn';
import { forgottenPlan } from './forgotten';
import type { PlanFreeze } from './freeze';

const PLAN_MODE = '計画モードの間は使えない。計画モードの出し方で、計画を出す';
const FORGOTTEN =
  'AIが承認のツールを使わずに、本文で計画の承認を求めた。本文から計画を作り、答えるまで変更を止めておく';

/** 会話の側に頼むこと。 */
export interface PlanRequestHost {
  readonly talk: Talk;
  readonly asks: Asks;
  readonly turn: Turn;
  readonly freeze: PlanFreeze;
  session(): AgentSession | undefined;
  /** 動かしているのがこのウィンドウか。 */
  holdOwner(): boolean;
  onPlan(event: Extract<AgentEvent, { type: 'plan' }>): void;
}

export class PlanRequest {
  constructor(private readonly host: PlanRequestHost) {}

  /** 承認のツールで求めた。求められなければ、理由を返す。 */
  request(markdown: string): string | undefined {
    const { talk, asks, turn, freeze } = this.host;
    const session = this.host.session();
    if (turn.mode === 'plan') return PLAN_MODE;
    if (session === undefined || !this.host.holdOwner()) return OTHER_OWNER;
    // 承認のツールそのものも、動いている物に数えられている
    const running = talk.all.filter((i) => 'status' in i && i.status === 'running').length;
    const wasWorking = running > 1 || (session.backgroundCount() ?? Infinity) > 1;
    session.freeze();
    freeze.begin({ since: Date.now(), isForgotten: false, wasWorking });
    // 待っていた許可と質問は、CLIの側で断った
    asks.expire();
    this.host.onPlan({ type: 'plan', requestId: randomUUID(), markdown });
    if (turn.isActive) turn.limitStop();
    else void freeze.check();
    return undefined;
  }

  /** 承認のツールを呼び忘れて、本文で承認を求めていれば、その本文を計画にする。 */
  catchForgotten(): void {
    const { talk, turn, freeze } = this.host;
    const session = this.host.session();
    if (session === undefined || turn.mode === 'plan' || talk.isWaiting) return;
    const markdown = forgottenPlan(talk.all);
    if (markdown === undefined) return;
    session.freeze();
    freeze.begin({ since: turn.startedAt, isForgotten: true, wasWorking: true });
    talk.notice('info', FORGOTTEN);
    this.host.onPlan({ type: 'plan', requestId: randomUUID(), markdown });
    void freeze.check();
  }
}
