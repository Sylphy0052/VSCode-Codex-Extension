import type { FileSystemPort } from '../session/ports';
import { extractDefaults, noDefaults, type CodexDefaults } from './configToml';
import { parseModelCatalog, type ModelInfo } from './modelCatalog';

/**
 * プロファイルのホームの`config.toml`・`models_cache.json`から、会話の設定の表示に使う値を読む
 * （Issue #2427）。`config.toml`は追加時に写したあと独立するため、既定のホームの値を出すと
 * その会話で実際に効く既定と食い違う。
 */
export interface ProfileHomeSettings {
  defaults: CodexDefaults;
  /** `models_cache.json`が無い・空のときは`undefined`（呼び出し側は既定の一覧を使う）。 */
  models: ModelInfo[] | undefined;
}

export async function readProfileHomeSettings(
  fs: Pick<FileSystemPort, 'readTextFile'>,
  home: string,
): Promise<ProfileHomeSettings> {
  const [toml, catalog] = await Promise.all([
    fs.readTextFile(`${home}/config.toml`),
    fs.readTextFile(`${home}/models_cache.json`),
  ]);
  const models = catalog === undefined ? [] : parseModelCatalog(catalog);
  return {
    defaults: toml === undefined ? noDefaults : extractDefaults(toml),
    models: models.length > 0 ? models : undefined,
  };
}
