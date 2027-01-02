import { randomUUID } from 'node:crypto';
import type { AgentProvider } from '../core/agent';
import { Conversation, type ConversationOptions } from '../core/conversation';
import type { SignalWatch } from '../core/changes';
import type { Heir } from '../core/handoff/box';
import { createHeir } from '../core/handoff/heir';
import { copyPast, type PastList, type PastSession } from '../core/past';
import type { ImageDesk } from '../core/image/desk';
import { ToolServer } from '../core/peers/server';
import type { OldRecords } from '../core/lineage/old';
import { OnDemandLink } from '../core/onDemand/link';
import { Listings } from '../core/onDemand/listings';
import type { OnDemandServer } from '../core/onDemand/servers';
import { createTools } from '../core/peers/tools';
import { OverviewWatch, readOverview, type Overview } from '../core/overview';
import type { Undelivered } from '../core/requests';
import type { ConversationStore } from '../core/store';
import type { WebGptDesk } from '../core/webgpt/desk';
import type { WindowPlace } from '../core/windows';
import { imageIds } from '../shared/images';
import {
  CLI_NAMES,
  type Catalog,
  type Choice,
  type CliId,
  type CliOption,
  type Item,
  type Usage,
} from '../shared/model';
import { USAGE_FRESH_MS } from '../shared/usage';

const POLL_MS = 1_000;
/** 知らせが届かなくても、全部の会話の記録を読み直す間隔。 */
export const RECONCILE_MS = 5_000;

export interface HubListener {
  onChange(changed: Item[]): void;
  onPlan?(version: number): void;
  /** 別のウィンドウへ頼んだことが、できなかった。 */
  onUndelivered?(failure: Undelivered): void;
  /** 同じことを、頼んだ本人かもしれない画面へ先に聞く。trueを返すと、ほかの画面には知らせない。 */
  takeUndelivered?(failure: Undelivered): boolean;
  /** 利用者が会話を閉じた。 */
  onClose(): void;
}

export interface OverviewViewer {
  onChange(overview: Overview): void;
  /** 一覧を読めなかった。次の照合で、もう一度読む。 */
  onError(reason: string): void;
}

export interface HubHooks {
  /** 別のウィンドウから、会話のタブを前に出すよう頼まれた。 */
  onReveal(id: string): void;
  /** 頼んだことができなかったが、知らせる画面が無い。 */
  onUndelivered(title: string, reason: string, draft: string | undefined): void;
  /** 会話の題を自動で付けるか。 */
  canRename?(): boolean;
  /** Autoモードか。 */
  isAuto?(): boolean;
  /** 長くなった会話を、自動で引き継ぐか。 */
  isAutoHandoff?(): boolean;
  /** 利用者が事前に許した公開の範囲。 */
  allowedPublishing?: NonNullable<ConversationOptions['allowedPublishing']>;
  /** 利用者が設定に書いた、都度起動のMCPサーバー。CLIを動かすたびに読む。 */
  onDemandServers?(): readonly OnDemandServer[];
  /** 会話の始めの、作業場所の控えを取る。 */
  takeBase?: NonNullable<ConversationOptions['takeBase']>;
  /** 日報の記録に1行を足す。 */
  log?: NonNullable<ConversationOptions['log']>;
  /** 使った量を記録する。 */
  spend?: NonNullable<ConversationOptions['spend']>;
  /** AIが、HTMLの資料を会話の隣に開くよう頼んだ。 */
  openDocument(id: string, path: string): void;
  /** 会話を、新しい会話へ引き継いだ。isAuto: 利用者が頼まずに、自動で始めた物か。 */
  onPassed?(from: string, to: string, isAuto: boolean): void;
  /** 旧版が残した引き継ぎの記録。 */
  readonly old: OldRecords;
  /** WebGPTとの議論の受付。無ければ、そのツールを出さない。 */
  readonly webGpt?: WebGptDesk;
  /** 画像を作る受付。無ければ、そのツールを出さない。 */
  readonly images?: ImageDesk;
}

/** このウィンドウで開いている会話。同じ会話を2つ作らない。画面を閉じても、動かした会話は続ける。 */
export class ConversationHub {
  /** 拡張機能を起動するたびに変わる、このウィンドウの印。 */
  readonly owner = randomUUID();
  private readonly live = new Map<string, Conversation>();
  private readonly listeners = new Map<string, Set<HubListener>>();
  private readonly timers: NodeJS.Timeout[];
  private readonly signal: SignalWatch;
  private readonly overview: OverviewWatch;
  private readonly viewers = new Set<OverviewViewer>();
  /** 読んだ、選べるモデル。CLIと作業場所ごと。読むのに数秒かかる。 */
  private readonly catalogs = new Map<string, Promise<Catalog>>();
  /** 読んだ利用枠。アカウントごとの物なので、作業場所では分けない。 */
  private readonly usages = new Map<CliId, { at: number; reading: Promise<Usage> }>();
  private readonly closing = new AbortController();
  /** HTTPで話すCLIのための、ツールの受け口。初めて要るときに開く。 */
  private readonly toolServer = new ToolServer();
  private readonly listings: Listings;
  private place: WindowPlace = { folders: [] };
  private isDisposed = false;

