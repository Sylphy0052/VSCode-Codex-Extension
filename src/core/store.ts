/**
 * 会話・計画・決定を、作り直し版の専用フォルダーへ残す。
 *
 * conversations/<会話>/meta.json     今の状態。書き換える
 *                      items.jsonl   会話の中身。同じidは後の行が勝つ
 *                      flow.jsonl    状態が変わった時刻（flow.ts）
 *                      plans/0001.json, 0001.html   計画の版。書いたら変えない
 *                      decisions/    許可・質問・計画への返事（letters.ts）
 *                      requests/     ほかのウィンドウからの依頼（requests.ts）
 *                      queue.json    待ち行列（queue.ts）。読めなければ queue.unreadable-<時刻>.json に退ける
 *                      queue/        待ち行列から送った物と、応答の途中へ伝えた物の印（letters.ts）
 *                      notices/      利用者へ知らせた印（notices.ts）
 *                      handoffs/     新しい会話へ引き継いだ結果（handoff/box.ts）
 *                      images/       発言に付けた画像（images.ts）
 *                      generated/    AIが作った画像（image/box.ts）
 *                      owner.json    会話を動かしているウィンドウ（marks.ts）
 * images/                              まだ送っていない画像（images.ts）
 * starts/<CLI>.json                   次の会話の初めの値（starts.ts）
 * windows/<ウィンドウ>.json           開いているウィンドウ（windows.ts）
 * signal/changed                      記録が変わった知らせ（changes.ts）
 */
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  isCliId,
  STATUS_NAMES,
  type Answer,
  type Choice,
  type CliId,
  type ContextUse,
  type EndKind,
  type HandoffStep,
  type Item,
  type Mode,
  type PlanOutcome,
  type Profile,
  type Status,
  type WaitingRequest,
} from '../shared/model';
import { ChangeSignal } from './changes';
import { EditBox } from './edits';
import { createOnce, isMissing, readJson, replace } from './files';
import { FlowBox } from './flow';
import type { Totals } from '../shared/spent';
import { HandoffBox } from './handoff/box';
import { PictureBox } from './image/box';
import { ImageBox } from './images';
import { assertId, isId, LetterBox } from './letters';
import { Marks } from './marks';
import { NoticeBox } from './notices';
import { Ledger } from './onDemand/ledger';
import { RequestBox } from './requests';
import type { Base } from './snapshot';
import { StartBox } from './starts';
import { WindowList } from './windows';

