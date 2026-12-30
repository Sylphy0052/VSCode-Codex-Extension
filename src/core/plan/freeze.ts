/**
 * ふつうの会話で出た計画の返事を待つ間、変更を止めておく。道具を断って作業を止めるのは、CLIごとの接続部が受け持つ。
 * ここは、止まったと確かめるまで返事を待たせ、止まるまでに変わったファイルの名前を知らせる。
 */
import type { Item } from '../../shared/model';
import type { AgentEvent } from '../agent';
import { STILL_WORKING } from '../adapters/speaking';
import { changedSince } from '../changeList';
import { redact } from '../redact';
import type { ConversationMeta } from '../store';

/** 応答が終わってから、止めたコマンドの書き込みが済むのを待つ長さ。 */
export const SETTLE_MS = 1_000;
/** 応答が終わってから、残った作業が止まるのを待つ上限。接続部が先に気づいて止めるので、ふつうは使わない。 */
export const STOP_LIMIT_MS = 10_000;
const MAX_NAMES = 30;

export interface FreezeHost {
  info(): Readonly<ConversationMeta>;
  items(): Item[];
  notice(level: 'info' | 'error', text: string): void;
  /** 応答か、裏の作業が残っているか。 */
  isWorking(): boolean;
  /** CLIごと止める。その失敗の知らせで、確認をやり直す。 */
  abort(reason: string): void;
  /** このウィンドウが今も動かしているか。 */
  holdOwner(): boolean;
  /** 止まった。待たせていた返事を送れる。 */
  onStopped(): void;
}

interface Frozen {
  /** この時刻より後に変わったファイルを知らせる。 */
  since: number;
  /** 承認のツールを使わずに、本文で計画を出したか。 */
  isForgotten: boolean;
  /** 止め始めたときに、ほかの作業が動いていたか。 */
  wasWorking: boolean;
  /** 止まったと確かめている途中か。 */
  isStopping: boolean;
}

export class PlanFreeze {
  private frozen: Frozen | undefined;
  /** 止める前に届いた道具の番号と、動いているか。止めた後に始まった道具と見分ける。 */
  private known = new Map<string, boolean>();
  /** 確かめるたびに進める。前に始めた確認の結果は使わない。 */
  private round = 0;

  constructor(private readonly host: FreezeHost) {}

  get isOn(): boolean {
    return this.frozen !== undefined;
  }
  /** 止まるのを待っているか。この間は、計画への返事を送れない。 */
  get isStopping(): boolean {
    return this.frozen?.isStopping === true;
  }

  startTurn(): void {
    // 裏のコマンドは、応答をまたいで動き続ける
    this.known = new Map([...this.known].filter(([, isRunning]) => isRunning));
  }

  begin(start: Omit<Frozen, 'isStopping'>): void {
    // 続けて呼ばれたら、初めに止めた時刻から数える
    this.frozen = { ...(this.frozen ?? start), isStopping: true };
  }

  /** 次の発言を送る。CLIの側も、発言を受け取ると道具を使えるようにする。 */
  end(): void {
    this.frozen = undefined;
    this.round += 1;
  }

  /** 止めた後に始まった道具が、断られずに動いたか。 */
  isLeak({ id, status, isApproval }: Extract<AgentEvent, { type: 'tool' }>): boolean {
    if (this.frozen === undefined) this.known.set(id, status === 'running');
    // 承認のツールの始まりは、呼び出しより後に届くことがある
    if (this.frozen === undefined || isApproval === true) return false;
    return status === 'done' && !this.known.has(id);
  }

  /** 応答が終わったか、CLIを止めた。変わったファイルを確かめてから、返事を送れるようにする。 */
  async check(): Promise<void> {
    if (this.frozen === undefined) return;
    const frozen = { ...this.frozen, isStopping: true };
    this.frozen = frozen;
    this.round += 1;
    const { round } = this;
    // 止まらない作業が残れば、接続部がCLIごと止める。その失敗の知らせで、ここをやり直す
    const limit = Date.now() + STOP_LIMIT_MS;
    do {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, SETTLE_MS).unref();
      });
      if (round !== this.round) return;
      if (this.host.isWorking() && Date.now() >= limit) {
        this.host.abort(STILL_WORKING);
        return;
      }
    } while (this.host.isWorking());
    const said = await this.report(frozen);
    if (round !== this.round || !this.host.holdOwner()) return;
    this.frozen = { ...frozen, isStopping: false };
    if (said !== undefined) this.host.notice(said.level, said.text);
    this.host.onStopped();
  }

  private async report(
    frozen: Frozen,
  ): Promise<{ level: 'info' | 'error'; text: string } | undefined> {
    const { since, isForgotten, wasWorking } = frozen;
    const { base, cwd } = this.host.info();
    const when = isForgotten
      ? '計画を出す前に、この応答の間に変わったファイル'
      : '計画を出した後、作業が止まるまでの間に変わったファイル';
    try {
      const { names, isPartial } = await changedSince(since, base, this.host.items(), cwd);
      const more = names.length > MAX_NAMES ? `、ほか${names.length - MAX_NAMES}件` : '';
      const list = `${when}: ${names.slice(0, MAX_NAMES).map(redact).join('、')}${more}`;
      const unsure =
        isPartial && (isForgotten || wasWorking)
          ? `${when}のうち、コマンドが変えた分は、会話の始めの控えが無いので分からない`
          : undefined;
      if (names.length === 0) {
        return unsure === undefined ? undefined : { level: 'info', text: unsure };
      }
      return { level: 'error', text: unsure === undefined ? list : `${list}。${unsure}` };
    } catch (error) {
      const reason = redact(error instanceof Error ? error.message : String(error));
      return { level: 'error', text: `${when}を確かめられなかった: ${reason}` };
    }
  }
}
