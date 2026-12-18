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

/** 1つの親で調べる`.meta.json`の件数の上限。 */
const MAX_META_FILES = 500;

const META_NAME = /^agent-[A-Za-z0-9_-]+\.meta\.json$/u;

export interface ChildTranscriptPorts {
  fs: FileSystemPort;
  /** 親のセッションIDからtranscriptの場所を引く（`ClaudeSessionStore.resolveTranscriptPath`）。 */
  resolveTranscriptPath(sessionId: string): Promise<string | undefined>;
}

const FAILED: ChildItemsRead = { ok: false, code: 'failed' };

/** `target`の実体が`dir`の直下にある通常のファイルか。 */
async function realFileIn(
  fs: Required<Pick<FileSystemPort, 'realPath' | 'fileInfo'>>,
  dir: string,
  target: string,
  maxBytes?: number,
): Promise<string | undefined> {
  const real = await fs.realPath(target);
  if (real === undefined || path.dirname(real) !== dir) {
    return undefined;
  }
  const info = await fs.fileInfo(real);
  if (info === undefined || !info.isFile || (maxBytes !== undefined && info.size > maxBytes)) {
    return undefined;
  }
  return real;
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
  if (
    !isSessionId(parentSessionId) ||
    fs.listDirectory === undefined ||
    fs.realPath === undefined ||
    fs.fileInfo === undefined
  ) {
    return FAILED;
  }
  const checked = { realPath: fs.realPath.bind(fs), fileInfo: fs.fileInfo.bind(fs) };
  const transcript = await ports.resolveTranscriptPath(parentSessionId);
  if (transcript === undefined) {
    return FAILED;
  }
  const dir = await fs.realPath(path.join(path.dirname(transcript), parentSessionId, 'subagents'));
  const names = dir === undefined ? undefined : await fs.listDirectory(dir);
  if (dir === undefined || names === undefined) {
    return FAILED;
  }
  const metaNames = names
    .filter((name) => META_NAME.test(name))
    .sort()
    .slice(0, MAX_META_FILES);
  for (const metaName of metaNames) {
    const meta = await realFileIn(checked, dir, path.join(dir, metaName), MAX_META_BYTES);
    const text = meta === undefined ? undefined : await fs.readTextFile(meta);
    if (text === undefined || toolUseIdOf(text) !== childId) {
      continue;
    }
    const jsonl = await realFileIn(
      checked,
      dir,
      path.join(dir, metaName.replace(/\.meta\.json$/u, '.jsonl')),
    );
    if (jsonl === undefined) {
      return FAILED;
    }
    const builder = createTranscriptBuilder({ sidechain: true });
    if (fs.forEachLine !== undefined) {
      if (!(await fs.forEachLine(jsonl, (line) => builder.push(line)))) {
        return FAILED;
      }
    } else {
      const content = await fs.readTextFile(jsonl);
      if (content === undefined) {
        return FAILED;
      }
      for (const line of content.split('\n')) {
        builder.push(line);
      }
    }
    return { ok: true, items: builder.result().items };
  }
  return FAILED;
}
