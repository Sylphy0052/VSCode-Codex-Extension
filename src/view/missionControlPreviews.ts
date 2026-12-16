import { randomUUID } from 'node:crypto';
import * as net from 'node:net';
import type { ConversationTarget } from '../provider/conversation';
import type { PreviewListView, PreviewResult } from '../webview/missionControl/previewProtocol';
import { PreviewRegistry, type PreviewList, type PreviewScope } from './previewPorts';

/** 会話の選択。出力は会話の最初からの全文。 */
export interface PreviewSelection {
  target: ConversationTarget;
  output: string;
}

export interface PreviewDeps {
  /** 拡張ホストの実行環境（`vscode.env.remoteName ?? 'local'`）。 */
  hostEnvironmentId: string;
  /** ポートが応答するかを確かめる。拡張ホストの実行環境で接続する。 */
  probe(port: number): Promise<boolean>;
  /** 開く前に利用者へ確かめる。開くなら真。 */
  confirm(uri: string, port: number, environmentId: string): Promise<boolean>;
  /** 確認済みのURLを開く。転送先への変換もここで行う。 */
  open(uri: string): Promise<void>;
}

const STALE_LIST_REASON = '一覧が古くなりました。更新してから選び直してください。';

function scopeOf(target: ConversationTarget): PreviewScope {
  return {
    provider: target.provider,
    environmentId: target.environmentId,
    rootId: target.rootId,
    generation: target.generation,
    sessionId: target.sessionId,
  };
}

function scopeKey(s: PreviewScope): string {
  return JSON.stringify([s.provider, s.environmentId, s.rootId, s.generation, s.sessionId]);
}

/**
 * Mission Controlの会話からプレビュー用ポートを一覧し、選んだURLを開く（Issue #2410）。
 *
 * 自動では開かない。開くのは利用者が一覧から選び、確認ダイアログで承諾したときだけで、
 * その直前にもう一度確かめる。拡張ホストと別の実行環境の会話は、ポートを確かめられないので
 * 未確認のまま出す。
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
        return { kind: 'unavailable', reason: STALE_LIST_REASON, stale: true };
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
      await this.probeAll(scope);
    } else {
      notes.push(
        `この会話の実行環境（${scope.environmentId}）は、このウィンドウ（${this.deps.hostEnvironmentId}）と違うため、ポートを確かめられません。`,
      );
    }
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
        ...(e.reason ? { reason: e.reason } : {}),
      })),
      notes,
    };
  }

  private async verifiedEntry(scope: PreviewScope, uri: string) {
    await this.probeAll(scope);
    return this.listFor(scope).entries.find((e) => e.uri === uri);
  }

  private async probeAll(scope: PreviewScope): Promise<void> {
    const targets = this.registry.probeTargets(scope);
    const results = await Promise.all(
      targets.map((c) => this.deps.probe(c.port).catch(() => false)),
    );
    targets.forEach((c, i) => this.registry.markProbe(scope, c.uri, results[i] === true));
  }

  private async open(
    scope: PreviewScope,
    selection: PreviewSelection,
    uri: string,
    isCurrent: () => boolean,
  ): Promise<PreviewResult> {
    if (scope.environmentId !== this.deps.hostEnvironmentId)
      return {
        kind: 'unavailable',
        reason: '別の実行環境の会話のため、このウィンドウからは開けません。',
        stale: false,
      };
    // 開く直前に確かめ直す。一覧を出した後に持ち主が替わった・止まった場合は開かない
    this.registry.register(scope, selection.output);
    const entry = await this.verifiedEntry(scope, uri);
    if (!entry?.verified)
      return { kind: 'unavailable', reason: entry?.reason ?? STALE_LIST_REASON, stale: true };
    if (!(await this.deps.confirm(uri, entry.port, scope.environmentId)))
      return { kind: 'unavailable', reason: '開くのを取りやめました。', stale: false };
    // 確認ダイアログに待ち時間の上限は無い。待つ間に画面が切り替わった・サーバーが止まった場合も開かない
    if (!isCurrent())
      return {
        kind: 'unavailable',
        reason: '確認の間に画面が切り替わったため開きませんでした。',
        stale: true,
      };
    const again = await this.verifiedEntry(scope, uri);
    if (!again?.verified)
      return { kind: 'unavailable', reason: again?.reason ?? STALE_LIST_REASON, stale: true };
    await this.deps.open(uri);
    return { kind: 'opened', uri };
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
