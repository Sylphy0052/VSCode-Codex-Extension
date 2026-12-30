/** Antigravityで選べるモデルと、実際に答えたモデル（1.6.5で確かめた形）。 */
import type { Catalog, CommandOption, ModelOption } from '../../shared/model';
import type { AntigravityOptions } from './antigravity';
import { greetAntigravity } from './antigravityHistory';
import { toCommands } from './commandList';
import { list, pageOf, record, text, type Raw } from './raw';
import { withRpc } from './rpc';

/** コマンドの一覧が届くのを待つ長さ。ふつうは、会話を開いてすぐに届く。 */
const COMMANDS_WAIT_MS = 5_000;
/** CLIが受け付ける深さ。モデルの番号の終わりに付く。 */
const EFFORTS = ['none', 'low', 'medium', 'high', 'xhigh', 'max'];

export const optionOf = (options: Raw[], id: string): Raw | undefined =>
  options.find((option) => option['id'] === id);

/** 発言を送らない会話は、CLIの一覧に残らない。 */
export function catalogAntigravity(
  { command, connect }: Pick<AntigravityOptions, 'command' | 'connect'>,
  cwd: string,
): Promise<Catalog> {
  let onCommands: (commands: CommandOption[] | undefined) => void = () => undefined;
  const arrived = new Promise<CommandOption[] | undefined>((resolve) => {
    onCommands = resolve;
  });
  const onNotification = (method: string, params: Raw): void => {
    const update = record(params['update']);
    if (method !== 'session/update' || update['sessionUpdate'] !== 'available_commands_update')
      return;
    onCommands(commandsIn(update));
  };
  return withRpc({ command, connect, args: ['acp'], cwd, onNotification }, async (rpc) => {
    await greetAntigravity(rpc);
    const catalog = toCatalog(await rpc.call('session/new', { cwd, mcpServers: [] }));
    // コマンドは、会話を開いた返事の後に届く。届かなくても、モデルは選べるようにする
    const timer = setTimeout(() => onCommands(undefined), COMMANDS_WAIT_MS);
    const commands = await arrived;
    clearTimeout(timer);
    return { ...catalog, ...(commands === undefined ? {} : { commands }) };
  });
}

/** 候補に出さない物。計画は、この拡張機能の権限の欄で選ぶ。 */
const HIDDEN = new Set(['plan']);
function commandsIn(update: Raw): CommandOption[] {
  return toCommands(
    list(update['availableCommands']).map((command) => ({
      name: text(command['name']),
      note: text(command['description']),
      hint: text(record(command['input'])['hint']),
    })),
    (name) => HIDDEN.has(name),
  );
}

/** 深さの候補は、今のモデルの分しか届かない。ほかのモデルの分は、モデルと深さの組の一覧から読む。 */
export function toCatalog(opened: Raw): Catalog {
  const setting = optionOf(list(opened['configOptions']), 'model');
  if (setting === undefined) throw new Error('CLIの返事にモデルの一覧が無い');
  const pairs = list(record(opened['models'])['availableModels']).map((m) => text(m['modelId']));
  const models = pageOf(setting, 'options').map((option): ModelOption => {
    const id = text(option['value']);
    const efforts = EFFORTS.filter((effort) => pairs.includes(`${id}-${effort}`));
    return { id, name: text(option['name']) || id, efforts };
  });
  const unset = models.find(({ id }) => id === setting['currentValue']);
  return {
    models,
    ...(unset === undefined ? {} : { unset: { name: unset.name, efforts: unset.efforts } }),
  };
}

/** 最後の発言に答えたモデル。まだ記録に無ければundefined。 */
export function answeredModel(log: string): string | undefined {
  for (const line of log.split('\n').reverse()) {
    let step: Raw;
    try {
      step = record(JSON.parse(line));
    } catch {
      continue; // 空の行か、書いている途中の行
    }
    if (step['type'] === 'USER_INPUT') return undefined;
    const model = text(step['model']);
    if (model !== '') return model;
  }
  return undefined;
}
