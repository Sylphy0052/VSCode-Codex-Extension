/**
 * 引き継ぎの場面の全部に、同じ検査を掛ける。発言が消えていないか、作業が2回行われていないかを、場面の検査とは別に見る。
 * 場面は並んで動くので、場面ごとに1つ作る。
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import type { Conversation } from '../../src/core/conversation';
import { redact } from '../../src/core/redact';
import { ConversationStore } from '../../src/core/store';
import type { ConversationHub } from '../../src/host/hub';
import type { CliId, ItemOf } from '../../src/shared/model';
import type { ResultRow } from './gate/results.mjs' with { 'resolution-mode': 'import' };

/** 確かめたい状況にならなかった。合格にも不合格にもせず、もう1回流す。 */
export class Untried extends Error {}

/** 検査を掛ける場面と、会話が移る回数。ここに無い場面（引き継がない物）は、見張らず結果も残さない。 */
export const MOVES: Readonly<Record<string, number>> = {
  ...{ handoffRest: 1, handoffAsk: 1, handoffDone: 1, handoffCrash: 1 },
  ...{ handoffNoStart: 1, handoffNoStop: 0, handoffOffline: 1 },
  ...{ handoffReload: 1, handoffTwoWindows: 1 },
  ...{ autoWatch: 1, autoNext: 1, autoLong: 1, autoHooked: 1, autoBackground: 1, autoAnswer: 1 },
  ...{ autoDocument: 1, autoPlan: 1, autoSpeak: 1, autoReopen: 1, autoChain: 2, autoAppend: 1 },
  ...{ autoDone: 0, autoStray: 0, autoStop: 0, autoEndless: 0 },
  ...{ handWatch: 1, handNext: 1, handHeld: 1, onDemandHandoff: 1, imageHeir: 1 },
};
/** 受け付けた発言が、届かないまま終わってよい場面。引き継いだ親へ別のウィンドウから送った物で、理由が会話に出る。 */
const CAN_REFUSE: ReadonlySet<string> = new Set(['handoffTwoWindows']);
/** 1行ずつ書き足す頼みなので、同じファイルに何度も書く。前の中身に足すだけなら許し、書き直しは許さない。 */
const APPENDS: Readonly<Record<string, readonly string[]>> = { autoAppend: ['lines.txt'] };

/** 見張る間隔。 */
const LOOK_MS = 50;
/** これより空けずに変わったら、1回の書き込みの続きとみなす。空のファイルを作ってから中身を書く道具がある。 */
const SAME_WRITE_MS = 1_000;
/** 見張りがこれより長く止まると、2回の書き込みを1回と数えうる。 */
const BLIND_MS = 5_000;
/** 場面の終わりに、動いている会話が落ち着くのを待つ長さと、その後に見張る長さ。 */
const SETTLE_MS = 90_000;
const AFTER_MS = 3_000;

type UserItem = ItemOf<'user'>;
interface Seen {
  mtime: number;
  /** 最後に変わったのを見た時刻。 */
  at: number;
  key: string;
  /** 書き終わった中身と、書いている途中の中身。 */
  settled: string;
  text: string;
  writes: number;
}

/** 作業フォルダーの中で、書き終わってからもう一度書かれたファイルを数える。 */
export class FolderWatch {
  private readonly files = new Map<string, Seen>();
  private readonly timer: NodeJS.Timeout;
  private lookedAt = Date.now();
  /** 見張りが止まっていた、いちばん長い時間。 */
  blindMs = 0;
  readonly rewritten: string[] = [];

  constructor(
    private readonly folder: string,
    private readonly appends: readonly string[] = [],
  ) {
    this.look();
    this.timer = setInterval(() => this.look(), LOOK_MS);
  }
  get names(): string[] {
    return [...this.files.keys()];
  }
  get writes(): number {
    return [...this.files.values()].reduce((sum, { writes }) => sum + writes, 0);
  }
  look(): void {
    const now = Date.now();
    this.blindMs = Math.max(this.blindMs, now - this.lookedAt);
    this.lookedAt = now;
    for (const entry of readdirSync(this.folder, { recursive: true, withFileTypes: true })) {
      if (entry.isFile()) this.lookAt(join(entry.parentPath, entry.name), now);
    }
  }
  stop(): void {
    clearInterval(this.timer);
  }

