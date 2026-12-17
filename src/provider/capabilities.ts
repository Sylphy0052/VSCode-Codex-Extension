/**
 * 会話で使えるスキル・MCPサーバー・ツール・プラグインを1つの一覧にまとめる（Issue #2404）。
 *
 * 一覧は2つの段階に分けて出す。
 *
 * - `launch`（起動予定）: 設定上の候補。接続前なので、有効なものは「確認中（`pending`）」、
 *   設定で切ってあるものは「無効（`disabled`）」とだけ言う。使えると断言しない
 * - `runtime`（実行時に登録済み）: 候補と、起動後にCLIが知らせた登録状態を、名前と提供元で照合した結果
 *
 * 照合の決まり:
 *
 * - 項目は「種別・提供元・名前」の3つで見分ける。同じ名前でも提供元が違えば別の項目にし、統合しない
 *   （2つのMCPサーバーが同名のツールを出す場合に、片方の状態がもう片方へ混ざらないようにする）
 * - MCPサーバーの照会結果はサーバーごとに持つ。あるサーバーの照会が失敗しても、ほかのサーバーと
 *   そのツールの状態は変えない
 * - 一覧を作るためにツールを実行しない。材料はCLIが自分で知らせる登録状態と設定だけにする
 *
 * vscodeにもプロセスにも依存しない（画面側からも型だけ使えるように）。
 */

/** 一覧の段階。`launch`は設定上の候補、`runtime`は起動後の登録状態との照合結果。 */
export type CapabilityPhase = 'launch' | 'runtime';

export type CapabilityKind = 'skill' | 'mcpServer' | 'tool' | 'plugin';

/**
 * - `available`: 起動後の登録で使えると確かめられた
 * - `disabled`: 設定で無効にしてある
 * - `pending`: まだ確かめられていない（接続前、接続中、起動後の一覧に出てこない）
 * - `failed`: 接続や照会に失敗した。理由を`reason`に添える
 */
export type CapabilityState = 'available' | 'disabled' | 'pending' | 'failed';

export interface CapabilityItem {
  name: string;
  /**
   * 提供元。ツールはそれを出すMCPサーバー名（組み込みツールは`builtin`）、skillは由来
   * （`SkillOrigin`）、MCPサーバーは設定の範囲（分からなければ`mcp`）、pluginは`plugin`。
   */
  origin: string;
  kind: CapabilityKind;
  state: CapabilityState;
  /** 人が読む補足。失敗理由や、確認中である理由。 */
  reason?: string | undefined;
}

/** 1つの段階の一覧。取得そのものに失敗したときは、空の一覧と区別して理由を返す。 */
export type CapabilityList =
  | {
      ok: true;
      phase: CapabilityPhase;
      items: CapabilityItem[];
      /** 一部の照会だけ失敗したときの説明（例: skillの一覧は取れたがMCPの照会が失敗した）。 */
      warnings: string[];
    }
  | { ok: false; phase: CapabilityPhase; reason: string };

/** 画面へ渡す、1つの会話の2段階ぶんの一覧。 */
export interface CapabilitiesView {
  launch: CapabilityList;
  runtime: CapabilityList;
  /** 一覧を作った時刻（ミリ秒）。 */
  capturedAt: number;
}

/** 設定上の候補1件。`enabled: false`は設定で切ってあるもの。 */
export interface CapabilityCandidate {
  kind: CapabilityKind;
  origin: string;
  name: string;
  enabled: boolean;
}

/** 起動後にCLIが知らせたMCPサーバー1件の状態。 */
export interface ObservedMcpServer {
  name: string;
  state: CapabilityState;
  reason?: string | undefined;
  /** そのサーバーが登録したツール名。分からないとき（未接続・一覧の取得失敗）は`undefined`。 */
  tools: readonly string[] | undefined;
}

/** 照会の結果。`undefined`はCLIがその種別を知らせない（照合しない）ことを表す。 */
export type Observed<T> = { ok: true; value: T } | { ok: false; reason: string } | undefined;

/** 起動後にCLIが知らせた登録状態。 */
export interface RuntimeObservation {
  mcpServers: Observed<readonly ObservedMcpServer[]>;
  /** 実行時に読み込まれているskillの名前。 */
  skills: Observed<readonly string[]>;
  plugins: Observed<readonly string[]>;
  /** MCP由来でない組み込みツールの名前。 */
  builtinTools: Observed<readonly string[]>;
}

const KIND_ORDER: Record<CapabilityKind, number> = {
  mcpServer: 0,
  tool: 1,
  skill: 2,
  plugin: 3,
};

