/** Autoモード。設定がオンになっただけでは働かせず、利用者が画面で1回確かめてから働かせる。 */
import * as vscode from 'vscode';
import { isAutoSet, turnAutoOff } from './settings';

const CONFIRMED = 'autoMode.confirmed';
const TURN_ON = 'オンにする';
const TURN_OFF = 'オフに戻す';
/** 確かめた印を見直す間隔。ほかのウィンドウで変わっても、知らせは届かない。 */
export const RECHECK_MS = 2_000;

/**
 * 設定は利用者のファイルなので、AIが動かしたスクリプトでも書き換わる。スクリプトの中は審査から見えず、
 * 設定だけで働くと、AIが自分で全部の確認を外せてしまう。
 */
export class AutoMode {
  /** このウィンドウで働いているか。変えたら必ず画面を描き直し、表示と実際の動きをずらさない。 */
  private isActive = false;
  /** 設定がオンになってから、このウィンドウで聞いたか。 */
  private hasAsked = false;
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly memory: vscode.Memento,
    private readonly onChange: () => void,
  ) {}

  /** 画面の表示と、聞くかどうかの判定の両方が読む。 */
  readonly isOn = (): boolean => this.isActive && isAutoSet();

  /** 起動したとき、設定が変わったとき、ウィンドウを手前にしたときに呼ぶ。 */
  async check(): Promise<void> {
    if (!isAutoSet()) {
      this.hasAsked = false;
      // 次にオンになったら、もう一度聞く
      if (this.memory.get(CONFIRMED) !== undefined) void this.memory.update(CONFIRMED, undefined);
    } else if (!this.isConfirmed() && !this.hasAsked && vscode.window.state.focused) {
      this.hasAsked = true;
      await this.ask();
    }
    this.follow();
  }

  dispose(): void {
    clearTimeout(this.timer);
  }

  private isConfirmed(): boolean {
    return isAutoSet() && this.memory.get(CONFIRMED) === true;
  }

  private follow(): void {
    const isConfirmed = this.isConfirmed();
    if (isConfirmed !== this.isActive) {
      this.isActive = isConfirmed;
      this.onChange();
    }
    clearTimeout(this.timer);
    if (!isAutoSet()) return;
    this.timer = setTimeout(() => this.follow(), RECHECK_MS);
  }

  private async ask(): Promise<void> {
    // 答えを待つ間も、ほかのウィンドウで確かめれば働かせる
    this.follow();
    const detail =
      '設定の「Agent Sessions: Auto Mode」がオンになった。権限が「確認を省く」の会話では、pushやマージも、取り消せない操作も、聞かずに実行する。自分でオンにした覚えが無ければ、オフに戻す。';
    const answer = await vscode.window.showWarningMessage(
      'Autoモードをオンにする？',
      { modal: true, detail },
      // 初めに選ばれているのは1つめ。文を打っている間に出ても、Enterでオンにならない
      TURN_OFF,
      TURN_ON,
    );
    // 聞いている間に、設定を戻した
    if (!isAutoSet()) return;
    if (answer === TURN_ON) await this.memory.update(CONFIRMED, true);
    // 答えずに閉じたときは、ほかのウィンドウで確かめてあれば、そちらに従う
    else if (answer === TURN_OFF || !this.isConfirmed()) await turnOff();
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
