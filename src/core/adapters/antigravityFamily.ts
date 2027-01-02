/** Antigravityの会話と、そこから頼んだ下位のエージェントの保存場所。画像は、頼まれた側の保存場所に残ることがある。 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isMissing } from '../files';
import { transcriptOf } from './antigravityHistory';
import { record, text } from './raw';

/** たどる会話の数の上限。 */
const MAX_FAMILY = 50;
/** 下位のエージェントを始めた道具の結果の、始まり。1.6.7までの記録30件が、どれもこの形だった。 */
const CREATED = /^Created At: [^\n]*\nCompleted At: [^\n]*\nCreated the following subagents?:\n/;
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
  return log.split('\n').flatMap((line) => {
    if (!line.includes('Created the following')) return [];
    let step;
    try {
      step = record(JSON.parse(line));
    } catch {
      return []; // 書いている途中の行
    }
    const content = text(step['content']);
    if (step['type'] !== 'GENERIC' || step['source'] !== 'MODEL' || !CREATED.test(content)) {
      return [];
    }
    return [...content.matchAll(CHILD)].map(([, id = '']) => id);
  });
}