export const BUILTIN_TOOL_ORIGIN = 'builtin';
export const PLUGIN_ORIGIN = 'plugin';
export const MCP_SERVER_ORIGIN = 'mcp';
export const UNKNOWN_ORIGIN = 'unknown';

const LAUNCH_PENDING_REASON = '接続前の候補';
const DISABLED_REASON = '設定で無効';
const NOT_REPORTED_REASON = '起動後の一覧にまだ出ていない';

/** 種別・提供元・名前から索引のキーを作る。区切り文字の衝突を避けるためJSONの配列にする。 */
export function capabilityKey(item: Pick<CapabilityItem, 'kind' | 'origin' | 'name'>): string {
  return JSON.stringify([item.kind, item.origin, item.name]);
}

/** 種別・提供元・名前で索引を作る。同じキーが重なったら先のものを残す。 */
export function indexCapabilities(items: readonly CapabilityItem[]): Map<string, CapabilityItem> {
  const index = new Map<string, CapabilityItem>();
  for (const item of items) {
    const key = capabilityKey(item);
    if (!index.has(key)) {
      index.set(key, item);
    }
  }
  return index;
}

/** 種別、提供元、名前の順に並べた新しい配列を返す。 */
export function sortCapabilities(items: readonly CapabilityItem[]): CapabilityItem[] {
  return [...items].sort(
    (a, b) =>
      KIND_ORDER[a.kind] - KIND_ORDER[b.kind] ||
      a.origin.localeCompare(b.origin) ||
      a.name.localeCompare(b.name),
  );
}

/** 起動予定の一覧。接続前なので、有効な候補は確認中、無効な候補は無効とだけ言う。 */
export function launchCapabilities(candidates: readonly CapabilityCandidate[]): CapabilityItem[] {
  const items = candidates.map((c) =>
    c.enabled
      ? item(c.kind, c.origin, c.name, 'pending', LAUNCH_PENDING_REASON)
      : item(c.kind, c.origin, c.name, 'disabled', DISABLED_REASON),
  );
  return sortCapabilities([...indexCapabilities(items).values()]);
}

/** 候補と起動後の登録状態を照合し、実行時の一覧を作る。 */
export function reconcileCapabilities(
  candidates: readonly CapabilityCandidate[],
  observed: RuntimeObservation,
): CapabilityItem[] {
  const items: CapabilityItem[] = [
    ...reconcileMcp(
      candidates.filter((c) => c.kind === 'mcpServer'),
      observed.mcpServers,
    ),
    ...reconcileNamed('skill', candidates, observed.skills),
    ...reconcileNamed('plugin', candidates, observed.plugins),
    ...reconcileNamed('tool', candidates, observed.builtinTools, BUILTIN_TOOL_ORIGIN),
  ];
  return sortCapabilities([...indexCapabilities(items).values()]);
}

function reconcileMcp(
  candidates: readonly CapabilityCandidate[],
  observed: Observed<readonly ObservedMcpServer[]>,
): CapabilityItem[] {
  const items: CapabilityItem[] = [];
  const byName = new Map<string, ObservedMcpServer>();
  if (observed?.ok === true) {
    for (const server of observed.value) {
      if (!byName.has(server.name)) byName.set(server.name, server);
    }
  }
  const seen = new Set<string>();

  for (const c of candidates) {
    seen.add(c.name);
    if (!c.enabled) {
      items.push(item('mcpServer', c.origin, c.name, 'disabled', DISABLED_REASON));
      continue;
    }
    if (observed === undefined) {
      items.push(item('mcpServer', c.origin, c.name, 'pending', NOT_REPORTED_REASON));
      continue;
    }
    if (!observed.ok) {
      items.push(item('mcpServer', c.origin, c.name, 'failed', observed.reason));
      continue;
    }
    const server = byName.get(c.name);
    if (server === undefined) {
      items.push(item('mcpServer', c.origin, c.name, 'pending', NOT_REPORTED_REASON));
      continue;
    }
    items.push(...serverItems(c.origin, server));
  }

  // 候補に無いのに登録されていたサーバー（会話の途中で足されたものなど）も出す
  for (const server of byName.values()) {
    if (!seen.has(server.name)) {
      items.push(...serverItems(MCP_SERVER_ORIGIN, server));
    }
  }
  return items;
}

/** サーバー1件と、そのサーバーが出すツール。ツールの状態はサーバーの状態に従う。 */
function serverItems(origin: string, server: ObservedMcpServer): CapabilityItem[] {
  const items = [item('mcpServer', origin, server.name, server.state, server.reason)];
  if (server.state === 'available' && server.tools !== undefined) {
    for (const tool of server.tools) {
      items.push(item('tool', server.name, tool, 'available', undefined));
    }
  }
  return items;
}