export interface ConversationMeta {
  id: string;
  cli: CliId;
  cwd: string;
  title: string;
  /** 題が、まだ依頼の1行目のままか。替えるのは1回だけなので、替えようとした時に消す。 */
  isFirstTitle?: boolean | undefined;
  mode: Mode;
  /** 計画の前に選んでいた権限。計画を承認した後は、これで進める。 */
  workMode?: Mode | undefined;
  /** 選んだモデルと深さ。1度も選んでいなければ無く、CLIが使っている物のままにする。 */
  choice?: Choice | undefined;
  createdAt: string;
  /** CLIの側の会話の番号。 */
  sessionRef?: string;
  /** CLIが返した今の設定。CLIを動かし直すと、返ってくるまで消える。 */
  profile?: Profile | undefined;
  /** CLIが最後に返した、会話が使っている量。 */
  context?: ContextUse | undefined;
  /** CLIが最後に知らせた、使った量の累計。次に届いた累計から、増えた分を出す。 */
  totals?: Totals | undefined;
  /** CLIの前の会話を写した物なら、写した時のCLIの記録の時刻。ここで続けると消える。 */
  copiedAt?: string | undefined;
  /** 会話の始めの作業場所の控えか、取れなかった理由。まだ発言を送っていなければ無い。 */
  base?: Base | undefined;
  /** 作業の途中か。終わらずに閉じたかを、次に開いたとき見分ける。 */
  running: boolean;
  status: Status;
  /** 利用者かCLIが最後に動いた時刻。開いただけでは変わらない。 */
  lastActiveAt: string;
  waiting: WaitingRequest[];
  /** 動いている道具の名前。長い処理と、応答が無いことを見分ける。 */
  runningTool?: string | undefined;
  /** 待ち行列に残っている指示の数。 */
  queued?: number | undefined;
  /** 応答の外で残っている裏の作業。unsure: 残っているかを確かめられない。 */
  background?: 'some' | 'unsure' | undefined;
  /** 最後に始めた作業が、承認した計画の作業なら、その版。終わるか、別の頼みを送ると消える。 */
  planWork?: number | undefined;
  /** 最後の作業の終わり方と時刻。次の作業を始めると消える。 */
  ended?: { at: string; how: EndKind } | undefined;
  /** AIの応答が問いかけで終わった時の、利用者の発言の数。増えるまでは、答えていない。 */
  askedAt?: number | undefined;
  /** 利用者が、別の会話への送信を「この会話の間は許可」にしたか。閉じると消える。 */
  isSpeakAllowed?: boolean | undefined;
  /** この会話で本体を起動したことのある、都度起動のMCPサーバーの名前。次の起動では、前の状態が無いと伝える。 */
  launchedServers?: readonly string[] | undefined;
  /** 利用者が閉じたか、新しい会話へ引き継いだか。その後に、利用者かCLIが動くと戻る。 */
  closed: boolean;
  /** 今の引き継ぎ。heirは、移した先の会話。 */
  handoff?:
    | {
        id: string;
        step: HandoffStep;
        heir?: string;
        /** 止めている間だけ。親と一緒に止める見張りの、見張り直し方。やめたときに、利用者へ知らせる。 */
        watching?: string;
      }
    | undefined;
  /** 引き継いだ前の会話と、その引き継ぎの番号。 */
  origin?: { conversationId: string; handoff: string } | undefined;
}
/** 計画を承認した後の権限。計画の途中でなければ、今の権限。 */
export function nextMode({ mode, workMode }: Pick<ConversationMeta, 'mode' | 'workMode'>): Mode {
  return mode === 'plan' ? (workMode ?? 'default') : mode;
}
/** 終わらないまま、動かすウィンドウが無くなったか。計画の返事待ちだけは、開き直しても続けられる。 */
export function isCutOff(meta: Readonly<ConversationMeta>): boolean {
  return (
    meta.running ||
    meta.status === 'failed' ||
    meta.waiting.some(({ kind }) => kind === 'permission' || kind === 'question')
  );
}

/** 計画の返事を待っているか。ほかの返事待ちと違い、動かすウィンドウが無い間も続く。 */
export function isPlanWaiting({ waiting }: Pick<ConversationMeta, 'waiting'>): boolean {
  return waiting.some(({ kind }) => kind === 'plan');
}

function isTime(value: unknown): value is string {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value));
}
function isWaitingRequest(value: Partial<WaitingRequest> | null): boolean {
  return (
    typeof value?.itemId === 'string' &&
    isId(value.itemId) &&
    ['permission', 'question', 'plan'].includes(value.kind ?? '') &&
    typeof value.title === 'string' &&
    isTime(value.since)
  );
}

type Linked = Partial<Record<string, unknown>> | null;
const isLink = (value: unknown): boolean => typeof value === 'string' && isId(value);
function isHandoff(value: Linked): boolean {
  const { id, step, heir, watching } = value ?? {};
  if (!isLink(id) || (watching !== undefined && typeof watching !== 'string')) return false;
  return step === 'moved' ? isLink(heir) : step === 'reserved' || step === 'stopping';
}
function isOrigin(value: Linked): boolean {
  return isLink(value?.['conversationId']) && isLink(value?.['handoff']);
}

export interface StoredPlan {
  version: number;
  itemId: string;
  requestId: string;
  createdAt: string;
  title: string;
  summary: string;
  changed: number;
  markdown: string;
}
export interface Decision {
  answer: Answer;
  decidedAt: string;
}
/** 残してある会話と、記録を読めなかった会話の番号。 */
export interface Listed {
  conversations: ConversationMeta[];
  unreadable: string[];
}

