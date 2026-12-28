/**
 * 会話とファイルを、選んだ発言の直前へまとめて戻す（Issue #2429）。
 *
 * 会話の分岐を用意してからファイルを戻し、全件戻せたら分岐した会話を開く。途中で失敗したら
 * ファイルを元へ返す。元の会話には触れない。
 */

import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

import type { ChatItem } from '../appserver/chatState';
import type { OperationState } from '../chat/workspaceCheckpoints';
import { isPathWithinRoot } from '../orchestrator/escalation';
import type { RestorePoint, RestorePreview } from '../webview/missionControl/restoreProtocol';
import {
  FileUndo,
  asSentence,
  backupDirectory,
  hashOf,
  pruneBackups,
  readCurrent,
  undoNote,
} from './files';
import { buildRestorePlan, pointText, restorePoints, type RestorePlan } from './plan';

export interface RestoreRef {
  provider: 'claude' | 'codex' | 'antigravity';
  sessionId: string;
}

/** 用意した分岐。`open`を呼ぶまで画面には出さない。 */
export interface RestoreBranch {
  /**
   * 分岐した会話を開き、選んだ発言の本文を入力欄へ入れる（送らない）。開けなければ例外を投げる。
   * 開いた後で起動の失敗が分かったら`onFailed`を1回呼ぶ。
   */
  open(onFailed: (reason: string) => void): Promise<void>;
  /** 開かずに終わったときに伝えること。 */
  unused?: string;
}

/** 会話を切る位置の判断と分岐。CLIごとに違う。 */
export interface RestoreBranching {
  /** 戻す先に選べる発言か。 */
  selectable(messageId: string): boolean;
  /** 分岐できない理由。 */
  check(messageId: string): Promise<string | undefined>;
  branch(messageId: string): Promise<RestoreBranch>;
}

/** 戻す会話。 */
export interface RestoreSource extends RestoreBranching {
  readonly cwd: string;
  items(): readonly ChatItem[];
  /** 今は戻せない理由。 */
  blocked(): string | undefined;
  stateOf(operationId: string): OperationState | undefined;
  bodyOf(hash: string): Buffer | undefined;
}

/** 動いている会話。 */
export interface RunningSession extends RestoreRef {
  cwd: string;
  title: string;
}

export interface RestorerDeps {
  source(ref: RestoreRef): RestoreSource | undefined;
  running(): readonly (Omit<RunningSession, 'provider'> & { provider: string })[];
  /** 絶対パスのうち、未保存の編集があるもの。 */
  unsaved(files: readonly string[]): readonly string[];
  /** 戻す前の内容の控えを置くフォルダー。 */
  backupRoot: string;
  notify(message: string): void;
  log: { warn(message: string): void };
  now?: () => number;
}

interface PendingPreview {
  id: string;
  ref: RestoreRef;
  messageId: string;
  signature: string;
}

const sameRef = (a: { provider: string; sessionId: string }, b: RestoreRef): boolean =>
  a.provider === b.provider && a.sessionId === b.sessionId;

const reasonOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** 記録できず戻していない変更があることを伝える文（Issue #2684）。無ければ空。 */
function untrackedNote(count: number): string {
  return count > 0
    ? `コマンドなどの実行が${count}件あり、それによるファイルの変更は戻していません。`
    : '';
}

/** 確かめた内容と、戻す直前の内容が同じかを比べるための値。 */
function signatureOf({ targets, files, untracked, blocked }: RestorePlan): string {
  return JSON.stringify([
    targets.map((t) => [t.path, t.expected, t.content === null ? null : hashOf(t.content)]),
    files,
    untracked,
    blocked,
  ]);
}

/** 結果の受け取り先。何も渡さなければ、失敗は通知で知らせる。 */
export interface RestoreReport {
  /** `apply`が返す失敗を、呼び出し側の画面が今表示できるか。表示できれば通知を重ねない。 */
  delivered?(): boolean;
  /** `apply`が返った後に起動の失敗が届いたとき。画面の成功の文を置き換えるのに使う。 */
  lateFailure?(message: string): void;
}

export class Restorer {
  private pending: PendingPreview | undefined;
  private running = false;

  constructor(private readonly deps: RestorerDeps) {}

  list(ref: RestoreRef): RestorePoint[] {
    const source = this.sourceOf(ref);
    return restorePoints(source.items(), (id) => source.selectable(id));
  }

  async preview(ref: RestoreRef, messageId: string): Promise<RestorePreview> {
    const source = this.sourceOf(ref);
    const refusal = await source.check(messageId);
    const plan = this.planOf(source, messageId);
    const blocked = [
      ...(refusal === undefined ? [] : [refusal]),
      ...this.obstacles(ref, source, plan),
    ];
    const id = randomUUID();
    this.pending = { id, ref, messageId, signature: signatureOf(plan) };
    const text = source.items().find((item) => item.id === messageId)?.text ?? '';
    return {
      previewId: id,
      messageId,
      text: pointText(text),
      files: plan.files,
      untracked: plan.untracked,
      blocked,
    };
  }

