/** Codexで選べるモデル（0.179.0で確かめた形）。 */
import type { Catalog, Choice, ModelOption } from '../../shared/model';
import type { CodexOptions } from './codex';
import { readCommands } from './codexInput';
import { greetCodex } from './codexHistory';
import { list, pageOf, record, text, type Raw } from './raw';
import { withRpc, type Rpc } from './rpc';

interface CodexModel extends ModelOption {
  /** 深さを選ばないときの、このモデルの値。 */
  effort: string;
}
export interface CodexModels {
  models: CodexModel[];
  /** 利用者の設定か、Codexの既定のモデル。 */
  own: string;
  /** 利用者の設定の深さ。無ければ空。 */
  ownEffort: string;
}

export function catalogCodex(options: CodexOptions, cwd: string): Promise<Catalog> {
  return withRpc({ ...options, args: ['app-server'], cwd }, async (rpc) => {
    await greetCodex(rpc);
    const { config } = await rpc.call('config/read', { cwd, includeLayers: false });
    const { models, own } = await readModels(rpc, record(config));
    // skillの一覧を読めなくても、モデルは選べるようにする
    const commands = await readCommands(rpc, cwd).then(
      (commands) => ({ commands }),
      (error: unknown) => ({
        commandsProblem: error instanceof Error ? error.message : String(error),
      }),
    );
    const unset = models.find(({ id }) => id === own);
    return {
      models: models.map(({ effort: _, ...option }) => option),
      ...commands,
      ...(own === '' ? {} : { unset: { name: unset?.name ?? own, efforts: unset?.efforts ?? [] } }),
    };
  });
}

export async function readModels(rpc: Rpc, config: Raw): Promise<CodexModels> {
  const rows: Raw[] = [];
  let cursor: unknown = null;
  do {
    const page = await rpc.call('model/list', { cursor });
    rows.push(...pageOf(page, 'data'));
    cursor = page['nextCursor'];
  } while (typeof cursor === 'string');
  const models = rows.filter((row) => row['hidden'] !== true).map(toModel);
  const first = rows.find((row) => row['isDefault'] === true);
  return {
    models,
    own: text(config['model']) || text(first?.['id']),
    ownEffort: text(config['model_reasoning_effort']),
  };
}

function toModel(row: Raw): CodexModel {
  const [id, note] = [text(row['id']), text(row['description'])];
  return {
    id,
    name: text(row['displayName']) || id,
    ...(note === '' ? {} : { note }),
    efforts: list(row['supportedReasoningEfforts']).map((e) => text(e['reasoningEffort'])),
    effort: text(row['defaultReasoningEffort']),
  };
}

/**
 * 発言に付けるモデルと深さ。Codexは前の発言の値を引き継ぐので、選んでいない物も、いつもはっきり指定する。
 * 対応しない深さは、エラー無しで別の値になるので、送る前に照らす。
 */
export function pickModel({ models, own, ownEffort }: CodexModels, choice: Choice): Raw {
  const id = choice.model ?? own;
  const model = models.find((m) => m.id === id);
  if (choice.model !== undefined && model === undefined) {
    throw new Error(`モデル「${choice.model}」は、今は使えない。ほかのモデルを選ぶ`);
  }
  const wanted = [choice.effort ?? '', ownEffort].find((e) => model?.efforts.includes(e));
  // 一覧に無いモデル（利用者が設定で足した物）は、深さの候補が分からない
  const effort = wanted ?? (model === undefined ? ownEffort : model.effort);
  return { model: id, reasoning_effort: effort === '' ? null : effort };
}
