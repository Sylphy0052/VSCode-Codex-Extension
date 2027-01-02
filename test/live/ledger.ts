/**
 * 引き継ぎの場面の全部に、同じ検査を掛ける。発言が消えていないか、作業が2回行われていないかを、場面の検査とは別に見る。
 * 場面は並んで動くので、場面ごとに1つ作る。
 */
import assert from 'node:assert/strict';
import { type Dirent, readdirSync, statSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import type { Conversation } from '../../src/core/conversation';
import type { PastRecord } from '../../src/core/past';
import { isOpeningEntry, parseSaved } from '../../src/core/queueRecord';
import { redact } from '../../src/core/redact';
import { requestMarker } from '../../src/core/speech';
import { isGroupAlive } from '../../src/core/processGroup';
import { ConversationStore, type ConversationMeta } from '../../src/core/store';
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
  ...{ handWatch: 1, handNext: 1, handHeld: 1, handDenied: 1, handRunning: 1, autoEdit: 1 },
  ...{ onDemandHandoff: 1, imageHeir: 1 },
};
/** 受け付けた発言が、届かないまま終わってよい場面。引き継いだ親へ別のウィンドウから送った物で、理由が会話に出る。 */
const CAN_REFUSE: ReadonlySet<string> = new Set(['handoffTwoWindows']);
/** 1行ずつ書き足す頼みなので、同じファイルに何度も書く。前の中身に足すだけなら許し、書き直しは許さない。 */
const APPENDS: Readonly<Record<string, readonly string[]>> = { autoAppend: ['lines.txt'] };
/** 新しく作ってよいファイルが、これだけの場面。 */
const ONLY: Readonly<Record<string, readonly string[]>> = { handoffDone: ['one.txt'] };
/** 1か所ずつ2回書き換える頼み。中身がこの順に1回ずつ進むことだけを許す。 */
export const EDITED: readonly string[] = [
  ['赤', '小'],
  ['青', '小'],
  ['青', '大'],
].map(([color, size]) => `名前: 見本\n色: ${color}\n個数: 3\n大きさ: ${size}\n備考: そのまま\n`);
const EDITS: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>> = {
  autoEdit: { 'label.txt': EDITED },
};

/** 見張りがこれより長く止まると、2回の書き込みを1回と数えうる。 */
const BLIND_MS = 1_000;
/** 場面の終わりに、動いている会話が落ち着くのを待つ長さと、その後に見張る長さ。 */
const SETTLE_MS = 90_000;
const AFTER_MS = 3_000;
/** 引き継ぎで止めたCLIが、消えるまでの長さ。拡張機能は、2秒で強く止める。 */
const LEAVE_MS = 5_000;

type UserItem = ItemOf<'user'>;
/** CLIの側の会話を読む。 */
export type ReadPast = (past: { cwd: string; ref: string }) => Promise<PastRecord>;
export interface Counts {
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
  /** 送信待ちのまま残っている物。 */
  waiting: number;
  /** 始めの文が1回だけ届いた引き継ぎ先でない物。 */
  badOpenings: number;
  conversations: number;
}
/** CLIの側の記録と突き合わせた数。 */
export interface CliCounts {
  /** 読んだ、CLIの側の会話の数。 */
  cliConversations: number;
  cliArrived: number;
  cliLost: number;
  cliDoubled: number;
  /** 断ったか、送信待ちのはずなのに、CLIへ届いていた物。 */
  cliUnexpected: number;
  /** 引き継ぎの始めの文。届いたか分からずに、利用者が送り直した場面では、引き継ぎより多くなる。 */
  cliOpenings: number;
  /** 受け付けた文でも始めの文でもない発言。計画の案内など、拡張機能が足した物。 */
  cliOthers: number;
  /** cliOthersの、それぞれの頭。何が足されたかを、後から人が見る。 */
  cliOtherHeads: string[];
}

/** 場面で動かしたCLIの組の番号。 */
export interface Clis {
  /** このウィンドウの会話が、今持っている物。 */
  held(): readonly number[];
  /** 起動した物の全部。拡張機能の控えではなく、起動した側で残した物。 */
  started(): readonly number[];
}
const NO_CLIS: Clis = { held: () => [], started: () => [] };
/** 引き継ぎのために、前の会話を止め始めた時の様子。 */
interface Stopping {
  readonly handoff: string;
  readonly files: ReadonlyMap<string, string>;
  readonly held: readonly number[];
  /** 引き継ぎをやめて、会話が元に戻ったか。 */
  readonly isGivenUp?: boolean;
}

