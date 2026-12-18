/**
 * 会話の履歴から、ローカルの会話だったことを見分ける（Issue #2422）。
 *
 * 推論先の記録のファイルが消えると、保存値だけではクラウドの会話と区別できない。履歴の応答に
 * 残るモデル名で補う。Ollamaのモデル名は`gpt-oss:20b`のように必ず`名前:タグ`の形になる。
 * Bedrockの`us.anthropic.claude-...-v1:0`と`arn:aws:bedrock:...`も`:`を含むため除く。
 */
const CLOUD_MODEL_WITH_COLON = /^arn:|anthropic\./i;

export function looksLikeLocalModel(model: string): boolean {
  return /[^:]:[^:]/.test(model) && !CLOUD_MODEL_WITH_COLON.test(model);
}

/** 履歴の応答に残っていたモデル。 */
export interface TranscriptModels {
  /** ローカルらしいモデル名。無ければ`undefined`。 */
  local?: string | undefined;
  /** クラウドのモデルの応答があったか。 */
  hasCloud: boolean;
}

/** 応答の行のモデル名。CLIが作った行（`<synthetic>`）と、応答でない行は`undefined`。 */
function modelOfLine(line: string): string | undefined {
  try {
    const entry = JSON.parse(line) as { type?: unknown; message?: { model?: unknown } } | null;
    const model = entry?.type === 'assistant' ? entry.message?.model : undefined;
    return typeof model === 'string' && model !== '' && !model.startsWith('<') ? model : undefined;
  } catch {
    // 書き込み途中の行
    return undefined;
  }
}

/** Claude Codeの履歴を1行ずつ渡し、応答のモデルを集める。 */
export class TranscriptModelScanner {
  private local: string | undefined;
  private hasCloud = false;

  push(line: string): void {
    // 大半の行はここで終わる。JSONとして読むのは、結果が変わりうる行だけにする
    if (this.local !== undefined || !line.includes('"assistant"')) {
      return;
    }
    const pattern = this.hasCloud ? /"model"\s*:\s*"[^"]*:/ : /"model"\s*:/;
    if (!pattern.test(line)) {
      return;
    }
    const model = modelOfLine(line);
    if (model === undefined) {
      return;
    }
    if (looksLikeLocalModel(model)) {
      this.local = model;
    } else {
      this.hasCloud = true;
    }
  }

  result(): TranscriptModels {
    return { local: this.local, hasCloud: this.hasCloud };
  }
}
