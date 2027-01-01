/** Antigravityの見張りとの印のやり取り。動いたかを確かめ、計画の制限と返事待ちの印を置く。 */
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { Mode } from '../../shared/model';
import { PLAN_ALTERNATIVE } from '../plan/guide';
import { frozenFile, releasedFile, seenFile, trustedFile } from './antigravityGuard';
import { SWEEP_MS } from './speaking';

/** 見張りが動いた印を待つ長さ。印はモデルを呼ぶ前に置かれる。 */
const GUARD_WAIT_MS = 20_000;

export interface WatchHost {
  /** 会話の番号。開く前はundefined。 */
  ref(): string | undefined;
  mode(): Mode;
  fail(error: Error): void;
}

export class GuardWatch {
  private isGuarded = false;
  /** 計画への返事を待つ間、道具を全部断っているか。 */
  private isHolding = false;
  private readonly freezeMark = `${process.pid} ${randomUUID()}`;
  private freezeTimer: NodeJS.Timeout | undefined;
  private guardTimer: NodeJS.Timeout | undefined;
  /** CLIが計画などの成果物を置く場所。見張りが受け取った物を使う。 */
  private place = '';

  constructor(
    private readonly folder: string,
    private readonly host: WatchHost,
  ) {}

  get isFrozen(): boolean {
    return this.isHolding;
  }
  get artifacts(): string {
    return this.place;
  }

  /** 計画の制限は、計画の間だけ効かせる。印が無ければ止める側に倒れる。 */
  setGuard(ref: string): void {
    const mode = this.host.mode();
    const mark = (path: string, isOn: boolean): void =>
      isOn ? writeFileSync(path, '') : rmSync(path, { force: true });
    mark(releasedFile(this.folder, ref), mode !== 'plan' && mode !== 'trust');
    mark(trustedFile(this.folder, ref), mode === 'trust');
    // 返事を待つ間にウィンドウが落ちると、印が残る
    if (!this.isHolding) rmSync(frozenFile(this.folder, ref), { force: true });
  }

  /** 見張りが動いている印を待つ。フックが読み込まれないと、CLIは黙って道具を通す。 */
  watchGuard(): void {
    this.isGuarded = false;
    clearTimeout(this.guardTimer);
    rmSync(this.seen(), { force: true });
    // ほかの権限では、計画への返事を待ち始めるときに確かめる
    if (this.host.mode() !== 'plan' && this.host.mode() !== 'trust') return;
    this.guardTimer = setTimeout(() => this.requireGuard(), GUARD_WAIT_MS);
  }
  /** 印を待つのをやめる。 */
  endWatch(): void {
    clearTimeout(this.guardTimer);
  }
  /** 今の発言で、見張りが動いたか。 */
  hasGuard(): boolean {
    if (!this.isGuarded && existsSync(this.seen())) {
      this.place = readFileSync(this.seen(), 'utf8');
      this.isGuarded = this.place !== '';
    }
    return this.isGuarded;
  }
  requireGuard(): boolean {
    if (this.hasGuard()) return true;
    this.host.fail(
      new Error(
        this.host.mode() === 'trust'
          ? '道具を使う前の見張りが動かなかったので、止めた。次に送る発言は、ほかの権限を選んで続ける'
          : `計画中に変更を止める見張りが動かなかったので、止めた。${PLAN_ALTERNATIVE}`,
      ),
    );
    return false;
  }
  private seen(): string {
    return seenFile(this.folder, this.host.ref() ?? '');
  }

  freeze(): void {
    writeFileSync(this.frozen(), this.freezeMark);
    this.isHolding = true;
  }
  waitFrozen(ms: number, run: () => void): void {
    clearTimeout(this.freezeTimer);
    this.freezeTimer = setTimeout(run, ms);
    this.freezeTimer.unref();
  }
  unfreeze(): void {
    clearTimeout(this.freezeTimer);
    if (!this.isHolding) return;
    this.isHolding = false;
    rmSync(this.frozen(), { force: true });
  }
  /** 止まりかけのCLIに道具を使わせないよう、少したってから印を消す。その間に開き直した会話の印は残す。 */
  private sweepFrozen(): void {
    const [path, own] = [this.frozen(), this.freezeMark];
    this.isHolding = false;
    setTimeout(() => {
      if (existsSync(path) && readFileSync(path, 'utf8') === own) rmSync(path, { force: true });
    }, SWEEP_MS).unref();
  }
  private frozen(): string {
    return frozenFile(this.folder, this.host.ref() ?? '');
  }

  /** CLIを止める前に、待っている物を片付ける。 */
  release(): void {
    clearTimeout(this.guardTimer);
    clearTimeout(this.freezeTimer);
    if (this.isHolding) this.sweepFrozen();
  }
  /** CLIを止めた後に、見張りが動いた印を消す。 */
  forget(): void {
    if (this.host.ref() !== undefined) rmSync(this.seen(), { force: true });
  }
}
