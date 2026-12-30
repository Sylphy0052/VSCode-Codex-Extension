/**
 * Codexで、計画への返事を待つ間、道具を断って作業を止める（0.179.0で確かめた形）。
 * フックは、会話ごとの印があれば全部の道具を断る。時間切れになるとCodexは道具を通すので、シェルだけの軽い処理にする。
 * 親の応答を中断しても、下位のエージェントと実行中のコマンドは止まらないので、別に止める。
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { list, record, text, type Raw } from './raw';
import { REPLY_WAIT_MS, STILL_WORKING, STOP_WAIT_MS, SWEEP_MS, UNGUARDED } from './speaking';

const HOOK_LIMIT_S = 60;
/** シェルとTOMLの引用符の中に置くので、英数字と空白だけにする。 */
const REASON =
  'The user has not answered the plan yet. Do not retry or use other tools. End your turn and wait.';
const DENIAL = JSON.stringify({
  hookSpecificOutput: {
    hookEventName: 'PreToolUse',
    permissionDecision: 'deny',
    permissionDecisionReason: REASON,
  },
});

export interface FreezerHost {
  call(method: string, params: Raw): Promise<Raw>;
  /** この会話と、下位のエージェントの会話。 */
  threads(): string[];
  /** 応答か、コマンドか、下位のエージェントが動いているか。 */
  isWorking(): boolean;
  /** この会話の応答を中断する。 */
  interrupt(): void;
  fail(reason: string): void;
}

export class Freezer {
  private readonly mark: string;
  private readonly command: string;
  private isFrozen = false;
  /** フックが動いたのを見たか。CLIを起動し直すたびに確かめる。 */
  private isSeen = false;
  private timer: NodeJS.Timeout | undefined;
  /** 動いている応答。鍵は会話の番号。 */
  private readonly turns = new Map<string, string>();

  constructor(
    folder: string,
    private readonly host: FreezerHost,
  ) {
    mkdirSync(folder, { recursive: true });
    this.mark = join(folder, `frozen-codex-${randomUUID()}`);
    const path = `'${this.mark.replaceAll("'", `'\\''`)}'`;
    this.command = `cat >/dev/null; if [ -e ${path} ]; then printf '%s' '${DENIAL}'; fi`;
  }

  get isOn(): boolean {
    return this.isFrozen;
  }
  /** 起動の引数。信頼の印に要る番号とハッシュを、Codexに計算させるために渡す。 */
  get args(): string[] {
    const command = JSON.stringify(this.command);
    const handler = `{type="command",command=${command},timeout=${HOOK_LIMIT_S}}`;
    return ['-c', `hooks.PreToolUse=[{hooks=[${handler}]}]`];
  }

  /** 会話を開くときに渡す、フックの設定。利用者の設定ファイルは変えない。見つからなければ渡さない。 */
  hooks(found: readonly Raw[]): Raw {
    const own = found.find((hook) => hook['command'] === this.command);
    if (own === undefined) return {};
    const handler = { type: 'command', command: this.command, timeout: HOOK_LIMIT_S };
    return {
      PreToolUse: [{ hooks: [handler] }],
      state: { [text(own['key'])]: { trusted_hash: own['currentHash'] } },
    };
  }

  /** CLIを起動し直す。 */
  reset(): void {
    this.isSeen = false;
    this.turns.clear();
  }

  watch(method: string, params: Raw): void {
    const id = text(params['threadId']);
    if (method === 'hook/completed') {
      const run = record(params['run']);
      const isOwn = run['source'] === 'sessionFlags' && run['eventName'] === 'preToolUse';
      if (isOwn && /^(?:completed|blocked)$/.test(text(run['status']))) this.isSeen = true;
    } else if (method === 'turn/started') {
      this.turns.set(id, text(record(params['turn'])['id']));
      // 下位のエージェントが、返事を待つ間に自分から始めた
      if (this.isFrozen) void this.stopAll();
    } else if (method === 'turn/completed') this.turns.delete(id);
  }

  begin(): void {
    writeFileSync(this.mark, '');
    this.isFrozen = true;
    // ツールの返事の前に中断すると、承認のツールも取り消される
    if (this.host.isWorking()) this.wait(REPLY_WAIT_MS, () => this.halt());
    else this.halt();
  }

  /** 承認のツールの返事が渡った。応答と、残っている作業を止める。 */
  halt(): void {
    if (!this.isFrozen) return;
    if (!this.isSeen && this.host.isWorking()) {
      this.host.fail(UNGUARDED);
      return;
    }
    this.host.interrupt();
    void this.stopAll();
    this.wait(STOP_WAIT_MS, () => {
      if (this.host.isWorking()) this.host.fail(STILL_WORKING);
    });
  }

  /** 次の発言を送る。 */
  end(): void {
    clearTimeout(this.timer);
    if (!this.isFrozen) return;
    rmSync(this.mark, { force: true });
    this.isFrozen = false;
  }

  /** CLIを止める。止まりかけのCLIに道具を使わせないよう、少したってから印を消す。 */
  stop(): void {
    clearTimeout(this.timer);
    if (!this.isFrozen) return;
    this.isFrozen = false;
    setTimeout(() => rmSync(this.mark, { force: true }), SWEEP_MS).unref();
  }

  private wait(ms: number, run: () => void): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(run, ms);
    this.timer.unref();
  }

  /** 終わりと重なると断られる。止まらなかった物は、後で確かめてCLIごと止める。 */
  private async stopAll(): Promise<void> {
    const { host } = this;
    await Promise.allSettled(
      [...this.turns].map(([threadId, turnId]) =>
        host.call('turn/interrupt', { threadId, turnId }),
      ),
    );
    await Promise.allSettled(
      host.threads().map(async (threadId) => {
        const { data } = await host.call('thread/backgroundTerminals/list', { threadId });
        await Promise.allSettled(
          list(data).map(({ processId }) =>
            host.call('thread/backgroundTerminals/terminate', { threadId, processId }),
          ),
        );
      }),
    );
  }
}
