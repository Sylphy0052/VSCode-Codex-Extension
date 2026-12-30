/** 会話が、いつ作業中・返事待ちになり、いつ終わったかの記録。「全体」の時間の線は、これだけから描く。 */
import { appendFileSync, readFileSync, statSync } from 'node:fs';
import type { EndKind, FlowBar, Status } from '../shared/model';
import { isMissing } from './files';

/** 状態が変わった時刻と、変わった後の状態。how: 作業の終わり方。 */
export interface FlowMark {
  at: string;
  state: Status;
  how?: EndKind | undefined;
}

const STATES: readonly unknown[] = ['idle', 'running', 'waiting', 'failed'] satisfies Status[];
const ENDS: readonly unknown[] = ['done', 'interrupted', 'failed', 'lost'] satisfies EndKind[];

/** 線を引く状態か。 */
function isOpen(state: Status): state is FlowBar['state'] {
  return state === 'running' || state === 'waiting';
}

export class FlowBox {
  /** 変わっていないファイルを読み直さない。会話が何百件あっても、見るのは更新の印だけになる。 */
  private readonly cache = new Map<string, { stamp: string; bars: FlowBar[] }>();

  constructor(private readonly pathOf: (id: string) => string) {}

  /** 状態が変わったことを足す。線の始まりにも終わりにもならない変化は、残さない。 */
  turn(id: string, before: Status, mark: FlowMark): void {
    if (mark.state === before || !(isOpen(before) || isOpen(mark.state))) return;
    // 改行を先に書く。前の行が書きかけで終わっていても、つながって両方が壊れることが無い
    appendFileSync(this.pathOf(id), `\n${JSON.stringify(mark)}`, { mode: 0o600 });
  }

  /** 終わりが残っていない線を、動かすウィンドウが無くなった時刻で閉じる。もう閉じていれば何もしない。 */
  cut(id: string, at: string): void {
    const last = this.bars(id).at(-1);
    if (last === undefined || last.to !== undefined) return;
    this.turn(id, last.state, { at, state: 'failed', how: 'lost' });
  }

  /** 古い順の線。最後の1本だけは、まだ続いていて終わりが無いことがある。記録が無ければ空。壊れていれば投げる。 */
  bars(id: string): FlowBar[] {
    const path = this.pathOf(id);
    try {
      const { size, mtimeMs } = statSync(path);
      const stamp = `${size}:${mtimeMs}`;
      const known = this.cache.get(id);
      if (known?.stamp === stamp) return known.bars;
      const bars = toBars(parse(readFileSync(path, 'utf8')));
      this.cache.set(id, { stamp, bars });
      return bars;
    } catch (error) {
      if (isMissing(error)) return [];
      throw error;
    }
  }
}

function parse(text: string): FlowMark[] {
  return text.split('\n').flatMap((line) => {
    if (line === '') return [];
    let mark: Partial<FlowMark> | null;
    try {
      mark = JSON.parse(line) as Partial<FlowMark> | null;
    } catch (error) {
      // 書いている途中で落ちた行。その1件だけを失う
      if (error instanceof SyntaxError) return [];
      throw error;
    }
    if (!isMark(mark)) throw new Error('時間の線の記録が壊れている');
    return [mark];
  });
}
function isMark(mark: Partial<FlowMark> | null): mark is FlowMark {
  return (
    typeof mark?.at === 'string' &&
    !Number.isNaN(Date.parse(mark.at)) &&
    STATES.includes(mark.state) &&
    (mark.how === undefined || ENDS.includes(mark.how))
  );
}

function toBars(marks: FlowMark[]): FlowBar[] {
  const bars: FlowBar[] = [];
  for (const { at, state, how } of marks) {
    const last = bars.at(-1);
    const open = last?.to === undefined ? last : undefined;
    if (open?.state === state) continue;
    // PCの時計が戻っても、線の終わりを始まりより前にしない
    const time = Math.max(Date.parse(at), open?.from ?? 0);
    if (open !== undefined) {
      open.to = time;
      if (!isOpen(state)) open.how = how ?? 'done';
    }
    if (isOpen(state)) bars.push({ state, from: time });
  }
  return bars;
}