  constructor(
    readonly store: ConversationStore,
    private readonly providers: ReadonlyMap<CliId, AgentProvider>,
    private readonly hooks: HubHooks,
  ) {
    this.listings = new Listings(store.ledger);
    this.overview = new OverviewWatch(
      store,
      (overview) => {
        for (const viewer of [...this.viewers]) viewer.onChange(overview);
      },
      (reason) => {
        for (const viewer of [...this.viewers]) viewer.onError(reason);
      },
    );
    this.signal = store.changes.watch(() => {
      try {
        this.poll();
      } finally {
        this.overview.refresh();
      }
    });
    // 知らせが届かないことがあるので、見張りが動いていても定期に照らす
    this.timers = [
      setInterval(() => this.poll(), POLL_MS),
      setInterval(() => {
        this.signal.ensure();
        this.overview.refresh();
      }, RECONCILE_MS),
    ];
    for (const timer of this.timers) timer.unref();
  }

  /** このウィンドウが開いているフォルダーを、ほかのウィンドウへ見せる。 */
  announce(place: WindowPlace): void {
    if (this.isDisposed) return;
    this.place = place;
    this.store.windows.announce(this.owner, place);
  }

  /** 全部のウィンドウの会話のどれかが変わるたびに、全部の状態を渡す。 */
  watchAll(viewer: OverviewViewer): () => void {
    this.viewers.add(viewer);
    return () => void this.viewers.delete(viewer);
  }

  /** 今の全部の状態を、1回だけ読んで渡す。 */
  readAll(viewer: OverviewViewer): void {
    let overview: Overview;
    try {
      overview = readOverview(this.store);
    } catch (error) {
      viewer.onError(error instanceof Error ? error.message : String(error));
      return;
    }
    viewer.onChange(overview);
  }

  /** 次の照合を待たずに、全部の会話の状態を読む。 */
  refreshAll(): void {
    if (!this.isDisposed) this.overview.refresh();
  }

  isHere(owner: string | undefined): boolean {
    return owner === this.owner;
  }

  /** CLIと、その権限の選択肢を使えない理由。Autoモードかも添える。 */
  limits(cli: CliId): Pick<CliOption, 'blocked' | 'planBlocked' | 'trustBlocked' | 'isAuto'> {
    const provider = this.providers.get(cli);
    if (provider === undefined) return { blocked: 'まだつながっていない' };
    const [blocked, planBlocked] = [provider.blocked?.(), provider.planBlocked?.()];
    const trustBlocked =
      provider.trustBlocked === undefined ? 'このCLIではまだ選べない' : provider.trustBlocked();
    return {
      ...(trustBlocked === undefined ? {} : { trustBlocked }),
      ...(this.hooks.isAuto?.() === true ? { isAuto: true } : {}),
      ...(blocked === undefined ? {} : { blocked }),
      ...(planBlocked === undefined ? {} : { planBlocked }),
    };
  }

  /** この文で会話を始められない理由。断る文のために、空の会話を残さない。 */
  whyNotStart(cli: CliId, text: string): string | undefined {
    const { blocked } = this.limits(cli);
    if (blocked !== undefined) return `${CLI_NAMES[cli]}を使えない: ${blocked}`;
    const reason = this.providers.get(cli)?.whyNotSay?.(text, imageIds(text).length);
    if (reason !== undefined) return reason;
    try {
      return this.store.images.whyNot(undefined, text);
    } catch (error) {
      return `付けた画像を確かめられない: ${error instanceof Error ? error.message : String(error)}`;
    }
  }

  create(cli: CliId, cwd: string, choice?: Choice): Conversation {
    // 番号は作った後に決まる。作っている間の変化は、開いた側が全部を読み直すので知らせなくてよい
    const created: { id?: string } = {};
    const conversation = Conversation.create(
      { cli, cwd, ...(choice === undefined ? {} : { choice }) },
      this.options(cli, () => created.id),
    );
    created.id = conversation.info.id;
    this.live.set(created.id, conversation);
    return conversation;
  }