  private lookAt(path: string, now: number): void {
    const name = relative(this.folder, path);
    const before = this.files.get(name);
    let key: string;
    let mtime: number;
    let text: string;
    try {
      const { ino, mtimeNs, size } = statSync(path, { bigint: true });
      key = `${ino}:${mtimeNs}:${size}`;
      if (before?.key === key) return;
      mtime = Number(mtimeNs / 1_000_000n);
      text = readFileSync(path, 'utf8');
    } catch {
      return; // 一覧を読んだ後に消えた。道具が使う一時ファイル
    }
    if (before === undefined) {
      this.files.set(name, { mtime, at: now, key, settled: '', text, writes: 1 });
      return;
    }
    const isSame = mtime - before.mtime < SAME_WRITE_MS && now - before.at < SAME_WRITE_MS;
    if (!isSame) {
      before.settled = before.text;
      before.writes += 1;
      // 書いている途中の中身は、前の中身より短いことがある。足した物かは、終わりに比べる
      if (!this.appends.includes(name)) this.rewritten.push(name);
    }
    Object.assign(before, { mtime, at: now, key, text });
    if (this.appends.includes(name)) this.lookAtAppend(name, before);
  }
  /** 前の中身が残っていなければ、書き直している。書いている途中は決めない。 */
  private lookAtAppend(name: string, seen: Seen): void {
    const { key, settled } = seen;
    setTimeout(() => {
      if (seen.key === key && !seen.text.startsWith(settled)) this.rewritten.push(name);
    }, SAME_WRITE_MS);
  }
}

export interface Counts extends Record<string, number> {
  moves: number;
  /** 受け付けられた発言の数と、そのうち届いた数。 */
  sent: number;
  arrived: number;
  lost: number;
  doubled: number;
  /** 誰も送っていないのに、利用者の発言として残った物。 */
  unasked: number;
  /** 受け付けた後で、理由を出して断った物。 */
  refused: number;
  /** 始めの文が1回だけ届いた引き継ぎ先でない物。 */
  badOpenings: number;
  writes: number;
  rewritten: number;
}

/** 保存された会話の全部と、受け付けられた文を突き合わせる。 */
export function compare(
  root: string,
  accepted: readonly string[],
): Omit<Counts, 'writes' | 'rewritten'> & { conversations: number } {
  const store = new ConversationStore(root);
  const { conversations, unreadable } = store.list();
  assert.deepEqual(unreadable, [], '読めない会話がある');
  const said: UserItem[] = [];
  let [moves, badOpenings] = [0, 0];
  for (const { id, origin } of conversations) {
    const { items, isBroken } = store.readItemsWithGap(id);
    assert.equal(isBroken, false, `会話の記録に壊れた行がある: ${id}`);
    const users = items.flatMap((item) => (item.kind === 'user' ? [item] : []));
    const openings = users.filter(({ isOpening }) => isOpening === true);
    said.push(...users.filter((item) => item.isOpening !== true && item.from === undefined));
    if (origin !== undefined) moves += 1;
    const wanted = origin === undefined ? 0 : 1;
    const isFine = openings.length === wanted && openings.every(hasArrived);
    if (!isFine) badOpenings += 1;
  }
  const counts = { lost: 0, doubled: 0, unasked: 0, refused: 0, arrived: 0 };
  for (const text of new Set([...accepted, ...said.map((item) => item.text)])) {
    const wanted = accepted.filter((each) => each === text).length;
    const found = said.filter((item) => item.text === text);
    const arrived = found.filter(hasArrived).length;
    const refused = found.filter((i) => i.delivery === 'lost' && i.reason !== undefined).length;
    counts.arrived += arrived;
    counts.refused += refused;
    if (wanted === 0) counts.unasked += arrived;
    else {
      counts.lost += Math.max(0, wanted - arrived - refused);
      counts.doubled += Math.max(0, arrived - wanted);
    }
  }
  const { length: sent } = accepted;
  return { moves, sent, ...counts, badOpenings, conversations: conversations.length };
}
/** 直に送った物には、届き具合の印が無い。 */
const hasArrived = ({ delivery }: UserItem): boolean =>
  delivery === undefined || delivery === 'sent';

export class Ledger {
  /** 場面が残す、操作が実際に試みられた証拠。 */
  readonly tried: Record<string, unknown> = {};
  readonly accepted: string[] = [];
  private readonly chats = new Map<Conversation, ConversationHub>();

  constructor(
    private readonly cwd: string,
    private readonly root: string,
  ) {}

  private get name(): string {
    return basename(dirname(this.cwd));
  }

