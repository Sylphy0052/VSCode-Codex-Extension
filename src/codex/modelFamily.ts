import type { ModelInfo } from './modelCatalog';

/**
 * 版の番号を書かずに指定できるCodexの系統名（Issue #2923）。
 *
 * Claude Codeは`sonnet`などの別名をCLIが最新版へ解決するが、Codexは受け付けないので、
 * 起動の直前にモデル一覧から最新版へ置き換える。版まで書いた名前はそのまま渡す。
 */
export const CODEX_MODEL_FAMILIES = ['luna', 'terra', 'sol', 'astra'] as const;

export function isCodexModelFamily(model: string): boolean {
  return (CODEX_MODEL_FAMILIES as readonly string[]).includes(model);
}

/** `6.10` を `6.9` より新しいと扱うため、版は数の組として比べる。 */
function compareVersions(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) {
      return diff;
    }
  }
  return 0;
}

/** `gpt-<版>-<系統>` のうち版が最大のもの。一覧に無ければ `undefined`。 */
export function latestCodexFamilyModel(
  family: string,
  models: readonly ModelInfo[],
): string | undefined {
  const pattern = new RegExp(`^gpt-(\\d+(?:\\.\\d+)*)-${family}$`, 'i');
  let latest: { slug: string; version: number[] } | undefined;
  for (const { slug } of models) {
    const version = pattern.exec(slug)?.[1]?.split('.').map(Number);
    if (
      version !== undefined &&
      (latest === undefined || compareVersions(version, latest.version) > 0)
    ) {
      latest = { slug, version };
    }
  }
  return latest?.slug;
}

/** 解決に使う一覧の読み出し口と、解決できなかったときの記録先。 */
export interface CodexModelSource {
  list(): Promise<readonly ModelInfo[]>;
  warn(message: string): void;
}

/**
 * 一覧の取得を待つ上限。app-serverが返らないときに、短い判定まで止め続けないようにする。
 */
const LIST_TIMEOUT_MS = 10_000;

let source: CodexModelSource | undefined;

export function configureCodexModelSource(next: CodexModelSource | undefined): void {
  source = next;
}

/**
 * 起動時にCLIへ渡すモデル名。系統名でなければそのまま返す。
 *
 * 一覧に系統が無いときは空文字（モデルを指定せずCLIの既定で起動する）。起動そのものは
 * 止めないので、例外は投げない。
 */
export async function resolveCodexModel(model: string): Promise<string> {
  if (!isCodexModelFamily(model)) {
    return model;
  }
  let models: readonly ModelInfo[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error(`${LIST_TIMEOUT_MS / 1000}秒以内に応答がありません`)),
        LIST_TIMEOUT_MS,
      );
    });
    models = (await Promise.race([source?.list() ?? Promise.resolve([]), timeout])) ?? [];
  } catch (error) {
    source?.warn(
      `Codexのモデル一覧を取得できませんでした: ${error instanceof Error ? error.message : String(error)}`,
    );
  } finally {
    clearTimeout(timer);
  }
  const latest = latestCodexFamilyModel(model, models);
  if (latest === undefined) {
    const reason =
      models.length === 0 ? 'モデル一覧が空のため' : `モデル一覧に系統「${model}」が無いため`;
    source?.warn(`${reason}、「${model}」の代わりにCLIの既定のモデルで起動します`);
    return '';
  }
  return latest;
}
