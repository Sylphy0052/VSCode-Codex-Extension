import * as path from 'node:path';
import { isSessionId } from '../codex/argvBuilder';
import type { ChildItemsRead } from '../provider/childHistory';
import type { FileSystemPort } from '../session/ports';
import { createTranscriptBuilder } from './transcript';

/**
 * Claude Codeの子（subagent）の会話を、親のtranscriptの隣の記録から読む（Issue #2438）。
 *
 * 子の会話は`<親のtranscriptの場所>/<親のセッションID>/subagents/agent-*.jsonl`にあり、同名の
 * `.meta.json`の`toolUseId`が子ID（親が起動したAgent・Taskのtool_use id）に当たる。
 * 子IDが親の会話に属するかは呼び出し側が確かめ済みで、ここでは記録を安全に選んで読むだけにする
 * （親のセッションIDの形・`subagents`の外を指すリンク・大きすぎるメタを読まない）。
 */

/** `.meta.json`の大きさの上限。本物は数百バイトで、これを超えるものは別物として読まない。 */
const MAX_META_BYTES = 64 * 1024;

/**
 * 子の記録本体の大きさの上限。項目をすべてメモリへ載せるので、際限なく読まない。
 * 手元の実物は最大14MBほどで、その数倍までを許す。
 */
const MAX_JSONL_BYTES = 64 * 1024 * 1024;

/** 1つの親で調べる`.meta.json`の件数の上限。 */
const MAX_META_FILES = 500;

const META_NAME = /^agent-[A-Za-z0-9_-]+\.meta\.json$/u;

export interface ChildTranscriptPorts {
  fs: FileSystemPort;
  /** 親のセッションIDからtranscriptの場所を引く（`ClaudeSessionStore.resolveTranscriptPath`）。 */
  resolveTranscriptPath(sessionId: string): Promise<string | undefined>;
}

const FAILED: ChildItemsRead = { ok: false, code: 'failed' };

/** 子の記録を読むのに要る口。 */
type ReadPorts = FileSystemPort &
  Required<Pick<FileSystemPort, 'listDirectory' | 'realPath' | 'fileInfo'>>;

function canRead(fs: FileSystemPort): fs is ReadPorts {
  return fs.listDirectory !== undefined && fs.realPath !== undefined && fs.fileInfo !== undefined;
}

/** `target`の実体が`dir`の直下にある、`maxBytes`以下の通常のファイルなら、実体のパスを返す。 */
async function realFileIn(
  fs: ReadPorts,
  dir: string,
  target: string,
  maxBytes: number,
): Promise<string | undefined> {
  const real = await fs.realPath(target);
  if (real === undefined || path.dirname(real) !== dir) {
    return undefined;
  }
  const info = await fs.fileInfo(real);
  return info !== undefined && info.isFile && info.size <= maxBytes ? real : undefined;
}

/** 親の記録の隣の`subagents`の実体。`subagents`自体が外を指すリンクなら`undefined`。 */
async function subagentsDir(
  fs: ReadPorts,
  transcript: string,
  parentSessionId: string,
): Promise<string | undefined> {
  const base = await fs.realPath(path.dirname(transcript));
  if (base === undefined) {
    return undefined;
  }
  const expected = path.join(base, parentSessionId, 'subagents');
  return (await fs.realPath(expected)) === expected ? expected : undefined;
}

/** 1行ずつ渡す。読めなければ`false`。 */
async function eachLine(
  fs: FileSystemPort,
  filePath: string,
  onLine: (line: string) => void,
): Promise<boolean> {
  if (fs.forEachLine !== undefined) {
    return fs.forEachLine(filePath, onLine);
  }
  const content = await fs.readTextFile(filePath);
  content?.split('\n').forEach(onLine);
  return content !== undefined;
}

function toolUseIdOf(text: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== 'object' || parsed === null) {
      return undefined;
    }
    const id = (parsed as Record<string, unknown>)['toolUseId'];
    return typeof id === 'string' ? id : undefined;
  } catch {
    return undefined;
  }
}

export async function readClaudeChildItems(
  ports: ChildTranscriptPorts,
  parentSessionId: string,
  childId: string,
): Promise<ChildItemsRead> {
  const { fs } = ports;
  if (!isSessionId(parentSessionId) || !canRead(fs)) {
    return FAILED;
  }
  const transcript = await ports.resolveTranscriptPath(parentSessionId);
  const dir =
    transcript === undefined ? undefined : await subagentsDir(fs, transcript, parentSessionId);
  const names = dir === undefined ? undefined : await fs.listDirectory(dir);
  if (dir === undefined || names === undefined) {
    return FAILED;
  }
  const metaNames = names
    .filter((name) => META_NAME.test(name))
    .sort()
    .slice(0, MAX_META_FILES);
  for (const metaName of metaNames) {
    const meta = await realFileIn(fs, dir, path.join(dir, metaName), MAX_META_BYTES);
    const text = meta === undefined ? undefined : await fs.readTextFile(meta);
    if (text === undefined || toolUseIdOf(text) !== childId) {
      continue;
    }
    const jsonl = path.join(dir, metaName.replace(/\.meta\.json$/u, '.jsonl'));
    const real = await realFileIn(fs, dir, jsonl, MAX_JSONL_BYTES);
    const builder = createTranscriptBuilder({ sidechain: true });
    if (real === undefined || !(await eachLine(fs, real, (line) => builder.push(line)))) {
      return FAILED;
    }
    return { ok: true, items: builder.result().items };
  }
  return FAILED;
}