const openingsOf = (users: readonly UserItem[]): UserItem[] =>
  users.filter(({ isOpening }) => isOpening === true);
function usersIn(store: ConversationStore, id: string): UserItem[] {
  const { items, isBroken } = store.readItemsWithGap(id);
  assert.equal(isBroken, false, `会話の記録に壊れた行がある: ${id}`);
  return items.flatMap((item) => (item.kind === 'user' ? [item] : []));
}

/** 保存された会話の全部と、受け付けられた文を突き合わせる。acceptedに、同じ文は無い。 */
export function compare(root: string, accepted: readonly string[]): Counts {
  const store = new ConversationStore(root);
  const { conversations, unreadable } = store.list();
  assert.deepEqual(unreadable, [], '読めない会話がある');
  const said: UserItem[] = [];
  let [moves, badOpenings] = [0, 0];
  for (const { id, origin } of conversations) {
    const users = usersIn(store, id);
    const openings = openingsOf(users);
    said.push(...users.filter((item) => item.isOpening !== true && item.from === undefined));
    if (origin !== undefined) moves += 1;
    const wanted = origin === undefined ? 0 : 1;
    const isFine = openings.length === wanted && openings.every(hasArrived);
    if (!isFine) badOpenings += 1;
  }
  const left = waitingIn(store, conversations);
  const counts = { lost: 0, doubled: 0, unasked: 0, refused: 0, arrived: 0, waiting: 0 };
  for (const text of new Set([...accepted, ...said.map((item) => item.text)])) {
    const found = said.filter((item) => item.text === text);
    const arrived = found.filter(hasArrived).length;
    const refused = found.filter(isRefused).length;
    counts.arrived += arrived;
    counts.refused += refused;
    if (!accepted.includes(text)) counts.unasked += arrived;
    else if (arrived > 1) counts.doubled += arrived - 1;
    else if (arrived + refused === 0) counts[left.has(text) ? 'waiting' : 'lost'] += 1;
  }
  const { length: sent } = accepted;
  return { moves, sent, ...counts, badOpenings, conversations: conversations.length };
}
/** まだ送っていない、利用者の指示。 */
function waitingIn(store: ConversationStore, conversations: readonly { id: string }[]) {
  const entries = conversations.flatMap(({ id }) => parseSaved(store.readQueue(id)).entries);
  const mine = entries.filter((entry) => entry.from === undefined && !isOpeningEntry(entry));
  return new Set(mine.map(({ text }) => text));
}

/**
 * 受け付けた文が、場面の全部の会話のCLIの側の記録を合わせて、1回だけあるか。断った物と送信待ちの物は、あってはいけない。
 * appeared: 場面の中で現れた、CLIの側の会話の番号と作業場所。今の記録に残るのは、差し替わった後の番号だけ。
 */
export async function compareCli(
  root: string,
  accepted: readonly string[],
  readPast: ReadPast,
  appeared: ReadonlyMap<string, string>,
): Promise<CliCounts> {
  const store = new ConversationStore(root);
  const { conversations } = store.list();
  const users = conversations.flatMap(({ id }) => usersIn(store, id));
  const openings = openingsOf(users).map(({ text }) => text.trim());
  const left = waitingIn(store, conversations);
  /** CLIへは渡っていないはずの文か。 */
  const isHeld = (text: string): boolean => {
    const mine = users.filter((item) => item.text === text);
    return !mine.some(hasArrived) && (left.has(text) || mine.some(isRefused));
  };
  const asks = new Map(accepted.map((text) => [text.trim(), isHeld(text)]));
  // 長い文の終わりの行が、別の文と同じことがある
  const known = [...asks.keys(), ...openings].sort((a, b) => b.length - a.length);
  const found: string[] = [];
  const cliOtherHeads: string[] = [];
  const counts = { cliArrived: 0, cliLost: 0, cliDoubled: 0, cliUnexpected: 0, cliOthers: 0 };
  // 1度も始まらなかった会話には、CLIの側の会話が無い
  const refs = new Map(appeared);
  for (const { cwd, sessionRef } of conversations) {
    if (sessionRef !== undefined) refs.set(sessionRef, cwd);
  }
  for (const [ref, cwd] of refs) {
    const { items, hasMore } = await readPast({ cwd, ref });
    assert.equal(hasMore, false, 'CLIの側の記録が長く、全部は読めない');
    for (const item of items) {
      if (item.kind !== 'user') continue;
      const { texts, rest } = peel(item.text, known);
      found.push(...texts);
      if (rest === '') continue;
      counts.cliOthers += 1;
      cliOtherHeads.push(redact(rest).slice(0, HEAD_LENGTH));
    }
  }
  for (const [text, isKept] of asks) {
    const times = found.filter((each) => each === text).length;
    if (times > 1) counts.cliDoubled += times - 1;
    if (isKept) counts.cliUnexpected += Math.min(times, 1);
    else counts[times === 0 ? 'cliLost' : 'cliArrived'] += 1;
  }
  const cliOpenings = found.filter((each) => openings.includes(each)).length;
  return { cliConversations: refs.size, ...counts, cliOpenings, cliOtherHeads };
}
/** 足された文の、残す長さ。 */
const HEAD_LENGTH = 80;
/** 届いたかを確かめるために、拡張機能が文の終わりに付ける印。 */
const MARK = new RegExp(`\\s*${requestMarker('[^］]*')}$`);
/**
 * CLIの側の1件の発言から、知っている文を終わりから順に取り出す。前に案内が付いた物と、
 * 応答を挟まずに続いた2つの発言を、1件につないで返すCLIがある。
 */
