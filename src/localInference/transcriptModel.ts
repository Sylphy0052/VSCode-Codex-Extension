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

/** Claude Codeの履歴の1行が、ローカルのモデルの応答ならそのモデル名を返す。 */
export function localModelInTranscriptLine(line: string): string | undefined {
  // 大半の行はここで終わる。JSONとして読むのは候補の行だけにする
  if (!line.includes('"assistant"') || !/"model"\s*:\s*"[^"]*:/.test(line)) {
    return undefined;
  }
  try {
    const entry = JSON.parse(line) as { type?: unknown; message?: { model?: unknown } } | null;
    const model = entry?.type === 'assistant' ? entry.message?.model : undefined;
    return typeof model === 'string' && looksLikeLocalModel(model) ? model : undefined;
  } catch {
    // 書き込み途中の行
    return undefined;
  }
}