/**
 * 名前だけが知らされる種別（skill・plugin・組み込みツール）の照合。
 *
 * 候補は起動後の一覧に名前があれば使える、無ければ確認中にする。候補に無い名前は、
 * 提供元が分からないので`fallbackOrigin`を付けて使えるものとして出す。
 */
function reconcileNamed(
  kind: CapabilityKind,
  allCandidates: readonly CapabilityCandidate[],
  observed: Observed<readonly string[]>,
  fallbackOrigin?: string,
): CapabilityItem[] {
  const candidates = allCandidates.filter((c) => c.kind === kind);
  const unknownOrigin = fallbackOrigin ?? (kind === 'plugin' ? PLUGIN_ORIGIN : UNKNOWN_ORIGIN);
  if (observed === undefined) {
    return candidates.map((c) =>
      c.enabled
        ? item(kind, c.origin, c.name, 'pending', NOT_REPORTED_REASON)
        : item(kind, c.origin, c.name, 'disabled', DISABLED_REASON),
    );
  }
  if (!observed.ok) {
    return candidates.map((c) =>
      c.enabled
        ? item(kind, c.origin, c.name, 'failed', observed.reason)
        : item(kind, c.origin, c.name, 'disabled', DISABLED_REASON),
    );
  }

  const names = new Set(observed.value);
  const items: CapabilityItem[] = [];
  const matched = new Set<string>();
  for (const c of candidates) {
    if (!c.enabled) {
      items.push(item(kind, c.origin, c.name, 'disabled', DISABLED_REASON));
      continue;
    }
    if (names.has(c.name)) {
      matched.add(c.name);
      items.push(item(kind, c.origin, c.name, 'available', undefined));
    } else {
      items.push(item(kind, c.origin, c.name, 'pending', NOT_REPORTED_REASON));
    }
  }
  const candidateNames = new Set(candidates.map((c) => c.name));
  for (const name of names) {
    if (!matched.has(name) && !candidateNames.has(name)) {
      items.push(item(kind, unknownOrigin, name, 'available', undefined));
    }
  }
  return items;
}

function item(
  kind: CapabilityKind,
  origin: string,
  name: string,
  state: CapabilityState,
  reason: string | undefined,
): CapabilityItem {
  return reason === undefined
    ? { name, origin, kind, state }
    : { name, origin, kind, state, reason };
}

const KINDS: ReadonlySet<string> = new Set<CapabilityKind>([
  'skill',
  'mcpServer',
  'tool',
  'plugin',
]);
const STATES: ReadonlySet<string> = new Set<CapabilityState>([
  'available',
  'disabled',
  'pending',
  'failed',
]);

function readItem(raw: unknown): CapabilityItem | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const v = raw as Record<string, unknown>;
  if (
    typeof v['name'] !== 'string' ||
    typeof v['origin'] !== 'string' ||
    typeof v['kind'] !== 'string' ||
    !KINDS.has(v['kind']) ||
    typeof v['state'] !== 'string' ||
    !STATES.has(v['state'])
  ) {
    return undefined;
  }
  const base = {
    name: v['name'],
    origin: v['origin'],
    kind: v['kind'] as CapabilityKind,
    state: v['state'] as CapabilityState,
  };
  return typeof v['reason'] === 'string' ? { ...base, reason: v['reason'] } : base;
}

function readList(raw: unknown, phase: CapabilityPhase): CapabilityList | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const v = raw as Record<string, unknown>;
  if (v['ok'] === false) {
    return typeof v['reason'] === 'string' ? { ok: false, phase, reason: v['reason'] } : undefined;
  }
  if (v['ok'] !== true || !Array.isArray(v['items'])) return undefined;
  const items: CapabilityItem[] = [];
  for (const entry of v['items']) {
    const parsed = readItem(entry);
    if (parsed !== undefined) items.push(parsed);
  }
  const warnings = Array.isArray(v['warnings'])
    ? v['warnings'].filter((w): w is string => typeof w === 'string')
    : [];
  return { ok: true, phase, items, warnings };
}

/** 別ウィンドウ・webviewから届いた値を`CapabilitiesView`として読む。壊れた項目は落とす。 */
export function readCapabilitiesView(raw: unknown): CapabilitiesView | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const v = raw as Record<string, unknown>;
  const launch = readList(v['launch'], 'launch');
  const runtime = readList(v['runtime'], 'runtime');
  if (launch === undefined || runtime === undefined) return undefined;
  return {
    launch,
    runtime,
    capturedAt: typeof v['capturedAt'] === 'number' ? v['capturedAt'] : 0,
  };
}
