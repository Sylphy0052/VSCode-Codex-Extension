/**
 * `turn/start` へ載せる権限の決定（Issue #2692）。
 *
 * app-serverでは、一度送った権限が「このターンと以降」に効く。設定を空（CLIの既定へ委譲）に
 * 戻したときに何も載せないと、前に送った緩い権限のまま動き続ける。再開・分岐した会話も、
 * 前に送った権限を引き継ぐ。そのため、いまスレッドに残っている値が何なのかを
 * サンドボックス・承認・承認の確認役ごとに覚え、必要なときだけCLIの既定を送り直す。
 */

import { bypassSandboxPolicy, sandboxPolicyFor } from '../codex/sandboxPolicy';
import { isApprovalsReviewer, type CodexConfig } from '../codex/types';
import { PLAN_POLICY } from './planMode';

/** サンドボックスの値。 */
export interface SandboxValue {
  /** `SandboxPolicy`。`{ type: 'workspaceWrite', ... }` のような形。 */
  policy: unknown;
  /**
   * 権限プロファイルの名前。`SandboxPolicy` では表せない制限（読ませないパスなど）を持つため、
   * あるときは `sandboxPolicy` ではなく `permissions` で送る。
   */
  profile: string | undefined;
}

/** app-serverの応答から読んだ、効いている権限。読めなかった項目は `undefined`。 */
export interface EffectivePermissions {
  sandbox: SandboxValue | undefined;
  /** `AskForApproval`。文字列にもオブジェクトにもなる。 */
  approval: unknown;
  /** `ApprovalsReviewer`。 */
  reviewer: unknown;
}

/**
 * スレッドに残っている値の素性。
 *
 * - `default`: CLIの既定。計画モードなどで一時的に外れたら `value` へ戻す
 * - `unchecked`: 再開・分岐で引き継いだ値。CLIの既定より緩いかもしれない
 * - `explicit`: 設定の値（`value`）を送った。設定が空になったら、CLIの既定を調べて送り直す
 */
type Held<T> =
  { kind: 'default' | 'unchecked'; value: T; displaced: boolean } | { kind: 'explicit'; value: T };

export interface HeldPermissions {
  sandbox: Held<SandboxValue | undefined>;
  approval: Held<unknown>;
  reviewer: Held<unknown>;
}

/** CLIの既定を調べた結果。`unavailable` は調べられなかったこと。 */
export type DefaultsLookup = EffectivePermissions | 'unavailable' | undefined;

/** そのターンへ載せる項目。載せる項目だけを持つ。 */
export interface TurnPermissionParams {
  approvalPolicy?: unknown;
  approvalsReviewer?: unknown;
  sandboxPolicy?: unknown;
  permissions?: string;
}

export interface TurnPermissionPlan {
  params: TurnPermissionParams;
  /** 送った時点の状態。応答を待つ間もこれを使う。 */
  sent: HeldPermissions;
  /** 送信が成功した後の状態。 */
  settled: HeldPermissions;
  /** 送信に失敗した後の状態。届いたかは判らないので、元の値を送り直せる形で残す。 */
  failed: HeldPermissions;
  /** CLIの既定を調べられず、読み取り専用・都度承認で代えたか。 */
  isFallback: boolean;
}

/** CLIの既定を調べられないときの権限。 */
const SAFE_PERMISSIONS: EffectivePermissions = {
  sandbox: { policy: { type: 'readOnly' }, profile: undefined },
  approval: 'on-request',
  reviewer: 'user',
};

type PermissionConfig = Pick<
  CodexConfig,
  | 'sandbox'
  | 'approvalMode'
  | 'approvalsReviewer'
  | 'bypassApprovalsAndSandbox'
  | 'sandboxWritableRoots'
  | 'sandboxNetworkAccess'
>;

