/** Antigravityの会話と、そこから頼んだ下位のエージェントの保存場所。画像は、頼まれた側の保存場所に残ることがある。 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isMissing } from '../files';
import { transcriptOf } from './antigravityHistory';
import { list, record, text } from './raw';

/** たどる会話の数の上限。 */
const MAX_FAMILY = 50;
/** 下位のエージェントを始めた道具の結果の、始まり。1.6.7までの記録30件が、どれもこの形だった。 */
const CREATED = /^Created At: [^\n]*\nCompleted At: [^\n]*\nCreated the following subagents?:\n/;
/**
 * その道具の名前。結果の記録には道具の名前が無く、MCPの道具は好きな文を返せるので、文だけでは信じない。
 * 呼び出しの記録のすぐ後に、呼んだ順で結果が並ぶ（手元の記録の、見分けられる1,426件が全部そうだった）。
 */
const SPAWN = 'invoke_subagent';
const CHILD = /"conversationId":\s*"([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})"/g;

/** brain: CLIの保存場所。この会話と、そこからたどれる下位のエージェントの分を返す。記録を読めなければ投げる。 */
export function foldersOf(brain: string, ref: string): string[] {
  const found = new Set([ref]);
  // 回している間に足した物も、続けてたどる
  for (const id of found) {
    for (const child of childrenOf(transcriptOf(id, 'transcript_full', brain))) {
      if (found.size < MAX_FAMILY) found.add(child);
    }
  }
  return [...found].map((id) => join(brain, id));
}

function childrenOf(path: string): string[] {
  let log: string;
  try {
    log = readFileSync(path, 'utf8');
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
  /** 下位のエージェントを始めた道具の、記録の中の位置。 */
  const starts = new Set<number>();
  return log.split('\n').flatMap((line) => {
    if (!line.includes('Created the following') && !line.includes(SPAWN)) return [];
    let step;
    try {
      step = record(JSON.parse(line));
    } catch {
      return []; // 書いている途中の行
    }
    const at = Number(step['step_index']);
    list(step['tool_calls']).forEach(({ name }, index) => {
      if (name === SPAWN) starts.add(at + 1 + index);
    });
    const content = text(step['content']);
    if (step['type'] !== 'GENERIC' || !starts.has(at) || !CREATED.test(content)) return [];
    return [...content.matchAll(CHILD)].map(([, id = '']) => id);
  });
}
