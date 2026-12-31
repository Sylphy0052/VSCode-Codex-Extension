/** Codexの権限。選んだ権限を会話を開くときの設定にし、その通りになったかを確かめる。 */
import { join } from 'node:path';
import type { Mode } from '../../shared/model';
import type { AgentStart } from '../agent';
import { PLAN_ALTERNATIVE, PLAN_ONLY_ELSEWHERE } from '../plan/guide';
import type { Freezer } from './codexFreeze';
import { codexHome } from './codexHistory';
import { list, record, text, type Raw } from './raw';
import { SEND } from './speaking';

/** 計画中の権限の組の名前。 */
const PLAN_PROFILE = 'agent-sessions-plan';

/**
 * 計画中の設定。読むだけの範囲で動かし、範囲の外へ出る操作は必ず利用者に聞かせる。
 * - 利用者の許可ルール（`.rules`のallow）は、読むだけの指定を黙って抜ける。読めない場所を1つ含む権限の組にすると、
 *   ルールで許したコマンドも範囲の中で動く
 * - MCPの道具は範囲の外で動く。`writes`にすると、読むだけと名乗らない道具を使う前に聞く
 * - 利用者のPermissionRequestフックは、こちらへ聞く前に許可できる。計画中はそのフックだけを止める
 * - プラグインと外部のアプリは、道具ごとの許可をまとめて上書きできないので、計画中は使わない
 */
function planSettings(config: Raw, approvers: string[], hooks: Raw): Raw {
  const strict = (settings: unknown): Raw => ({
    default_tools_approval_mode: 'writes',
    tools: Object.fromEntries(
      Object.keys(record(record(settings)['tools'])).map((tool) => [
        tool,
        { approval_mode: 'writes' },
      ]),
    ),
  });
  const servers = Object.entries(record(config['mcp_servers']));
  return {
    approvalPolicy: 'on-request',
    permissions: PLAN_PROFILE,
    config: {
      permissions: {
        [PLAN_PROFILE]: {
          filesystem: { ':root': 'read', [join(codexHome(), 'auth.json')]: 'deny' },
        },
      },
      mcp_servers: Object.fromEntries(servers.map(([name, own]) => [name, strict(own)])),
      hooks: {
        ...hooks,
        state: {
          ...record(hooks['state']),
          ...Object.fromEntries(approvers.map((key) => [key, { enabled: false }])),
        },
      },
      features: { plugins: false, apps: false },
    },
  };
}

/** 許可を代わりに返せるフックの番号。止められない物があれば、計画を始めない。 */
function approversOf(found: Raw | undefined): string[] {
  const errors = found?.['errors'];
  if (!Array.isArray(found?.['hooks']) || (Array.isArray(errors) && errors.length > 0)) {
    throw new Error(
      `Codexのフックの一覧を読めないので、計画中に変更を止められない。${PLAN_ONLY_ELSEWHERE}`,
    );
  }
  const approvers = list(found['hooks']).filter((h) => h['eventName'] === 'permissionRequest');
  if (approvers.some((hook) => hook['isManaged'] === true)) {
    throw new Error(
      `組織が決めた、許可を代わりに返すフックがあるので、計画を始められない。${PLAN_ONLY_ELSEWHERE}`,
    );
  }
  return approvers.map((hook) => text(hook['key']));
}

const SANDBOXES: Record<string, string> = {
  readOnly: 'read-only',
  workspaceWrite: 'workspace-write',
  dangerFullAccess: 'danger-full-access',
};
/** 計画のほかの権限で、聞かずに動ける範囲。範囲の外へ出る操作は、利用者に聞く。 */
const RANGES: Record<Exclude<Mode, 'plan'>, string> = {
  default: 'read-only',
  edit: 'workspace-write',
  // まだ作っていない（選べない）。選ばれても、聞く側の範囲で動かす
  trust: 'workspace-write',
};
const ASK = 'on-request';
/** 開いた会話の権限の、画面に出す名前。選んだ権限になっていなければ投げる。 */
export function openedPermission(opened: Raw, mode: Mode): string {
  const active = text(record(opened['activePermissionProfile'])['id']);
  if (mode === 'plan' && active !== PLAN_PROFILE) {
    throw new Error(`計画中に変更を止める設定が効かなかった。${PLAN_ALTERNATIVE}`);
  }
  const range = active || SANDBOXES[text(record(opened['sandbox'])['type'])];
  const policy = opened['approvalPolicy'];
  const permission = [range, typeof policy === 'string' ? policy : ''].filter(Boolean).join('・');
  if (mode !== 'plan' && permission !== `${RANGES[mode]}・${ASK}`) {
    throw new Error(`選んだ権限にならなかった（今は${permission}）。ほかの権限を選ぶ`);
  }
  return permission;
}

/** 会話間のツールの受け口。設定ファイルには書かず、この会話を開くときだけ渡す。 */
export async function peerServer(tools: AgentStart['tools']): Promise<Raw | undefined> {
  if (tools === undefined) return undefined;
  const { url, token } = await tools.endpoint();
  return {
    [tools.name]: {
      url,
      http_headers: { Authorization: `Bearer ${token}` },
      // 送信だけは、いつもこちらへ聞かせる。ほかは相手の会話を変えない
      default_tools_approval_mode: 'approve',
      tools: { [SEND]: { approval_mode: 'prompt' } },
    },
  };
}

/** 会話を開くときに渡す、権限の設定。found: `hooks/list`が返した、作業場所のフック。 */
export function permissionSettings(
  config: Raw,
  found: Raw | undefined,
  { mode, freezer }: { mode: Mode; freezer: Freezer },
): Raw {
  const hooks = freezer.hooks(list(found?.['hooks']));
  if (mode === 'plan') return planSettings(config, approversOf(found), hooks);
  return { approvalPolicy: ASK, sandbox: RANGES[mode], config: { hooks } };
}