/** `thread/start`・`thread/resume`・`thread/fork` の応答から、いま効いている権限を読む。 */
export function readEffectivePermissions(result: unknown): EffectivePermissions {
  const root = asObject(result);
  const policy = root['sandbox'];
  const profile = asObject(root['activePermissionProfile'])['id'];
  return {
    sandbox:
      policy === undefined
        ? undefined
        : { policy, profile: typeof profile === 'string' && profile !== '' ? profile : undefined },
    approval: root['approvalPolicy'],
    reviewer: root['approvalsReviewer'],
  };
}

/**
 * スレッドを開いた直後の状態を作る。
 *
 * @param config 開くときに権限を渡した設定。渡していなければ `undefined`
 * @param origin 新しく始めたか、再開・分岐で前の権限を引き継いだか
 */
export function openedPermissions(
  opened: EffectivePermissions,
  config: PermissionConfig | undefined,
  origin: 'started' | 'loaded',
): HeldPermissions {
  // bypassのときは `thread/start` へ権限を載せない（`threadSettingsParams`）
  const given = config === undefined || config.bypassApprovalsAndSandbox ? undefined : config;
  const held = <T>(isGiven: boolean, value: T): Held<T> =>
    isGiven
      ? { kind: 'explicit', value }
      : {
          // 応答に無い値は比べようが無い。いまのapp-serverの応答では必須の項目
          kind: origin === 'loaded' && value !== undefined ? 'unchecked' : 'default',
          value,
          displaced: false,
        };
  return {
    sandbox: held(given !== undefined && given.sandbox !== '', opened.sandbox),
    approval: held(given !== undefined && given.approvalMode !== '', opened.approval),
    reviewer: held(
      given !== undefined && isApprovalsReviewer(given.approvalsReviewer),
      opened.reviewer,
    ),
  };
}

/** 計画モードを抜けるときに戻す権限が判るか。判らなければ計画モードに入れない。 */
export function canRestorePermissions(held: HeldPermissions): boolean {
  return [held.sandbox, held.approval].every(
    (item) => item.kind === 'explicit' || item.value !== undefined,
  );
}

/** このターンの権限を決めるのに、CLIの既定を調べる必要があるか。 */
export function needsDefaults(
  held: HeldPermissions,
  config: PermissionConfig,
  isPlanMode: boolean,
): boolean {
  if (isPlanMode || config.bypassApprovalsAndSandbox) {
    return false;
  }
  return (
    (sandboxPolicyFor(config.sandbox) === undefined && held.sandbox.kind !== 'default') ||
    (config.approvalMode === '' &&
      held.approval.kind !== 'default' &&
      !isHarmlessNever(held, config)) ||
    (!isApprovalsReviewer(config.approvalsReviewer) && held.reviewer.kind !== 'default')
  );
}

/**
 * そのターンへ載せる権限を決める。
 *
 * 優先順位は 計画モード > bypass > 設定の値 > CLIの既定。計画モードが最優先なのは
 * 「書けないこと」を権限で保証するため。保護を外す指定に負けてはならない。
 *
 * @param defaults CLIの既定。`needsDefaults` が真のときは必ず渡す
 */
