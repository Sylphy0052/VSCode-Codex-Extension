/**
 * Mission Controlの会話から開発サーバーを起動・停止する（Issue #2430）。
 *
 * 画面から受けるのはスクリプト名とポート、起動ごとのIDだけ。`package.json`は会話のCLIが
 * 書き換えられるので、起動のたびに中身を見せて確かめ、確認の間に変わっていれば起動しない。
 */

import {
  buildDevCommand,
  describeDevCommand,
  readDevScripts,
  type DevScript,
  type DevScripts,
} from '../process/devServerCommand';
import type { DevServer, DevServers } from '../process/devServers';
import type { ConversationTarget } from '../provider/conversation';
import { oneLine } from '../util/oneLine';
import type {
  DevServerItem,
  DevServerResult,
  DevServerView,
} from '../webview/missionControl/devServerProtocol';
import { scopeKey } from './previewPorts';

export interface DevServerSelection {
  target: ConversationTarget;
  cwd: string;
  /** 会話の作業フォルダーが変わっていないか。 */
  verify?: (() => Promise<boolean>) | undefined;
}

/** 起動前に利用者へ見せる文面。 */
export interface DevServerConfirmation {
  message: string;
  detail: string;
}

export interface DevServerDeps {
  servers: DevServers;
  /** 起動してよければ真。 */
  confirm(confirmation: DevServerConfirmation): Promise<boolean>;
  readScripts?: (cwd: string) => Promise<DevScripts>;
  platform?: NodeJS.Platform;
}

export interface DevServerContext {
  /** 登録中の会話。 */
  live(): readonly ConversationTarget[];
  /** 要求を受けた画面のままか。 */
  isCurrent(): boolean;
}

const MIN_PORT = 1024;
const MAX_PORT = 65_535;
/** 一覧で送る出力の末尾の長さ。 */
const LOG_VIEW_CHARS = 8000;
/** 確認に出せるスクリプトの長さ。超えると全文を見せられないので起動しない。 */
const MAX_CONFIRM_CHARS = 2000;

const CHANGED_PLACE = '会話の作業フォルダーを確かめられないため、操作しませんでした。';

/** 起動の確認を出している管理。確認ダイアログを重ねない。 */
const confirming = new WeakSet<DevServers>();

type Start = { op: 'start'; script: string; port: number };

function parseRequest(value: unknown): { op: 'list' } | { op: 'stop'; id: string } | Start {
  const r = (typeof value === 'object' && value !== null ? value : {}) as Record<string, unknown>;
  if (r.op === 'list') return { op: 'list' };
  if (r.op === 'stop' && typeof r.id === 'string') return { op: 'stop', id: r.id };
  if (r.op === 'start' && typeof r.script === 'string') {
    if (typeof r.port !== 'number' || !Number.isInteger(r.port))
      throw new Error('ポートは整数で指定してください。');
    if (r.port < MIN_PORT || r.port > MAX_PORT)
      throw new Error(`ポートは${String(MIN_PORT)}〜${String(MAX_PORT)}で指定してください。`);
    return { op: 'start', script: r.script, port: r.port };
  }
  throw new Error('開発サーバーの操作を読み取れませんでした。');
}

/** 停止できるのは起動した会話。その会話が無くなった後は、同じ作業フォルダーの会話。 */
function mayStop(server: DevServer, key: string, live: readonly ConversationTarget[]): boolean {
  if (server.state !== 'starting' && server.state !== 'running') return false;
  return server.owner.key === key || !live.some((t) => scopeKey(t) === server.owner.key);
}

/** プレビューの候補に足すURL。自分か、もう無い会話が起動したサーバーの分だけ。 */
export function announcedUrls(
  servers: DevServers,
  { target, cwd }: Pick<DevServerSelection, 'target' | 'cwd'>,
  live: readonly ConversationTarget[],
): string[] {
  const own = scopeKey(target);
  const others = new Set(live.map(scopeKey));
  return servers.announced(cwd, (owner) => owner === own || !others.has(owner));
}

export class MissionControlDevServers {
  private readonly readScripts: (cwd: string) => Promise<DevScripts>;

  constructor(private readonly deps: DevServerDeps) {
    this.readScripts = deps.readScripts ?? readDevScripts;
  }

  async run(
    selection: DevServerSelection,
    request: unknown,
    context: DevServerContext,
  ): Promise<DevServerResult> {
    const parsed = parseRequest(request);
    if (parsed.op === 'list') return this.view(selection, context);
    if (parsed.op === 'stop') return this.stop(selection, parsed.id, context);
    return this.start(selection, parsed, context);
  }

  private async view(
    { target, cwd }: DevServerSelection,
    context: DevServerContext,
    extra: { message?: string; suggestedPort?: number | undefined } = {},
  ): Promise<DevServerResult> {
    // `package.json`を読めなくても、動いているサーバーは見せて止められるようにする
    const found = await this.readScripts(cwd).then(
      ({ scripts }): Pick<DevServerView, 'scripts' | 'notice'> => ({
        scripts: scripts.map(({ name, command }) => ({ name, command })),
        notice: scripts.length === 0 ? 'package.jsonにスクリプトがありません。' : undefined,
      }),
      (error: unknown) => ({
        scripts: [],
        notice: error instanceof Error ? error.message : 'package.jsonを読めません。',
      }),
    );
    const key = scopeKey(target);
    const live = context.live();
    const servers = this.deps.servers.list(cwd).map((server): DevServerItem => ({
      id: server.id,
      script: server.script,
      command: describeDevCommand(server.command),
      port: server.command.port,
      state: server.state,
      url: server.url,
      note: server.note,
      log: server.log.slice(-LOG_VIEW_CHARS),
      owner: server.owner.key === key ? 'この会話' : server.owner.label,
      canStop: mayStop(server, key, live),
    }));
    return { kind: 'view', view: { place: cwd, ...found, servers }, ...extra };
  }

