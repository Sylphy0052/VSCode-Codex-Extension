/** Antigravityで選べるモデルと、実際に答えたモデル（1.6.5で確かめた形）。 */
import type { Catalog, ModelOption } from '../../shared/model';
import type { AntigravityOptions } from './antigravity';
import { greetAntigravity } from './antigravityHistory';
import { list, pageOf, record, text, type Raw } from './raw';
import { withRpc } from './rpc';

/** CLIが受け付ける深さ。モデルの番号の終わりに付く。 */
const EFFORTS = ['none', 'low', 'medium', 'high', 'xhigh', 'max'];

export const optionOf = (options: Raw[], id: string): Raw | undefined =>
  options.find((option) => option['id'] === id);

/** 発言を送らない会話は、CLIの一覧に残らない。 */
export function catalogAntigravity(
  { command, connect }: Pick<AntigravityOptions, 'command' | 'connect'>,
  cwd: string,
): Promise<Catalog> {
  return withRpc({ command, connect, args: ['acp'], cwd }, async (rpc) => {
    await greetAntigravity(rpc);
    return toCatalog(await rpc.call('session/new', { cwd, mcpServers: [] }));
  });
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