export function planTurnPermissions(
  held: HeldPermissions,
  config: PermissionConfig,
  isPlanMode: boolean,
  defaults: DefaultsLookup,
): TurnPermissionPlan {
  if (isPlanMode) {
    // 承認の確認役は載せない。読み取り専用の保証は人の承認を前提にしており、
    // 承認要求の判断を自動レビューへ渡すと保証の根拠が変わってしまう
    const next = { ...held, sandbox: displace(held.sandbox), approval: displace(held.approval) };
    return {
      params: { ...PLAN_POLICY },
      sent: next,
      settled: next,
      failed: next,
      isFallback: false,
    };
  }
  if (config.bypassApprovalsAndSandbox) {
    // `thread/start` は `SandboxMode` の3値しか取らないため、フラグ相当の指定は
    // ここでしか表現できない。承認側と組にして初めてフラグ1枚と同じ意味になる
    const policy = bypassSandboxPolicy();
    const next: HeldPermissions = {
      ...held,
      sandbox: { kind: 'explicit', value: { policy, profile: undefined } },
      approval: { kind: 'explicit', value: 'never' },
    };
    return {
      params: { approvalPolicy: 'never', sandboxPolicy: policy },
      sent: next,
      settled: next,
      failed: { ...held, sandbox: displace(held.sandbox), approval: displace(held.approval) },
      isFallback: false,
    };
  }

  const configured = sandboxPolicyFor(config.sandbox, {
    writableRoots: config.sandboxWritableRoots,
    networkAccess: config.sandboxNetworkAccess,
  });
  const lookup = {
    sandbox: pick(defaults, 'sandbox'),
    approval: pick(defaults, 'approval'),
    reviewer: pick(defaults, 'reviewer'),
  };
  const sandbox = resolve(
    held.sandbox,
    configured === undefined ? undefined : { policy: configured, profile: undefined },
    lookup.sandbox,
    isLooserSandbox,
  );
  const approval =
    config.approvalMode === '' && isHarmlessNever(held, config)
      ? keep(held.approval)
      : resolve(
          held.approval,
          config.approvalMode === '' ? undefined : config.approvalMode,
          lookup.approval,
          isLooserApproval,
        );
  const reviewer = resolve(
    held.reviewer,
    isApprovalsReviewer(config.approvalsReviewer) ? config.approvalsReviewer : undefined,
    lookup.reviewer,
    isLooserReviewer,
  );

  return {
    params: {
      ...(approval.send === undefined ? {} : { approvalPolicy: approval.send }),
      ...(reviewer.send === undefined ? {} : { approvalsReviewer: reviewer.send }),
      ...sandboxParams(sandbox.send),
    },
    sent: { sandbox: sandbox.sent, approval: approval.sent, reviewer: reviewer.sent },
    settled: { sandbox: sandbox.settled, approval: approval.settled, reviewer: reviewer.settled },
    failed: { sandbox: sandbox.failed, approval: approval.failed, reviewer: reviewer.failed },
    isFallback: [sandbox, approval, reviewer].some((item) => item.isFallback),
  };
}

interface Resolved<T> {
  send: T | undefined;
  sent: Held<T>;
  settled: Held<T>;
  failed: Held<T>;
  isFallback: boolean;
}

type DefaultValue<T> = { value: T | undefined; safe: T };

/** 調べた既定から1項目を取り出す。応答に無い項目は、調べられなかったものとして扱う。 */
function pick<K extends keyof EffectivePermissions>(
  defaults: DefaultsLookup,
  key: K,
): DefaultValue<EffectivePermissions[K]> {
  return {
    value: defaults === undefined || defaults === 'unavailable' ? undefined : defaults[key],
    safe: SAFE_PERMISSIONS[key],
  };
}

function keep<T>(held: Held<T>): Resolved<T> {
  const send = held.kind !== 'explicit' && held.displaced ? held.value : undefined;
  return {
    send,
    sent: held,
    settled: send === undefined || held.kind === 'explicit' ? held : { ...held, displaced: false },
    failed: held,
    isFallback: false,
  };
}

function displace<T>(held: Held<T>): Held<T> {
  return held.kind === 'explicit' || held.displaced ? held : { ...held, displaced: true };
}

