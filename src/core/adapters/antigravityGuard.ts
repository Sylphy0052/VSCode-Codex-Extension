/**
 * Antigravityの、計画中と、計画への返事を待つ間の見張り。CLIが道具を使う前に別のプロセスとして起動し、標準入力の内容を見て答えを返す。
 * CLIの計画モードは変更を止めない。自動承認や許可のルールがあると、承認の前でも変更が通る（1.6.4で確かめた）。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { replace } from '../files';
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

const FROZEN_REASON =
  'The user has not answered the plan yet. Do not retry or use other tools. End your turn and wait.';
/** 置き場は、CLIには作業場所の1つに見える。「編集は任せる」では、書き換えが聞かれずに通る（1.6.6で確かめた）。 */
const OWN_REASON = 'This folder belongs to the extension. Do not use it.';
const TRUST_REASON = 'The extension reviews this before it runs.';
const ASK_REASON = 'Answer only from the conversation so far. Tools are not available.';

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
/** 「確認を省く」の印。全部の道具を、拡張機能の審査へ回す。 */
export const trustedFile = fileOf('trusted');
/** 計画への返事を待つ間の印。中に、拡張機能のプロセスの番号を書く。 */
export const frozenFile = fileOf('frozen');
/**
 * 計画への返事を待っているか。拡張機能が落ちた後に残った印では止めない。
 * CLIは会話の作業場所を覚えているので、同じ会話を端末で続けたときにも、この見張りが呼ばれる。
 */
function isFrozen(folder: string, conversation: string): boolean {
  const path = frozenFile(folder, conversation);
  return existsSync(path) && isOwnerAlive(path);
}
/** 印を置いたプロセスが動いているか。印の中に番号が書いてある。 */
export function isOwnerAlive(path: string): boolean {
  try {
    process.kill(Number.parseInt(readFileSync(path, 'utf8'), 10), 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}
/** 質問のために複製した会話の印。 */
export const forkFile = fileOf('fork');
/** 質問の間、全部の道具を断る見張りの置き場。計画中の見張りとは分ける。 */
export const askFolder = (folder: string): string => join(folder, 'ask');
/** 質問のために複製した会話か。CLIの履歴に残り、消せないので、一覧から除く。 */
export function isFork(folder: string, ref: string): boolean {
  return existsSync(forkFile(askFolder(folder), ref));
}

/** 見張りのフックを、作業場所とは別のフォルダーに置く。利用者の設定と作業場所は書き換えない。 */
export function writeHooks(
  { folder, script }: { folder: string; script: string },
  name: string,
  more: string[] = [],
): void {
  const quote = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`;
  const run = [process.execPath, script, folder, ...more].map(quote).join(' ');
  const handler = { type: 'command', command: `ELECTRON_RUN_AS_NODE=1 ${run}`, timeout: 25 };
  const hooks = {
    [name]: {
      PreInvocation: [handler],
      PreToolUse: [{ matcher: '*', hooks: [handler] }],
    },
  };
  mkdirSync(join(folder, '.agents'), { recursive: true });
  // 同時に始めたCLIに、書きかけを読ませない。読めないと、CLIは黙って道具を通す
  replace(join(folder, '.agents', 'hooks.json'), JSON.stringify(hooks, null, 2));
}

/** 引数のどこかに、見張りの置き場か、その中の場所があるか。 */
function touches(value: unknown, folder: string): boolean {
  if (typeof value === 'string') {
    if (value.includes(folder)) return true;
    if (!isAbsolute(value)) return false;
    const inside = relative(folder, resolve(value));
    // Windowsの別のドライブでは、絶対パスになる
    return !inside.startsWith('..') && !isAbsolute(inside);
  }
  return typeof value === 'object' && value !== null
    ? Object.values(value).some((each) => touches(each, folder))
    : false;
}

/** 標準入力の内容への答え。deniesAll: 質問の間で、全部の道具を断る。 */
export function respond(input: string, folder: string, deniesAll = false): Raw {
  const hook = record(JSON.parse(input));
  // 下位のエージェントは、親の会話に従う
  const conversation = text(hook['rootConversationId']) || text(hook['conversationId']);
  if (hook['hookEventName'] !== 'PreToolUse') {
    if (text(hook['conversationId']) === conversation) {
      writeFileSync(seenFile(folder, conversation), text(hook['artifactDirectoryPath']));
    }
    return {};
  }
  if (deniesAll) return { decision: 'deny', reason: ASK_REASON };
  if (conversation !== '') {
    if (isFrozen(folder, conversation)) return { decision: 'deny', reason: FROZEN_REASON };
  }
  const call = record(hook['toolCall']);
  if (touches(call['args'], folder)) return { decision: 'deny', reason: OWN_REASON };
  if (conversation !== '' && existsSync(trustedFile(folder, conversation))) {
    // 質問は、許可を求めずに画面へ出す
    return call['name'] === 'ask_question' ? {} : { decision: 'force_ask', reason: TRUST_REASON };
  }
  if (conversation !== '' && existsSync(releasedFile(folder, conversation))) return {};
  const decision = guardCall(
    text(call['name']),
    record(call['args']),
    text(hook['artifactDirectoryPath']),
  );
  return decision === undefined ? {} : { decision, reason: REASON };
}