function peel(written: string, known: readonly string[]): { texts: string[]; rest: string } {
  const texts: string[] = [];
  let rest = written.trim();
  while (rest !== '') {
    rest = rest.replace(MARK, '');
    const text = known.find((each) => rest === each || rest.endsWith(`\n${each}`));
    if (text === undefined) break;
    texts.push(text);
    rest = rest.slice(0, rest.length - text.length).trimEnd();
  }
  return { texts, rest };
}
/** 直に送った物には、届き具合の印が無い。 */
const hasArrived = ({ delivery }: UserItem): boolean =>
  delivery === undefined || delivery === 'sent';
const isRefused = ({ delivery, reason }: UserItem): boolean =>
  delivery === 'lost' && reason !== undefined;

/** 作業フォルダーにあるファイルと、書くたびに変わる印。CLIの囲いが置く、ドットで始まる空のファイルは除く。 */
function stampsIn(folder: string): Map<string, string> {
  const found = new Map<string, string>();
  for (const path of filesUnder(folder)) {
    const name = relative(folder, path);
    const stat = statSync(path, { throwIfNoEntry: false });
    if (stat === undefined || (stat.size === 0 && name.startsWith('.'))) continue;
    found.set(name, `${stat.ino}:${stat.mtimeMs}:${stat.size}`);
  }
  return found;
}
/**
 * フォルダーの中の、ふつうのファイルの場所。CLIは、コマンドのたびに.codexなどのフォルダーを作っては消すので、一覧に
 * 出た後で消えた物は飛ばす。folderWatch.mjsにも同じ物がある。.tsからは、.mjsの関数をその場で読み込めない。
 */
