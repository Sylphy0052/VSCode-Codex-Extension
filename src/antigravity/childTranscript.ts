import { join } from 'node:path';
import type { ChatItem } from '../appserver/chatState';
import type { ChildHistoryFailureCode } from '../provider/childHistoryTypes';
import type { FileSystemPort } from '../session/ports';
import { record, str, type Fields } from './acp';
import { isConversationId } from './childId';
import {
  canRead,
  folderOf,
  listNames,
  readJson,
  type Budget,
  type ReadPorts,
} from './childRecords';

/**
 * Antigravityの子（subagent）の会話の全文を、agyが残す記録から読む（Issue #2714）。
 *
 * 子は独立した会話で、`brain/<子>/.system_generated/logs/transcript_full.jsonl`に1行1手順で残る。
 * 親へ届いた連絡は`brain/<親>/.system_generated/messages/*.json`にあり、子の発言と照合する。
 * どちらも公開の仕様に無い形式なので、知らない形や種類の行が1つでもあれば、全体を読めないものとして断る。
 * 子が親の会話に属するかは、呼び出し側が確かめる。
 */

/** 記録の大きさの上限。項目をすべてメモリへ載せ、ページごとに読み直すので、際限なく読まない。 */
const MAX_TRANSCRIPT_BYTES = 16 * 1024 * 1024;
const MAX_REPORT_FILES = 500;
const MAX_REPORT_CHARS = 16 * 1024 * 1024;

const LOG_FILE = 'transcript_full.jsonl';
const SHORT_ID_LENGTH = 8;

/** 子へ届いた連絡を、agyがモデルへ渡すときの形。前置きの後に、この囲みが付く。 */
const DELIVERED_OPEN = '<SYSTEM_MESSAGE>\n[Message] ';
const DELIVERED_CLOSE = '\n</SYSTEM_MESSAGE>';
const DELIVERED_HEAD = /^timestamp=\S+ sender=(\S+) priority=\S+ content=/u;
const USER_REQUEST = /^<USER_REQUEST>\n?([\s\S]*?)\n?<\/USER_REQUEST>/u;

/** 引数の1つだけで何をしたかが分かるツールと、画面の見出しを決める項目の種類。 */
const SIMPLE_TOOLS: ReadonlyMap<string, { kind: string; arg: string }> = new Map([
  ['run_command', { kind: 'commandExecution', arg: 'CommandLine' }],
  ['read_file', { kind: 'fileRead', arg: 'Path' }],
  ['search_web', { kind: 'webSearch', arg: 'query' }],
]);

const RESULT_SUFFIX: Readonly<Record<string, string>> = {
  DONE: '',
  ERROR: '（失敗）',
  CANCELED: '（取り消し）',
  RUNNING: '（実行中）',
};

/** 親への連絡として送った発言のID。ほかの発言は、同じ文でも親へは届いていない。 */
const SENT_ID = /:call:\d+$/u;

/** この項目が、子がツールで送った連絡か。 */
export function isSentMessage(itemId: string): boolean {
  return SENT_ID.test(itemId);
}

export type AntigravityChildRead =
  | {
      ok: true;
      items: ChatItem[];
      /** 親に届いた、この子からの連絡の本文。 */
      reports: string[];
      /** 親に届いた連絡をすべて読めたか。 */
      isReportsComplete: boolean;
    }
  | { ok: false; code: ChildHistoryFailureCode };

