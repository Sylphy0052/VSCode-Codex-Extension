/** Codexの審査の入口（フック）が、拡張機能へつなぐための受け口と、その場所を書いたファイル。 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ToolServer, type Endpoint, type Handle } from '../peers/server';
import { record, text } from './raw';

/** 利用者の答えを待つ長さ。過ぎたら断る。 */
export const REVIEW_WAIT_MS = 23 * 60 * 60 * 1000;
/** Codexがフックを待つ長さ。過ぎると道具を通してしまうので、答えを待つ長さより長くする。 */
const REVIEW_LIMIT_S = 24 * 60 * 60;
export const DOOR_MARK = 'review-codex-';
/** 大きなファイルを作る変更も、中身ごと届く。 */
const MAX_CALL = 100_000_000;

/** 1行目は拡張機能のプロセスの番号。落ちて残ったファイルを、後から片付けるのに使う。 */
export function readDoor(path: string): Endpoint {
  const [, ...rest] = readFileSync(path, 'utf8').split('\n');
  const door = record(JSON.parse(rest.join('\n')));
  return { url: text(door['url']), token: text(door['token']) };
}

export class ReviewDoor {
  /** 場所は引数に書かず、ファイルで渡す。引数は、同じPCのほかの利用者からも見える。 */
  readonly path: string;
  /** 審査の入口として動かすコマンド。 */
  readonly hook: { command: string; limitS: number };
  private readonly server = new ToolServer(MAX_CALL);

  constructor(
    folder: string,
    script: string,
    private readonly handle: Handle,
  ) {
    mkdirSync(folder, { recursive: true });
    this.path = join(folder, `${DOOR_MARK}${randomUUID()}`);
    const quote = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`;
    const run = [process.execPath, script, this.path].map(quote).join(' ');
    // 起動できなかったときも、通さずに断る
    this.hook = { command: `ELECTRON_RUN_AS_NODE=1 ${run} || exit 2`, limitS: REVIEW_LIMIT_S };
  }

  async open(): Promise<void> {
    const door = await this.server.open(this.handle).endpoint();
    writeFileSync(this.path, `${process.pid}\n${JSON.stringify(door)}`, { mode: 0o600 });
  }

  /** 待っているフックは、つながりが切れて断る。 */
  close(): void {
    this.server.dispose();
    rmSync(this.path, { force: true });
  }
}
