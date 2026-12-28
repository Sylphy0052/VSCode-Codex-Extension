/**
 * ファイルをまとめて戻し、失敗したら元へ返す（Issue #2429）。
 *
 * 書く前に今の内容を控え、書く直前・書いた直後・元へ返す直前にハッシュを比べる。
 * 別の編集が入ったファイルは上書きしない。途中に`await`を挟まず、他の会話の操作を割り込ませない。
 */

import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { displayPath, readForCheckpoint } from '../chat/workspaceCheckpoints';
import { excludeReasonLabel } from '../webview/missionControl/checkpointFormat';
import type { RestoreTarget } from './plan';

export type CurrentFile =
  { kind: 'file'; bytes: Buffer } | { kind: 'absent' } | { kind: 'unusable'; reason: string };

/** 控えを残す期間。過ぎた控えは次に戻すときに消す。 */
export const BACKUP_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export function hashOf(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** 今の内容を読む。リンク・範囲外・秘密情報の名前などは復元点と同じ規則で扱わない。 */
export function readCurrent(cwd: string, file: string): CurrentFile {
  const result = readForCheckpoint(cwd, file);
  if (result.kind === 'excluded') {
    return {
      kind: 'unusable',
      reason: `今の内容を扱えません（${excludeReasonLabel(result.reason)}）`,
    };
  }
  if (result.kind === 'absent' && !fs.existsSync(path.dirname(path.resolve(cwd, file)))) {
    return { kind: 'unusable', reason: '親フォルダーがありません' };
  }
  return result;
}

function currentHash(cwd: string, file: string): string | null | undefined {
  const current = readCurrent(cwd, file);
  if (current.kind === 'unusable') return undefined;
  return current.kind === 'absent' ? null : hashOf(current.bytes);
}

/**
 * `target`と同じフォルダーの一時ファイルへ`content`を書き、そのパスを返す。権限は`target`に合わせる。
 * 遅れて返る容量不足も受け取れるよう、書いた後に同期する。書けなければ消して投げる。
 */
function writeBeside(target: string, content: Buffer): string {
  const temporary = path.join(path.dirname(target), `.${randomUUID()}.restore-tmp`);
  try {
    const mode = fs.existsSync(target) ? fs.statSync(target).mode & 0o777 : undefined;
    const fd = fs.openSync(temporary, 'wx');
    try {
      fs.writeFileSync(fd, content);
      syncIfSupported(fd);
    } finally {
      fs.closeSync(fd);
    }
    if (mode !== undefined) fs.chmodSync(temporary, mode);
    return temporary;
  } catch (error) {
    fs.rmSync(temporary, { force: true });
    throw error;
  }
}

function syncIfSupported(fd: number): void {
  try {
    fs.fsyncSync(fd);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'EINVAL' && code !== 'ENOSYS' && code !== 'ENOTSUP') throw error;
  }
}

/**
 * 同じフォルダーの一時ファイルへ書いてから差し替える。容量不足などで途中まで書いた内容を残さない。
 */
function put(cwd: string, file: string, content: Buffer | null): void {
  const target = path.resolve(cwd, file);
  if (content === null) {
    fs.rmSync(target, { force: true });
    return;
  }
  const temporary = writeBeside(target, content);
  try {
    fs.renameSync(temporary, target);
  } catch (error) {
    fs.rmSync(temporary, { force: true });
    throw error;
  }
}

interface UndoEntry {
  path: string;
  original: Buffer | null;
  /** 戻した後の内容のハッシュ。まだ書いていなければ`undefined`。 */
  written: string | null | undefined;
  /** 今の内容を書いておいた、同じフォルダーの一時ファイル（`reserve`）。 */
  spare?: string | undefined;
  /** 書いている間に人が保存した。人の内容が新しいので、元へ返さない。 */
  isSavedByUser?: boolean;
}