  /** 開いていればそれを、無ければ記録から開いて返す。記録が無ければundefined。 */
  open(id: string): Conversation | undefined {
    const current = this.live.get(id);
    if (current !== undefined) return current;
    const cli = this.store.readMeta(id)?.cli;
    if (cli === undefined) return undefined;
    const conversation = Conversation.load(
      id,
      this.options(cli, () => id),
    );
    if (conversation !== undefined) this.live.set(id, conversation);
    return conversation;
  }

  /** 選べるモデル。CLIを使えないか、読めなければ投げる。読めなかったときは、次に頼まれたら読み直す。 */
  async catalog(cli: CliId, cwd: string): Promise<Catalog> {
    const key = JSON.stringify([cli, cwd]);
    const reading = this.catalogs.get(key) ?? this.usable(cli).catalog(cwd);
    this.catalogs.set(key, reading);
    try {
      return await reading;
    } catch (error) {
      if (this.catalogs.get(key) === reading) this.catalogs.delete(key);
      throw error;
    }
  }

  /** 利用枠。CLIを使えないか、読めなければ投げる。少し前に読んだ物があれば、それを返す。 */
  async usage(cli: CliId, cwd: string, isForced = false): Promise<Usage> {
    const now = Date.now();
    const last = this.usages.get(cli);
    if (last !== undefined && !isForced && now - last.at < USAGE_FRESH_MS) return last.reading;
    const reading = this.usable(cli).usage(cwd);
    this.usages.set(cli, { at: now, reading });
    try {
      return await reading;
    } catch (error) {
      if (this.usages.get(cli)?.reading === reading) this.usages.delete(cli);
      throw error;
    }
  }

  /** CLIの側に残っている前の会話。CLIを使えないか、読めなければ投げる。 */
  async listPast(cli: CliId, folders: string[]): Promise<PastList> {
    return this.usable(cli).listPast(folders);
  }

  /** CLIの前の会話を写して開き、その番号を返す。読めなければ、開かずに投げる。 */
  async openPast(cli: CliId, past: PastSession): Promise<string> {
    const id = copyPast(this.store, cli, past, await this.usable(cli).readPast(past));
    if (this.open(id) === undefined) throw new Error('写した記録が見つからない');
    return id;
  }

  /** 移すと決めた後に、渡す前に落ちた引き継ぎの続きをする。元のタブが無くても渡す。count: 渡した件数。 */
  finishHandoffs(): { count: number; errors: unknown[] } {
    const { handoffs } = this.store;
    const left = this.store.list().conversations.filter(({ id, handoff }) => {
      if (handoff === undefined || handoffs.mark(id, handoff.id) === 'sent') return false;
      try {
        return handoffs.read(id, handoff.id)?.kind === 'moved';
      } catch {
        // 壊れた記録は、その会話を開いた時に知らせる
        return false;
      }
    });
    const errors: unknown[] = [];
    let count = 0;
    for (const { id } of left) {
      try {
        if (this.open(id)?.handoff.isOver === true) count += 1;
      } catch (error) {
        // 1件の失敗で、残りの会話の続きを失わない
        errors.push(error);
      }
    }
    return { count, errors };
  }

  /** 引き継ぎ先の会話を作り、始めの文を渡す。やり直しても、2つは作らず、2度は渡さない。 */
  private passOn(heir: Heir, isLate: boolean, written: ReadonlyMap<string, string>): boolean {
    if (!createHeir(this.store, this.owner, heir)) return false;
    const conversation = this.open(heir.id);
    if (conversation === undefined) throw new Error('作った会話の記録が見つからない');
    // ほかのウィンドウが先に開いていれば、始めの文は待ち行列に止めてある。利用者がそこで続ける
    if (!conversation.isRemote && !isLate) conversation.takeOver(heir.openingId, written);
    return true;
  }

  private usable(cli: CliId): AgentProvider {
    const [provider, { blocked }] = [this.providers.get(cli), this.limits(cli)];
    if (provider === undefined || blocked !== undefined) {
      throw new Error(blocked ?? 'まだつながっていない');
    }
    return provider;
  }

  listen(id: string, listener: HubListener): () => void {
    const all = this.listeners.get(id) ?? new Set();
    this.listeners.set(id, all.add(listener));
    return () => {
      all.delete(listener);
      if (all.size > 0) return;
      this.listeners.delete(id);
      this.releaseUnused(id);
    };
  }

  isOpen(id: string): boolean {
    return this.live.has(id);
  }

  /** 会話を動かしているウィンドウに、そのタブを前に出させる。返すのは、そのウィンドウを前に出すURI。 */
  reveal(id: string): string | undefined {
    const owner = this.store.ownerOf(id);
    this.live.get(id)?.reveal();
    return this.store.windows.list().find((window) => window.owner === owner)?.target;
  }

