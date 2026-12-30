/**
 * Claude Codeの前の会話。CLIに一覧の口が無いので、記録のファイルを読む（2.1.358で確かめた形）。
 * 形は公開された約束ではないので、読めないときは空にせず、理由を付けて投げる。
 */
import { open, readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { env, kill } from 'node:process';
import { isMissing } from '../files';
import {
  BROKEN,
  MAX_PAST,
  newestItems,
  newestSessions,
  readable,
  type PastItem,
  type PastList,
  type PastRecord,
  type ReadSession,
} from '../past';
import { describeTool } from './claudeTools';
import { isRecord, list, record, text, type Raw } from './raw';

/** 一覧のために、同時に開くファイルの数。 */
const BATCH = 100;
/** 一覧のために、ファイルの頭と尾から読む量。 */
const CHUNK = 64 * 1024;
/** 初めの依頼が見つかるまで、頭から読む量の上限。 */
const MAX_HEAD = 1024 * 1024;
/** 長いフォルダーの名前を、CLIが途中で切る長さ。 */
const MAX_FOLDER_NAME = 200;

/** 会話の記録。古い版が同じ所へ置いた、下位のエージェントの記録（`agent-…`）は除く。 */
const RECORD = /^[0-9a-f-]{36}\.jsonl$/;

/** 発言の頭に付く、利用者が書いていない部分。 */
const ADDED =
  /^\s*<(system-reminder|task-notification|local-command-(?:stdout|stderr|caveat))>[\s\S]*?<\/\1>/;
const INTERRUPTED = /^\[Request interrupted by user/;
/** 画面では見せない道具。計画と質問は、別の形で見せる。 */
const HIDDEN = new Set(['EnterPlanMode', 'ToolSearch']);

const home = (): string => env['CLAUDE_CONFIG_DIR'] ?? join(homedir(), '.claude');
const encode = (path: string): string => path.replace(/[^A-Za-z0-9]/g, '-');

/** 会話の番号から、記録のファイルを探す。作業場を移した会話は、移った先のフォルダーにある。 */
export async function findRecord(ref: string): Promise<string | undefined> {
  const root = join(home(), 'projects');
  // フォルダーの名前の付け方は版で変わりうるので、会話の番号だけで探す
  for (const folder of await readdir(root)) {
    const path = join(root, folder, `${ref}.jsonl`);
    try {
      if ((await stat(path)).isFile()) return path;
    } catch (error) {
      if (!isMissing(error) && (error as NodeJS.ErrnoException).code !== 'ENOTDIR') throw error;
    }
  }
  return undefined;
}

export async function listClaude(folders: string[]): Promise<PastList> {
  const live = await liveSessions();
  const found = await Promise.all(folders.map(recordsOf));
  const files = found.flat().sort((a, b) => b.updatedAt - a.updatedAt);
  const read = async ({ path, cwd, isExact, updatedAt }: Found): Promise<ReadSession> => {
    const head = await summarize(path);
    if (head === undefined || head === BROKEN) return head;
    // 名前の似た別のフォルダーと、worktreeで始めた会話を除く
    if ((head.cwd ?? (isExact ? cwd : '')) !== cwd) return undefined;
    const ref = basename(path, '.jsonl');
    return {
      ref,
      cwd,
      title: head.title,
      updatedAt: new Date(head.at ?? updatedAt).toISOString(),
      ...(live.has(ref) ? { isLive: true } : {}),
    };
  };
  // 出さない物が多くても、出す会話の数で切る
  const results: ReadSession[] = [];
  let next = 0;
  while (next < files.length && results.filter(isShown).length < MAX_PAST) {
    results.push(...(await Promise.all(files.slice(next, next + BATCH).map(read))));
    next += BATCH;
  }
  return newestSessions(readable(results), next < files.length);
}
const isShown = (result: ReadSession): boolean => typeof result === 'object';

interface Found {
  path: string;
  cwd: string;
  /** そのフォルダーの記録か。違えば、会話の途中で移ったworktreeの記録。 */
  isExact: boolean;
  updatedAt: number;
}

async function recordsOf(cwd: string): Promise<Found[]> {
  const root = join(home(), 'projects');
  const key = encode(cwd);
  const folders = (await namesIn(root)).filter(
    (name) =>
      name === key ||
      name.startsWith(`${key}--claude-worktrees-`) ||
      (key.length > MAX_FOLDER_NAME && name.startsWith(key.slice(0, MAX_FOLDER_NAME))),
  );
  const found = await Promise.all(
    folders.map(async (folder) => {
      const names = (await namesIn(join(root, folder))).filter((name) => RECORD.test(name));
      return Promise.all(
        names.map(async (name): Promise<Found[]> => {
          const path = join(root, folder, name);
          try {
            const { mtimeMs } = await stat(path);
            return [{ path, cwd, isExact: folder === key, updatedAt: mtimeMs }];
          } catch (error) {
            if (isMissing(error)) return []; // 一覧を読む間に、CLIが動かしたか消した
            throw error;
          }
        }),
      );
    }),
  );
  return found.flat(2);
}

async function namesIn(folder: string): Promise<string[]> {
  try {
    return await readdir(folder);
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
}

/** 今動いているClaude Codeが開いている会話。印が読めないだけなら、一覧は出す。 */
async function liveSessions(): Promise<Set<string>> {
  const folder = join(home(), 'sessions');
  const names = (await namesIn(folder)).filter((name) => /^\d+\.json$/.test(name));
  const refs = await Promise.all(
    names.map(async (name) => {
      if (!isRunning(Number(basename(name, '.json')))) return '';
      try {
        return text(record(JSON.parse(await readFile(join(folder, name), 'utf8')))['sessionId']);
      } catch {
        return '';
      }
    }),
  );
  return new Set(refs.filter((ref) => ref !== ''));
}
function isRunning(pid: number): boolean {
  try {
    return kill(pid, 0);
  } catch {
    return false;
  }
}

interface Summary {
  cwd: string | undefined;
  title: string;
  /** 最後のやり取りの時刻。題を付けただけでも、ファイルの時刻は進む。 */
  at: number | undefined;
}

/** 頭と尾だけを読んで、題と始めたフォルダーを出す。裏の呼び出しか、もう無ければundefined。 */
async function summarize(path: string): Promise<Summary | typeof BROKEN | undefined> {
  const file = await open(path).catch((error: unknown) => {
    if (isMissing(error)) return undefined; // 一覧を読む間に、CLIが動かしたか消した
    throw error;
  });
  if (file === undefined) return undefined;
  try {
    const { size } = await file.stat();
    const read = async (from: number, to: number): Promise<string> => {
      const buffer = Buffer.alloc(Math.max(0, to - from));
      const { bytesRead } = await file.read(buffer, 0, buffer.length, from);
      return buffer.toString('utf8', 0, bytesRead);
    };
    let end = Math.min(size, CHUNK);
    let start = await read(0, end);
    let head = parseLines(start);
    // 初めの依頼に長い文や画像があると、頭の分だけでは行が終わらない
    while (end < Math.min(size, MAX_HEAD) && !isAsked(head)) {
      end = Math.min(size, MAX_HEAD, end * 4);
      start = await read(0, end);
      head = parseLines(start);
    }
    const tail = end < size ? parseLines(await read(Math.max(end, size - CHUNK), size)) : [];
    // 1行目を書いている途中か、長い1行を読み切れないだけなら、形が変わったとはみなさない
    const rows = [...head, ...tail];
    if (rows.length === 0 ? start.includes('\n') : isBroken(rows)) return BROKEN;
    return summaryOf(head, tail, end === size);
  } finally {
    await file.close();
  }
}

export function summaryOf(head: Raw[], tail: Raw[], isWhole: boolean): Summary | undefined {
  const rows = [...head, ...tail];
  if (isWhole && !isAsked(rows)) return undefined;
  const named = (type: string, key: string): string =>
    text(rows.findLast((row) => row['type'] === type && text(row[key]) !== '')?.[key]);
  return {
    cwd: rows.map((row) => text(row['cwd'])).find((cwd) => cwd !== ''),
    title:
      named('custom-title', 'customTitle') ||
      named('ai-title', 'aiTitle') ||
      (head.map(promptOf).find((prompt) => prompt !== undefined)?.text ?? ''),
    // 尾で行が終わっていなければ、頭の古い時刻を使わず、ファイルの時刻に任せる
    at: (isWhole ? head : tail)
      .filter(isTalk)
      .map((row) => Date.parse(text(row['timestamp'])))
      .findLast((at) => !Number.isNaN(at)),
  };
}

const isTalk = (row: Raw): boolean => row['type'] === 'user' || row['type'] === 'assistant';

/** `/usage`のような指示だけの物は、ほかの道具が裏で動かした物。人の依頼なら、応答か文がある。 */
function isAsked(rows: Raw[]): boolean {
  const hasReply = rows.some((row) => row['type'] === 'assistant');
  return rows.some((row) => {
    const prompt = promptOf(row);
    return prompt !== undefined && (!prompt.isCommand || hasReply);
  });
}

/** 発言らしい行はあるのに、知っている形の発言が1つも無いか。題だけの記録は、壊れた物に数えない。 */
function isBroken(rows: Raw[]): boolean {
  if (rows.some((row) => isTalk(row) && record(row['message'])['content'] !== undefined)) {
    return false;
  }
  return rows.some((row) => isTalk(row) || isRecord(row['message']));
}

/** 途中で切れた行と、書いている途中の行は捨てる。 */
export function parseLines(log: string): Raw[] {
  return log.split('\n').flatMap((line) => {
    if (line === '') return [];
    try {
      return [record(JSON.parse(line))];
    } catch {
      return [];
    }
  });
}

interface Prompt {
  text: string;
  /** `/`で始まる指示か。 */
  isCommand: boolean;
}

/**
 * 応答の途中で読まれた発言。ふつうの発言の行は無く、これだけが残る。
 * ほかの会話やCLIからの知らせも同じ形で入り、`isMeta`か`commandMode`で分かれる。
 */
function toldIn(row: Raw): Raw | undefined {
  const told = record(row['attachment']);
  const isTold = row['type'] === 'attachment' && told['type'] === 'queued_command';
  return isTold && told['commandMode'] === 'prompt' && told['isMeta'] !== true ? told : undefined;
}

/** 利用者が書いた発言。道具の結果や、CLIが足した文だけの行ならundefined。 */
function promptOf(row: Raw): Prompt | undefined {
  const told = toldIn(row);
  if ((row['type'] !== 'user' && told === undefined) || row['isSidechain'] === true) {
    return undefined;
  }
  if (row['isMeta'] === true || row['isCompactSummary'] === true) return undefined;
  const content = told === undefined ? record(row['message'])['content'] : told['prompt'];
  const parts =
    typeof content === 'string'
      ? [content]
      : list(content).map((part) => (part['type'] === 'image' ? '［画像］' : text(part['text'])));
  const command = parts.map(commandOf).find((found) => found !== undefined);
  if (command !== undefined) return { text: command, isCommand: true };
  const written = parts.map(withoutAdded).filter((part) => part !== '' && !INTERRUPTED.test(part));
  return written.length === 0 ? undefined : { text: written.join('\n'), isCommand: false };
}

function commandOf(part: string): string | undefined {
  if (!/^\s*<command-(?:name|message)>/.test(part)) return undefined;
  const inside = (tag: string): string =>
    new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(part)?.[1]?.trim() ?? '';
  const name = inside('command-name') || inside('command-message');
  return `${name.startsWith('/') ? '' : '/'}${name} ${inside('command-args')}`.trim();
}

function withoutAdded(part: string): string {
  let rest = part;
  for (let found = ADDED.exec(rest); found !== null; found = ADDED.exec(rest)) {
    rest = rest.slice(found[0].length);
  }
  return rest.trim();
}

export async function readClaude(ref: string): Promise<PastRecord> {
  const path = await findRecord(ref);
  if (path === undefined) throw new Error('Claude Codeの記録が見つからない');
  const items = toItems(parseLines(await readFile(path, 'utf8')));
  if (items.length === 0) {
    throw new Error('Claude Codeの記録からやり取りを読めない。記録の形が変わったおそれがある');
  }
  return newestItems(items);
}

/** 記録の行を、画面に出すやり取りに変える。 */
export function toItems(all: Raw[]): PastItem[] {
  // 番号の無い行は、CLIの控え。やり取りのつながりには入らない
  const rows = all.filter((row) => row['isSidechain'] !== true && text(row['uuid']) !== '');
  const results = resultsIn(rows);
  return chainOf(rows).flatMap((row): PastItem[] => {
    if (row['type'] !== 'assistant') {
      const prompt = promptOf(row);
      return prompt === undefined ? [] : [{ kind: 'user', text: prompt.text }];
    }
    return list(record(row['message'])['content']).flatMap((block): PastItem[] => {
      if (block['type'] === 'text' && text(block['text']).trim() !== '') {
        return [{ kind: 'text', text: text(block['text']) }];
      }
      return block['type'] === 'tool_use' ? toolItem(block, results, text(row['cwd'])) : [];
    });
  });
}

/** 今につながる行だけを古い順に返す。巻き戻して捨てた枝は、つながりに入らない。 */
function chainOf(rows: Raw[]): Raw[] {
  const places = new Map(rows.map((row, index) => [text(row['uuid']), index]));
  const chain = new Set<number>();
  let at = rows.findLastIndex((row) => row['type'] === 'user' || row['type'] === 'assistant');
  while (at >= 0 && !chain.has(at)) {
    chain.add(at);
    // 要約の後は、前の行が別の名前で書いてある
    const parent = text(rows[at]?.['parentUuid']) || text(rows[at]?.['logicalParentUuid']);
    if (parent === '') break;
    // 前の行が記録に無いことがある（要約の後など）。黙ってそこで終わりにせず、書いた順の1つ前から続ける
    at = places.get(parent) ?? at - 1;
  }
  // 同時に頼んだ道具は枝分かれして、最後の1つしかつながりに入らない。同じ応答の分を戻す
  const replyOf = (row: Raw): string => text(record(row['message'])['id']);
  const replies = new Set(rows.filter((_, index) => chain.has(index)).map(replyOf));
  return rows.filter(
    (row, index) => chain.has(index) || (replyOf(row) !== '' && replies.has(replyOf(row))),
  );
}

interface Result {
  output: string;
  isFailed: boolean;
}

/** 道具の結果。同時に動かした道具の結果は、つながりから外れることがあるので、全部の行から集める。 */
function resultsIn(rows: Raw[]): Map<string, Result> {
  const results = new Map<string, Result>();
  for (const row of rows) {
    if (row['type'] !== 'user') continue;
    for (const part of list(record(row['message'])['content'])) {
      if (part['type'] !== 'tool_result') continue;
      results.set(text(part['tool_use_id']), {
        output: resultText(part['content']),
        isFailed: part['is_error'] === true,
      });
    }
  }
  return results;
}

/** 道具の結果の文。画像などの、文でない部分は除く。 */
export function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  return list(content)
    .map((part) => text(part['text']))
    .join('\n');
}

function toolItem(block: Raw, results: Map<string, Result>, cwd: string): PastItem[] {
  const [name, input] = [text(block['name']), record(block['input'])];
  if (HIDDEN.has(name)) return [];
  if (name === 'ExitPlanMode') {
    const plan = text(input['plan']);
    return plan === '' ? [] : [{ kind: 'text', text: plan }];
  }
  const result = results.get(text(block['id']));
  const shown =
    name === 'AskUserQuestion'
      ? { title: `質問: ${text(list(input['questions'])[0]?.['question'])}` }
      : describeTool(name, input, cwd);
  return [
    {
      kind: 'tool',
      ...shown,
      ...(result === undefined ? {} : { output: result.output }),
      status: result === undefined || result.isFailed ? 'failed' : 'done',
    },
  ];
}
