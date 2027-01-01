/** 会話ごとの、WebGPTとの議論の受付。利用者に見せてから始め、終わったらブラウザーとの接続を止める。 */
import type { Raw } from '../adapters/raw';
import { Refusal } from '../peers/mcp';
import { openPlaywright, type Browser, type OpenBrowser } from './browser';
import { Discussion, Over, quoted } from './discussion';
import { guideOf } from './guide';
import { readEndpoint, readRequest, type DiscussionRequest } from './request';

/** 操作が無いまま、接続を残しておく長さ。 */
export const IDLE_MS = 30 * 60_000;

/** 利用者に見せること。 */
export interface Proposal extends DiscussionRequest {
  /** 始める会話の題。 */
  from: string;
}
/** 利用者の設定と、画面に出すこと。 */
export interface WebGptHost {
  /** 起動中のChromeの接続先。 */
  endpoint(): string;
  /** 毎回、確認の画面で聞くか。 */
  mustConfirm(): boolean;
  /** 取り消せる通知をしばらく出す。取り消されなければtrue。出せなければ投げる。 */
  announce(proposal: Proposal, signal: AbortSignal): Promise<boolean>;
  /** 確認の画面で聞く。認めたときだけtrue。 */
  confirm(proposal: Proposal, signal: AbortSignal): Promise<boolean>;
}

interface Seat {
  /** 会話が閉じたか、議論が終わった。 */
  gone: AbortController;
  /** 始まるまでは無い。 */
  talk?: { discussion: Discussion; browser: Browser };
  timer?: NodeJS.Timeout;
}

const reasonOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export class WebGptDesk {
  private readonly seats = new Map<string, Seat>();
  /** 利用者が1度でも取り消した会話。AIがすぐ頼み直しても、通知だけでは始めない。 */
  private readonly refused = new Set<string>();
  /** 議論が、endを呼ぶ前に終わった理由。 */
  private readonly endings = new Map<string, string>();

  constructor(
    private readonly host: WebGptHost,
    private readonly openBrowser: OpenBrowser = openPlaywright,
  ) {}

  /** 始めて、進め方を返す。 */
  async start(
    { id, title }: { id: string; title: string },
    args: Raw,
    signal: AbortSignal,
  ): Promise<string> {
    const request = readRequest(args);
    const endpoint = readEndpoint(this.host.endpoint());
    if (this.seats.has(id)) {
      throw new Refusal(
        'この会話では、もう議論を始めている。続けるか、webgpt_pageのendで終えてから始める',
      );
    }
    const seat: Seat = { gone: new AbortController() };
    this.seats.set(id, seat);
    this.endings.delete(id);
    try {
      const either = AbortSignal.any([signal, seat.gone.signal]);
      await this.ask(id, { ...request, from: title }, either);
      const browser = await this.connect(id, seat, endpoint, either);
      seat.talk = { discussion: new Discussion(browser, request), browser };
      this.rest(id, seat);
      return guideOf(request);
    } catch (error) {
      this.leave(id, seat);
      throw error;
    }
  }

  /** 議論のタブを操作する。 */
  async use(id: string, args: Raw, signal: AbortSignal): Promise<string> {
    const seat = this.seats.get(id);
    if (seat?.talk === undefined) {
      throw new Refusal(
        this.endings.get(id) ??
          '議論を始めていないか、もう終えている。start_webgpt_discussionで始める',
      );
    }
    if (args['action'] === 'end') {
      this.leave(id, seat);
      return '議論を終え、ブラウザーとの接続を止めた。開いたタブは残してある。';
    }
    clearTimeout(seat.timer);
    try {
      return await seat.talk.discussion.run(args, signal);
    } catch (error) {
      if (error instanceof Over) {
        this.leave(id, seat);
        this.endings.set(id, error.message);
      }
      throw error;
    } finally {
      if (this.seats.get(id) === seat) this.rest(id, seat);
    }
  }

  /** 会話を閉じた。始める前の物は取りやめる。 */
  close(id: string): void {
    const seat = this.seats.get(id);
    if (seat !== undefined) this.leave(id, seat);
    this.endings.delete(id);
  }
  dispose(): void {
    for (const id of [...this.seats.keys()]) this.close(id);
  }

  private async ask(id: string, proposal: Proposal, signal: AbortSignal): Promise<void> {
    const mustConfirm = this.host.mustConfirm() || this.refused.has(id);
    let isAllowed: boolean;
    try {
      isAllowed =
        !signal.aborted &&
        (mustConfirm
          ? await this.host.confirm(proposal, signal)
          : await this.host.announce(proposal, signal));
    } catch (error) {
      throw new Refusal(`利用者に知らせられないので、始めていない: ${reasonOf(error)}`);
    }
    if (isAllowed && !signal.aborted) return;
    this.refused.add(id);
    throw new Refusal(
      '利用者が取り消したか、認めなかったので、始めていない。何も送っていない。利用者に改めて頼まれるまで、もう一度始めない',
    );
  }

  private async connect(
    id: string,
    seat: Seat,
    endpoint: string,
    signal: AbortSignal,
  ): Promise<Browser> {
    let browser: Browser;
    try {
      browser = await this.openBrowser(endpoint, signal, (reason) => {
        if (this.seats.get(id) !== seat || seat.talk === undefined) return;
        this.leave(id, seat);
        this.endings.set(id, `ブラウザーとの接続が切れて、議論は終わった: ${quoted(reason)}`);
      });
    } catch (error) {
      throw new Refusal(
        `Chromeにつながらないので、始めていない。拡張機能はChromeを起動しない。ChatGPTへログインしたChromeを、接続先 ${endpoint} で使えるようにするよう、利用者に頼む: ${reasonOf(error)}`,
      );
    }
    if (!signal.aborted) return browser;
    browser.stop();
    throw new Refusal('中断されたので、始めていない');
  }

  /** しばらく操作が無ければ終える。 */
  private rest(id: string, seat: Seat): void {
    clearTimeout(seat.timer);
    seat.timer = setTimeout(() => {
      this.leave(id, seat);
      this.endings.set(id, `${IDLE_MS / 60_000}分使われなかったので、議論は終わった`);
    }, IDLE_MS);
    seat.timer.unref();
  }

  private leave(id: string, seat: Seat): void {
    if (this.seats.get(id) === seat) this.seats.delete(id);
    clearTimeout(seat.timer);
    seat.gone.abort();
    seat.talk?.browser.stop();
  }
}