  /** 利用者が会話を閉じる。CLIを止め、見ている画面も閉じさせる。できなければ理由を返す。 */
  close(id: string): string | undefined {
    const refusal = this.live.get(id)?.close();
    if (refusal !== undefined) return refusal;
    this.hooks.webGpt?.close(id);
    // 画面より先に外す。画面が閉じるときの後始末で、もう一度手放さないため
    this.live.delete(id);
    for (const listener of [...(this.listeners.get(id) ?? [])]) listener.onClose();
    return undefined;
  }

  dispose(): void {
    this.isDisposed = true;
    this.closing.abort(new Error('ウィンドウを閉じたので、やめた'));
    for (const timer of this.timers) clearInterval(timer);
    this.signal.dispose();
    for (const conversation of this.live.values()) conversation.dispose();
    this.live.clear();
    this.hooks.webGpt?.dispose();
    this.toolServer.dispose();
    this.store.windows.remove(this.owner);
  }

  /** 見ている画面が無く、ここで動かしてもいない会話を手放す。 */
  private releaseUnused(id: string): void {
    const conversation = this.live.get(id);
    if (conversation === undefined || conversation.isKept || this.listeners.has(id)) return;
    conversation.dispose();
    this.hooks.webGpt?.close(id);
    this.live.delete(id);
  }

  private poll(): void {
    const errors: unknown[] = [];
    // 1つの失敗で、ほかの会話の持ち主の印まで古くしない
    const attempt = (run: () => void): void => {
      try {
        run();
      } catch (error) {
        errors.push(error);
      }
    };
    attempt(() => {
      // スリープの間に、ほかのウィンドウが印を片付けていることがある
      if (!this.store.windows.touch(this.owner)) this.announce(this.place);
    });
    for (const [id, conversation] of this.live) {
      attempt(() => {
        conversation.poll();
        this.releaseUnused(id);
      });
    }
    if (errors.length > 0) throw new AggregateError(errors, '会話の照合に失敗した');
  }

  private options(cli: CliId, id: () => string | undefined): ConversationOptions {
    const each = (run: (listener: HubListener) => void): void => {
      for (const listener of [...(this.listeners.get(id() ?? '') ?? [])]) run(listener);
    };
    const { takeBase } = this.hooks;
    return {
      store: this.store,
      provider: this.providers.get(cli),
      owner: this.owner,
      canRename: () => this.hooks.canRename?.() ?? true,
      isAuto: () => this.hooks.isAuto?.() === true,
      allowedPublishing: () => this.hooks.allowedPublishing?.() ?? [],
      isAutoHandoff: () => this.hooks.isAutoHandoff?.() === true,
      ...(takeBase === undefined ? {} : { takeBase }),
      log: (line) => this.hooks.log?.(line),
      spend: (entry) => this.hooks.spend?.(entry),
      closing: this.closing.signal,
      makeTools: (speaker) =>
        createTools(speaker, {
          store: this.store,
          server: this.toolServer,
          old: this.hooks.old,
          catalog: (each, cwd) => this.catalog(each, cwd),
          blocked: (each) => this.limits(each).blocked,
          openDocument: (from, path) => this.hooks.openDocument(from, path),
          webGpt: this.hooks.webGpt,
          images: this.hooks.images,
        }),
      makeServers: (place) => {
        const servers = this.hooks.onDemandServers?.() ?? [];
        return servers.length === 0 ? undefined : new OnDemandLink(servers, this.listings, place);
      },
      onChange: (changed) => each((listener) => listener.onChange(changed)),
      onPlan: (version) => each((listener) => listener.onPlan?.(version)),
      passOn: (heir, isLate, written) => this.passOn(heir, isLate, written),
      onPassed: (heirId, isAuto) => {
        const from = id();
        if (from !== undefined) this.hooks.onPassed?.(from, heirId, isAuto);
      },
      onReveal: () => {
        const opened = id();
        if (opened !== undefined) this.hooks.onReveal(opened);
      },
      onUndelivered: (failure) => {
        const all = [...(this.listeners.get(id() ?? '') ?? [])];
        if (all.some((listener) => listener.takeUndelivered?.(failure) === true)) return;
        const viewers = all.filter((listener) => listener.onUndelivered !== undefined);
        for (const viewer of viewers) viewer.onUndelivered?.(failure);
        if (viewers.length > 0) return;
        const { reason, draft } = failure;
        this.hooks.onUndelivered(this.live.get(id() ?? '')?.info.title ?? '', reason, draft);
      },
    };
  }
}
