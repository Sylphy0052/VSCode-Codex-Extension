/**
 * 会話の上部の帯（Issue #2742）。会話ごとに前のセッションの有無を1回だけ読み、画面へ送る。
 * 応答中は状態の変化が細かく届くため、会話IDが変わったときとつながりが書かれたときだけ読む。
 */
import type { McLineageTarget } from '../webview/missionControl/protocol';
import type { LineageOrigin } from './lineageOrigin';

/** 前のセッションを読む。題名は遅いことがあるため、分かった分を先に`onOrigin`へ渡せる。 */
export type LineageOriginReader = (
  sessionId: string,
  onOrigin?: (origin: LineageOrigin) => void,
) => Promise<LineageOrigin | undefined>;

export function isLineageFocus(value: unknown): value is McLineageTarget['focus'] {
  return value === 'current' || value === 'parent';
}

interface Shown {
  sessionId: string;
  view: LineageOrigin | undefined;
  /** 読み取りの通し番号。後から始めた読み取りを、前の結果で上書きしない。 */
  run: number;
  /** 読み取りに失敗した。次に画面の準備ができたときに読み直す。 */
  failed?: true;
}

export class LineageBanners<TEntry extends object> {
  private readonly shown = new WeakMap<TEntry, Shown>();
  private runs = 0;

  constructor(
    private readonly read: LineageOriginReader,
    private readonly post: (entry: TEntry, view: LineageOrigin | null) => void,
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
   * 届かないことがあるため、まだ読んでいないか、読み取りに失敗していればここで読む。
   */
  resend(entry: TEntry, sessionId: string | undefined): void {
    const now = this.shown.get(entry);
    this.post(entry, now?.view ?? null);
    if (now?.failed && now.sessionId === sessionId) this.reload(entry);
    else this.observe(entry, sessionId);
  }

  /** つながりが書かれた会話を読み直す。引き継ぎ先は、開いた後に親の記録が書かれる。 */
  reload(entry: TEntry): void {
    const now = this.shown.get(entry);
    if (now !== undefined) this.load(entry, now.sessionId, now.view);
  }

  private load(entry: TEntry, sessionId: string, view: LineageOrigin | undefined): void {
    const run = ++this.runs;
    this.shown.set(entry, { sessionId, view, run });
    const early = (origin: LineageOrigin): void => {
      // 出ている帯の題名を、読み直しの間だけ消すことはしない
      if (view !== undefined || this.shown.get(entry)?.run !== run) return;
      this.shown.set(entry, { sessionId, view: origin, run });
      this.post(entry, origin);
    };
    void this.read(sessionId, early).then(
      (next) => {
        if (this.shown.get(entry)?.run !== run) return;
        this.shown.set(entry, { sessionId, view: next, run });
        if (next !== undefined || view !== undefined) this.post(entry, next ?? null);
      },
      () => {
        // 理由は読み取り側がログに残す。出ている帯は消さない
        const now = this.shown.get(entry);
        if (now?.run !== run) return;
        this.shown.set(entry, { ...now, failed: true });
      },
    );
  }
}
