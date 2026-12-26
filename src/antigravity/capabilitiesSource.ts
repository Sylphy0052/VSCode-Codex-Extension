import { lstat, readdir, realpath } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { antigravitySkillRoots } from '../configSync/reader';
import {
  buildCapabilitiesView,
  type CapabilitiesView,
  type CapabilityCandidate,
} from '../provider/capabilities';
import { sidebarMcp } from './sidebarMcp';

/**
 * Antigravityの会話で使えるスキル・MCPサーバーの一覧を作る（Issue #2404）。
 *
 * agy（1.6.1で実測）はACPでMCPサーバーやツールの登録状態を返さない。`session/new`の後に届く
 * `available_commands_update`は名前と説明だけで、組み込みのコマンドとスキルが混ざっている。
 * このため、実行時の照合はスキルだけ行い、MCPサーバーは「未対応」とする。一覧を作るために
 * ツールを実行したり、CLIへ問い合わせたりはしない。
 */

/** 拡張機能が`session/new`で自分から渡したMCPサーバーの提供元。 */
export const EXTENSION_MCP_ORIGIN = 'extension';

export const MCP_UNSUPPORTED_REASON =
  'AntigravityはACPでMCPサーバーとツールの登録状態を知らせないため、確かめられない（未対応）';

export const COMMANDS_MIXED_WARNING =
  '実行時のスキルは、Antigravityが知らせるスラッシュコマンドの名前と照合しています。提供元が unknown の項目には、組み込みのコマンドも含まれます。';

export type SkillScope = 'user' | 'workspace';

/** MCPの設定1件（設定の範囲ごとに読めなかったときは`error`）。接続方法などの設定本文は持たない。 */
export type McpSetting = { name: string; scope: SkillScope; enabled: boolean } | { error: string };

export interface SkillNames {
  scope: SkillScope;
  names: readonly string[];
}

export interface AntigravityCapabilityMaterial {
  mcpSettings: readonly McpSetting[];
  /** 拡張機能がこの会話の`session/new`・`session/load`で渡したMCPサーバーの名前。 */
  injectedMcp: readonly string[];
  skills: readonly SkillNames[];
  /** 読めなかったスキルの置き場の説明。 */
  skillErrors: readonly string[];
  /** 最後に届いた`available_commands_update`の名前。まだ届いていなければ`undefined`。 */
  availableCommands: readonly string[] | undefined;
  capturedAt: number;
}

/** 材料から、起動予定と実行時の2段階の一覧を組み立てる。 */
export function antigravityCapabilitiesView(m: AntigravityCapabilityMaterial): CapabilitiesView {
  const candidates: CapabilityCandidate[] = [];
  const warnings: string[] = [];
  for (const setting of m.mcpSettings) {
    if ('error' in setting) {
      warnings.push(setting.error);
      continue;
    }
    candidates.push({
      kind: 'mcpServer',
      origin: setting.scope,
      name: setting.name,
      enabled: setting.enabled,
    });
  }
  for (const name of m.injectedMcp) {
    candidates.push({ kind: 'mcpServer', origin: EXTENSION_MCP_ORIGIN, name, enabled: true });
  }
  for (const group of m.skills) {
    for (const name of group.names) {
      candidates.push({ kind: 'skill', origin: group.scope, name, enabled: true });
    }
  }
  warnings.push(...m.skillErrors);
  const view = buildCapabilitiesView({
    candidates,
    warnings,
    observation: {
      mcpServers: undefined,
      // 一覧がまだ届いていなければ、候補は確認中（起動後の一覧にまだ出ていない）のままにする
      skills: { ok: true, value: m.availableCommands ?? [] },
      plugins: undefined,
      builtinTools: undefined,
      unsupportedReason: MCP_UNSUPPORTED_REASON,
    },
    capturedAt: m.capturedAt,
    allFailed: false,
  });
  // 組み込みコマンドが混ざる注意は、一覧の出どころである実行時の欄にだけ付ける
  if (m.availableCommands === undefined || !view.runtime.ok) return view;
  return {
    ...view,
    runtime: { ...view.runtime, warnings: [...view.runtime.warnings, COMMANDS_MIXED_WARNING] },
  };
}

