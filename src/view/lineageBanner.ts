/**
 * 会話の上部の帯（Issue #2742）。会話ごとに前のセッションの有無を1回だけ読み、画面へ送る。
 * 応答中は状態の変化が細かく届くため、会話IDが変わったときとつながりが書かれたときだけ読む。
 */
import type { McLineageTarget } from '../webview/missionControl/protocol';
import type { LineageOrigin } from './lineageOrigin';

/** 帯に出す分だけ。前のセッションの会話IDは画面に要らないので渡さない。 */
export type LineageBannerView = Pick<LineageOrigin, 'kind' | 'generation'>;

export function isLineageFocus(value: unknown): value is McLineageTarget['focus'] {
  return value === 'current' || value === 'parent';
}

interface Shown {
  sessionId: string;
  view: LineageBannerView | undefined;
  /** 読み取りの通し番号。後から始めた読み取りを、前の結果で上書きしない。 */
  run: number;
}

export class LineageBanners<TEntry extends object> {
  private readonly shown = new WeakMap<TEntry, Shown>();
  private runs = 0;

  constructor(
    private readonly read: (sessionId: string) => Promise<LineageOrigin | undefined>,
    private readonly post: (entry: TEntry, view: LineageBannerView | null) => void,
  ) {}

  /** 会話の状態が変わるたびに呼ぶ。同じ会話の間は何もしない。 */
  observe(entry: TEntry, sessionId: string | undefined): void {
    const before = this.shown.get(entry);
    if (before?.sessionId === sessionId) return;
    if (before?.view !== undefined) this.post(entry, null);
    if (sessionId === undefined) this.shown.delete(entry);
    else this.load(entry, sessionId, undefined);
  }

  /**
   * 画面の準備ができたとき。覚えている内容を送り直す。開いただけの会話は状態の変化が
   * 届かないことがあるため、まだ読んでいなければここで読む。
   */
  resend(entry: TEntry, sessionId: string | undefined): void {
    this.post(entry, this.shown.get(entry)?.view ?? null);
    this.observe(entry, sessionId);
  }

  /** つながりが書かれた会話を読み直す。引き継ぎ先は、開いた後に親の記録が書かれる。 */
  reload(entry: TEntry): void {
    const now = this.shown.get(entry);
    if (now !== undefined) this.load(entry, now.sessionId, now.view);
  }

  private load(entry: TEntry, sessionId: string, view: LineageBannerView | undefined): void {
    const run = ++this.runs;
    this.shown.set(entry, { sessionId, view, run });
    void this.read(sessionId).then((origin) => {
      if (this.shown.get(entry)?.run !== run) return;
      const next =
        origin === undefined ? undefined : { kind: origin.kind, generation: origin.generation };
      this.shown.set(entry, { sessionId, view: next, run });
      if (next !== undefined || view !== undefined) this.post(entry, next ?? null);
    });
  }
}
