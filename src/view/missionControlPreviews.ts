import { randomUUID } from 'node:crypto';
import * as net from 'node:net';
import type { ConversationTarget } from '../provider/conversation';
import { oneLine } from '../util/oneLine';
import type { PreviewListView, PreviewResult } from '../webview/missionControl/previewProtocol';
import type { PreviewPage } from './previewPages';
import { PreviewRegistry, scopeKey, type PreviewList, type PreviewScope } from './previewPorts';

/** 会話の選択。出力は会話の最初からの全文。 */
export interface PreviewSelection {
  target: ConversationTarget;
  output: string;
  /** 会話の作業フォルダー。表示に使う（`rootId`はCLIによってパスとは限らない）。 */
  place?: string | undefined;
}

/** 開く前に利用者へ見せる内容（Issue #2431）。 */
export interface PreviewConfirmation {
  uri: string;
  /** 実際に表示するURL。転送が無ければ`uri`と同じ。 */
  external: string;
  port: number;
  environmentId: string;
  place: string;
  /** 以前の転送先。転送先が変わったときだけある。 */
  previousExternal?: string | undefined;
}

/** 会話と対応づけた画面の管理（`PreviewPages`）。 */
export interface PreviewPageStore {
  live(): PreviewPage[];
  find(scope: PreviewScope, port: number): PreviewPage | undefined;
  reveal(scope: PreviewScope, port: number): boolean;
  show(page: PreviewPage): void;
  release(page: PreviewPage, reason: string): void;
  detach(page: PreviewPage): void;
}

export interface PreviewDeps {
  /** 拡張ホストの実行環境（`vscode.env.remoteName ?? 'local'`）。 */
  hostEnvironmentId: string;
  /** ポートが応答するかを確かめる。拡張ホストの実行環境で接続する。 */
  probe(port: number): Promise<boolean>;
  /** ポートを`cwd`以外の作業場所のプログラムが使っていれば、そのフォルダーを返す（Issue #2756）。 */
  elsewhere?: (port: number, cwd: string) => Promise<string | undefined>;
  /** 開く前に利用者へ確かめる。開くなら真。 */
  confirm(confirmation: PreviewConfirmation): Promise<boolean>;
  /**
   * 実際に表示するURLへ変換する（`asExternalUri`）。転送は利用者や環境の都合で変わりうるので、
   * 結果を使い回さず、開く・戻るたびに呼ぶ。
   */
  resolve(uri: string): Promise<string>;
  pages: PreviewPageStore;
}

const STALE_LIST_REASON = '一覧が古くなりました。更新してから選び直してください。';
const SWITCHED_REASON = '確認の間に画面が切り替わったため開きませんでした。';

function unavailable(reason: string, stale: boolean): PreviewResult {
  return { kind: 'unavailable', reason, stale };
}

function originOf(uri: string): string {
  return new URL(uri).origin;
}

function scopeOf(target: ConversationTarget): PreviewScope {
  return {
    provider: target.provider,
    environmentId: target.environmentId,
    rootId: target.rootId,
    generation: target.generation,
    sessionId: target.sessionId,
  };
}

/**
 * Mission Controlの会話からプレビュー用ポートを一覧し、選んだURLを開く（Issue #2410）。
 *
 * 自動では開かない。開くのは利用者が一覧から選び、確認ダイアログで承諾したときだけで、
 * その直前にもう一度確かめる。拡張ホストと別の実行環境の会話は、ポートを確かめられないので
 * 未確認のまま出す。
 *
 * 開いた画面は会話とポートに対応づけ、次からは同じ画面へ戻る（Issue #2431）。戻る前にも
 * ポートと転送先を確かめ、どちらかが変わっていれば以前のページを使わずに確認からやり直す。
 */
export class MissionControlPreviews {
  private readonly registry = new PreviewRegistry();
  /** 会話ごとに最後に返した一覧。番号で引くURL。 */
  private readonly snapshots = new Map<string, { id: string; uris: string[] }>();

  constructor(private readonly deps: PreviewDeps) {}

