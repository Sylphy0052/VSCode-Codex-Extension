import { emitRunSpan, runSpanGeneration } from './runSpanSink';
import { RunSpanRecorder, type RunObservation, type RunResult } from './runSpans';

type Fields = Record<string, unknown>;

interface AcpItem {
  readonly id: string;
  readonly kind: string;
  readonly status: string;
}

interface AcpHandlers {
  update(params: Fields): void;
  permission(params: Fields, requestId: string | number): Promise<string | undefined>;
  question?(params: Fields): Promise<unknown>;
}

const ITEM_STATUS: Readonly<Record<string, string>> = {
  pending: 'inProgress',
  in_progress: 'inProgress',
};

const fieldsOf = (value: unknown): Fields =>
  typeof value === 'object' && value !== null ? (value as Fields) : {};
const stringOf = (value: unknown): string => (typeof value === 'string' ? value : '');

/**
 * AntigravityのACPの通知を、ほかの2つのCLIと同じ記録器へ渡す（Issue #2433）。
 * ACPの会話は`ChatState`を持たないため、ツールの状態と承認・質問の待ちだけをここで組み立てる。
 * 題名・引数・出力は受け取っても保持しない。
 */
export class AcpRunSpans {
  private items: readonly AcpItem[] = [];
  private approvals: readonly { requestId: string; itemId: string; toolItemId?: string }[] = [];
  /** 応答を待っている送信の数。応答中に重ねて送った分は、同じ実行に含める */
  private pending = 0;
  private completionSeq = 0;
  private result: RunResult = 'ok';
  private waitSeq = 0;
  private readonly recorder = new RunSpanRecorder('antigravity', () => true, emitRunSpan);

  /** @param isOwn この会話に向けた通知か。別の会話の分を混ぜない */
  constructor(private readonly isOwn: (params: Fields) => boolean) {}

  begin(): void {
    if (this.pending === 0) {
      this.items = [];
      this.approvals = [];
      this.result = 'ok';
      this.observe();
    }
    this.pending++;
    this.observe();
  }

  /** `begin`ごとに1回呼ぶ。重ねた送信の結果が分かれたら、悪い方を実行の結果にする。 */
  end(result: RunResult): void {
    if (this.pending === 0) return;
    if (this.result !== 'error' && result !== 'ok') this.result = result;
    this.pending--;
    if (this.pending > 0) return;
    this.completionSeq++;
    this.observe();
  }

  /** 受け口を包む。元の処理の引数・戻り値・例外は変えない。 */
  wrap<T extends AcpHandlers>(handlers: T): T {
    const { question } = handlers;
    return {
      ...handlers,
      update: (params: Fields) => {
        this.update(params);
        handlers.update(params);
      },
      permission: (params: Fields, requestId: string | number) =>
        this.wait(params, fieldsOf(params.toolCall), () => handlers.permission(params, requestId)),
      ...(question !== undefined
        ? { question: (params: Fields) => this.wait(params, params, () => question(params)) }
        : {}),
    };
  }

  private update(params: Fields): void {
    const update = fieldsOf(params.update);
    if (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') return;
    const id = stringOf(update.toolCallId);
    if (this.pending === 0 || id === '' || !this.isOwn(params)) return;
    const previous = this.items.find((item) => item.id === id);
    // 更新には変わった項目だけが載る
    const raw = stringOf(update.status);
    const next: AcpItem = {
      id,
      kind: stringOf(update.kind) || (previous?.kind ?? ''),
      status: raw === '' ? (previous?.status ?? 'inProgress') : (ITEM_STATUS[raw] ?? raw),
    };
    this.items =
      previous === undefined
        ? [...this.items, next]
        : this.items.map((item) => (item.id === id ? next : item));
    this.observe();
  }

  private async wait<R>(params: Fields, tool: Fields, run: () => Promise<R>): Promise<R> {
    if (this.pending === 0 || !this.isOwn(params)) return run();
    const requestId = String(++this.waitSeq);
    const toolId = stringOf(tool.toolCallId);
    this.approvals = [
      ...this.approvals,
      { requestId, itemId: toolId, ...(toolId !== '' ? { toolItemId: toolId } : {}) },
    ];
    this.observe();
    try {
      return await run();
    } finally {
      this.approvals = this.approvals.filter((a) => a.requestId !== requestId);
      this.observe();
    }
  }

  private observe(): void {
    const state: RunObservation = {
      items: this.items,
      approvals: this.approvals,
      prompts: [],
      busy: this.pending > 0,
      turnFailed: this.result === 'error',
      turnCompletionSeq: this.completionSeq,
      successfulTurnSeq: this.result === 'ok' ? this.completionSeq : undefined,
    };
    this.recorder.observe(state, Date.now(), runSpanGeneration());
  }
}