export async function readAntigravityChild(
  fs: FileSystemPort,
  home: string,
  parentId: string,
  childId: string,
): Promise<AntigravityChildRead> {
  const unreadable: AntigravityChildRead = { ok: false, code: 'unreadable' };
  if (!isConversationId(parentId) || !isConversationId(childId) || !canRead(fs)) return unreadable;
  const brain = await fs.realPath(join(home, '.gemini', 'antigravity-cli', 'brain'));
  if (brain === undefined) return unreadable;
  const logs = folderOf(brain, childId, 'logs');
  // フォルダーがほかの場所へのリンクなら読まない
  if ((await fs.realPath(logs)) !== logs) return unreadable;
  const file = join(logs, LOG_FILE);
  const text = await fs.readRegularFile(file, MAX_TRANSCRIPT_BYTES);
  if (text === undefined) {
    const isLink = (await fs.realPath(file)) !== file;
    const size = isLink ? 0 : ((await fs.statLite?.(file))?.size ?? 0);
    return size > MAX_TRANSCRIPT_BYTES ? { ok: false, code: 'tooLarge' } : unreadable;
  }
  const items = parseChildTranscript(text, parentId);
  if (items === undefined) return { ok: false, code: 'format' };
  return { ok: true, items, ...(await readReports(fs, brain, parentId, childId)) };
}

async function readReports(
  fs: ReadPorts,
  brain: string,
  parentId: string,
  childId: string,
): Promise<{ reports: string[]; isReportsComplete: boolean }> {
  const folder = folderOf(brain, parentId, 'messages');
  const { names, isComplete } = await listNames(fs, folder);
  const budget: Budget = { left: MAX_REPORT_CHARS };
  const reports: string[] = [];
  let isReportsComplete = isComplete && names.length <= MAX_REPORT_FILES;
  for (const name of names.slice(0, MAX_REPORT_FILES)) {
    const message =
      budget.left > 0 ? await readJson(fs, join(folder, `${name}.json`), budget) : undefined;
    const isRead = typeof message?.sender === 'string';
    // 利用者からの連絡には`content`が無いので、この子の連絡だけで本文を確かめる
    if (isRead && message.sender !== childId) continue;
    if (isRead && typeof message.content === 'string') reports.push(message.content);
    else isReportsComplete = false;
  }
  return { reports, isReportsComplete };
}

/** 記録を項目の列にする。知らない形なら`undefined`。 */
export function parseChildTranscript(text: string, parentId: string): ChatItem[] | undefined {
  const lines = text.split('\n');
  // 改行で終わっていない最後の行は、書き込みの途中。次に読んだときに載る
  const complete = lines.slice(0, -1).filter((line) => line.trim() !== '');
  const items: ChatItem[] = [];
  for (const line of complete) {
    const step = parseStep(line);
    const added = step === undefined ? undefined : itemsOf(step, parentId);
    if (added === undefined) return undefined;
    items.push(...added);
  }
  return items;
}

interface Step {
  readonly id: string;
  readonly source: string;
  readonly type: string;
  readonly status: string;
  readonly content: string;
  readonly error: string;
  readonly hasThinking: boolean;
  readonly calls: readonly ToolCall[];
}

interface ToolCall {
  readonly name: string;
  readonly args: Fields;
}

function parseStep(line: string): Step | undefined {
  let row: Fields;
  try {
    row = record(JSON.parse(line));
  } catch {
    return undefined;
  }
  const { step_index: index, source, type, status, content = '', error = '' } = row;
  const calls = row.tool_calls === undefined ? [] : parseCalls(row.tool_calls);
  if (
    !Number.isInteger(index) ||
    typeof source !== 'string' ||
    typeof type !== 'string' ||
    typeof status !== 'string' ||
    typeof content !== 'string' ||
    typeof error !== 'string' ||
    calls === undefined
  ) {
    return undefined;
  }
  const hasThinking = str(row.thinking) !== '';
  return {
    id: `agy-step:${String(index)}`,
    source,
    type,
    status,
    content,
    error,
    hasThinking,
    calls,
  };
}

function parseCalls(value: unknown): ToolCall[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const calls = value.map((call) => {
    const { name, args = {} } = record(call);
    const isKnown = str(name) !== '' && isObject(args);
    return isKnown ? { name: str(name), args: record(args) } : undefined;
  });
  return calls.every((call) => call !== undefined) ? calls : undefined;
}

