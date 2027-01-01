/**
 * 利用者が事前に許した範囲の公開（push・PRの作成・マージ）を、聞かずに通してよいかを確かめる。
 *
 * 通すのは、コマンド全体が決めた書き方に収まり、行き先と送る中身の両方を確かめられたときだけ。
 * 時間切れ、失敗、読めない物は、全部利用者に聞く。
 * 見えない物は、スクリプトや`ssh`の先の公開と、確かめてから動くまでの間の変更。
 */
import type { Action, Verdict } from '../review/review';
import { findAllowed, whyNotAllowed, type Allowed, type Facts } from './allowed';
import { Desk, Unsure } from './desk';
import { flagsOf, inspectForge, isForgeDeal, namedRepository, refuseAround } from './forge';
import { isOn } from './flags';
import { isOnlyPublishing, readForm, type Deal } from './form';
import { isPlain } from './plain';
import { inspectPush, refuseSettings, remoteOf } from './push';

/** 確かめるのにかける時間の上限。 */
const LIMIT_MS = 10_000;
const LATE = `${LIMIT_MS / 1000}秒では、行き先を確かめ終わらない`;
const AGAIN = 'それでも同じコマンドをもう一度実行すると、利用者に聞く。';
const SPLIT =
  'pushとPRの作成とマージは、1つずつ、ほかの操作と分けて実行する（`cd 場所 &&`・`| tail`・`| grep 語`・`echo`・`gh pr view`などは付けてよい）。一緒に書いてある物: ';
const NO_ADMIN = '`--admin`を付けずにマージする。';

const show = ({ repository, branches }: Facts): string => `${repository}の${branches.join('、')}`;

/** 1つの公開の操作を確かめる手順。 */
interface Plan {
  repository: string;
  /** 直せば通せる形なら、直し方。 */
  fix?: string;
  inspect(): Promise<Facts[]>;
}

export class Publishing {
  /** 直し方を返したコマンドと、動く場所。同じ物がまた来たら、利用者に聞く。 */
  private readonly told = new Set<string>();

  constructor(private readonly allowed: () => readonly Allowed[]) {}

  /**
   * 聞く理由が公開だけなら、許した範囲かを確かめる手を付ける。atは、操作に書いていないときの動く場所。
   * 利用者が許したときに囲いの外で動かしてよいかも、ここで決める。
   */
  offer(action: Action, verdict: Verdict, at: string): Verdict {
    if (action.kind !== 'command' || verdict.how !== 'ask' || verdict.publishing !== 'only') {
      return verdict;
    }
    const { command } = action;
    const here = action.at ?? at;
    if (this.allowed().length === 0 && !isOnlyPublishing(command, here)) return verdict;
    return { ...verdict, confirm: (signal) => this.confirm(command, here, verdict, signal) };
  }

  private async confirm(
    command: string,
    at: string,
    { reason, publishing }: Extract<Verdict, { how: 'ask' }>,
    gone: AbortSignal,
  ): Promise<Verdict> {
    const more = publishing === undefined ? {} : { publishing };
    let canLeave = false;
    const ask = (why?: string): Verdict => ({
      ...{ how: 'ask', reason: why === undefined ? reason : `${reason}、${why}` },
      ...more,
      ...(canLeave ? { canLeave } : {}),
    });
    const late = AbortSignal.timeout(LIMIT_MS);
    const done = new AbortController();
    const signal = AbortSignal.any([late, done.signal, gone]);
    try {
      if (isOnlyPublishing(command, at)) {
        await this.refuseHidden(command, at, signal);
        canLeave = true;
      }
      if (this.allowed().length === 0) return ask();
      const found = await this.inspect(command, at, signal);
      if (late.aborted) return ask(LATE);
      if (found === undefined) return ask();
      if ('fix' in found) return this.fixOrAsk(`${at}\n${command}`, found.fix, ask);
      const { facts } = found;
      // 待つ間に設定が変わっていれば、新しい方で決める
      const why = facts.flatMap((each) => whyNotAllowed(this.allowed(), each) ?? [])[0];
      if (why !== undefined || facts.length === 0) return ask(why);
      const to = facts.map(show).join('、');
      return { ...{ how: 'allow', waived: reason, to }, ...more, canLeave: true };
    } catch (error) {
      if (late.aborted) return ask(LATE);
      return ask(error instanceof Unsure ? error.message : '行き先か中身を確かめられない');
    } finally {
      // 1つが失敗したら、並べて動かしたほかの問い合わせも止める
      done.abort();
    }
  }

  /** 公開と一緒に、リポジトリの側で決めた別のコマンドが動きうるなら断る。利用者が見る文には、それが出ない。 */
  private async refuseHidden(command: string, at: string, signal: AbortSignal): Promise<void> {
    for (const deal of readForm(command, at).deals) {
      const desk = new Desk(deal.at, signal);
      await refuseSettings(desk);
      if (isForgeDeal(deal)) await refuseAround(desk, deal.tool);
    }
  }

  /** 行き先を調べる。直させる物なら、その文。許していないリポジトリなら、どこへもつながずundefined。 */
  private async inspect(
    command: string,
    at: string,
    signal: AbortSignal,
  ): Promise<{ facts: Facts[] } | { fix: string } | undefined> {
    const { deals, others } = readForm(command, at);
    const plans: Plan[] = [];
    for (const deal of deals) {
      const plan = await this.plan(deal, signal);
      if (plan === undefined) return undefined;
      plans.push(plan);
    }
    const [plan, ...rest] = plans;
    const [deal] = deals;
    if (plan === undefined || deal === undefined) throw new Unsure('公開の操作の形を読めない');
    const isSplit = others.length + rest.length > 0;
    const fix = isSplit
      ? `${SPLIT}${[...others, ...rest.map(() => '別の公開')].join('、')}。`
      : plan.fix;
    if (fix !== undefined) return { fix };
    // 審査の読み方がシェルとずれていても、ここで止まる
    if (!isPlain(command)) throw new Unsure('決めた書き方に収まらないので、確かめられない');
    return { facts: await plan.inspect() };
  }

  private fixOrAsk(key: string, fix: string, ask: (why: string) => Verdict): Verdict {
    if (this.told.has(key)) return ask('直し方を返した後に、同じコマンドが来た');
    this.told.add(key);
    return { how: 'deny', reason: `${fix}${AGAIN}` };
  }

  /** 許したリポジトリでなければundefined。 */
  private async plan(deal: Deal, signal: AbortSignal): Promise<Plan | undefined> {
    const desk = new Desk(deal.at, signal);
    if (!isForgeDeal(deal)) {
      const remote = await remoteOf(desk, deal.args);
      const repository = findAllowed(this.allowed(), 'push', remote.repository);
      if (repository === undefined) return undefined;
      const inspect = async () => [(await inspectPush(desk, deal.args, remote)).facts];
      return { repository, inspect };
    }
    const flags = flagsOf(deal);
    const given = await namedRepository(desk, deal, flags);
    const repository = findAllowed(this.allowed(), deal.deed, given);
    if (repository === undefined) return undefined;
    const isAdmin = isOn(flags, 'admin');
    return {
      ...{ repository, ...(isAdmin ? { fix: NO_ADMIN } : {}) },
      inspect: () => inspectForge(desk, deal, flags, repository),
    };
  }
}
