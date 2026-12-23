import { basename, dirname, join } from 'node:path';
import type { FileSystemPort } from '../session/ports';
import { record, str, type Fields } from './acp';
import { isConversationId } from './childId';

/**
 * Antigravityの子（subagent）を、親の会話の起動の呼出しと結び付ける（Issue #2713）。
 *
 * 起動の通知には子の会話IDが載らない。agyが残す記録には、子へ渡した最初の連絡に起動の呼出しの
 * IDがあり、通知の`toolCallId`と一致する。一致したものだけを結び付け、順番や名前からは推測しない。
 * 記録は公開の仕様に無い形式（agy 1.6.2で確認）なので、読めないものは結び付けずに残す。
 *
 * - `brain/<親>/.system_generated/subagents/<子>.json`: 子の一覧と、止めたかどうか
 * - `brain/<子>/.system_generated/messages/*.json`: 子へ届いた連絡
 * - `brain/<親>/.system_generated/messages/*.json`: 子が手を空けたという、agyからの連絡
 */

/**
 * 子の様子。`active`は、終わった記録も止めた記録も無いことだけを表す。
 * `unknown`は、読めない連絡があって決められないこと。
 */
export type ChildRecordState = 'active' | 'idle' | 'killed' | 'unknown';

export interface ChildLink {
  readonly childId: string;
  readonly state: ChildRecordState;
}

/** 起動の呼出しの`toolCallId`から、子を引く表。 */
export type ChildLinks = ReadonlyMap<string, ChildLink>;

export const NO_CHILD_LINKS: ChildLinks = new Map();

const MAX_FILE_BYTES = 1024 * 1024;
/** 1回の読み取りで新しく読む量の上限（文字数）。 */
const MAX_TOTAL_CHARS = 16 * 1024 * 1024;
const MAX_CHILDREN = 100;
const MAX_MESSAGES = 500;
const JSON_SUFFIX = '.json';
const KILLED_STATE = 'SUBAGENT_STATE_KILLED';
const IDLE_NOTICE = 'has gone idle';

interface Message {
  readonly sender: string;
  readonly at: number;
  /** 連絡の元になった会話。 */
  readonly sourceId: string;
  /** 連絡の元になったツールの呼出し。 */
  readonly toolCallId: string;
  readonly isIdleNotice: boolean;
}

export type ReadPorts = FileSystemPort &
  Required<Pick<FileSystemPort, 'listDirectory' | 'realPath' | 'readRegularFile'>>;

/** フォルダーの連絡。`isComplete`は、すべて読めたか。 */
interface Inbox {
  readonly messages: readonly Message[];
  readonly isComplete: boolean;
}

/** 1回の読み取りで、あと何文字読めるか。 */
export interface Budget {
  left: number;
}

export function canRead(fs: FileSystemPort): fs is ReadPorts {
  return (
    fs.listDirectory !== undefined && fs.realPath !== undefined && fs.readRegularFile !== undefined
  );
}

export class AntigravityChildRecords {
  /** 連絡は書かれた後に変わらないので、読めたものは読み直さない。 */
  private readonly messages = new Map<string, Message>();
  /** 知らせ済みの理由と子。取り直しのたびに同じ警告を出さない。 */
  private readonly warned = new Set<string>();

  constructor(
    private readonly fs: FileSystemPort,
    /** agyが使うHOME。ローカルの会話では隔離HOME。 */
    readonly home: string,
    /** 結び付けられない子や読めない連絡を知らせる。agyの記録の形が変わると起きる。 */
    private readonly warn: (message: string) => void = () => undefined,
  ) {}

  /** 親の会話の子を、起動の呼出しごとに返す。記録が無ければ空。 */
  async read(parentId: string): Promise<ChildLinks> {
    const { fs } = this;
    if (!isConversationId(parentId) || !canRead(fs)) return NO_CHILD_LINKS;
    const brain = await fs.realPath(join(this.home, '.gemini', 'antigravity-cli', 'brain'));
    if (brain === undefined) return NO_CHILD_LINKS;
    const children = await namesIn(fs, folderOf(brain, parentId, 'subagents'));
    if (children.length === 0) return NO_CHILD_LINKS;
    const budget: Budget = { left: MAX_TOTAL_CHARS };
    const notices = await this.readMessages(fs, folderOf(brain, parentId, 'messages'), budget);
    const links = new Map<string, ChildLink>();
    // 開くファイルが一度に増えすぎないよう、順に読む
    const unlinked: string[] = children.slice(MAX_CHILDREN);
    for (const childId of children.slice(0, MAX_CHILDREN)) {
      const link = await this.linkOf(fs, brain, parentId, childId, notices, budget);
      if (link === undefined) unlinked.push(childId);
      else links.set(...link);
    }
    // 量の上限で後回しにした子は、次の読み取りで続きを読む
    if (budget.left > 0) this.warnUnlinked(unlinked, children.length);
    return links;
  }

  private warnUnlinked(unlinked: readonly string[], total: number): void {
    const added = unlinked.filter((childId) => !this.warned.has(childId));
    if (added.length === 0) return;
    for (const childId of added) this.warned.add(childId);
    this.warn(
      `Antigravityの子${total}件のうち${unlinked.length}件を、記録から起動と結び付けられませんでした`,
    );
  }