const isObject = (value: unknown): boolean =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** 確かめてある種類の行だけを項目にする。新しい種類には、公開してよい本文か分からないものがありうる。 */
function itemsOf(step: Step, parentId: string): ChatItem[] | undefined {
  const kind = `${step.source}/${step.type}`;
  if (step.calls.length > 0 && kind !== 'MODEL/PLANNER_RESPONSE') return undefined;
  switch (kind) {
    case 'USER_EXPLICIT/USER_INPUT':
      return [itemOf(step.id, 'userMessage', USER_REQUEST.exec(step.content)?.[1] ?? step.content)];
    case 'SYSTEM/SYSTEM_MESSAGE':
      return [messageItem(step, parentId)];
    case 'SYSTEM/CHECKPOINT':
      // 会話の要約には子の思考が混ざりうるので、本文を載せない
      return [itemOf(step.id, 'subAgentActivity', '', 'Antigravityが会話を要約')];
    case 'MODEL/PLANNER_RESPONSE':
      return plannerItems(step, parentId);
    case 'MODEL/GENERIC':
      return [resultItem(step)];
    default:
      return undefined;
  }
}

/** 親からの依頼と、それ以外の連絡。 */
function messageItem(step: Step, parentId: string): ChatItem {
  const { sender, body } = deliveredOf(step.content) ?? { sender: '', body: step.content };
  if (sender === parentId) return itemOf(step.id, 'userMessage', body);
  const from = isConversationId(sender) ? `会話${shortId(sender)}` : 'Antigravity';
  return itemOf(step.id, 'subAgentActivity', body, `${from}からの連絡`);
}

/** 囲みの中の送り手と本文。長い本文でも、囲みを探すのは1回だけにする。 */
function deliveredOf(content: string): { sender: string; body: string } | undefined {
  const start = content.indexOf(DELIVERED_OPEN);
  const text = content.trimEnd();
  if (start < 0 || !text.endsWith(DELIVERED_CLOSE)) return undefined;
  const inner = text.slice(start + DELIVERED_OPEN.length, -DELIVERED_CLOSE.length);
  const head = DELIVERED_HEAD.exec(inner);
  return head === null ? undefined : { sender: head[1] ?? '', body: inner.slice(head[0].length) };
}

function plannerItems(step: Step, parentId: string): ChatItem[] {
  return [
    // 思考は件数だけを数える。本文は項目にも持たせない
    ...(step.hasThinking ? [itemOf(`${step.id}:thinking`, 'reasoning', '')] : []),
    ...(step.content === '' ? [] : [itemOf(step.id, 'agentMessage', step.content)]),
    ...step.calls.map((call, n) => callItem(`${step.id}:call:${String(n)}`, call, parentId)),
  ];
}

function callItem(id: string, { name, args }: ToolCall, parentId: string): ChatItem {
  const message = str(args.Message);
  const recipient = str(args.Recipient);
  if (name === 'send_message' && message !== '' && recipient !== '') {
    return recipient === parentId
      ? itemOf(id, 'agentMessage', message)
      : itemOf(id, 'subAgentActivity', message, `会話${shortId(recipient)}への連絡`);
  }
  const simple = SIMPLE_TOOLS.get(name);
  const value = simple === undefined ? '' : str(args[simple.arg]);
  if (simple !== undefined && value !== '') return itemOf(id, simple.kind, '', value);
  return itemOf(id, 'mcpToolCall', JSON.stringify(args, undefined, 2), name);
}

/** ツールの結果。記録には、どの呼出しの結果かが無いので、呼出しとは結び付けずに並べる。 */
function resultItem(step: Step): ChatItem {
  const text = [step.content, step.error].filter((t) => t !== '').join('\n');
  return itemOf(
    step.id,
    'mcpToolCall',
    text,
    `結果${RESULT_SUFFIX[step.status] ?? `（${step.status}）`}`,
  );
}

const shortId = (id: string): string => id.slice(0, SHORT_ID_LENGTH);

function itemOf(id: string, kind: string, text: string, detail = ''): ChatItem {
  return { id, kind, text, detail, status: undefined, turnId: undefined, diffs: [] };
}
