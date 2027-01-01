/** Antigravityの権限・モデル・深さ。会話の設定の項目を、頼まれた値に合わせる。 */
import type { Choice, Mode } from '../../shared/model';
import type { AgentStart } from '../agent';
import { optionOf } from './antigravityModels';
import { list, record, text, type Raw } from './raw';
import type { Rpc } from './rpc';

/** 権限の選び方の、CLIの言い方。 */
const CLI_MODES: Record<Mode, string> = {
  default: 'default',
  edit: 'accept-edits',
  // 聞くかは見張りと審査で決めるので、CLIにはいちばん聞く側で動かせる
  trust: 'default',
  plan: 'plan',
};

interface Wanted {
  sessionId: string | undefined;
  mode: Mode;
  /** 頼まれたモデルと深さ。待つ間に選び直されるので、その都度読む。 */
  choice(): Choice | undefined;
}

export class AntigravitySettings {
  /** 今の設定の項目と、会話を開いたときの項目。CLIは、開くたびに利用者の設定の値へ戻す。 */
  private settings: Raw[] = [];
  private ownSettings: Raw[] = [];
  /** 設定の深さを使えないモデルで、CLIが決めた深さ。 */
  private readonly modelEfforts = new Map<string, string>();
  private cliMode = '';

  constructor(private readonly start: AgentStart) {}

  /** 会話を開いたときの値を読む。 */
  opened(opened: Raw): void {
    this.settings = list(opened['configOptions']);
    this.ownSettings = this.settings;
    // 会話を開き直すと、CLIは権限も初めの値へ戻す
    this.cliMode = text(record(opened['modes'])['currentModeId']);
  }

  /** 今のモデル。開く前は空。 */
  get model(): string {
    return text(optionOf(this.settings, 'model')?.['currentValue']);
  }

  /** 権限・モデル・深さを、頼まれた値にする。CLIが受け付けた値だけを知らせる。 */
  async apply(rpc: Rpc, { sessionId, mode, choice }: Wanted): Promise<void> {
    const permission = CLI_MODES[mode];
    if (permission !== this.cliMode) {
      await rpc.call('session/set_mode', { sessionId, modeId: permission });
      this.cliMode = permission;
    }
    const own = (id: string): string => text(optionOf(this.ownSettings, id)?.['currentValue']);
    const model = choice()?.model ?? own('model');
    const now = (id: string): string => text(optionOf(this.settings, id)?.['currentValue']);
    const before = now('thought_level');
    await this.setOption(rpc, sessionId, 'model', model);
    // 前の深さを使えないモデルでは、CLIが深さを決める
    if (now('thought_level') !== before) this.modelEfforts.set(model, now('thought_level'));
    // CLIは、モデルを変えても前に選んだ深さを使い続ける。選ぶのをやめたら、設定の深さか、CLIが決めた深さへ戻す
    const canUseOwn = list(optionOf(this.settings, 'thought_level')?.['options']).some(
      (each) => each['value'] === own('thought_level'),
    );
    const unset = canUseOwn ? own('thought_level') : (this.modelEfforts.get(model) ?? '');
    await this.setOption(rpc, sessionId, 'thought_level', choice()?.effort ?? unset);
    this.start.emit({
      type: 'profile',
      permission,
      ...(now('model') === '' ? {} : { model: now('model'), isModelAsked: true }),
      effort: now('thought_level') || undefined,
    });
  }

  private async setOption(
    rpc: Rpc,
    sessionId: string | undefined,
    configId: string,
    value: string,
  ): Promise<void> {
    const option = optionOf(this.settings, configId);
    if (value === '' || option?.['currentValue'] === value) return;
    if (!list(option?.['options']).some((each) => each['value'] === value)) {
      // 選べる深さはモデルで違う。無ければCLIが決めた深さのままにし、画面にはその値を出す
      if (configId === 'thought_level') return;
      throw new Error(`モデル「${value}」は、今は使えない。ほかのモデルを選ぶ`);
    }
    const params = { sessionId, configId, value };
    const changed = await rpc.call('session/set_config_option', params);
    this.settings = list(changed['configOptions']);
  }
}
