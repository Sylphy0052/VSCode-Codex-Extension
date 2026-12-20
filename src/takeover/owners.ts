/**
 * 担当CLIの交代（Issue #2428）で、どの会話が作業場所の担当かを持つ。
 *
 * 会話への送信は、画面・予約・自動返信などの経路によらずここを見て断る。担当が移った後の
 * 会話を、ウィンドウの再読み込みや履歴から開き直しても送れないよう、保存して残す。
 */

import type { TakeoverProvider } from '../webview/missionControl/takeoverProtocol';

export interface TakeoverRef {
  readonly provider: TakeoverProvider;
  readonly sessionId: string;
}

/**
 * - `held`: 交代の途中で止めている前任
 * - `receiving`: 受領を待っている後任
 * - `moved`: 担当を渡し終えた前任
 * - `void`: 受領しなかった、または担当を返した後任
 */
export type TakeoverState = 'held' | 'receiving' | 'moved' | 'void';

interface OwnerRecord {
  state: TakeoverState;
  /** 交代の相手。`moved`から担当を戻すときに使う。 */
  peer?: TakeoverRef | undefined;
}

export interface TakeoverStorage {
  get(): unknown;
  update(value: unknown): PromiseLike<void>;
}

const REFUSALS: Record<TakeoverState, string> = {
  held: '担当CLIの交代中のため、この会話には送れません。終わるか取り消すまでお待ちください',
  receiving: '引き継ぎの受領を待っているため、この会話にはまだ送れません',
  moved:
    'この会話の担当は別のCLIへ交代しました。続きは交代先の会話で行うか、Mission Controlの「担当CLIの交代」から担当を戻してください',
  void: '担当の引き継ぎが成立しなかったか、担当を返した会話のため送れません。元の会話か新しい会話を使ってください',
};

const STATES: ReadonlySet<unknown> = new Set(Object.keys(REFUSALS));

export function takeoverKey({ provider, sessionId }: TakeoverRef): string {
  return `${provider}:${sessionId}`;
}

function readRef(value: unknown): TakeoverRef | undefined {
  const ref = value as Partial<TakeoverRef> | null | undefined;
  return (ref?.provider === 'claude' ||
    ref?.provider === 'codex' ||
    ref?.provider === 'antigravity') &&
    typeof ref.sessionId === 'string'
    ? { provider: ref.provider, sessionId: ref.sessionId }
    : undefined;
}

/**
 * 保存した記録を読む。前回の起動で途中だった交代は成立していないので、前任を解放し、後任は
 * 無効にする（後任のタブは、編集を止める指定の無い状態で復元されるため）。
 */
function readRecords(value: unknown): Map<string, OwnerRecord> {
  const records = new Map<string, OwnerRecord>();
  if (!Array.isArray(value)) return records;
  for (const row of value as unknown[]) {
    if (!Array.isArray(row)) continue;
    const [key, record] = row as [unknown, Partial<OwnerRecord> | null | undefined];
    const state = record?.state;
    if (typeof key !== 'string' || !STATES.has(state) || state === 'held') continue;
    records.set(key, {
      state: state === 'receiving' ? 'void' : (state as TakeoverState),
      peer: readRef(record?.peer),
    });
  }
  return records;
}

export class TakeoverOwners {
  private readonly records: Map<string, OwnerRecord>;
  private saveFailed = false;

  constructor(
    private readonly storage: TakeoverStorage,
    private readonly onSaveError: (error: unknown) => void = () => undefined,
  ) {
    this.records = readRecords(storage.get());
  }

  state(ref: TakeoverRef): TakeoverState | undefined {
    return this.records.get(takeoverKey(ref))?.state;
  }

  peer(ref: TakeoverRef): TakeoverRef | undefined {
    return this.records.get(takeoverKey(ref))?.peer;
  }

  /** 送信を断る理由。送ってよければ`undefined`。 */
  refusal(ref: TakeoverRef): string | undefined {
    const state = this.state(ref);
    return state === undefined ? undefined : REFUSALS[state];
  }

  /** 前任を止める。既に交代に関わっている会話なら偽。 */
  hold(source: TakeoverRef): boolean {
    if (this.state(source) !== undefined) return false;
    this.set(source, { state: 'held' });
    return true;
  }

  receiving(successor: TakeoverRef): void {
    this.set(successor, { state: 'receiving' });
  }

  /** 担当を後任へ移す。途中の交代にだけ効き、二度目は偽。 */
  move(source: TakeoverRef, successor: TakeoverRef): boolean {
    if (this.state(source) !== 'held' || this.state(successor) !== 'receiving') return false;
    this.records.delete(takeoverKey(successor));
    this.set(source, { state: 'moved', peer: successor });
    return true;
  }

  /** 後任を無効にする。 */
  void(successor: TakeoverRef): void {
    this.set(successor, { state: 'void' });
  }

  /** 止めていた前任を解放する。 */
  release(source: TakeoverRef): void {
    if (this.state(source) !== 'held') return;
    this.records.delete(takeoverKey(source));
    this.save();
  }

  /** 渡した担当を前任へ戻し、後任を無効にする。 */
  takeBack(source: TakeoverRef): boolean {
    const record = this.records.get(takeoverKey(source));
    if (record?.state !== 'moved') return false;
    this.records.delete(takeoverKey(source));
    if (record.peer) this.records.set(takeoverKey(record.peer), { state: 'void' });
    this.save();
    return true;
  }

  private set(ref: TakeoverRef, record: OwnerRecord): void {
    const key = takeoverKey(ref);
    this.records.delete(key);
    this.records.set(key, record);
    this.save();
  }

  /**
   * 記録は捨てない。消すと、担当を渡した会話へまた送れてしまう（増えるのは利用者が交代した時だけ）。
   * 保存に失敗しても、このウィンドウでは記録が効くので、交代は続ける。
   * 1回の交代で何度も保存するため、失敗が続く間は最初の1回だけ知らせる。
   */
  private save(): void {
    const failed = (error: unknown): void => {
      if (this.saveFailed) return;
      this.saveFailed = true;
      this.onSaveError(error);
    };
    try {
      void Promise.resolve(this.storage.update([...this.records])).then(() => {
        this.saveFailed = false;
      }, failed);
    } catch (error) {
      failed(error);
    }
  }
}
