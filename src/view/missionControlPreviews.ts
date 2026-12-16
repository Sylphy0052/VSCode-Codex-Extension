import { randomUUID } from 'node:crypto';
import * as net from 'node:net';
import type { ConversationTarget } from '../provider/conversation';
import type { PreviewListView, PreviewResult } from '../webview/missionControl/previewProtocol';
import { PreviewRegistry, type PreviewScope } from './previewPorts';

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
  /** 確認済みのURLを開く。転送先への変換もここで行う。 */
  open(uri: string): Promise<void>;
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
 * 自動では開かない。開くのは利用者が一覧から選んだときだけで、その直前にもう一度確かめる。
 * 拡張ホストと別の実行環境の会話は、ポートを確かめられないので未確認のまま出す。
 */
export class MissionControlPreviews {
  private readonly registry = new PreviewRegistry();
  /** 最後に返した一覧。会話の作業ルート・世代と、番号で引くURL。 */
  private last: { id: string; scope: PreviewScope; uris: string[] } | undefined;

  constructor(private readonly deps: PreviewDeps) {}

  /** 終了した会話・切り替わった接続の登録を消す。 */
  retain(live: readonly ConversationTarget[]): void {
    this.registry.retain(live.map(scopeOf));
    const last = this.last;
    if (last && !live.some((t) => sameScope(scopeOf(t), last.scope))) this.last = undefined;
  }

  async run(
    selection: PreviewSelection | undefined,
    request: unknown,
    why?: () => string | undefined,
  ): Promise<PreviewResult> {
    if (!selection || !request || typeof request !== 'object' || !('op' in request))
      throw new Error(why?.() ?? 'このウィンドウで作業フォルダーの会話に接続してください。');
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
      const last = this.last;
      const uri = last?.uris[request.index];
      if (
        !last ||
        uri === undefined ||
        last.id !== request.snapshot ||
        !sameScope(last.scope, scope)
      )
        return {
          kind: 'unavailable',
          reason: '一覧が古くなりました。更新してから選び直してください。',
          stale: true,
        };
      return this.open(scope, selection, uri);
    }
    throw new Error('プレビューの要求を解釈できません。');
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
    const list = this.registry.listPreviews(scope.environmentId, scope.rootId, scope.generation);
    const id = randomUUID();
    this.last = { id, scope, uris: list.entries.map((e) => e.uri) };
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
  ): Promise<PreviewResult> {
    if (scope.environmentId !== this.deps.hostEnvironmentId)
      return {
        kind: 'unavailable',
        reason: '別の実行環境の会話のため、このウィンドウからは開けません。',
        stale: false,
      };
    // 開く直前に確かめ直す。一覧を出した後に持ち主が替わった・止まった場合は開かない
    this.registry.register(scope, selection.output);
    await this.probeAll(scope);
    const list = this.registry.listPreviews(scope.environmentId, scope.rootId, scope.generation);
    const entry = list.entries.find((e) => e.uri === uri);
    if (!entry?.verified)
      return {
        kind: 'unavailable',
        reason: entry?.reason ?? '一覧が古くなりました。更新してから選び直してください。',
        stale: true,
      };
    await this.deps.open(uri);
    return { kind: 'opened', uri };
  }
}

/** 応答を待つ上限（ミリ秒）。開発サーバーはループバックなので短くてよい。 */
const PROBE_TIMEOUT_MS = 800;

/** 拡張ホストの実行環境で`localhost:<port>`へTCP接続できるかを見る。IPv4・IPv6の両方を試す。 */
export function probeLoopbackPort(port: number, timeoutMs = PROBE_TIMEOUT_MS): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: 'localhost', port, autoSelectFamily: true });
    const done = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

function sameScope(a: PreviewScope, b: PreviewScope): boolean {
  return (
    a.provider === b.provider &&
    a.environmentId === b.environmentId &&
    a.rootId === b.rootId &&
    a.generation === b.generation &&
    a.sessionId === b.sessionId
  );
}
