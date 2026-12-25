import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { parseSessionRoots, type SessionRoot } from '../session/rootGrants';
import { isValidSessionId } from '../view/sessionLinks';
import type { ForkParents } from './forkParents';

const DIR_NAME = 'antigravity-session-roots';
/** 書きかけのファイルが残っていても、これより新しければ別のウィンドウが書いている途中とみなす。 */
const STALE_TEMPORARY_MS = 60 * 60 * 1000;

/** 足したときの実パスを添えたリポジトリ。リンクの行き先が変わると、守る場所がずれるため。 */
export interface PinnedRoot extends SessionRoot {
  readonly realPath: string;
}

export function agySessionRootsDir(globalStorageDir: string): string {
  return join(globalStorageDir, DIR_NAME);
}

/** 会話の先祖を読む（`forkParents.ts`の`readForkParents`）。 */
type ReadAncestors = (sessionId: string) => Promise<ForkParents>;

/**
 * 分岐元を読む手段が無く、守りを引き継ぐべきか分からない（Issue #2859）。一時的な失敗と違って
 * 待っても直らないので、呼び出し側が別の開き方を案内できるように分ける。
 */
export class ForkParentsUnsupportedError extends Error {
  constructor() {
    super(
      'お使いのVS Codeが古く、この会話の分岐元を確かめられないため、足したリポジトリを引き継ぐべきか分かりません。VS Codeを更新して開き直してください',
    );
    this.name = 'ForkParentsUnsupportedError';
  }
}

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
   * 分岐した会話には自分の記録を作り、後で分岐元の指定が変わっても引きずられないようにする。
   * 記録か分岐元を確かめられなければ例外を投げる。分岐元を読む手段が無いときは
   * `ForkParentsUnsupportedError`にする。
   */
  async resolve(sessionId: string): Promise<readonly PinnedRoot[]> {
    const own = await this.read(sessionId);
    if (own !== undefined) return own;
    const { parentOf, unread, unsupported } = await this.readAncestors(sessionId);
    const inherited = await this.findInherited(sessionId, parentOf);
    // どの会話にも足していなければ、分岐元を読めなくても守るものは無い
    if (inherited === undefined && unread && (await this.hasAnyRoots())) {
      if (unsupported) throw new ForkParentsUnsupportedError();
      throw new Error(
        'この会話の分岐元を確かめられないため、足したリポジトリを引き継ぐべきか分かりません。時間をおいて開き直してください',
      );
    }
    const roots = inherited ?? [];
    if (parentOf.has(sessionId)) await this.set(sessionId, roots);
    return roots;
  }

  private async findInherited(
    sessionId: string,
    parentOf: ReadonlyMap<string, string>,
  ): Promise<readonly PinnedRoot[] | undefined> {
    const seen = new Set([sessionId]);
    let ancestor = parentOf.get(sessionId);
    while (ancestor !== undefined && !seen.has(ancestor)) {
      const roots = await this.read(ancestor);
      if (roots !== undefined) return roots;
      seen.add(ancestor);
      ancestor = parentOf.get(ancestor);
    }
    return undefined;
  }

  private async hasAnyRoots(): Promise<boolean> {
    for (const name of await this.list()) {
      if (!name.endsWith('.json')) continue;
      // 読めない記録には、足したリポジトリがあるかもしれない
      const roots = await this.read(name.slice(0, -'.json'.length)).catch(() => 'unread' as const);
      if (roots?.length) return true;
    }
    return false;
  }

  private async list(): Promise<string[]> {
    try {
      return await readdir(this.dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw new Error(`会話に足したリポジトリの記録の置き場を読めません: ${this.dir}`, {
        cause: error,
      });
    }
  }

  /** 置き場を用意して実パスを返す。会話の中から記録を書き換えられないよう、隔離で覆うのに使う。 */
  async prepareDir(): Promise<string> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    return realpath(this.dir);
  }

  /**
   * 空の配列も記録する。消すと、外した会話が分岐元の記録を使ってしまうため。
   * 途中まで書いたファイルを読ませないよう、別名で書いてから置き換える。
   */
  async set(sessionId: string, roots: readonly PinnedRoot[]): Promise<void> {
    if (!isValidSessionId(sessionId))
      throw new Error('会話IDの形が想定と違うため、足したリポジトリを記録できません');
    await this.prepareDir();
    await this.removeStaleTemporaries();
    const temporary = join(this.dir, `.${randomUUID()}.tmp`);
    try {
      const stored = roots.map(({ path, access, realPath }) => ({ path, access, realPath }));
      await writeFile(temporary, JSON.stringify(stored), { mode: 0o600, flush: true });
      await rename(temporary, this.fileOf(sessionId));
    } catch (error) {
      // 片付けの失敗で、書けなかった理由を隠さない
      await rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  /** 書いている途中で終了したときの残り。消せなくても記録には影響しない。 */
  private async removeStaleTemporaries(): Promise<void> {
    for (const name of await this.list()) {
      if (!name.endsWith('.tmp')) continue;
      const path = join(this.dir, name);
      try {
        const { mtimeMs } = await stat(path);
        if (Date.now() - mtimeMs > STALE_TEMPORARY_MS) await rm(path, { force: true });
      } catch {
        // 別のウィンドウが先に片付けた
      }
    }
  }

  /** 会話自身の記録。無ければ`undefined`。 */
  async read(sessionId: string): Promise<readonly PinnedRoot[] | undefined> {
    return this.readSync(sessionId);
  }

  /** `read`と同じ。送信の直前など、確かめてから動くまでに間を空けられないときに使う。 */
  readSync(sessionId: string): readonly PinnedRoot[] | undefined {
    // `set`が断るIDには、記録も無い
    if (!isValidSessionId(sessionId)) return undefined;
    const file = this.fileOf(sessionId);
    let text: string;
    try {
      text = readFileSync(file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw new Error(
        `会話に足したリポジトリの記録を読めません（${String((error as NodeJS.ErrnoException).code)}）: ${file}`,
        { cause: error },
      );
    }
    const roots = parsePinnedRoots(parseJson(text));
    if (roots === undefined)
      throw new Error(
        `会話に足したリポジトリの記録が壊れています。次のファイルを消して開き直し、要るリポジトリを足し直してください: ${file}`,
      );
    return roots;
  }

  private fileOf(sessionId: string): string {
    return join(this.dir, `${sessionId}.json`);
  }
}

/** 形が違えば`undefined`。 */
function parsePinnedRoots(value: unknown): readonly PinnedRoot[] | undefined {
  const roots = parseSessionRoots(value);
  if (roots === undefined) return undefined;
  const realPaths = (value as { realPath?: unknown }[]).map((item) => item.realPath);
  const pinned = roots.flatMap((root, i) => {
    const realPath = realPaths[i];
    return typeof realPath === 'string' && isAbsolute(realPath) ? [{ ...root, realPath }] : [];
  });
  return pinned.length === roots.length ? pinned : undefined;
}

/** JSONでなければ`undefined`。 */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