  /** 終了した会話・切り替わった接続の登録を消す。 */
  retain(live: readonly ConversationTarget[]): void {
    const scopes = live.map(scopeOf);
    this.registry.retain(scopes);
    const keep = new Set(scopes.map(scopeKey));
    for (const key of this.snapshots.keys()) if (!keep.has(key)) this.snapshots.delete(key);
    this.syncPages();
  }

  /**
   * 台帳と食い違った画面の対応を外す。止まった・別の会話にポートを取られた画面は中身も消す。
   * 会話が終わった・接続し直されただけなら、サーバーは動いているかもしれないのでページは残し、
   * 対応だけを外す（次に開くときは確認からやり直す）。
   */
  private syncPages(): void {
    for (const page of this.deps.pages.live()) {
      const entry = this.listFor(page.scope).entries.find((e) => e.uri === page.uri);
      if (!entry) this.deps.pages.detach(page);
      else if (!entry.verified) this.deps.pages.release(page, entry.reason ?? '未確認です');
    }
  }

  async run(
    selection: PreviewSelection | undefined,
    request: unknown,
    /** 会話を選べないときの理由。無ければ接続を促す文言を使う。 */
    unavailableReason?: () => string | undefined,
    /** 確認ダイアログを待つ間に画面が閉じた・切り替わったら偽。偽なら開かない。 */
    isCurrent: () => boolean = () => true,
  ): Promise<PreviewResult> {
    if (!selection || !request || typeof request !== 'object' || !('op' in request))
      throw new Error(
        unavailableReason?.() ?? 'このウィンドウで作業フォルダーの会話に接続してください。',
      );
    const scope = scopeOf(selection.target);
    if (request.op === 'list') return { kind: 'list', list: await this.list(scope, selection) };
    if (request.op === 'preview') return this.preview(scope, selection, isCurrent);
    if (
      request.op === 'open' &&
      'snapshot' in request &&
      'index' in request &&
      typeof request.snapshot === 'string' &&
      typeof request.index === 'number' &&
      Number.isSafeInteger(request.index)
    ) {
      const last = this.snapshots.get(scopeKey(scope));
      const uri = last?.uris[request.index];
      if (!last || uri === undefined || last.id !== request.snapshot)
        return unavailable(STALE_LIST_REASON, true);
      return this.open(scope, selection, uri, isCurrent);
    }
    throw new Error('プレビューの要求を解釈できません。');
  }

  private listFor(scope: PreviewScope): PreviewList {
    return this.registry.listPreviews(scope.environmentId, scope.rootId, scope.generation, scope);
  }

  private async list(scope: PreviewScope, selection: PreviewSelection): Promise<PreviewListView> {
    this.registry.register(scope, selection.output);
    const notes: string[] = [];
    if (scope.environmentId === this.deps.hostEnvironmentId) {
      await this.probeAll(scope, selection.place);
    } else {
      notes.push(
        `この会話の実行環境（${scope.environmentId}）は、このウィンドウ（${this.deps.hostEnvironmentId}）と違うため、ポートを確かめられません。`,
      );
    }
    this.syncPages();
    const list = this.listFor(scope);
    const id = randomUUID();
    this.snapshots.set(scopeKey(scope), { id, uris: list.entries.map((e) => e.uri) });
    return {
      snapshot: id,
      owner: list.owner && `${list.owner.provider} · ${list.owner.sessionId}`,
      environmentId: scope.environmentId,
      entries: list.entries.map((e) => ({
        port: e.port,
        uri: e.uri,
        verified: e.verified,
        opened: this.deps.pages.find(scope, e.port)?.uri === e.uri,
        ...(e.reason ? { reason: e.reason } : {}),
      })),
      notes,
    };
  }

  /** 開いている画面が1つならそこへ戻り、無ければ確認済みの候補が1件のときだけ開く。 */
  private async preview(
    scope: PreviewScope,
    selection: PreviewSelection,
    isCurrent: () => boolean,
  ): Promise<PreviewResult> {
    const list = await this.list(scope, selection);
    const verified = list.entries.filter((e) => e.verified);
    const opened = verified.filter((e) => e.opened);
    const candidates = opened.length > 0 ? opened : verified;
    const [only] = candidates;
    if (only && candidates.length === 1) return this.open(scope, selection, only.uri, isCurrent);
    const reason = only
      ? '候補が複数あります。開く画面を一覧から選んでください。'
      : '開ける候補がありません。';
    return { kind: 'choose', list, reason };
  }