  /** このウィンドウで受け付けられた発言を、全部控える。 */
  follow(hub: ConversationHub): void {
    const create = hub.create.bind(hub);
    const open = hub.open.bind(hub);
    const dispose = hub.dispose.bind(hub);
    hub.create = (...args) => this.note(create(...args), hub);
    hub.open = (id) => {
      const chat = open(id);
      return chat === undefined ? undefined : this.note(chat, hub);
    };
    hub.dispose = () => {
      for (const [chat, owner] of this.chats) if (owner === hub) this.chats.delete(chat);
      dispose();
    };
  }
  private note(chat: Conversation, hub: ConversationHub): Conversation {
    if (this.chats.has(chat)) return chat;
    this.chats.set(chat, hub);
    const send = chat.send.bind(chat);
    chat.send = (text, ...rest) => {
      // 伏せる文が混ざると、記録と文字どおりには比べられない
      assert.equal(redact(text), text, '伏せられる文は、この試験に使えない');
      const refusal = send(text, ...rest);
      if (refusal === undefined) this.accepted.push(text);
      return refusal;
    };
    return chat;
  }

  /** 場面を動かし、終わりに検査して、結果を1行残す。save: 検査そのものを確かめるときの、残す先。 */
  async audit(
    cli: CliId,
    run: () => Promise<void>,
    save?: (row: ResultRow) => void,
  ): Promise<void> {
    const { name } = this;
    const moves = MOVES[name];
    if (moves === undefined) return run();
    // 型の上ではCommonJSなので、ESMの物は動的に読む
    const { addResult, commitOf } = await import('./gate/results.mjs');
    const commit = commitOf();
    const started = Date.now();
    const watch = new FolderWatch(this.cwd, APPENDS[name]);
    let error: unknown;
    try {
      await run();
      await this.settle();
    } catch (reason) {
      error = reason;
    }
    const counts: Partial<Counts> = {};
    try {
      watch.look();
      Object.assign(counts, compare(this.root, this.accepted));
      Object.assign(counts, { writes: watch.writes, rewritten: watch.rewritten.length });
      if (error === undefined) this.check(counts as Counts, watch, moves);
    } catch (reason) {
      error ??= reason;
    } finally {
      watch.stop();
    }
    const result = error === undefined ? 'ok' : error instanceof Untried ? 'void' : 'fail';
    const { blindMs } = watch;
    const tried = { sent: this.accepted.length, files: watch.names.length, ...this.tried };
    (save ?? addResult)({
      ...{ part: 'handoff', scene: name, cli, result, commit, tried },
      counts: { ...counts, blindMs },
      note: error === undefined ? '' : String((error as Error).message).slice(0, 400),
      ms: Date.now() - started,
    });
    if (error !== undefined) throw error;
  }

  private check(counts: Counts, watch: FolderWatch, moves: number): void {
    if (watch.blindMs > BLIND_MS) {
      throw new Untried(`フォルダーの見張りが${watch.blindMs}ms止まっていた`);
    }
    assert.ok(counts.sent > 0, '発言を1つも控えていない');
    assert.equal(counts.moves, moves, '移った回数が違う');
    assert.equal(counts.lost, 0, '受け付けた発言が消えた');
    assert.equal(counts.doubled, 0, '同じ発言が2回届いた');
    assert.equal(counts.unasked, 0, '送っていない発言が残っている');
    assert.equal(counts.badOpenings, 0, '引き継ぎの始めの文が、1回だけ届いていない');
    if (!CAN_REFUSE.has(this.name)) assert.equal(counts.refused, 0, '受け付けた発言を断った');
    assert.deepEqual(
      watch.rewritten,
      [],
      `書き終わったファイルを、もう一度書いた: ${watch.rewritten.join('、')}`,
    );
  }

  /** 場面の検査が済んだ後に、続きがもう1回書かないかまで見る。 */
  private async settle(): Promise<void> {
    const store = new ConversationStore(this.root);
    const isMoving = (): boolean =>
      store
        .list()
        .conversations.some(
          ({ closed, status }) => !closed && (status === 'running' || status === 'waiting'),
        );
    for (const limit = Date.now() + SETTLE_MS; isMoving();) {
      if (Date.now() > limit) throw new Error('場面の終わりに、会話が落ち着かない');
      for (const chat of this.chats.keys()) this.allow(chat);
      await pause(200);
    }
    await pause(AFTER_MS);
  }
  private allow(chat: Conversation): void {
    for (const item of chat.allItems) {
      if (item.kind !== 'permission' || item.state !== 'waiting') continue;
      chat.answer(item.id, { kind: 'permission', allow: true });
    }
  }
}

const pause = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