  /** `path`のフォルダーかファイルについて、1回だけ知らせる。 */
  private warnOnce(path: string, message: string): void {
    if (this.warned.has(path)) return;
    this.warned.add(path);
    this.warn(message);
  }

  private async linkOf(
    fs: ReadPorts,
    brain: string,
    parentId: string,
    childId: string,
    notices: Inbox | undefined,
    budget: Budget,
  ): Promise<[string, ChildLink] | undefined> {
    const received = await this.readMessages(fs, folderOf(brain, childId, 'messages'), budget);
    const launch = received?.messages
      .filter((m) => m.sender === parentId && m.toolCallId !== '')
      .reduce<Message | undefined>((a, b) => (a === undefined || b.at < a.at ? b : a), undefined);
    if (received === undefined || launch === undefined) return undefined;
    const descriptor = await readJson(
      fs,
      join(folderOf(brain, parentId, 'subagents'), childId + JSON_SUFFIX),
    );
    return [launch.toolCallId, { childId, state: stateOf(descriptor, childId, received, notices) }];
  }

  /**
   * 連絡をすべて読む。上限を超えるときは`undefined`。名前は時刻の順ではないので、一部だけを
   * 読むと起動や最後の連絡が抜け、状態を取り違える。
   */
  private async readMessages(
    fs: ReadPorts,
    folder: string,
    budget: Budget,
  ): Promise<Inbox | undefined> {
    const names = await namesIn(fs, folder);
    if (names.length > MAX_MESSAGES) {
      this.warnOnce(
        folder,
        `Antigravityの連絡が${MAX_MESSAGES}件を超える会話があり、子の状態を読めません`,
      );
      return undefined;
    }
    const messages: Message[] = [];
    for (const name of names) {
      const file = join(folder, name + JSON_SUFFIX);
      const known = this.messages.get(file);
      if (known === undefined && budget.left <= 0) return undefined;
      const message = known ?? messageOf(await readJson(fs, file, budget));
      if (message === undefined) {
        this.warnOnce(file, 'Antigravityの連絡に読めないものがあり、子の状態を決められません');
        continue;
      }
      this.messages.set(file, message);
      messages.push(message);
    }
    return { messages, isComplete: messages.length === names.length };
  }
}

/** 手を空けたという連絡より後に、子へ新しい連絡が届いていれば、まだ動いているとみる。 */
function stateOf(
  descriptor: Fields | undefined,
  childId: string,
  received: Inbox,
  notices: Inbox | undefined,
): ChildRecordState {
  if (str(descriptor?.state) === KILLED_STATE) return 'killed';
  if (descriptor === undefined || !received.isComplete || !notices?.isComplete) return 'unknown';
  const idleAt = Math.max(
    ...notices.messages.filter((m) => m.isIdleNotice && m.sourceId === childId).map((m) => m.at),
  );
  return idleAt >= Math.max(...received.messages.map((m) => m.at)) ? 'idle' : 'active';
}

function messageOf(value: Fields | undefined): Message | undefined {
  if (value === undefined) return undefined;
  const at = Date.parse(str(value.timestamp));
  if (Number.isNaN(at)) return undefined;
  const source = record(value.sourceMetadata);
  const sender = str(value.sender);
  return {
    sender,
    at,
    sourceId: str(source.conversationId),
    toolCallId: str(record(record(source.tool).toolCall).id),
    isIdleNotice: sender === 'system' && str(value.content).includes(IDLE_NOTICE),
  };
}

export function folderOf(brain: string, conversationId: string, name: string): string {
  return join(brain, conversationId, '.system_generated', name);
}

/** フォルダー直下の`<ID>.json`のID。読めなければ空にする。 */
async function namesIn(fs: ReadPorts, folder: string): Promise<string[]> {
  return (await listNames(fs, folder)).names;
}

/**
 * フォルダー直下の`<ID>.json`のID。`isComplete`は、すべて挙げられたか。
 * フォルダーがまだ無いのは正常で、リンクのときと、有無や中身を確かめられないときだけ偽にする。
 */
export async function listNames(
  fs: ReadPorts,
  folder: string,
): Promise<{ names: string[]; isComplete: boolean }> {
  const real = await fs.realPath(folder);
  if (real === undefined) {
    // 行き先の無いリンクも`undefined`になるので、名前が無いことまで確かめる
    const siblings = await fs.listDirectory(dirname(folder));
    return { names: [], isComplete: siblings?.includes(basename(folder)) === false };
  }
  const files = real === folder ? await fs.listDirectory(folder) : undefined;
  if (files === undefined) return { names: [], isComplete: false };
  const names = files
    .filter((name) => name.endsWith(JSON_SUFFIX))
    .map((name) => name.slice(0, -JSON_SUFFIX.length))
    .filter(isConversationId)
    .sort();
  return { names, isComplete: true };
}

export async function readJson(
  fs: ReadPorts,
  file: string,
  budget?: Budget,
): Promise<Fields | undefined> {
  const text = await fs.readRegularFile(file, MAX_FILE_BYTES);
  if (text === undefined) return undefined;
  if (budget !== undefined) budget.left -= text.length;
  try {
    return record(JSON.parse(text));
  } catch {
    // 書き込みの途中なら次に読めたときに使う
    return undefined;
  }
}