/** 1項目について、送る値と前後の状態を決める。 */
function resolve<T>(
  held: Held<T>,
  configured: T | undefined,
  defaults: DefaultValue<T>,
  isLooser: (current: T, base: T) => boolean,
): Resolved<T> {
  if (configured !== undefined) {
    const next: Held<T> = { kind: 'explicit', value: configured };
    return {
      send: configured,
      sent: next,
      settled: next,
      failed: displace(held),
      isFallback: false,
    };
  }
  if (held.kind === 'default') {
    return keep(held);
  }
  if (defaults.value === undefined) {
    // 安全側の値を送る。いまの値のほうが厳しければ緩めない。素性は変えず、次のターンで調べ直す
    if (!isLooser(held.value, defaults.safe)) {
      const kept = held.kind === 'explicit' ? { ...keep(held), send: held.value } : keep(held);
      return { ...kept, isFallback: true };
    }
    const next = displace(held);
    return { send: defaults.safe, sent: next, settled: next, failed: next, isFallback: true };
  }
  const isKept = held.kind === 'unchecked' && !isLooser(held.value, defaults.value);
  const value = isKept ? held.value : defaults.value;
  return {
    send: isKept && !held.displaced ? undefined : value,
    sent: held,
    settled: { kind: 'default', value, displaced: false },
    failed: held,
    isFallback: false,
  };
}

function sandboxParams(value: SandboxValue | undefined): TurnPermissionParams {
  if (value === undefined) {
    return {};
  }
  // app-serverは `permissions` と `sandboxPolicy` の同時指定を受け付けない
  return value.profile === undefined
    ? { sandboxPolicy: value.policy }
    : { permissions: value.profile };
}

/**
 * 引き継いだ承認方針が `never` でも、読み取り専用なら緩くない（承認でサンドボックスの外へ
 * 出られないぶん、都度承認より厳しい）。サンドボックスが変わったら見直すので、素性は残す。
 */
function isHarmlessNever(held: HeldPermissions, config: PermissionConfig): boolean {
  if (held.approval.kind !== 'unchecked' || held.approval.value !== 'never') {
    return false;
  }
  const policy =
    sandboxPolicyFor(config.sandbox) ??
    (held.sandbox.kind === 'explicit' ? undefined : held.sandbox.value?.policy);
  return sandboxRank(policy) === 0 && asObject(policy)['networkAccess'] !== true;
}

function sandboxRank(policy: unknown): number {
  switch (asObject(policy)['type']) {
    case 'readOnly':
      return 0;
    case 'workspaceWrite':
      return 1;
    default:
      return 2;
  }
}

function isLooserSandbox(
  current: SandboxValue | undefined,
  base: SandboxValue | undefined,
): boolean {
  const rank = sandboxRank(current?.policy);
  const baseRank = sandboxRank(base?.policy);
  if (rank !== baseRank) {
    return rank > baseRank;
  }
  // 利用者が定義したプロファイルの細かい制限は `SandboxPolicy` に現れない（`:` 始まりは組み込み）
  if (
    base?.profile !== undefined &&
    !base.profile.startsWith(':') &&
    base.profile !== current?.profile
  ) {
    return true;
  }
  const a = asObject(current?.policy);
  const b = asObject(base?.policy);
  const baseRoots = asArray(b['writableRoots']);
  return (
    (a['networkAccess'] === true && b['networkAccess'] !== true) ||
    asArray(a['writableRoots']).some((root) => !baseRoots.includes(root)) ||
    (a['excludeSlashTmp'] !== true && b['excludeSlashTmp'] === true) ||
    (a['excludeTmpdirEnvVar'] !== true && b['excludeTmpdirEnvVar'] === true)
  );
}

function approvalRank(approval: unknown): number {
  if (approval === 'untrusted') {
    return 0;
  }
  if (typeof approval === 'object' && approval !== null) {
    return 1;
  }
  return approval === 'on-request' ? 2 : 3;
}

function isLooserApproval(current: unknown, base: unknown): boolean {
  const rank = approvalRank(current);
  const baseRank = approvalRank(base);
  // 項目ごとの指定どうしは順序を付けられない。違っていれば既定へそろえる
  return rank === 1 && baseRank === 1
    ? JSON.stringify(current) !== JSON.stringify(base)
    : rank > baseRank;
}

function isLooserReviewer(current: unknown, base: unknown): boolean {
  return current !== 'user' && base === 'user';
}

function asObject(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
}

function asArray(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : [];
}