const SCOPE_LABELS: Record<SkillScope, string> = {
  user: 'ユーザー',
  workspace: 'ワークスペース',
};

/**
 * 置き場の直下で`SKILL.md`を持つディレクトリの名前を返す。直下のシンボリックリンクはたどらない。
 * `within`を渡したときは、置き場の実体がその中に収まらなければ空にする。
 * 置き場が無ければ空。読めなければ`undefined`。`SKILL.md`だけ読めなかったものは`unreadable`に立てる。
 */
async function skillNamesIn(
  root: string,
  within?: string,
): Promise<{ names: string[]; unreadable: boolean } | undefined> {
  let entries;
  try {
    // 作業フォルダーの中の置き場は、symlinkで外へ出るものを読まない。
    // 信頼していないリポジトリが`.agents/skills`を他の場所へ向けて、その名前を一覧へ出させないため
    if (within !== undefined) {
      const [real, base] = await Promise.all([realpath(root), realpath(within)]);
      if (real !== base && !real.startsWith(base + sep)) return { names: [], unreadable: false };
    }
    entries = await readdir(root, { withFileTypes: true });
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT'
      ? { names: [], unreadable: false }
      : undefined;
  }
  const names: string[] = [];
  let unreadable = false;
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    try {
      if ((await lstat(join(root, entry.name, 'SKILL.md'))).isFile()) names.push(entry.name);
    } catch (e) {
      // SKILL.mdの無いディレクトリはスキルではない。権限などで読めなかったものは、一覧から黙って消さない
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') unreadable = true;
    }
  }
  return { names: names.sort(), unreadable };
}

/** 範囲ごとにスキルの名前を集める。同じ範囲の同名は1つにする。 */
export async function readSkillNames(
  roots: readonly { scope: SkillScope; root: string; within?: string }[],
): Promise<{ skills: SkillNames[]; errors: string[] }> {
  const byScope = new Map<SkillScope, Set<string>>();
  const errors = new Set<string>();
  for (const { scope, root, within } of roots) {
    const found = await skillNamesIn(root, within);
    if (found === undefined) {
      errors.add(`${SCOPE_LABELS[scope]}のスキルの置き場を読めません`);
      continue;
    }
    if (found.unreadable) errors.add(`${SCOPE_LABELS[scope]}のスキルの一部を読めません`);
    const { names } = found;
    const seen = byScope.get(scope) ?? new Set<string>();
    for (const name of names) seen.add(name);
    byScope.set(scope, seen);
  }
  const skills = [...byScope].map(([scope, names]) => ({ scope, names: [...names] }));
  return { skills, errors: [...errors] };
}

/** 会話の作業フォルダーと、タブが控えた材料から一覧を作る。 */
export async function readAntigravityCapabilities(input: {
  cwd: string;
  /**
   * 会話のCLIが使うHOME。端末のモデルの会話では会話ごとの隔離HOMEで、まだ無ければ`null`
   * （ユーザーの設定を候補に出さない。Issue #2875）。
   */
  home: string | null;
  injectedMcp: readonly string[];
  availableCommands: readonly string[] | undefined;
  now?: () => number;
}): Promise<CapabilitiesView> {
  const { home } = input;
  const [mcp, skillNames] = await Promise.all([
    sidebarMcp(input.cwd, [], home),
    readSkillNames([
      ...(home === null ? [] : antigravitySkillRoots(home)).map((root) => ({
        scope: 'user' as const,
        root,
      })),
      {
        scope: 'workspace',
        root: join(input.cwd, '.agents', 'skills'),
        within: input.cwd,
      },
    ]),
  ]);
  // 接続方法・版など設定本文に由来する値は画面へ渡さない
  const mcpSettings: McpSetting[] = mcp.map((item) =>
    'error' in item
      ? { error: item.error }
      : { name: item.name, scope: item.scope, enabled: item.enabled },
  );
  return antigravityCapabilitiesView({
    mcpSettings,
    injectedMcp: input.injectedMcp,
    skills: skillNames.skills,
    skillErrors: skillNames.errors,
    availableCommands: input.availableCommands,
    capturedAt: (input.now ?? Date.now)(),
  });
}
