import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { onTestFinished } from 'vitest';
import type {
  AgentAnswer,
  AgentEvent,
  AgentProvider,
  AgentSession,
  AgentStart,
} from '../../src/core/agent';
import type { CliId, Item, Mode } from '../../src/shared/model';

export function temporaryDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agent-sessions-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export type Sent =
  | { type: 'send'; text: string; mode: Mode }
  | { type: 'answer'; requestId: string; answer: AgentAnswer };

/** CLIの代わり。出来事はテストが流し、届いた物を全部残す。 */
export class FakeProvider implements AgentProvider {
  readonly sent: Sent[] = [];
  readonly starts: AgentStart[] = [];
  delivery: 'delivered' | 'missing' | 'unknown' = 'unknown';
  /** 答えられる要求。空にすると、CLIが待つのをやめた状態になる。 */
  readonly open = new Set<string>();
  interrupts = 0;
  /** 中断を頼まれた、その場で終わりを知らせるか。 */
  endsAtOnce = false;
  stops = 0;
  failToStart: Error | undefined;

  constructor(readonly id: CliId = 'claude') {}

  start(options: AgentStart): AgentSession {
    if (this.failToStart !== undefined) throw this.failToStart;
    this.starts.push(options);
    options.onSession(`session-${this.starts.length}`);
    return {
      send: (text, mode) => void this.sent.push({ type: 'send', text, mode }),
      answer: (requestId, answer) => {
        if (!this.open.delete(requestId)) return false;
        this.sent.push({ type: 'answer', requestId, answer });
        return true;
      },
      interrupt: () => {
        this.interrupts += 1;
        if (this.endsAtOnce) this.emit({ type: 'end', interrupted: true });
      },
      stop: () => {
        this.stops += 1;
        this.open.clear();
      },
    };
  }

  /** いちばん新しいCLIから届いたことにする。 */
  emit(...events: AgentEvent[]): void {
    this.emitFrom(this.starts.length - 1, ...events);
  }
  emitFrom(run: number, ...events: AgentEvent[]): void {
    for (const event of events) {
      if ('requestId' in event) this.open.add(event.requestId);
      this.starts[run]?.emit(event);
    }
  }

  wasDelivered(): Promise<'delivered' | 'missing' | 'unknown'> {
    return Promise.resolve(this.delivery);
  }
}

export function itemsOf<K extends Item['kind']>(
  items: Item[],
  kind: K,
): Extract<Item, { kind: K }>[] {
  return items.filter((item): item is Extract<Item, { kind: K }> => item.kind === kind);
}

/** 本物ではない認証情報。検査に引っ掛からないよう、つないで作る。 */
export const FAKE_KEY = ['sk', 'ant', 'fake0123456789abcdefghij'].join('-');
