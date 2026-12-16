import {
  parseRoundtableRequest,
  runRoundtable,
  type RoundtablePort,
  type RoundtableRecord,
  type RoundtableRequest,
} from '../roundtable/roundtable';
import type { RoundtableSettings } from '../roundtable/transport';

/** vscodeに依存する部分。テストでは差し替える。 */
export interface RoundtableDeps {
  readSettings(): RoundtableSettings;
  confirm(request: RoundtableRequest, settings: RoundtableSettings): Promise<boolean>;
  createPort(settings: RoundtableSettings): RoundtablePort;
}

export type RoundtableNotice =
  { discussionId: string; record: RoundtableRecord } | { discussionId: string; error: string };

export type RoundtableStartResult = { ok: true } | { ok: false; error: string };

/**
 * Mission Control1枚につき1件だけ議論を持つ（Issue #2418）。開始の応答は同意の取得後に返し、
 * 議論そのものは裏で進めて記録の更新を`notify`で流す。
 */
export class RoundtableSession {
  private controller: AbortController | undefined;
  private discussionId: string | undefined;
  /** 同意を待っている間のcontroller。走り出した議論は、CLIが止まるまでrunが持ち続ける。 */
  private confirming: AbortController | undefined;

  constructor(
    private readonly deps: RoundtableDeps,
    private readonly notify: (notice: RoundtableNotice) => void,
  ) {}

  get running(): boolean {
    return this.controller !== undefined;
  }

  async start(raw: unknown): Promise<RoundtableStartResult> {
    if (this.controller !== undefined) {
      return { ok: false, error: '進行中の議論があります。終わるか取り消してから始めてください。' };
    }
    const settings = this.deps.readSettings();
    const request = parseRoundtableRequest(raw, settings.sendLimit);
    if (typeof request === 'string') return { ok: false, error: request };
    const controller = new AbortController();
    this.controller = controller;
    this.discussionId = request.discussionId;
    this.confirming = controller;
    try {
      const agreed = await this.deps.confirm(request, settings);
      if (!agreed || controller.signal.aborted) {
        this.release(controller);
        return { ok: false, error: '議論は始めませんでした。' };
      }
    } catch {
      this.release(controller);
      return { ok: false, error: '議論を始められませんでした。' };
    } finally {
      if (this.confirming === controller) this.confirming = undefined;
    }
    void this.run(request, settings, controller);
    return { ok: true };
  }

  /** 進行中の議論を止める。止める議論が無ければfalse。 */
  cancel(discussionId?: string): boolean {
    if (this.controller === undefined) return false;
    if (discussionId !== undefined && discussionId !== this.discussionId) return false;
    this.controller.abort();
    return true;
  }

  /**
   * 画面を閉じたら止める。同意のmodalを待つ間の議論はここで手放し、次の議論を始められるようにする。
   * 走り出した議論はCLIが止まってからrunが手放す（新旧の議論のCLIを重ねない）。
   */
  dispose(): void {
    this.controller?.abort();
    const confirming = this.confirming;
    if (confirming) {
      this.confirming = undefined;
      this.release(confirming);
    }
  }

  /** 画面への通知の失敗で、議論の後片付けを止めない。 */
  private post(notice: RoundtableNotice): void {
    try {
      this.notify(notice);
    } catch {
      // 画面が閉じた後などは届けられない。記録は次の通知か、議論の終了で捨てる。
    }
  }

  private release(controller: AbortController): void {
    if (this.controller === controller) {
      this.controller = undefined;
      this.discussionId = undefined;
    }
  }

  private async run(
    request: RoundtableRequest,
    settings: RoundtableSettings,
    controller: AbortController,
  ): Promise<void> {
    const { discussionId } = request;
    try {
      const record = await runRoundtable(request, this.deps.createPort(settings), {
        signal: controller.signal,
        onUpdate: (update) => this.post({ discussionId, record: update }),
      });
      this.post({ discussionId, record });
    } catch {
      this.post({ discussionId, error: '議論が途中で失敗しました。' });
    } finally {
      this.release(controller);
    }
  }
}
