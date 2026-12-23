import { join } from 'node:path';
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

/** 子の様子。`active`は、終わった記録も止めた記録も無いことだけを表す。 */
export type ChildRecordState = 'active' | 'idle' | 'killed';

export interface ChildLink {
  readonly childId: string;
  readonly state: ChildRecordState;
}

/** 起動の呼出しの`toolCallId`から、子を引く表。 */
export type ChildLinks = ReadonlyMap<string, ChildLink>;

export const NO_CHILD_LINKS: ChildLinks = new Map();

const MAX_FILE_BYTES = 1024 * 1024;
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

type ReadPorts = FileSystemPort &
  Required<Pick<FileSystemPort, 'listDirectory' | 'realPath' | 'fileInfo'>>;

function canRead(fs: FileSystemPort): fs is ReadPorts {
  return fs.listDirectory !== undefined && fs.realPath !== undefined && fs.fileInfo !== undefined;
}

export class AntigravityChildRecords {
  /** 連絡は書かれた後に変わらないので、読めたものは読み直さない。 */
  private readonly messages = new Map<string, Message>();

  constructor(
    private readonly fs: FileSystemPort,
    /** agyが使うHOME。ローカルの会話では隔離HOME。 */
    private readonly home: string,
  ) {}

  /** 親の会話の子を、起動の呼出しごとに返す。記録が無ければ空。 */
  async read(parentId: string): Promise<ChildLinks> {
    const { fs } = this;
    if (!isConversationId(parentId) || !canRead(fs)) return NO_CHILD_LINKS;
    const brain = await fs.realPath(join(this.home, '.gemini', 'antigravity-cli', 'brain'));
    if (brain === undefined) return NO_CHILD_LINKS;
    const children = await namesIn(fs, folderOf(brain, parentId, 'subagents'), MAX_CHILDREN);
    if (children.length === 0) return NO_CHILD_LINKS;
    const notices = await this.readMessages(fs, folderOf(brain, parentId, 'messages'));
    const links = await Promise.all(
      children.map((childId) => this.linkOf(fs, brain, parentId, childId, notices)),
    );
    return new Map(links.filter((link) => link !== undefined));
  }

  private async linkOf(
    fs: ReadPorts,
    brain: string,
    parentId: string,
    childId: string,
    notices: readonly Message[],
  ): Promise<[string, ChildLink] | undefined> {
    const received = await this.readMessages(fs, folderOf(brain, childId, 'messages'));
    const launch = received
      .filter((m) => m.sender === parentId && m.toolCallId !== '')
      .reduce<Message | undefined>((a, b) => (a === undefined || b.at < a.at ? b : a), undefined);
    if (launch === undefined) return undefined;
    const descriptor = await readJson(
      fs,
      join(folderOf(brain, parentId, 'subagents'), childId + JSON_SUFFIX),
    );
    return [
      launch.toolCallId,
      { childId, state: stateOf(str(descriptor?.state), childId, received, notices) },
    ];
  }

  private async readMessages(fs: ReadPorts, folder: string): Promise<Message[]> {
    const names = await namesIn(fs, folder, MAX_MESSAGES);
    const read = await Promise.all(
      names.map(async (name) => {
        const file = join(folder, name + JSON_SUFFIX);
        const known = this.messages.get(file);
        if (known !== undefined) return known;
        const message = messageOf(await readJson(fs, file));
        if (message !== undefined) this.messages.set(file, message);
        return message;
      }),
    );
    return read.filter((message) => message !== undefined);
  }
}

/** 手を空けたという連絡より後に、子へ新しい連絡が届いていれば、まだ動いているとみる。 */
function stateOf(
  state: string,
  childId: string,
  received: readonly Message[],
  notices: readonly Message[],
): ChildRecordState {
  if (state === KILLED_STATE) return 'killed';
  const idleAt = Math.max(
    ...notices.filter((m) => m.isIdleNotice && m.sourceId === childId).map((m) => m.at),
  );
  return idleAt >= Math.max(...received.map((m) => m.at)) ? 'idle' : 'active';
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

function folderOf(brain: string, conversationId: string, name: string): string {
  return join(brain, conversationId, '.system_generated', name);
}

/** フォルダー直下の`<ID>.json`のID。フォルダーがほかの場所へのリンクなら読まない。 */
async function namesIn(fs: ReadPorts, folder: string, max: number): Promise<string[]> {
  if ((await fs.realPath(folder)) !== folder) return [];
  return ((await fs.listDirectory(folder)) ?? [])
    .filter((name) => name.endsWith(JSON_SUFFIX))
    .map((name) => name.slice(0, -JSON_SUFFIX.length))
    .filter(isConversationId)
    .sort()
    .slice(0, max);
}

async function readJson(fs: ReadPorts, file: string): Promise<Fields | undefined> {
  if ((await fs.realPath(file)) !== file) return undefined;
  const info = await fs.fileInfo(file);
  if (info === undefined || !info.isFile || info.size > MAX_FILE_BYTES) return undefined;
  const text = await fs.readTextFile(file);
  if (text === undefined) return undefined;
  try {
    return record(JSON.parse(text));
  } catch {
    // 書き込みの途中なら次に読めたときに使う
    return undefined;
  }
}