  private async verifiedEntry(scope: PreviewScope, uri: string, cwd: string | undefined) {
    await this.probeAll(scope, cwd);
    this.syncPages();
    return this.listFor(scope).entries.find((e) => e.uri === uri);
  }

  private async probeAll(scope: PreviewScope, cwd: string | undefined): Promise<void> {
    const targets = this.registry.probeTargets(scope);
    const results = await Promise.all(
      targets.map(async ({ port }) => {
        const ok = await this.deps.probe(port).catch(() => false);
        const elsewhere =
          ok && cwd !== undefined ? await this.deps.elsewhere?.(port, cwd) : undefined;
        return { ok, elsewhere };
      }),
    );
    targets.forEach((c, i) => {
      const result = results[i];
      this.registry.markProbe(scope, c.uri, result?.ok === true, result?.elsewhere);
    });
  }

  private async open(
    scope: PreviewScope,
    selection: PreviewSelection,
    uri: string,
    isCurrent: () => boolean,
  ): Promise<PreviewResult> {
    const { pages } = this.deps;
    if (scope.environmentId !== this.deps.hostEnvironmentId)
      return unavailable('別の実行環境の会話のため、このウィンドウからは開けません。', false);
    // 開く直前に確かめ直す。一覧を出した後に持ち主が替わった・止まった場合は開かない
    this.registry.register(scope, selection.output);
    const entry = await this.verifiedEntry(scope, uri, selection.place);
    if (!entry?.verified) return unavailable(entry?.reason ?? STALE_LIST_REASON, true);
    const { port } = entry;
    const place = oneLine(selection.place ?? scope.rootId);
    const external = await this.deps.resolve(uri);
    const current = pages.find(scope, port);
    if (current?.uri === uri && current.external === external) {
      if (!isCurrent()) return unavailable(SWITCHED_REASON, true);
      pages.reveal(scope, port);
      return { kind: 'opened', uri, reused: true };
    }
    // 転送先が変わったら、以前のページは別の接続先のものになりうるので先に消す
    const previousExternal =
      current && originOf(current.external) !== originOf(external) ? current.external : undefined;
    if (current && previousExternal) pages.release(current, `転送先が ${external} に変わりました`);
    const accepted = await this.deps.confirm({
      uri,
      external,
      port,
      environmentId: scope.environmentId,
      place,
      previousExternal,
    });
    if (!accepted) return unavailable('開くのを取りやめました。', false);
    // 確認ダイアログに待ち時間の上限は無い。待つ間に画面が切り替わった・サーバーが止まった・
    // 転送先が変わった場合も開かない。持ち主と画面の確認は最後に行い、表示までに待ちを挟まない
    if (!isCurrent()) return unavailable(SWITCHED_REASON, true);
    if ((await this.deps.resolve(uri)) !== external)
      return unavailable(
        '確認の間に転送先が変わったため開きませんでした。もう一度選んでください。',
        true,
      );
    const again = await this.verifiedEntry(scope, uri, selection.place);
    if (!again?.verified) return unavailable(again?.reason ?? STALE_LIST_REASON, true);
    if (!isCurrent()) return unavailable(SWITCHED_REASON, true);
    pages.show({ scope, port, uri, external, place, cwd: selection.place });
    return { kind: 'opened', uri, reused: false };
  }
}

/** 応答を待つ上限（ミリ秒）。開発サーバーはループバックなので短くてよい。 */
const PROBE_TIMEOUT_MS = 800;

function connectOnce(host: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const done = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

/**
 * 拡張ホストの実行環境でループバックの`<port>`へTCP接続できるかを見る。名前解決に頼らず、
 * `127.0.0.1`と`::1`を直接試す（`localhost`が別の宛先を指す環境で確認先がずれないように）。
 */
export async function probeLoopbackPort(
  port: number,
  timeoutMs = PROBE_TIMEOUT_MS,
): Promise<boolean> {
  return (await connectOnce('127.0.0.1', port, timeoutMs)) || connectOnce('::1', port, timeoutMs);
}
