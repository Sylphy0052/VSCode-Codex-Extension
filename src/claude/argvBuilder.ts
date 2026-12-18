import { isAbsolute } from 'node:path';
import { isSessionId } from '../codex/argvBuilder';
import type { LaunchTarget } from '../codex/types';
import {
  CLAUDE_EFFORTS,
  CLAUDE_PERMISSION_MODES,
  type ClaudeConfig,
  type ClaudeEffort,
  type ClaudePermissionMode,
} from './types';

export interface ClaudeBuildInput {
  target: LaunchTarget;
  /**
   * 新規セッションのidを起動前に決めて `--session-id` で渡す。
   * Codexと違い事後の紐付けが要らない（`--session-id` はCLIが受け付ける）。
   */
  sessionId: string | undefined;
  cwd: string | undefined;
  config: ClaudeConfig;
  /**
   * 拡張機能が管理するskillのプラグインディレクトリ（Issue #1820）。`--plugin-dir`で
   * そのセッションだけ読み込ませる。`provider/extensionSkills.ts`参照。
   */
  pluginDirs?: readonly string[];
  /**
   * `--settings`の値（ファイルのパスかJSON）。プロファイルの会話は、設定ディレクトリが
   * `settings.json`を共有しないため、hooksと`enabledPlugins`を得るのに既定のものを渡す
   * （Issue #2427）。ローカルの会話は、推論先の指定を渡す（Issue #2422）。
   */
  settings?: string;
}

export interface ClaudeBuildResult {
  args: string[];
  warnings: string[];
}

/** 全承認をスキップする指定。設定にもフラグにも現れうる。 */
const SKIP_PERMISSIONS_FLAGS = [
  '--dangerously-skip-permissions',
  '--allow-dangerously-skip-permissions',
];

function isEffort(value: string): value is ClaudeEffort {
  return (CLAUDE_EFFORTS as readonly string[]).includes(value);
}

function isPermissionMode(value: string): value is ClaudePermissionMode {
  return (CLAUDE_PERMISSION_MODES as readonly string[]).includes(value);
}

/**
 * `--agent` に渡してよい形か。
 *
 * エージェント名はユーザー定義のカスタムエージェントを含むため固定の一覧で検証できない
 * （`isEffort` / `isPermissionMode` のような enum チェックが使えない）。代わりに
 * `codex/modelCatalog.ts` の `isEffortToken` と同じ考え方で、引数として安全な形だけを
 * 許す形式検証にする。先頭を英数字に限定することで `--foo` のような別のフラグに
 * 化けさせる余地を塞ぐ。実在するエージェント名（`code-reviewer` `genshijin:genshijin-builder`
 * など）はすべて通る。
 */
const AGENT_RE = /^[A-Za-z0-9][A-Za-z0-9_:-]*$/;

function isAgentToken(value: string): boolean {
  return AGENT_RE.test(value);
}

/**
 * Webviewチャット用。stdin/stdoutをNDJSONで繋いだまま常駐させる。
 * `--verbose` は stream-json 出力の前提条件で、`--print` 無しでは各フラグが効かない。
 *
 * `--permission-prompt-tool stdio` は承認要求をcontrol protocolへ流すための必須指定
 * （§14.5、issue #276）。これが無いと `--print` 経路のCLIは承認が要るツール呼び出しを
 * **拡張機能へ問い合わせないまま自動で拒否する**（実測: `bash -c "echo hi"` が
 * `This command requires approval` で失敗し、`can_use_tool` は一度も届かない。CLI 2.1.229）。
 * 承認カード・§16.7の危険判定・`autoApprove` は全て `can_use_tool` の到着が前提のため、
 * ここを落とすとそれらが丸ごと働かなくなる。他のCLIオプションと違い、対話でCLI自身が
 * 承認を聞く経路が無いwebviewチャット固有の指定のため付ける。
 */
export function buildClaudeStreamArgs(input: ClaudeBuildInput): ClaudeBuildResult {
  const warnings: string[] = [];
  const args = [
    '--print',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--verbose',
    '--include-partial-messages',
    '--replay-user-messages',
    '--permission-prompt-tool',
    'stdio',
    ...targetArgs(input),
    ...pluginDirArgs(input.pluginDirs ?? [], warnings),
    ...(input.settings === undefined ? [] : ['--settings', input.settings]),
    ...configArgs(input.config, warnings),
  ];
  return { args, warnings };
}