/** 元へ返した結果。どれも空なら、全部が戻す前の内容のまま。 */
export interface UndoResult {
  /** 別の変更が入ったか書き込めなかったため、返せなかったファイル。 */
  left: string[];
  /** 控えられなかったファイル。途中まで書かれていても分からない。 */
  missed: readonly string[];
  /** 返せなかったファイルの、戻す前の内容を残した一時ファイル。 */
  spares: { file: string; spare: string }[];
}

/** 戻す前の内容の控え。 */
export class FileUndo {
  private constructor(
    private readonly cwd: string,
    private readonly entries: UndoEntry[],
    /** 控えられなかったファイル。元へ返せない。 */
    readonly missed: readonly string[],
  ) {}

  static capture(cwd: string, files: readonly string[]): FileUndo {
    const entries: UndoEntry[] = [];
    const missed: string[] = [];
    for (const file of new Set(files.map((f) => displayPath(cwd, f)))) {
      const current = readCurrent(cwd, file);
      if (current.kind === 'unusable') missed.push(file);
      else
        entries.push({
          path: file,
          original: current.kind === 'file' ? current.bytes : null,
          written: undefined,
        });
    }
    return new FileUndo(cwd, entries, missed);
  }

  /**
   * 今の内容を、同じフォルダーの一時ファイルへも書いておく（Issue #2849）。元へ返すときは名前を
   * 移すだけになり、空きが無くても返せる。1件でも書けなければ全部消して投げる。
   */
  reserve(): void {
    try {
      for (const entry of this.entries) {
        if (entry.original === null) continue;
        entry.spare = writeBeside(path.resolve(this.cwd, entry.path), entry.original);
      }
    } catch (error) {
      this.release();
      throw error;
    }
  }

  /** `reserve`で書いた一時ファイルを消す。消せずに残ったパスを返す。 */
  release(): string[] {
    const left: string[] = [];
    for (const entry of this.entries) {
      const { spare } = entry;
      if (spare === undefined) continue;
      try {
        fs.rmSync(spare, { force: true });
        entry.spare = undefined;
      } catch {
        left.push(spare);
      }
    }
    return left;
  }

  /** 拡張の外（CLI）が書いた後の内容を、書いた内容として覚える。`saved`は人が保存した絶対パス。 */
  seal(saved: ReadonlySet<string>): void {
    // 人が保存したファイルと読めなくなったファイルは一致しない値にし、元へ返さずに知らせる
    for (const entry of this.entries) {
      entry.isSavedByUser = saved.has(path.resolve(this.cwd, entry.path));
      entry.written = entry.isSavedByUser
        ? ''
        : (currentHash(this.cwd, entry.path) ?? (this.isAbsent(entry.path) ? null : ''));
    }
  }

  private isAbsent(file: string): boolean {
    return readCurrent(this.cwd, file).kind === 'absent';
  }

  /** 控えをファイルとして残す。 */
  save(directory: string): void {
    for (const { path: file, original } of this.entries) {
      if (original === null) continue;
      const target = path.join(directory, file);
      fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
      fs.writeFileSync(target, original, { flag: 'wx', mode: 0o600 });
    }
  }

  /** 控えた時点の内容が、一覧を出した時点と同じか。違うファイルを返す。 */
  changedSince(targets: readonly RestoreTarget[]): string[] {
    return targets
      .filter(({ path: file, expected }) => {
        const entry = this.entries.find((e) => e.path === file);
        if (!entry) return true;
        return (entry.original === null ? null : hashOf(entry.original)) !== expected;
      })
      .map((t) => t.path);
  }

