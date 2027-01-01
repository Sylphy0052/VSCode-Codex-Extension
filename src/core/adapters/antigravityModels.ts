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

/**
 * 会話の自動の要約が始まる量。CLIは知らせてこないので、CLIの`/context`の画面に出る既定値を写した（1.6.7）。
 * 知らないモデルは、少ないほうとみなす。多く見積もると、引き継ぐ前に要約が始まる。
 */
const COMPACT_AT = { claude: 840_000, others: 512_000 };
/** 窓の狭いモデルでは、窓のこの割合とみなす。 */
const COMPACT_RATE = 0.8;
/** 利用者が要約の始まる量を変える環境変数。`700000`、`800K`、`0.5M`、`80%`の形で、窓までの量を書ける。 */
const COMPACT_VARIABLE = 'AGY_CLI_AUTO_COMPACT_OVERRIDE';
const COMPACT_UNITS: Record<string, number> = { '': 1, K: 1_000, M: 1_000_000 };

/** max: モデルが1度に読める量。分からなければundefined。 */
export function compactAtOf(
  model: string,
  max = Infinity,
  written = process.env[COMPACT_VARIABLE] ?? '',
): number {
  const [, amount, unit = ''] = /^\s*(\d+(?:\.\d+)?)\s*([KM%]?)\s*$/i.exec(written) ?? [];
  const asked =
    Number(amount) * (unit === '%' ? max / 100 : (COMPACT_UNITS[unit.toUpperCase()] ?? 0));
  if (asked > 0 && asked < Infinity) return Math.floor(Math.min(asked, max));
  const known = model.startsWith('claude') ? COMPACT_AT.claude : COMPACT_AT.others;
  return Math.floor(Math.min(known, max * COMPACT_RATE));
}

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
