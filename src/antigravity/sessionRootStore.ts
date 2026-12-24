import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseSessionRoots, type SessionRoot } from '../session/rootGrants';
import { isValidSessionId } from '../view/sessionLinks';

const DIR_NAME = 'antigravity-session-roots';

export function agySessionRootsDir(globalStorageDir: string): string {
  return join(globalStorageDir, DIR_NAME);
}

/** 会話の先祖を読む（`forkParents.ts`の`readForkParents`）。 */
type ReadAncestors = (sessionId: string) => Promise<{ parentOf: ReadonlyMap<string, string> }>;

/**
 * Antigravityの会話に足したリポジトリの記録（Issue #2776）。`vscode`に依存しない。
 *
 * 隔離は起動のたびに組み立てるので、開き直し・分岐・一時質問でも同じ守りを付けられるよう、
 * 会話ごとに1つのファイルへ持つ。まとめて1つにしないのは、壊れたときに、足していない会話まで
 * 開けなくなったり、全会話の守りが外れたりするのを防ぐため。
 */
export class AgySessionRootStore {
  constructor(
    private readonly dir: string,
    private readonly readAncestors: ReadAncestors,
  ) {}

  /**
   * 会話に足したリポジトリ。会話自身の記録が無ければ、最も近い分岐元の記録を使う。複製した直後に
   * 途切れると、分岐元の内容を写した会話が、記録の無いままAntigravityの履歴に残るため。
   * 記録を読めなければ例外を投げる。
   */
  async resolve(sessionId: string): Promise<readonly SessionRoot[]> {
    const own = await this.read(sessionId);
    if (own !== undefined) return own;
    const { parentOf } = await this.readAncestors(sessionId);
    const seen = new Set([sessionId]);
    let ancestor = parentOf.get(sessionId);
    while (ancestor !== undefined && !seen.has(ancestor)) {
      const roots = await this.read(ancestor);
      if (roots !== undefined) return roots;
      seen.add(ancestor);
      ancestor = parentOf.get(ancestor);
    }
    return [];
  }

  /**
   * 空の配列も記録する。消すと、外した会話が分岐元の記録を使ってしまうため。
   * 途中まで書いたファイルを読ませないよう、別名で書いてから置き換える。
   */
  async set(sessionId: string, roots: readonly SessionRoot[]): Promise<void> {
    if (!isValidSessionId(sessionId))
      throw new Error('会話IDの形が想定と違うため、足したリポジトリを記録できません');
    await mkdir(this.dir, { recursive: true });
    const temporary = join(this.dir, `.${randomUUID()}.tmp`);
    try {
      const stored = roots.map(({ path, access }) => ({ path, access }));
      await writeFile(temporary, JSON.stringify(stored), 'utf8');
      await rename(temporary, this.fileOf(sessionId));
    } catch (error) {
      await rm(temporary, { force: true });
      throw error;
    }
  }

  /** 記録が無ければ`undefined`。 */
  private async read(sessionId: string): Promise<readonly SessionRoot[] | undefined> {
    // `set`が断るIDには、記録も無い
    if (!isValidSessionId(sessionId)) return undefined;
    let text: string;
    try {
      text = await readFile(this.fileOf(sessionId), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw new Error('会話に足したリポジトリの記録を読めません', { cause: error });
    }
    const roots = parseSessionRoots(parseJson(text));
    if (roots === undefined) throw new Error('会話に足したリポジトリの記録が壊れています');
    return roots;
  }

  private fileOf(sessionId: string): string {
    return join(this.dir, `${sessionId}.json`);
  }
}

/** JSONでなければ`undefined`。 */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