  /** 1件ずつ戻す。失敗したら例外を投げる。元へ返すのは呼び出し側が`undo`で行う。 */
  write(targets: readonly RestoreTarget[]): void {
    for (const { path: file, expected, content } of targets) {
      const entry = this.entries.find((e) => e.path === file);
      if (!entry || currentHash(this.cwd, file) !== expected) {
        throw new Error(`戻している間に内容が変わりました: ${file}`);
      }
      const hash = content === null ? null : hashOf(content);
      put(this.cwd, file, content);
      entry.written = hash;
      if (currentHash(this.cwd, file) !== hash) {
        throw new Error(`書いた内容を確かめられませんでした: ${file}`);
      }
    }
  }

  /**
   * 書いたファイルを逆順で元へ返す。書いた内容のままでないファイルは上書きしない。
   * 返せなかったファイルに控えの一時ファイルがあれば、戻す前の内容を失わないよう残す。
   */
  undo(): UndoResult {
    const left: string[] = [];
    const spares: UndoResult['spares'] = [];
    for (const entry of [...this.entries].reverse()) {
      if (entry.written === undefined || this.restore(entry)) continue;
      left.push(entry.path);
      if (entry.spare !== undefined && !entry.isSavedByUser) {
        spares.push({ file: entry.path, spare: entry.spare });
        entry.spare = undefined;
      }
    }
    return { left: left.reverse(), missed: this.missed, spares: spares.reverse() };
  }

  private restore(entry: UndoEntry): boolean {
    const original = entry.original === null ? null : hashOf(entry.original);
    try {
      const now = currentHash(this.cwd, entry.path);
      if (now !== original) {
        if (now !== entry.written) return false;
        this.giveBack(entry);
      }
      entry.written = undefined;
      return true;
    } catch {
      return false;
    }
  }

  private giveBack(entry: UndoEntry): void {
    if (entry.spare === undefined) {
      put(this.cwd, entry.path, entry.original);
      return;
    }
    fs.renameSync(entry.spare, path.resolve(this.cwd, entry.path));
    entry.spare = undefined;
  }
}

/**
 * 通知に出す形にする。文にはファイル名やCLIのエラーが入り、VS Codeの通知は`[文字](command:...)`を
 * リンクにするので、その形を崩す（Issue #2338）。
 */
export function asNoticeText(message: string): string {
  return message.replaceAll('](', '] (');
}

/** 理由の文に句点を補う。CLIの出力をそのまま含むので、終わり方が決まっていない。 */
export function asSentence(reason: string): string {
  const text = reason.trim();
  return /[。.!?！？]$/u.test(text) ? text : `${text}。`;
}

/** 元へ返した結果の文。`directory`は控えの置き場。 */
export function undoNote({ left, missed, spares }: UndoResult, directory?: string): string {
  const notes: string[] = [];
  if (left.length > 0) {
    notes.push(
      `次のファイルは、別の変更が入ったか書き込めなかったため、元へ返していません: ${left.join('、')}。`,
    );
    const kept =
      directory === undefined ? spares.map((s) => `${s.file} → ${s.spare}`) : [directory];
    if (kept.length > 0) notes.push(`戻す前の内容の控え: ${kept.join('、')}`);
  }
  if (missed.length > 0) {
    notes.push(
      `次のファイルは控えを取れない種類のため、元へ返していません。内容を確かめてください: ${missed.join('、')}`,
    );
  }
  return notes.length === 0 ? 'ファイルは戻す前の内容のままです。' : notes.join(' ');
}

/** 期限を過ぎた控えを消す。`root`の直下に、この機能が作った名前のフォルダーだけを対象にする。 */
export async function pruneBackups(root: string, now: number): Promise<void> {
  let names: string[];
  try {
    names = await fs.promises.readdir(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  for (const name of names) {
    const at = /^(\d{13})-[0-9a-f-]{36}$/u.exec(name)?.[1];
    if (at !== undefined && now - Number(at) > BACKUP_TTL_MS) {
      await fs.promises.rm(path.join(root, name), { recursive: true, force: true });
    }
  }
}

export function backupDirectory(root: string, now: number): string {
  return path.join(root, `${String(now).padStart(13, '0')}-${randomUUID()}`);
}
