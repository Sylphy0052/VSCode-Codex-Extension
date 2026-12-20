/**
 * Claude Codeの会話で使えるスキル・ツール・MCPサーバー・プラグインの材料を、CLIの応答から読む
 * （Issue #2404）。vscodeにもプロセスにも依存しない純関数だけを置く。
 *
 * 材料は`system`/`init`イベントと`mcp_status`の応答だけで、ツールは実行しない。
 */

import type { CapabilityCandidate, ObservedMcpServer } from '../provider/capabilities';
import { MCP_SERVER_ORIGIN } from '../provider/capabilities';
import {
  asRecord,
  asString,
  AUTH_REQUIRED_REASON,
  CONNECT_FAILED_REASON,
  readNamedList,
  readStringList,
} from '../provider/capabilityFields';

/** `system`/`init`イベントが知らせる、実行時に登録済みの名前。 */
export interface InitCapabilities {
  /** MCP由来でない組み込みツールの名前（`mcp__`で始まるものは`mcp_status`側から取る）。 */
  builtinTools: string[];
  skills: string[];
  plugins: string[];
}

export interface McpStatusCapabilities {
  candidates: CapabilityCandidate[];
  observed: ObservedMcpServer[];
  /**
   * claude.aiのコネクタをまだ読み込んでいる（応答の`connectorsPending: true`）。
   * 実測（CLI 2.1.351）: 起動直後は`mcpServers: []`とこの印だけが返り、15秒後には9件そろった。
   * このときの空の一覧は「MCPが無い」ではない。
   */
  connectorsPending: boolean;
}

/** `system`/`init`イベントから`tools`・`skills`・`plugins`を読む。initでなければ`undefined`。 */
export function readInitCapabilities(event: Record<string, unknown>): InitCapabilities | undefined {
  if (event['type'] !== 'system' || event['subtype'] !== 'init') {
    return undefined;
  }
  return {
    builtinTools: readStringList(event['tools']).filter((t) => !t.startsWith('mcp__')),
    skills: readStringList(event['skills']),
    plugins: readNamedList(event['plugins'], 'name'),
  };
}

function observeServer(
  name: string,
  status: string,
  error: string,
  tools: string[] | undefined,
): ObservedMcpServer {
  switch (status) {
    case 'connected':
      return { name, state: 'available', tools };
    case 'disabled':
      return { name, state: 'disabled', tools: undefined };
    case 'needs-auth':
      return {
        name,
        state: 'failed',
        reason: error !== '' ? error : AUTH_REQUIRED_REASON,
        tools: undefined,
      };
    case 'failed':
      return {
        name,
        state: 'failed',
        reason: error !== '' ? error : CONNECT_FAILED_REASON,
        tools: undefined,
      };
    default:
      // 'pending'と未知の状態は確認中として扱う
      return { name, state: 'pending', tools: undefined };
  }
}

/** `mcp_status`の応答から、MCPサーバーの候補と観測を作る。一覧が無ければ`undefined`。 */
export function readMcpStatusCapabilities(payload: unknown): McpStatusCapabilities | undefined {
  const raw = asRecord(payload)?.['mcpServers'];
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const candidates: CapabilityCandidate[] = [];
  const observed: ObservedMcpServer[] = [];
  for (const entry of raw) {
    const server = asRecord(entry);
    const name = asString(server?.['name']);
    if (server === undefined || name === '') {
      continue;
    }
    const status = asString(server['status']);
    const scope = asString(server['scope']);
    candidates.push({
      kind: 'mcpServer',
      origin: scope !== '' ? scope : MCP_SERVER_ORIGIN,
      name,
      enabled: status !== 'disabled',
    });
    const toolList = Array.isArray(server['tools'])
      ? server['tools'].map((t) => asString(asRecord(t)?.['name'])).filter((n) => n !== '')
      : [];
    observed.push(observeServer(name, status, asString(server['error']), toolList));
  }
  return {
    candidates,
    observed,
    connectorsPending: asRecord(payload)?.['connectorsPending'] === true,
  };
}

/**
 * 接頭辞付きの名前を寄せてよい候補の出どころ。`reload_skills`の説明文に注記が無いもの
 * （`unknown`）だけ。ユーザー定義・プロジェクト定義のスキルは`init`でも接頭辞なしで届くので、
 * プラグインの同名スキルを寄せると取り違える。プラグイン由来（`plugin`・`extension`）と判別
 * できる候補は名前に接頭辞が付いており、そのままで突き合う。
 *
 * `unknown`にはCLI同梱のスキル（`dataviz`など）も入る。同梱の`dataviz`が実行時の一覧に無く、
 * 別プラグインの`x:dataviz`だけがあると、それを`dataviz`へ寄せて使えると出す。応答に両者を
 * 見分ける材料が無いため、この狭い場合は受け入れる。
 */
const ALIGNABLE_SKILL_ORIGINS: ReadonlySet<string> = new Set(['unknown']);

/** `alignPluginSkillNames`へ渡す、`reload_skills`由来のスキル候補。 */
export interface SkillCandidateName {
  name: string;
  /** `SkillOrigin`の値（`user`・`project`・`plugin`・`unknown`など）。 */
  origin: string;
}

/**
 * `init`が知らせたスキル名を、`reload_skills`の候補名へそろえる（Issue #2660）。
 *
 * 実測（CLI 2.1.351）: プラグイン`anthropic-skills`のスキルは、`reload_skills`では`pdf`と
 * 接頭辞なしで届き（説明文にも出どころの注記が無い）、`init`の`skills`では
 * `anthropic-skills:pdf`と`<プラグイン>:`付きで届く。そのままでは名前が突き合わず、
 * 使えるのに確認中と出る。
 *
 * `<接頭辞>:<名前>`（最初の`:`で分ける）を候補の`<名前>`へ寄せるのは、取り違えようがない場合に限る。
 * - 出どころが`unknown`の候補に、接頭辞なしの`<名前>`がある
 * - `<接頭辞>:<名前>`そのものは候補に無い
 * - 実行時の一覧に、接頭辞なしの`<名前>`が無く、候補に無い接頭辞付きの`<名前>`が1つだけ
 *
 * 別プラグインの同名スキルが2つ以上あれば、どれが候補か決められないので寄せない
 * （同名の別スキルを統合しない。#2404）。
 */
export function alignPluginSkillNames(
  candidates: readonly SkillCandidateName[],
  observedNames: readonly string[],
): string[] {
  const candidateNames = new Set(candidates.map((c) => c.name));
  const alignTargets = new Set(
    candidates.filter((c) => ALIGNABLE_SKILL_ORIGINS.has(c.origin)).map((c) => c.name),
  );
  const observed = new Set(observedNames);
  const unclaimedCount = new Map<string, number>();
  for (const name of observed) {
    const bare = bareSkillName(name);
    if (bare !== undefined && !candidateNames.has(name)) {
      unclaimedCount.set(bare, (unclaimedCount.get(bare) ?? 0) + 1);
    }
  }
  return observedNames.map((name) => {
    const bare = bareSkillName(name);
    if (
      bare === undefined ||
      candidateNames.has(name) ||
      !alignTargets.has(bare) ||
      observed.has(bare) ||
      unclaimedCount.get(bare) !== 1
    ) {
      return name;
    }
    return bare;
  });
}

/** `<接頭辞>:<名前>`の`<名前>`。接頭辞が無い・どちらかが空なら`undefined`。 */
function bareSkillName(name: string): string | undefined {
  const colon = name.indexOf(':');
  if (colon <= 0 || colon === name.length - 1) {
    return undefined;
  }
  return name.slice(colon + 1);
}