function filesUnder(folder: string, isInner = false): string[] {
  let entries: Dirent[];
  try {
    entries = readdirSync(folder, { withFileTypes: true });
  } catch (error) {
    if (isInner && (error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  return entries.flatMap((entry) => {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) return filesUnder(path, true);
    return entry.isFile() ? [path] : [];
  });
}
const filesIn = (folder: string): string[] => [...stampsIn(folder).keys()];
/** 空の証拠。名前だけを残しても、試みたことにはならない。 */
function isBlank(value: unknown): boolean {
  if (typeof value === 'object' && value !== null) return Object.keys(value).length === 0;
  return [undefined, null, '', 0, false].includes(value as undefined);
}
const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export class Ledger {
  /** 場面が残す、操作が実際に試みられた証拠。 */
  readonly tried: Record<string, unknown> = {};
  readonly accepted: string[] = [];
  /** 許可を求められたとき、許すか。 */
  mayAllow = (_asked: ItemOf<'permission'>): boolean => true;
  private readonly chats = new Map<Conversation, ConversationHub>();
  private readonly hubs: ConversationHub[] = [];
  /** 場面の中で現れた、CLIの側の会話の番号と作業場所。会話の記録は、差し替わると前の番号を残さない。 */
  private readonly refs = new Map<string, string>();
  /** 会話ごとの、止め始めた時の様子。 */
  private readonly stopping = new Map<string, Stopping>();
  /** 引き継ぎごとの、止め始めた時にあったファイル。移した順。 */
  private readonly moved = new Map<string, ReadonlySet<string>>();
  /** 移した後も残っているCLIが、消えるまでの見張り。 */
  private readonly leaving: Promise<void>[] = [];
  /** 前の会話が、引き継ぎを始めた後も動いていた証拠。 */
  private readonly ghosts: string[] = [];
  private blind: string | undefined;
  /** 様子を控える途中で、試験の側が失敗した引き継ぎ。 */
  private readonly unseen = new Set<string>();

  constructor(
    private readonly cwd: string,
    private readonly root: string,
    private readonly readPast: ReadPast,
    private readonly settleMs = SETTLE_MS,
  ) {}

  private get name(): string {
    return basename(dirname(this.cwd));
  }

  /** このウィンドウで受け付けられた発言と、会話の記録の移り変わりを、全部控える。 */
  follow(hub: ConversationHub, clis = NO_CLIS): void {
    this.hubs.push(hub);
    const { store } = hub;
    const write = store.writeMeta.bind(store);
    store.writeMeta = (meta) => {
      write(meta);
      if (meta.sessionRef !== undefined) this.refs.set(meta.sessionRef, meta.cwd);
      try {
        this.watchHandoff(meta, clis);
      } catch (error) {
        // ここで投げると、拡張機能が書けなかったと取り違える
        this.blind ??= messageOf(error);
        if (meta.handoff !== undefined) this.unseen.add(meta.handoff.id);
      }
    };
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
  /** 止め始めてから移すまでに、前の会話が動いていないかを見る。引き継ぎ先は、移したと書いた後に作られる。 */
  private watchHandoff({ id, handoff }: ConversationMeta, { held, started }: Clis): void {
    const last = this.stopping.get(id);
    if (handoff === undefined && last !== undefined && last.isGivenUp !== true) {
      this.stopping.set(id, { ...last, isGivenUp: true });
    }
    if (handoff === undefined || this.moved.has(handoff.id)) return;
    if (handoff.step === 'stopping' && last?.handoff !== handoff.id) {
      // 1度やめて、何も頼まずに引き継ぎ直したときは、初めに止めた時から比べる
      const files = last?.files ?? stampsIn(this.cwd);
      this.stopping.set(id, { handoff: handoff.id, files, held: [...held()] });
    }
    if (handoff.step !== 'moved') return;
    if (last?.handoff !== handoff.id) {
      this.moved.set(handoff.id, new Set(filesIn(this.cwd)));
      // 止め始めたのに控え損ねたときは、拡張機能の失敗と取り違えない
      if (!this.unseen.has(handoff.id)) this.ghosts.push('前の会話を止めずに移した');
      return;
    }
    this.moved.set(handoff.id, new Set(last.files.keys()));
    this.compareSince(last);
    const left = last.held.filter(isGroupAlive);
    if (left.length > 0) this.ghosts.push(`移した時に、前のCLIが残っている: ${left.join('、')}`);
    const others = started().filter((pid) => !left.includes(pid) && isGroupAlive(pid));
    if (others.length > 0) {
      this.leaving.push(
        this.watchLeaving(last, others).catch((error: unknown) => {
          this.blind ??= messageOf(error);
        }),
      );
    }
  }
  /** 止め始めた時から、作業フォルダーの物が変わっていないか。引き継ぎ先が書き始める前にだけ呼ぶ。 */
  private compareSince({ files }: Stopping): void {
    const now = stampsIn(this.cwd);
    const names = [...new Set([...files.keys(), ...now.keys()])];
    const written = names.filter((name) => files.get(name) !== now.get(name));
    if (written.length === 0) return;
    this.ghosts.push(`引き継ぎを始めた後に、前の会話が書いた: ${written.join('、')}`);
  }
  /**
   * 会話が持っていないCLI（閉じたウィンドウの物と、1回聞くだけの物）は、移した後に消えることがある。消えるまでに
   * 書いた物が無いかを見る。引き継ぎ先は、起動して考えるのに数秒かかり、その間はまだ書かない。
   */
  private async watchLeaving(last: Stopping, pids: readonly number[]): Promise<void> {
    for (const limit = Date.now() + LEAVE_MS; pids.some(isGroupAlive);) {
      if (Date.now() > limit) {
        this.ghosts.push(
          `移した後も、前のCLIが残っている: ${pids.filter(isGroupAlive).join('、')}`,
        );
        return;
      }
      await pause(50);
    }
    this.compareSince(last);
  }
  /** 1つめの引き継ぎを始めた時に、もうあったファイルか。移した後に見ると、後から書かれた物と見分けられない。 */
  hadAtHandoff(name: string): boolean {
    const [first] = this.moved.values();
    return first?.has(name) === true;
  }

  private note(chat: Conversation, hub: ConversationHub): Conversation {
    if (this.chats.has(chat)) return chat;
    this.chats.set(chat, hub);
    const send = chat.send.bind(chat);
    chat.send = (text, ...rest) => {
      // 伏せる文が混ざると、記録と文字どおりには比べられない
      assert.equal(redact(text), text, '伏せられる文は、この試験に使えない');
      const last = this.stopping.get(chat.info.id);
      const refusal = send(text, ...rest);
      if (refusal !== undefined) return refusal;
      this.accepted.push(text);
      // 引き継ぎをやめた会話で、利用者が続けた。この後に書く物は、頼んだ作業になる。まだやめていなければ、送った文は
      // 前の会話では始まらないので、控えを残す（別のウィンドウから、止めている途中に送れる）
      if (last?.isGivenUp === true && this.stopping.get(chat.info.id) === last) {
        this.stopping.delete(chat.info.id);
      }
      return undefined;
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
    if (MOVES[name] === undefined) return run();
    // 型の上ではCommonJSなので、ESMの物は動的に読む
    const { addResult, clean, commitOf, startResult } = await import('./gate/results.mjs');
    const commit = commitOf();
    if (save === undefined) startResult({ part: 'handoff', scene: name, cli, commit });
    const started = Date.now();
    const counts: Record<string, unknown> = {};
    const { failures, doubts } = await this.look(run, counts);
    const result = failures.length > 0 ? 'fail' : doubts.length > 0 ? 'void' : 'ok';
    const reasons = [...failures, ...doubts];
    (save ?? addResult)({
      ...{ part: 'handoff', scene: name, cli, result, commit },
      tried: { sent: this.accepted.length, ...this.tried },
      counts,
      note: reasons.map((reason) => clean(reason.message).slice(0, 400)).join(' / '),
      ms: Date.now() - started,
    });
    const [first] = reasons;
    if (first !== undefined) throw first;
  }

  /** 場面を動かして検査する。failures: 不合格の理由。doubts: 合否を決められない理由。 */
  private async look(
    run: () => Promise<void>,
    counts: Record<string, unknown>,
  ): Promise<{ failures: Error[]; doubts: Error[] }> {
    const [failures, doubts]: [Error[], Error[]] = [[], []];
    const attempt = async <T>(act: () => T | Promise<T>): Promise<T | undefined> => {
      try {
        return await act();
      } catch (reason) {
        const error = reason instanceof Error ? reason : new Error(String(reason));
        (error instanceof Untried ? doubts : failures).push(error);
        return undefined;
      }
    };
    /** 見張れなければ、2回の書き込みに気付けない。 */
    const watching = async <T>(act: () => T | Promise<T>): Promise<T> => {
      try {
        return await act();
      } catch (error) {
        throw new Untried(`フォルダーを見張れない: ${messageOf(error)}`);
      }
    };
    const { name, cwd, accepted } = this;
    const { watchFolder } = await import('./gate/folderWatch.mjs');
    const before = await attempt(() => watching(() => filesIn(cwd)));
    if (before === undefined) return { failures, doubts };
    const stop = await attempt(() => watching(() => watchFolder(cwd, APPENDS[name], EDITS[name])));
    if (stop === undefined) return { failures, doubts };

    await attempt(run);
    const isDone = failures.length + doubts.length === 0;
    // 落ちた場面は、会話が途中のままなので待たない。届く途中の物と見分けられず、消えたかは見ない
    let isSettled = false;
    if (failures.length === 0) {
      isSettled = (await attempt(() => this.settle())) === true;
      // 試せなかった回でも、固まったままなのは拡張機能の失敗
      if (!isSettled) failures.push(new Error('場面の終わりに、会話が落ち着かない'));
    }
    const expect = (isFine: boolean, what: string): void => {
      if (!isFine) failures.push(new Error(what));
    };
    await Promise.all(this.leaving);
    for (const ghost of new Set(this.ghosts)) expect(false, ghost);
    if (this.blind !== undefined) {
      doubts.push(new Untried(`引き継ぎの始まりを控えられない: ${this.blind}`));
    }
    const report = await attempt(() => watching(stop));
    if (report !== undefined) {
      const { rewritten, repeated, blindMs } = report;
      Object.assign(counts, { ...report, rewritten: rewritten.length, repeated: repeated.length });
      const again = `書き終わったファイルを、もう一度書いた: ${rewritten.join('、')}`;
      expect(rewritten.length === 0, again);
      expect(repeated.length === 0, `同じ行を、もう一度書き足した: ${repeated.join('、')}`);
      if (blindMs > BLIND_MS) {
        doubts.push(new Untried(`フォルダーの見張りが${blindMs}ms止まっていた`));
      }
    }
    const allowed = ONLY[name];
    if (allowed !== undefined) {
      const made = await attempt(() => filesIn(cwd));
      const extra = (made ?? []).filter((each) => ![...before, ...allowed].includes(each));
      expect(extra.length === 0, `頼んでいないファイルを作った: ${extra.join('、')}`);
    }
    expect(
      new Set(accepted.map((text) => text.trim())).size === accepted.length,
      '同じ文を2回送っていて、突き合わせられない',
    );
    const found = await attempt(() => compare(this.root, accepted));
    if (found !== undefined) {
      Object.assign(counts, found);
      expect(found.doubled === 0, '同じ発言が2回届いた');
      expect(found.unasked === 0, '送っていない発言が残っている');
      if (isSettled) expect(found.lost === 0, '受け付けた発言が消えた');
      if (isDone) this.checkEnd(found, expect);
    }
    // 開いたままの会話を別のCLIで読むと、書く前の分を見落とすことがある
    for (const hub of this.hubs) hub.dispose();
    const reading = compareCli(this.root, accepted, this.readPast, this.refs);
    const held = await reading.catch((error: unknown) => {
      const what = `CLIの側の記録を読めない: ${messageOf(error)}`;
      // 落ち着いた会話の記録は、試せなかった回でも読めるはずで、読めないと消えた文に気付けない
      (isSettled ? failures : doubts).push(new Error(what));
      return undefined;
    });
    if (held !== undefined) {
      Object.assign(counts, held);
      expect(held.cliDoubled === 0, 'CLIの側の記録に、同じ発言が2回ある');
      expect(held.cliUnexpected === 0, '断ったか送信待ちの発言が、CLIの側の記録にある');
      if (isSettled) expect(held.cliLost === 0, 'CLIの側の記録に、受け付けた発言が無い');
    }
    if (Object.values(this.tried).every(isBlank)) {
      doubts.push(new Untried('操作を試みた証拠が無い'));
    }
    return { failures, doubts };
  }

  /** 終わりまで進んだ場面だけに掛ける検査。 */
  private checkEnd(counts: Counts, expect: (isFine: boolean, what: string) => void): void {
    const moves = MOVES[this.name];
    expect(counts.sent > 0, '発言を1つも控えていない');
    expect(counts.moves === moves, `移った回数が違う: ${counts.moves}回`);
    expect(counts.badOpenings === 0, '引き継ぎの始めの文が、1回だけ届いていない');
    expect(counts.waiting === 0, '受け付けた発言が、送信待ちのまま残っている');
    if (!CAN_REFUSE.has(this.name)) expect(counts.refused === 0, '受け付けた発言を断った');
  }

  /** 場面の検査が済んだ後に、続きがもう1回書かないかまで見る。時間内に落ち着かなければfalse。 */
  private async settle(): Promise<boolean> {
    const store = new ConversationStore(this.root);
    const isMoving = (): boolean =>
      store.list().conversations.some(({ closed, status, handoff }) => {
        const isHandingOff = handoff !== undefined && handoff.step !== 'moved';
        return !closed && (status === 'running' || status === 'waiting' || isHandingOff);
      });
    for (const limit = Date.now() + this.settleMs; isMoving();) {
      if (Date.now() > limit) return false;
      for (const chat of this.chats.keys()) this.allow(chat);
      await pause(200);
    }
    await pause(AFTER_MS);
    return true;
  }
  /** 求められている許可の全部に答える。 */
  allow(chat: Conversation): void {
    for (const item of chat.allItems) {
      if (item.kind !== 'permission' || item.state !== 'waiting') continue;
      chat.answer(item.id, { kind: 'permission', allow: this.mayAllow(item) });
    }
  }
}

const pause = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