export class ConversationStore {
  /** 許可・質問・計画への返事を、1回だけ届けた印。 */
  readonly decisions = new LetterBox((id) => this.path(id, 'decisions'));
  readonly requests = new RequestBox((id) => this.path(id, 'requests'));
  /** 待ち行列から送った物と、応答の途中へ伝えた物を、1回だけ届けた印。 */
  readonly queued = new LetterBox((id) => this.path(id, 'queue'));
  readonly notices = new NoticeBox((id) => this.path(id, 'notices'));
  readonly pictures: PictureBox;
  readonly edits = new EditBox((id) => this.path(id, 'edits'));
  readonly flow = new FlowBox((id) => this.path(id, 'flow.jsonl'));
  readonly handoffs = new HandoffBox((id) => this.path(id, 'handoffs'));
  readonly images: ImageBox;
  readonly windows: WindowList;
  readonly changes: ChangeSignal;
  readonly starts: StartBox;
  /** 都度起動のMCPサーバーの、ツールの一覧の控え。 */
  readonly ledger: Ledger;
  private readonly marks = new Marks();

  /** `firstChoice` は、まだ1度も選んでいないCLIの、初めのモデルと深さ。 */
  constructor(
    private readonly root: string,
    firstChoice?: (cli: CliId) => Choice,
  ) {
    this.pictures = new PictureBox(root, (id) => this.path(id));
    this.images = new ImageBox(join(root, 'images'), (id) => this.path(id, 'images'));
    this.windows = new WindowList(join(root, 'windows'), this.marks);
    this.changes = new ChangeSignal(join(root, 'signal'));
    this.starts = new StartBox(join(root, 'starts'), firstChoice);
    this.ledger = new Ledger(join(root, 'mcp'));
  }

  create(meta: ConversationMeta): void {
    mkdirSync(this.path(meta.id, 'plans'), { recursive: true, mode: 0o700 });
    mkdirSync(this.path(meta.id, 'decisions'), { recursive: true, mode: 0o700 });
    this.writeMeta(meta);
  }

  /** CLIの前の会話を写す。ここで続けた会話があれば、変えない。 */
  copy(meta: ConversationMeta, items: Item[]): void {
    const current = this.readMeta(meta.id);
    if (current !== undefined && current.copiedAt === undefined) return;
    mkdirSync(this.path(meta.id, 'plans'), { recursive: true, mode: 0o700 });
    mkdirSync(this.path(meta.id, 'decisions'), { recursive: true, mode: 0o700 });
    // 会話の印（meta.json）は最後に書く。途中で落ちても、欠けた会話が一覧に出ない
    replace(this.path(meta.id, 'items.jsonl'), items.map((i) => JSON.stringify(i)).join('\n'));
    this.writeMeta(meta);
  }

  /** 残してある会話。新しく動いた順。1件が壊れていても、ほかの会話は返す。 */
  list(): Listed {
    let names: string[];
    try {
      names = readdirSync(join(this.root, 'conversations'));
    } catch (error) {
      if (isMissing(error)) return { conversations: [], unreadable: [] };
      throw error;
    }
    const conversations: ConversationMeta[] = [];
    const unreadable: string[] = [];
    for (const id of names.filter(isId)) {
      try {
        const meta = this.readMeta(id);
        if (meta !== undefined) conversations.push(meta);
      } catch {
        unreadable.push(id);
      }
    }
    conversations.sort((a, b) => b.lastActiveAt.localeCompare(a.lastActiveAt));
    return { conversations, unreadable };
  }

  /** 前のウィンドウが落ちて残った、画像の作業場所を消す。 */
  sweepDrawings(): void {
    let names: string[];
    try {
      names = readdirSync(join(this.root, 'conversations'));
    } catch (error) {
      if (isMissing(error)) return;
      throw error;
    }
    this.pictures.sweep(names.filter(isId));
  }

