/**
 * 日報に使う、会話の記録。日付ごとのファイルへ、発言と応答の終わりを1行ずつ足す。
 * 欄の名前と`source`の値は旧版と同じにする。日報を作る側がそのまま読むので、変えると黙って読み飛ばされる。
 */
import { appendFile, mkdir } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import type { CliId } from '../shared/model';
import { redact } from './redact';

const MAX_TEXT = 200;
const MAX_FILES = 5;
const SOURCES = { claude: 'claude-code', codex: 'codex', antigravity: 'antigravity' } as const;

/** ファイルに書く1行。 */
export interface WorkLine {
  /** 発言した時刻。時差を付けた、このPCの時刻。 */
  ts: string;
  source: (typeof SOURCES)[CliId];
  cwd: string;
  text: string;
  ref: 'vscode';
  /** CLIの会話の番号。 */
  session_id: string;
  kind: 'prompt' | 'result';
}
export interface WorkEntry {
  at: Date;
  cli: CliId;
  cwd: string;
  sessionRef: string;
  kind: WorkLine['kind'];
  text: string;
  /** 応答で変えたファイル。 */
  paths?: readonly string[];
}

/** 1行にする。書くことが無ければundefined。 */
export function workLine(entry: WorkEntry): WorkLine | undefined {
  const { at, cli, cwd, sessionRef, kind } = entry;
  const edits = editsOf(entry.paths ?? [], cwd);
  const body = cut(flat(entry.text), MAX_TEXT - edits.length);
  const text = cut(`${body}${edits}`.trim(), MAX_TEXT);
  if (text === '') return undefined;
  const source = SOURCES[cli];
  return { ts: localTime(at), source, cwd, text, ref: 'vscode', session_id: sessionRef, kind };
}

/** 時差を付けた時刻。offset: UTCとの差（分）。日本は-540。 */
export function localTime(at: Date, offset = at.getTimezoneOffset()): string {
  const local = new Date(at.getTime() - offset * 60_000).toISOString().slice(0, 19);
  const two = (value: number): string => String(Math.floor(value)).padStart(2, '0');
  const size = Math.abs(offset);
  return `${local}${offset > 0 ? '-' : '+'}${two(size / 60)}:${two(size % 60)}`;
}

/** 伏せてから1行にする。切るのは、この後にする。 */
const flat = (text: string): string => redact(text).replace(/\s+/g, ' ').trim();

/** 絵文字などの途中で切れたら、半分だけ残さない。読む側が、文字として扱えずに止まる。 */
const cut = (text: string, max: number): string =>
  text.length <= max ? text : text.slice(0, Math.max(0, max)).replace(/[\uD800-\uDBFF]$/, '');

function editsOf(paths: readonly string[], cwd: string): string {
  const names = [...new Set(paths.map((path) => relative(cwd, resolve(cwd, path))))].map(flat);
  if (names.length === 0) return '';
  const rest = names.length - MAX_FILES;
  return ` [edit: ${names.slice(0, MAX_FILES).join(', ')}${rest > 0 ? ` +${rest}` : ''}]`;
}

/** 書く場所。folderもproblemも無ければ、書かない。problem: 設定した場所を使えない理由。 */
export interface WorkLogPlace {
  folder?: string;
  problem?: string;
}

/** 1つのウィンドウの記録を、順に足す。書けなくても投げず、初めの1回だけ知らせる。 */
export class WorkLog {
  private last: Promise<void> = Promise.resolve();
  private hasWarned = false;

  constructor(
    /** 設定の切り替えがすぐ効くよう、書くたびに読む。 */
    private readonly place: () => WorkLogPlace,
    private readonly warn: (reason: string) => void,
  ) {}

  add(line: WorkLine): void {
    this.last = this.last
      .then(() => this.write(line))
      .catch((error: unknown) => {
        if (this.hasWarned) return;
        this.hasWarned = true;
        this.warn(redact(error instanceof Error ? error.message : String(error)));
      });
  }

  /** 今までに足した物を、書き終えるか諦めるまで待つ。 */
  settled(): Promise<void> {
    return this.last;
  }

  private async write(line: WorkLine): Promise<void> {
    const { folder, problem } = this.place();
    if (problem !== undefined) throw new Error(problem);
    if (folder === undefined) return;
    await mkdir(folder, { recursive: true });
    // ほかのウィンドウも同じファイルへ足すので、1行を1回で書く
    await appendFile(join(folder, `${line.ts.slice(0, 10)}.jsonl`), `${JSON.stringify(line)}\n`);
  }
}