  private async stop(
    selection: DevServerSelection,
    id: string,
    context: DevServerContext,
  ): Promise<DevServerResult> {
    const server = this.deps.servers.list(selection.cwd).find((s) => s.id === id);
    const stopped =
      server !== undefined &&
      mayStop(server, scopeKey(selection.target), context.live()) &&
      this.deps.servers.stop(id);
    return this.view(selection, context, {
      message: stopped
        ? '停止しています。'
        : '既に終わったか、別の会話が起動したサーバーのため、止めませんでした。',
    });
  }

  private async start(
    selection: DevServerSelection,
    { script: name, port }: Start,
    context: DevServerContext,
  ): Promise<DevServerResult> {
    const { target, cwd } = selection;
    // npmなどが`.cmd`なのでシェルなしでは起動できず、先頭が終わった後の子孫も止められない
    if ((this.deps.platform ?? process.platform) === 'win32')
      return {
        kind: 'unavailable',
        reason: 'Windows上では起動できません。WSLやリモートのフォルダーで使ってください。',
      };
    const verified = async () => (await selection.verify?.()) ?? true;
    const read = async () => {
      const { manager, scripts } = await this.readScripts(cwd);
      return { manager, script: scripts.find((s) => s.name === name) };
    };
    if (!(await verified())) return { kind: 'unavailable', reason: CHANGED_PLACE };
    const { manager, script } = await read();
    if (!script)
      return this.view(selection, context, { message: 'このスクリプトは、もうありません。' });
    if ([script.command, ...script.hooks].join('').length > MAX_CONFIRM_CHARS)
      return this.view(selection, context, {
        message: 'スクリプトが長く、確認の画面に全文を出せないため起動しません。',
      });
    const conflict = await this.deps.servers.portConflict(port);
    if (conflict) return this.portInUse(selection, port, conflict.suggested, context);

    const command = buildDevCommand(manager, script, port);
    const confirmation = confirmationOf(target, cwd, script, describeDevCommand(command));
    if (confirming.has(this.deps.servers))
      return this.view(selection, context, {
        message: '別の起動を確認中です。先に答えてください。',
      });
    confirming.add(this.deps.servers);
    const accepted = await this.deps
      .confirm(confirmation)
      .finally(() => confirming.delete(this.deps.servers));
    if (!accepted) return this.view(selection, context, { message: '起動しませんでした。' });

    // 確認の間に、会話・作業フォルダー・スクリプトが変わっていないかを確かめ直す
    const again = await read();
    if (JSON.stringify(again) !== JSON.stringify({ manager, script }))
      return this.view(selection, context, {
        message: '確認の間にpackage.jsonが変わったため起動しませんでした。',
      });
    if (!(await verified())) return { kind: 'unavailable', reason: CHANGED_PLACE };
    const key = scopeKey(target);
    if (!context.isCurrent() || !context.live().some((t) => scopeKey(t) === key))
      return {
        kind: 'unavailable',
        reason: '確認の間に会話が切り替わったため起動しませんでした。',
      };

    const label = `${target.provider}の会話（${target.sessionId}）`;
    const id = await this.deps.servers.start({ cwd, owner: { key, label }, script: name, command });
    if (id === undefined) {
      const late = await this.deps.servers.portConflict(port);
      return this.portInUse(selection, port, late?.suggested, context);
    }
    return this.view(selection, context, { message: '起動しました。' });
  }

  private portInUse(
    selection: DevServerSelection,
    port: number,
    suggested: number | undefined,
    context: DevServerContext,
  ): Promise<DevServerResult> {
    const next =
      suggested === undefined
        ? '別の番号を指定してください。'
        : `空いている${String(suggested)}を入れました。`;
    return this.view(selection, context, {
      message: `ポート${String(port)}は使用中のため起動しませんでした。${next}`,
      suggestedPort: suggested,
    });
  }
}

function confirmationOf(
  target: ConversationTarget,
  cwd: string,
  script: DevScript,
  command: string,
): DevServerConfirmation {
  return {
    message: oneLine(`開発サーバーを起動します: ${command}`),
    detail: [
      `スクリプトの中身: ${script.command}`,
      ...script.hooks.map((hook) => `前後に実行: ${hook}`),
      `作業場所: ${cwd}（${target.environmentId}）`,
      // スクリプトが呼ぶファイルや設定も実行内容を変えうる。全部は見せられないので、範囲を伝える
      'ここに出るのはpackage.jsonの中身だけです。スクリプトが呼ぶファイルや別のスクリプト、パッケージマネージャーの設定は含みません。会話のCLIはこれらも書き換えられるので、信頼できる作業場所でだけ起動してください。',
    ]
      .map(oneLine)
      .join('\n'),
  };
}