  /** 確かめた内容で戻す。結果の文を返す。 */
  async apply(ref: RestoreRef, previewId: string, report: RestoreReport = {}): Promise<string> {
    if (this.running) throw new Error('別の復元を進めています。終わってからやり直してください。');
    const pending = this.pending;
    if (pending?.id !== previewId || !sameRef(pending.ref, ref))
      throw new Error('確かめた内容が古くなりました。影響を確かめ直してください。');
    this.pending = undefined;
    this.running = true;
    try {
      return await this.restore(pending, report);
    } finally {
      this.running = false;
    }
  }

  private async restore(pending: PendingPreview, report: RestoreReport): Promise<string> {
    const now = (this.deps.now ?? Date.now)();
    const source = this.sourceOf(pending.ref);
    // 戻せないと分かっているときは、分岐を作らない
    this.verified(pending);
    try {
      await pruneBackups(this.deps.backupRoot, now);
    } catch (error) {
      this.deps.log.warn(`古い控えを消せませんでした: ${reasonOf(error)}`);
    }
    let branch: RestoreBranch;
    try {
      branch = await source.branch(pending.messageId);
    } catch (error) {
      throw new Error(`会話を分岐できなかったため、ファイルは戻していません: ${reasonOf(error)}`, {
        cause: error,
      });
    }
    const unused = branch.unused ?? '';

    // ここからファイルを書き終えるまで`await`を挟まない。他の会話の操作を割り込ませないため
    let plan: RestorePlan;
    try {
      plan = this.verified(pending);
    } catch (error) {
      throw new Error(`${reasonOf(error)}${unused}`, { cause: error });
    }
    const { targets } = plan;
    const undo = FileUndo.capture(
      source.cwd,
      targets.map((t) => t.path),
    );
    const directory = backupDirectory(this.deps.backupRoot, now);
    const giveBack = (reason: string): string => {
      const kept = fs.existsSync(directory) ? directory : undefined;
      return `会話とファイルを戻せませんでした: ${asSentence(reason)} ${undoNote(undo.undo(), kept)}`;
    };
    // 待っている間にMission Controlを閉じると返事が届かないので、そのときは通知に出す
    const fail = (error: unknown): Error => {
      const message = giveBack(reasonOf(error));
      if (report.delivered?.() !== true) this.deps.notify(message);
      return new Error(`${message}${unused}`, { cause: error });
    };
    try {
      const changed = undo.changedSince(targets);
      if (changed.length > 0)
        throw new Error(`確かめた後に内容が変わりました: ${changed.join('、')}`);
      undo.save(directory);
      undo.write(targets);
    } catch (error) {
      throw fail(error);
    }

    try {
      // 開いた後に届く失敗は`apply`の返事に載らないので、必ず通知する
      await branch.open((reason) => {
        const message = giveBack(reason);
        this.deps.notify(message);
        report.lateFailure?.(message);
      });
    } catch (error) {
      throw fail(error);
    }
    const kept = fs.existsSync(directory)
      ? `戻す前の内容は7日間、次の場所に残します: ${directory}`
      : '';
    const done =
      targets.length > 0
        ? `${targets.length}件のファイルを戻し、分岐した会話を新しいタブで開きました。`
        : '分岐した会話を新しいタブで開きました。戻したファイルはありません。';
    return `${done}${untrackedNote(plan.untracked)}選んだ発言の本文は入力欄に入れてあり、まだ送っていません。${kept}`;
  }

  private sourceOf(ref: RestoreRef): RestoreSource {
    const source = this.deps.source(ref);
    if (!source) throw new Error('この会話はタブで開いていません。開いてからやり直してください。');
    return source;
  }

  private planOf(source: RestoreSource, messageId: string): RestorePlan {
    return buildRestorePlan(source.items(), messageId, {
      stateOf: (id) => source.stateOf(id),
      bodyOf: (hash) => source.bodyOf(hash),
      read: (file) => readCurrent(source.cwd, file),
    });
  }

  /** 戻せない理由。1件でもあれば戻さない。 */
  private obstacles(ref: RestoreRef, source: RestoreSource, plan: RestorePlan): string[] {
    const files = plan.targets.map((t) => path.resolve(source.cwd, t.path));
    const refusal = source.blocked();
    const others = this.deps
      .running()
      .filter(
        (other) =>
          !sameRef(other, ref) &&
          // 場所の分からない会話は、同じ場所で動いているとみなす
          files.some((file) => other.cwd === '' || isPathWithinRoot(file, other.cwd)),
      )
      .map((other) => `同じ作業フォルダーの会話が動いています: ${other.title}`);
    const unsaved = this.deps.unsaved(files).map((file) => `未保存の編集があります: ${file}`);
    return [
      ...(refusal === undefined ? [] : [refusal]),
      ...plan.blocked,
      ...new Set(others),
      ...unsaved,
    ];
  }

  /** 確かめた内容のまま戻せることを、今の状態で確かめる。 */
  private verified({ ref, messageId, signature }: PendingPreview): RestorePlan {
    const source = this.sourceOf(ref);
    const plan = this.planOf(source, messageId);
    const obstacles = this.obstacles(ref, source, plan);
    if (obstacles.length > 0) throw new Error(`戻せません: ${obstacles.join('、')}。`);
    if (signatureOf(plan) !== signature)
      throw new Error('確かめた後に内容が変わりました。影響を確かめ直してください。');
    return plan;
  }
}