  /** 会話が無ければundefined。壊れていて読めないときは投げる。 */
  readMeta(id: string): ConversationMeta | undefined {
    // 版2.0.10までの記録には、状態と時刻が無い
    type Later = 'status' | 'lastActiveAt' | 'waiting' | 'closed';
    type Saved = Omit<ConversationMeta, Later> & Partial<Pick<ConversationMeta, Later>>;
    const meta = readJson<Saved | null>(this.path(id, 'meta.json'));
    if (meta === undefined) return undefined;
    const isWhole =
      meta?.id === id &&
      isCliId(meta.cli) &&
      [meta.cwd, meta.title].every((text) => typeof text === 'string') &&
      isTime(meta.createdAt);
    if (!isWhole) throw new Error(`会話の記録が壊れている: ${id}`);
    const full: ConversationMeta = {
      ...{ status: 'idle', lastActiveAt: meta.createdAt, waiting: [], closed: false },
      ...meta,
    };
    const isUsable =
      isTime(full.lastActiveAt) &&
      Object.hasOwn(STATUS_NAMES, full.status) &&
      ['string', 'undefined'].includes(typeof full.runningTool) &&
      ['number', 'undefined'].includes(typeof full.queued) &&
      [undefined, 'some', 'unsure'].includes(full.background) &&
      (full.ended === undefined || isTime(full.ended?.at)) &&
      (full.copiedAt === undefined || isTime(full.copiedAt)) &&
      (full.handoff === undefined || isHandoff(full.handoff)) &&
      (full.origin === undefined || isOrigin(full.origin)) &&
      (full.launchedServers === undefined || Array.isArray(full.launchedServers)) &&
      Array.isArray(full.waiting) &&
      full.waiting.every(isWaitingRequest);
    if (!isUsable) throw new Error(`会話の記録が壊れている: ${id}`);
    return full;
  }

  writeMeta(meta: ConversationMeta): void {
    replace(this.path(meta.id, 'meta.json'), JSON.stringify(meta));
    this.changes.send();
  }

  appendItem(id: string, item: Item): void {
    // 改行を先に書く。前の行が書きかけで終わっていても、つながって両方が壊れることが無い
    appendFileSync(this.path(id, 'items.jsonl'), `\n${JSON.stringify(item)}`, { mode: 0o600 });
  }

  readItems(id: string): Item[] {
    return this.readItemsWithGap(id).items;
  }

  /** isBroken: 壊れていて捨てた行があったか。 */
  readItemsWithGap(id: string): { items: Item[]; isBroken: boolean } {
    let text: string;
    try {
      text = readFileSync(this.path(id, 'items.jsonl'), 'utf8');
    } catch (error) {
      if (isMissing(error)) return { items: [], isBroken: false };
      throw error;
    }
    let isBroken = false;
    const items = new Map<string, Item>();
    for (const line of text.split('\n')) {
      if (line === '') continue;
      try {
        const item = JSON.parse(line) as Item;
        items.set(item.id, item);
      } catch (error) {
        // 書いている途中で落ちた行。その1件だけを失い、残りの会話は開けるようにする
        if (!(error instanceof SyntaxError)) throw error;
        isBroken = true;
      }
    }
    return { items: [...items.values()], isBroken };
  }

  /** 計画の新しい版を書く。版の番号は、今ある最後の次。 */
  savePlan(
    id: string,
    plan: Omit<StoredPlan, 'version'>,
    html: (version: number) => string,
  ): number {
    for (;;) {
      const version = (this.planVersions(id).at(-1) ?? 0) + 1;
      const base = this.path(id, 'plans', String(version).padStart(4, '0'));
      if (!createOnce(`${base}.json`, JSON.stringify({ ...plan, version }))) continue;
      createOnce(`${base}.html`, html(version));
      return version;
    }
  }

  planVersions(id: string): number[] {
    try {
      return readdirSync(this.path(id, 'plans'))
        .flatMap((name) => /^(\d+)\.json$/.exec(name)?.[1] ?? [])
        .map(Number)
        .sort((a, b) => a - b);
    } catch (error) {
      if (isMissing(error)) return [];
      throw error;
    }
  }

  readPlan(id: string, version: number): StoredPlan | undefined {
    return readJson<StoredPlan>(this.planPath(id, version, 'json'));
  }

  /** 保存したHTML。書き終える前に落ちて無いときはundefined。 */
  readPlanHtml(id: string, version: number): string | undefined {
    try {
      return readFileSync(this.planPath(id, version, 'html'), 'utf8');
    } catch (error) {
      if (isMissing(error)) return undefined;
      throw error;
    }
  }

