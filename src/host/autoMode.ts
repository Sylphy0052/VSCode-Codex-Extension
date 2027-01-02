/** Autoモード。設定がオンになっただけでは働かせず、利用者が画面で1回確かめてから働かせる。 */
import * as vscode from 'vscode';
import { isAutoSet, turnAutoOff } from './settings';

const CONFIRMED = 'autoMode.confirmed';
const TURN_ON = 'オンにする';

/**
 * 設定は利用者のファイルなので、AIが動かしたスクリプトでも書き換わる。スクリプトの中は審査から見えず、
 * 設定だけで働くと、AIが自分で全部の確認を外せてしまう。
 */
export class AutoMode {
  /** 設定がオンになってから、このウィンドウで聞いたか。 */
  private hasAsked = false;
  /** 画面へ最後に伝えた値。ほかのウィンドウで確かめると、知らせなしに変わる。 */
  private shown: boolean;

  constructor(
    private readonly memory: vscode.Memento,
    private readonly onChange: () => void,
  ) {
    this.shown = this.isOn();
  }

  readonly isOn = (): boolean => isAutoSet() && this.memory.get(CONFIRMED) === true;

  /** 起動したとき、設定が変わったとき、ウィンドウを手前にしたときに呼ぶ。 */
  async check(): Promise<void> {
    if (!isAutoSet()) {
      this.hasAsked = false;
      // 次にオンになったら、もう一度聞く
      if (this.memory.get(CONFIRMED) !== undefined) await this.memory.update(CONFIRMED, undefined);
    } else if (!this.isOn() && !this.hasAsked && vscode.window.state.focused) {
      this.hasAsked = true;
      await this.ask();
    }
    this.tell();
  }

  private async ask(): Promise<void> {
    const detail =
      '設定の「Agent Sessions: Auto Mode」がオンになった。権限が「確認を省く」の会話では、pushやマージも、取り消せない操作も、聞かずに実行する。自分でオンにした覚えが無ければキャンセルする。設定はオフへ戻る。';
    const answer = await vscode.window.showWarningMessage(
      'Autoモードをオンにする？',
      { modal: true, detail },
      TURN_ON,
    );
    // 聞いている間に、設定を戻したか、ほかのウィンドウで確かめた
    if (!isAutoSet() || this.isOn()) return;
    if (answer === TURN_ON) await this.memory.update(CONFIRMED, true);
    else await turnOff();
  }

  private tell(): void {
    if (this.isOn() === this.shown) return;
    this.shown = !this.shown;
    this.onChange();
  }
}

async function turnOff(): Promise<void> {
  try {
    await turnAutoOff();
  } catch {
    void vscode.window.showWarningMessage(
      '設定の「Agent Sessions: Auto Mode」をオフに書き戻せなかった。確かめていないので、Autoモードは働かない。',
    );
  }
}
