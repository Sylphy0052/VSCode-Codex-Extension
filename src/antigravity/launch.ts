import type { State } from './protocol';

/**
 * 起動画面から始める会話（Issue #2653）の、使える状態になるまでの期限。
 * 通常は数秒で済む（実測は設計書14.119）。混雑や初回の更新に備えて、その約20倍待つ。
 */
export const LAUNCH_TIMEOUT_MS = 60_000;

/** 起動画面の指定。空の`model`・`mode`はCLIの既定。 */
export interface AntigravityLaunch extends Pick<State, 'model' | 'mode'> {
  /** 使える状態になったら1回だけ送る。空なら送らない。 */
  prompt: string;
  /**
   * 使えないモデル・実行モードを、VS Codeの選択欄で選び直してもらうか。`false`はブラウザーからの
   * 起動で、選び直しを求めず、操作を自動で承認する実行モードも使わない。
   */
  canChoose: boolean;
}

/** 利用者が選んでいる間は進まない期限。 */
export class LaunchDeadline {
  private timer: NodeJS.Timeout | undefined;
  private startedAt = 0;
  private isClosed = false;
  constructor(
    private remaining: number,
    private readonly expire: () => void,
  ) {
    this.resume();
  }
  private resume(): void {
    if (this.isClosed) return;
    this.startedAt = Date.now();
    this.timer = setTimeout(this.expire, this.remaining);
  }
  /** 期限を取り消す。選び直しの途中でも、後から動き出さない。 */
  clear(): void {
    this.isClosed = true;
    clearTimeout(this.timer);
  }
  async pauseWhile<T>(wait: () => Promise<T>): Promise<T> {
    clearTimeout(this.timer);
    this.remaining = Math.max(0, this.remaining - (Date.now() - this.startedAt));
    try {
      return await wait();
    } finally {
      this.resume();
    }
  }
}