  /** 承認した計画の作業が、どう終わったか。まだ終わっていなければundefined。壊れていれば投げる。 */
  readPlanOutcome(id: string, version: number): PlanOutcome | undefined {
    const saved = readJson<{ outcome?: unknown } | null>(this.planPath(id, version, 'outcome'));
    if (saved === undefined) return undefined;
    const outcome = saved?.outcome;
    if (outcome === 'done' || outcome === 'stopped') return outcome;
    throw new Error('計画の結果の記録が壊れている');
  }
  writePlanOutcome(id: string, version: number, outcome: PlanOutcome): void {
    replace(this.planPath(id, version, 'outcome'), JSON.stringify({ outcome }));
  }

  /** 残してある待ち行列の中身。無ければundefined。 */
  readQueue(id: string): unknown {
    return readJson<unknown>(this.path(id, 'queue.json'));
  }
  writeQueue(id: string, queue: object): void {
    mkdirSync(this.path(id, 'queue'), { recursive: true, mode: 0o700 });
    replace(this.path(id, 'queue.json'), JSON.stringify(queue));
  }

  /** 読めない待ち行列を、別の名前で残す。 */
  setQueueAside(id: string): void {
    const path = this.path(id, 'queue.json');
    if (existsSync(path)) renameSync(path, this.path(id, `queue.unreadable-${Date.now()}.json`));
  }

  /** 決定を残す。先に決まっていれば、それを返して何も変えない。 */
  decide(id: string, itemId: string, decision: Decision): { isFirst: boolean; decision: Decision } {
    const path = this.decisionPath(id, itemId, 'json');
    if (createOnce(path, JSON.stringify(decision))) {
      this.changes.send();
      return { isFirst: true, decision };
    }
    const existing = readJson<Decision>(path);
    if (existing === undefined) throw new Error(`決定の記録が消えた: ${itemId}`);
    return { isFirst: false, decision: existing };
  }

  readDecision(id: string, itemId: string): Decision | undefined {
    return readJson<Decision>(this.decisionPath(id, itemId, 'json'));
  }

  /** 会話を動かすウィンドウになる。ほかの生きているウィンドウが動かしていればfalse。 */
  claimOwner(id: string, owner: string): boolean {
    return this.marks.claim(this.path(id, 'owner.json'), owner);
  }
  /** これから作る会話を、動かすウィンドウになる。ほかの生きているウィンドウが作っていればfalse。 */
  claimNew(id: string, owner: string): boolean {
    mkdirSync(this.path(id), { recursive: true, mode: 0o700 });
    return this.claimOwner(id, owner);
  }
  /** 動かしている印を新しくする。ほかのウィンドウが引き取っていればfalse。 */
  touchOwner(id: string, owner: string): boolean {
    return this.marks.touch(this.path(id, 'owner.json'), owner);
  }
  releaseOwner(id: string, owner: string): void {
    this.marks.release(this.path(id, 'owner.json'), owner);
    this.changes.send();
  }
  /** 会話を動かしている、生きているウィンドウ。 */
  ownerOf(id: string): string | undefined {
    return this.marks.holder(this.path(id, 'owner.json'));
  }
  /** 動かしていたウィンドウが片付けをせずに落ちたなら、最後に生きていた時刻。普通に閉じたときは、印が消えている。 */
  abandonedAt(id: string): string | undefined {
    const at = this.marks.abandonedAt(this.path(id, 'owner.json'));
    return at === undefined ? undefined : new Date(at).toISOString();
  }

  /** 引き継いだ会話なら、続きをしている会話の番号。引き継ぎ先をたどれなければundefined。 */
  heirOf(id: string): string | undefined {
    const seen = new Set<string>();
    let last = id;
    while (isId(last) && !seen.has(last)) {
      seen.add(last);
      const handoff = this.readMeta(last)?.handoff;
      if (handoff?.step !== 'moved' || handoff.heir === undefined) return last;
      last = handoff.heir;
    }
    return undefined;
  }

  private path(id: string, ...parts: string[]): string {
    assertId(id, '会話');
    return join(this.root, 'conversations', id, ...parts);
  }

  private planPath(id: string, version: number, type: 'json' | 'html' | 'outcome'): string {
    return this.path(id, 'plans', `${String(version).padStart(4, '0')}.${type}`);
  }

  private decisionPath(id: string, itemId: string, suffix: string): string {
    assertId(itemId, '要求');
    return this.path(id, 'decisions', `${itemId}.${suffix}`);
  }
}