/**
 * 起動対象の指定。idはUUID以外を受け付けない。
 * 値がそのままCLIの引数になるため、ここを緩めるとフラグを注入されうる。
 */
function targetArgs(input: ClaudeBuildInput): string[] {
  if (input.target.kind === 'new') {
    if (input.sessionId === undefined) {
      return [];
    }
    if (!isSessionId(input.sessionId)) {
      throw new Error(`不正なsession id: ${input.sessionId}`);
    }
    return ['--session-id', input.sessionId];
  }

  if (!isSessionId(input.target.sessionId)) {
    throw new Error(`不正なsession id: ${input.target.sessionId}`);
  }
  if (input.target.kind === 'fork') {
    const forkArgs = ['-r', input.target.sessionId, '--fork-session'];
    // 途中の発言からの分岐は、起動の時点でその手前の行までに切り詰める（Issue #2210）。
    // `--help`には出ないが、Agent SDKの`resumeSessionAt`が渡す引数
    const at = input.target.resumeSessionAt;
    if (at !== undefined) {
      if (!isSessionId(at)) {
        throw new Error(`不正なuuid: ${at}`);
      }
      forkArgs.push('--resume-session-at', at);
    }
    if (input.sessionId === undefined) {
      return forkArgs;
    }
    if (!isSessionId(input.sessionId)) {
      throw new Error(`不正なsession id: ${input.sessionId}`);
    }
    // 分岐先のidを起動前に決める（CLIは`--fork-session`併用で`--session-id`を受け付ける）
    return [...forkArgs, '--session-id', input.sessionId];
  }
  return ['-r', input.target.sessionId];
}

/**
 * `--plugin-dir`の組。値は拡張機能自身が決めた絶対パスだが、`-`始まりなどフラグに化ける
 * 形は念のため弾く。
 */
function pluginDirArgs(dirs: readonly string[], warnings: string[]): string[] {
  const args: string[] = [];
  for (const dir of dirs) {
    if (!isAbsolute(dir)) {
      warnings.push(`skillのプラグインディレクトリが絶対パスでないため無視します: ${dir}`);
      continue;
    }
    args.push('--plugin-dir', dir);
  }
  return args;
}

function configArgs(config: ClaudeConfig, warnings: string[]): string[] {
  const args: string[] = [];

  if (config.model !== '') {
    args.push('--model', config.model);
  }

  if (config.effort !== '') {
    if (isEffort(config.effort)) {
      args.push('--effort', config.effort);
    } else {
      warnings.push(`claude.effort の値が不正なため無視します: ${config.effort}`);
    }
  }

  if (config.permissionMode !== '') {
    if (isPermissionMode(config.permissionMode)) {
      args.push('--permission-mode', config.permissionMode);
    } else {
      warnings.push(`claude.permissionMode の値が不正なため無視します: ${config.permissionMode}`);
    }
  }

  if (config.agent !== '') {
    if (isAgentToken(config.agent)) {
      args.push('--agent', config.agent);
    } else {
      warnings.push(`claude.agent の値が不正なため無視します: ${config.agent}`);
    }
  }

  if (config.withoutTools === true) {
    // 計画モードにはしない。止めて再開した後も計画モードのまま残る
    args.push('--tools', '', '--strict-mcp-config');
    return args;
  }

  // `--mcp-config`は可変長で、後ろに並ぶ引数も設定として読む。拡張機能が足す
  // `--mcp-config ...`は`additionalArgs`の末尾にあり、この後ろに他の引数を足さない前提
  for (const extra of config.additionalArgs) {
    if (typeof extra !== 'string' || extra === '') {
      warnings.push('claude.additionalArgs に空または非文字列の要素があるため無視します');
      continue;
    }
    args.push(extra);
  }

  return args;
}

/**
 * 承認をすべて外す指定かどうか（Codexの `danger-full-access` + `never` と同じ扱い）。
 * 会話開始時の確認ダイアログはIssue #1096で削除した。
 */
export function isUnsafeClaudeCombination(config: ClaudeConfig): boolean {
  if (config.permissionMode === 'bypassPermissions') {
    return true;
  }
  return config.additionalArgs.some((a) => SKIP_PERMISSIONS_FLAGS.includes(a));
}
