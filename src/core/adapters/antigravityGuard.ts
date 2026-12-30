/**
 * Antigravityの計画中の見張り。CLIが道具を使う前に別のプロセスとして起動し、標準入力の内容を見て答えを返す。
 * CLIの計画モードは変更を止めない。自動承認や許可のルールがあると、承認の前でも変更が通る（1.6.4で確かめた）。
 */
import { existsSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { record, text, type Raw } from './raw';
import { isReadCommand } from './readOnly';

const READERS = new Set(
  (
    'read_file view_file list_dir list_directory grep_search file_search find_by_name codebase_search ' +
    'search_web web_search read_url_content ask_question command_status task_status'
  ).split(' '),
);
/** 実行の結果を変えない引数。ほかの指定があれば、読むだけのコマンドでも聞く。 */
const RUN_KEYS = new Set(['CommandLine', 'Cwd', 'WaitMsBeforeAsync', 'toolSummary', 'toolAction']);
const REASON = 'The plan is not approved yet. Do not change anything until the user approves it.';

/** 計画などの成果物の置き場の中か。 */
export function isArtifact(path: string, folder: string): boolean {
  if (path === '' || folder === '') return false;
  const inside = relative(resolve(folder), resolve(path));
  return inside !== '' && !inside.startsWith('..');
}

/** 書き込みの道具の、`Path`のほかに書き込み先を変えない引数。1.6.4の記録から取った。 */
const WRITE_KEYS = new Set(
  'Path Content Overwrite ArtifactMetadata Edits Target Replacement'.split(' '),
);

/** 成果物の置き場の中だけに書くか。知らない引数があれば、書き込み先を決められないので違うとみなす。 */
export function isArtifactWrite(args: Raw, artifacts: string): boolean {
  const edits = Array.isArray(args['Edits']) ? args['Edits'].map(record) : [];
  const isKnown = [args, ...edits].every((it) =>
    Object.keys(it).every((key) => WRITE_KEYS.has(key)),
  );
  const isMoved = edits.some((edit) => 'Path' in edit);
  return isKnown && !isMoved && isArtifact(text(args['Path']), artifacts);
}

/** undefinedは、CLIの設定に従う。`force_ask`は、自動承認でも利用者に聞かせる。 */
export function guardCall(
  name: string,
  args: Raw,
  artifacts: string,
): 'deny' | 'force_ask' | undefined {
  if (READERS.has(name)) return undefined;
  if (name === 'run_command') {
    const isPlain = Object.keys(args).every((key) => RUN_KEYS.has(key));
    return isPlain && isReadCommand(text(args['CommandLine'])) ? undefined : 'force_ask';
  }
  if (/(?:write|edit|create|delete|move|rename|replace|patch)/.test(name)) {
    return isArtifactWrite(args, artifacts) ? undefined : 'deny';
  }
  // 下位のエージェントの道具にも見張りは効くが、許可の要求が画面へ届くかは確かめていない
  return name.includes('subagent') ? 'deny' : 'force_ask';
}

const fileOf =
  (kind: string) =>
  (folder: string, conversation: string): string =>
    join(folder, `${kind}-${conversation.replace(/[^\w-]/g, '')}`);
/** 見張りが動いている印。モデルを呼ぶ前に毎回置き、中に成果物の置き場を書く。 */
export const seenFile = fileOf('seen');
/** 計画の制限を外した印。CLIは会話の作業場所を覚えていて、計画の後に開き直しても見張りを呼ぶ。 */
export const releasedFile = fileOf('released');

/** 標準入力の内容への答え。 */
export function respond(input: string, folder: string): Raw {
  const hook = record(JSON.parse(input));
  // 下位のエージェントは、親の会話に従う
  const conversation = text(hook['rootConversationId']) || text(hook['conversationId']);
  if (conversation !== '' && existsSync(releasedFile(folder, conversation))) return {};
  if (hook['hookEventName'] !== 'PreToolUse') {
    if (text(hook['conversationId']) === conversation) {
      writeFileSync(seenFile(folder, conversation), text(hook['artifactDirectoryPath']));
    }
    return {};
  }
  const call = record(hook['toolCall']);
  const decision = guardCall(
    text(call['name']),
    record(call['args']),
    text(hook['artifactDirectoryPath']),
  );
  return decision === undefined ? {} : { decision, reason: REASON };
}
