import type { ModelInfo } from '../codex/modelCatalog';

/** `claude --permission-mode` が受け付ける値（CLI 2.1系）。 */
export const CLAUDE_PERMISSION_MODES = [
  'acceptEdits',
  'auto',
  'bypassPermissions',
  'manual',
  'dontAsk',
  'plan',
] as const;
export type ClaudePermissionMode = (typeof CLAUDE_PERMISSION_MODES)[number];

/** `claude --effort` が受け付ける値。 */
export const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type ClaudeEffort = (typeof CLAUDE_EFFORTS)[number];

/**
 * モデルの既定のeffort。CLIは一覧に載せないため、公式資料の表に合わせる
 * （https://code.claude.com/docs/en/model-config 、2026-12-26確認）。
 */
export function claudeDefaultEffort(model: string): ClaudeEffort {
  const [, family = '', major = '0', minor = '0'] =
    /(opus|sonnet|haiku|fable)-(\d+)(?:-(\d{1,2})(?!\d))?/.exec(model.toLowerCase()) ?? [];
  const version = Number(major) * 100 + Number(minor);
  if (family === 'opus' && version === 407) {
    return 'xhigh';
  }
  return version >= (family === 'fable' ? 502 : 505) ? 'medium' : 'high';
}

/**
 * モデル一覧をCLIから取れなかったときの退避先。CLIのヘルプが案内するエイリアス。
 *
 * 通常は `initialize` の応答（`readModelList`）から取る。ここは表示名も説明も持たない
 * 最低限の一覧であり、**選択肢を空にしないこと**だけを目的にする。
 */
export const CLAUDE_MODEL_ALIASES = ['opus', 'sonnet', 'haiku'] as const;

export function claudeFallbackModels(): ModelInfo[] {
  return CLAUDE_MODEL_ALIASES.map((slug) => ({
    slug,
    displayName: slug,
    description: undefined,
    defaultEffort: undefined,
    // 対応の有無を知らないので、選択肢を消さない側に倒す
    supportsEffort: true,
    efforts: [],
  }));
}

/**
 * VSCode設定から読んだ生の値。
 * Codex側と同じく、空文字は「そのフラグを渡さない」を意味し `~/.claude/settings.json`
 * へ委譲する（設計書 §7）。
 */
export interface ClaudeConfig {
  model: string;
  effort: string;
  permissionMode: string;
  /**
   * `--agent` へ渡すエージェント名。空文字なら渡さず、CLI側の `agent` 設定に委譲する
   * （設計書 §6・Issue #30）。起動引数でしか指定できず、セッションの途中では変えられない
   * （`set_agent` 等7種の候補を実測し、いずれも `Unsupported control request subtype` で
   * 拒否されることを確認済み）。
   */
  agent: string;
  additionalArgs: string[];
  /**
   * sandbox付きで起動するか（Issue #1668）。真なら、sandboxの外へ回らない形のネットワーク
   * コマンドを実行前に拒否するPreToolUse hookを`initialize`で登録する（`sandboxBashGuard.ts`）。
   */
  sandboxBashGuard?: boolean;
  /**
   * 設定（`agent.claude.sandbox.extraExcludedCommands`）で足した除外パターン（Issue #2133）。
   * sandboxの`excludedCommands`と同じ値をPreToolUse hookの判定へも渡す。
   */
  sandboxExtraExcludedCommands?: readonly string[];
  /**
   * ツールを1つも持たせずに起動する（担当CLIの交代で、受領を確かめるまでの後任。Issue #2428）。
   * `additionalArgs`は渡さない（`--mcp-config`などでツールが増えるため）。
   */
  withoutTools?: boolean;
}

export const emptyClaudeConfig: ClaudeConfig = {
  model: '',
  effort: '',
  permissionMode: '',
  agent: '',
  additionalArgs: [],
};

/**
 * `initialize` の応答の `agents` から読んだカスタムエージェントの候補。
 *
 * 実測（CLI 2.1.227）: `{name, description, model?}` が並ぶ。組込エージェント
 * （`claude` `Explore` `Plan` `general-purpose` など）とユーザー定義のカスタムエージェントが
 * 混ざって返る。`model` は一部のエントリにしか無いため、拡張機能側では使わない。
 */
export interface ClaudeAgentInfo {
  name: string;
  description: string;
}

/** transcript から読み取ったセッションの素性。 */
export interface TranscriptMeta {
  sessionId: string;
  cwd: string;
  /** 表示名の元になる最初のユーザー発言。Claude Codeに要約名の概念が無いため。 */
  firstUserText: string | undefined;
  /** 最初に見つかったエントリの時刻（ISO8601）。 */
  startedAt: string | undefined;
  gitBranch: string | undefined;
  /**
   * 人の発言の形をしたエントリが1件でもあったか（Issue #1145）。
   *
   * `/usage` のようなスラッシュコマンドは `<command-name>` などの制御タグだけで
   * できたエントリとして残るため、本文を取り出すと空になり `firstUserText` が付かない。
   * 「裏の指示だけで終わったセッション」と「始めたばかりでまだ発言が無いセッション」は
   * どちらも `firstUserText` が無いので、この2つを見分けるために使う。
   */
  sawUserEntry: boolean;
  /**
   * 他セッションからの `cross-session-message` の本文（Issue未起票、2026-09-13）。
   *
   * オーケストレーター等がpeerセッションへ送るメッセージは `isMeta: true` で
   * 記録され `firstUserText` の対象外になるため、これしか無いセッションは
   * `firstUserText` が無いまま名称未設定になる。表示名のフォールバックとして使う。
   */
  peerMessageText: string | undefined;
}
