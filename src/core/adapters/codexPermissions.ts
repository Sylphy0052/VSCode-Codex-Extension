/** Codexの権限。選んだ権限を会話を開くときの設定にし、その通りになったかを確かめる。 */
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Mode } from '../../shared/model';
import type { AgentStart } from '../agent';
import { PLAN_ALTERNATIVE, PLAN_ONLY_ELSEWHERE } from '../plan/guide';
import type { Freezer, Hook } from './codexFreeze';
import { codexHome } from './codexHistory';
import { list, record, text, type Raw } from './raw';
import { sightOf } from './codexSight';
import type { Rpc } from './rpc';
import { SEND } from './speaking';
import { HIDDEN_FILES, HIDDEN_NAMES } from './trust';

/** 計画中と、「確認を省く」の、権限の組の名前。 */
const PLAN_PROFILE = 'agent-sessions-plan';
const TRUST_PROFILE = 'agent-sessions-trust';

const ASK = 'on-request';

/** 許可を代わりに返せる利用者のフックを止めた、フックの設定。 */
const withoutApprovers = (hooks: Raw, approvers: readonly string[]): Raw => ({
  ...hooks,
  state: {
    ...record(hooks['state']),
    ...Object.fromEntries(approvers.map((key) => [key, { enabled: false }])),
  },
});

/** 計画中の、1つのMCPサーバーの許可。利用者の設定で許してある道具も、読むだけと名乗らなければ聞く。 */
const strict = (settings: unknown): Raw => ({
  default_tools_approval_mode: 'writes',
  tools: Object.fromEntries(
    Object.keys(record(record(settings)['tools'])).map((tool) => [
      tool,
      { approval_mode: 'writes' },
    ]),
  ),
});

/**
 * 計画中の設定。読むだけの範囲で動かし、範囲の外へ出る操作は必ず利用者に聞かせる。
 * - 利用者の許可ルール（`.rules`のallow）は、読むだけの指定を黙って抜ける。読めない場所を1つ含む権限の組にすると、
 *   ルールで許したコマンドも範囲の中で動く。代わりに、利用者が許したコマンドも通信できなくなるので、ルールが
 *   無ければ含めない
 * - MCPの道具は範囲の外で動く。`writes`にすると、読むだけと名乗らない道具を使う前に聞く
 * - 利用者のPermissionRequestフックは、こちらへ聞く前に許可できる。計画中はそのフックだけを止める
 * - プラグインと外部のアプリは、道具ごとの許可をまとめて上書きできないので、計画中は使わない
 */
function planSettings(
  config: Raw,
  approvers: string[],
  { hooks, hasRules }: { hooks: Raw; hasRules: boolean },
): Raw {
  const servers = Object.entries(record(config['mcp_servers']));
  return {
    approvalPolicy: 'on-request',
    permissions: PLAN_PROFILE,
    config: {
      permissions: {
        [PLAN_PROFILE]: {
          filesystem: {
            ':root': 'read',
            ...(hasRules ? { [join(codexHome(), 'auth.json')]: 'deny' } : {}),
          },
        },
      },
      mcp_servers: Object.fromEntries(servers.map(([name, own]) => [name, strict(own)])),
      hooks: withoutApprovers(hooks, approvers),
      features: { plugins: false, apps: false },
    },
  };
}

/** 囲いの中から見せない認証。Claude Codeと違い、Codexは既定では何も隠さない。 */
const HIDDEN = [
  ...HIDDEN_FILES,
  ...(
    '~/.ssh ~/.aws ~/.azure ~/.gnupg ~/.password-store ~/.config/gcloud ~/.gemini ' +
    '~/.claude/.credentials.json'
  ).split(' '),
].map((path) => path.replace(/^~/, homedir()));

/**
 * 「確認を省く」の設定。作業場所と一時フォルダーだけに書ける、通信の無い囲いの中で動かす。
 * 囲いの外へ出る操作は、必ずこちらへ聞かせて審査する。通した物は、囲いを完全に外れて動く。
 * - 利用者の許可ルールで許したコマンドだけは、聞かれずに囲いを抜ける。ルールがあれば、使う前のフックのほうを、
 *   囲いの外で動く物として審査する（`CodexReview`）
 * - MCPとプラグインの道具は、どれも使う前のフックに届くので、許可の設定は変えない
 */
function trustSettings(
  config: Raw,
  approvers: string[],
  { hooks, filesystem, isSealed }: { hooks: Raw; filesystem: Raw; isSealed: boolean },
): Raw {
  const own = record(config['shell_environment_policy'])['exclude'];
  const exclude = [...new Set([...(Array.isArray(own) ? own : []), ...HIDDEN_NAMES])];
  return {
    approvalPolicy: ASK,
    permissions: TRUST_PROFILE,
    config: {
      permissions: {
        [TRUST_PROFILE]: { filesystem },
      },
      shell_environment_policy: { exclude },
      ...(isSealed ? {} : { include_environment_context: false }),
      hooks: withoutApprovers(hooks, approvers),
    },
  };
}

/** 囲いの外で動いているコマンドへ文字を渡すたびに、こちらへ聞かせる機能。切れていると、Codexは聞かずに渡す。 */
const TYPING_FEATURE = 'write_stdin_approval';
export const TRUST_ARGS = ['-c', `features.${TYPING_FEATURE}=true`];
/** 機能は200個を超える。1回で全部を読む。 */
const MAX_FEATURES = 10_000;

/** 後から渡す文字を、こちらへ聞かせられなければ投げる。 */
export async function requireTyping(rpc: Rpc): Promise<void> {
  const { data } = await rpc.call('experimentalFeature/list', { limit: MAX_FEATURES });
  const found = list(data).find(({ name }) => name === TYPING_FEATURE);
  if (found?.['enabled'] === true) return;
  throw new Error(
    '動いているコマンドへ後から渡す文字を、Codexが聞かずに通すので、「確認を省く」を始められない。Codexを更新するか、ほかの権限を選ぶ',
  );
}

/** 許可を代わりに返せるフックの番号。止められない物があれば、始めない。 */
function approversOf(found: Raw | undefined, mode: 'plan' | 'trust'): string[] {
  const [subject, harm, other] =
    mode === 'plan'
      ? ['計画', '計画中に変更を止められない', PLAN_ONLY_ELSEWHERE]
      : ['「確認を省く」', '聞くべき操作を止められない', 'ほかの権限を選ぶ'];
  const errors = found?.['errors'];
  if (!Array.isArray(found?.['hooks']) || (Array.isArray(errors) && errors.length > 0)) {
    throw new Error(`Codexのフックの一覧を読めないので、${harm}。${other}`);
  }
  const approvers = list(found['hooks']).filter((h) => h['eventName'] === 'permissionRequest');
  if (approvers.some((hook) => hook['isManaged'] === true)) {
    throw new Error(
      `組織が決めた、許可を代わりに返すフックがあるので、${subject}を始められない。${other}`,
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
const RANGES: Record<Exclude<Mode, 'plan' | 'trust'>, string> = {
  default: 'read-only',
  edit: 'workspace-write',
};
/** 開いた会話の権限の、画面に出す名前。選んだ権限になっていなければ投げる。 */
export function openedPermission(opened: Raw, mode: Mode): string {
  const active = text(record(opened['activePermissionProfile'])['id']);
  if (mode === 'plan' && active !== PLAN_PROFILE) {
    throw new Error(`計画中に変更を止める設定が効かなかった。${PLAN_ALTERNATIVE}`);
  }
  const range = active || SANDBOXES[text(record(opened['sandbox'])['type'])];
  const policy = opened['approvalPolicy'];
  const permission = [range, typeof policy === 'string' ? policy : ''].filter(Boolean).join('・');
  const wanted = mode === 'trust' ? TRUST_PROFILE : mode === 'plan' ? undefined : RANGES[mode];
  if (wanted !== undefined && permission !== `${wanted}・${ASK}`) {
    throw new Error(`選んだ権限にならなかった（今は${permission}）。ほかの権限を選ぶ`);
  }
  return permission;
}

/** 会話間のツールの1回を待つ長さ。WebGPTとの議論の、確認の画面と接続の上限を足した物より長くする。 */
const TOOL_LIMIT_S = 300;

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
      // 既定では、利用者の確認やブラウザーの起動を待つ間に打ち切られる
      tool_timeout_sec: TOOL_LIMIT_S,
      tools: { [SEND]: { approval_mode: 'prompt' } },
    },
  };
}

/** サーバーへのつなぎ方と、起動の決まり。都度起動では、利用者の登録から引き継がない。 */
const CONNECTION = new Set(
  (
    'name command args env env_vars cwd url bearer_token bearer_token_env_var http_headers ' +
    'env_http_headers http_headers_helper auth oauth oauth_client_id oauth_resource scopes ' +
    'environment_id experimental_environment enabled startup_timeout_sec startup_timeout_ms'
  ).split(' '),
);
/** 都度起動のサーバーの、始まりを待つ長さ。一覧の控えが無いと、本体の起動と一覧に60秒ずつかかることがある。 */
const START_LIMIT_S = 130;

/** 登録から引き継ぐ欄。許可と、使う道具の絞り込みと、待つ長さ。知らない欄も、制限を落とさないよう引き継ぐ。 */
function inherited(registered: Raw): Raw {
  const kept = Object.entries(registered).filter(
    ([key, value]) => !CONNECTION.has(key) && value !== null && value !== undefined,
  );
  const own = registered['startup_timeout_sec'];
  const limit = Math.max(typeof own === 'number' ? own : 0, START_LIMIT_S);
  return { ...Object.fromEntries(kept), startup_timeout_sec: limit };
}

/**
 * 登録を止める指定。つなぎ方も写す。起動の引数で渡した登録は、表ごと置き換わるので、`enabled`だけにすると
 * 設定を読めずに会話が開けない。
 */
const switchedOff = ({ command, url }: Raw): Raw => ({
  ...(typeof command === 'string' ? { command } : typeof url === 'string' ? { url } : {}),
  enabled: false,
});

/** まだ使われていない名前。 */
function spareName(name: string, taken: ReadonlySet<string>): string {
  let spare = `${name}_on_demand`;
  while (taken.has(spare)) spare += '_';
  return spare;
}

/**
 * このサーバーの名前に頼るフックがあるか。受け口は別の名前になるので、道具を止めるフックが当たらず、通ってしまう。
 * 条件は正規表現なので、MCPの道具を指していそうな物は、広めに当てはまるとみなす。
 */
const isHooked = (name: string, hooks: readonly Raw[]): boolean =>
  hooks.some(({ enabled, matcher, server }) => {
    if (enabled === false) return false;
    const on = text(matcher);
    return server === name || on.includes('mcp_') || on.includes(name);
  });

/**
 * 都度起動のMCPサーバーの受け口。会話間のツールと違い、聞かずに通す指定は足さない。
 * 利用者の登録に同じ名前があれば、登録を止めて、受け口は別の名前で渡す。許可と制限は、受け口の側へ写す。
 * 同じ名前で渡すと、Codexは設定ファイルの登録と欄ごとに混ぜ、`command`と`url`がそろって会話が開けない（0.180.0）。
 * found: `hooks/list`が返した、作業場所のフック。名前に頼る物があれば、登録のほうをそのまま使わせる。
 */
export async function onDemandServers(
  servers: AgentStart['servers'],
  { config, found, mode }: { config: Raw; found: unknown; mode: Mode },
): Promise<Raw> {
  const made: Raw = {};
  if (servers === undefined) return made;
  const all = record(config['mcp_servers']);
  const hooks = list(record(found)['hooks']).map(record);
  const taken = new Set([...Object.keys(all), ...servers.names]);
  for (const name of servers.names) {
    const isRegistered = Object.hasOwn(all, name);
    if (isRegistered && isHooked(name, hooks)) {
      servers.tellOnce(
        `Codexの登録に同じ名前のMCPサーバー（${name}）があり、フックの条件にMCPのツールの名前があるので、都度起動にしない。都度起動にするには、Codexの登録を消す`,
      );
      continue;
    }
    const { url, token } = await servers.endpoint(name);
    const registered = record(all[name]);
    const given = isRegistered ? spareName(name, taken) : name;
    taken.add(given);
    if (isRegistered) made[name] = switchedOff(registered);
    made[given] = {
      ...inherited(registered),
      ...(mode === 'plan' ? strict(registered) : {}),
      url,
      http_headers: { Authorization: `Bearer ${token}` },
    };
  }
  return made;
}

interface Permitted {
  mode: Mode;
  freezer: Freezer;
  cwd: string;
  /** 「確認を省く」の審査の入口。pathを置いた場所は、囲いの中から見せない。 */
  door?: { hook: Hook; path: string } | undefined;
  /** 利用者の許可ルールがあるか。 */
  hasRules: boolean;
}

/** 「確認を省く」の会話に渡す決まり。囲いの中で必ず失敗する物を、初めから外で動かさせる。 */
const TRUST_GUIDE =
  'コマンドは、作業場所と一時フォルダーだけに書けて、通信のできない囲いの中で動く。~/.sshや~/.config/ghなどの認証は、囲いの中では無いように見える。囲いの外が要る物（git add・git commit・git push、gh、依存の取得、作業場所の外への書き込みなど）は、初めからsandbox_permissionsをrequire_escalatedにして実行する。聞くべき操作かは拡張機能が見分けるので、許可を気にして別の方法を探さない。';
const SEALED_GUIDE =
  'この会話では、利用者が許したコマンドも、通信ができず、一部の認証を読めない。git pushや依存の取得など、それが要る物は、自分で動かさず、端末で動かすよう利用者に頼む。';
/**
 * 見せる場所を並べた組では、Codexが送る環境の説明を止める。並べた場所が1件ずつ入り、この環境では8,000トークンを超えた。
 * 一緒に届かなくなる物のうち、作業場所と日付をここで伝える。
 */
const environmentGuide = (cwd: string, now: Date): string => {
  const day = [now.getFullYear(), now.getMonth() + 1, now.getDate()]
    .map((part) => String(part).padStart(2, '0'))
    .join('-');
  return `作業場所は${cwd}。この会話を開いた日は${day}で、今の日付が要るときはdateで確かめる。`;
};

/** 会話を開くときに渡す、権限の設定と、AIへ伝える決まり。found: `hooks/list`が返した、作業場所のフック。 */
export function permissionSettings(
  config: Raw,
  found: Raw | undefined,
  { mode, freezer, cwd, door, hasRules }: Permitted,
): { settings: Raw; guide?: string } {
  const known = list(found?.['hooks']);
  const hooks = freezer.hooks(known, door === undefined ? [] : [door.hook]);
  if (mode === 'plan') {
    const settings = planSettings(config, approversOf(found, mode), { hooks, hasRules });
    return hasRules ? { settings, guide: SEALED_GUIDE } : { settings };
  }
  if (mode === 'trust') {
    const approvers = approversOf(found, mode);
    if (door === undefined || !known.some((each) => each['command'] === door.hook.command)) {
      throw new Error('道具を使う前の審査を、Codexに入れられなかった。ほかの権限を選ぶ');
    }
    const hidden = [...HIDDEN, join(codexHome(), 'auth.json'), dirname(door.path)];
    const { filesystem, isSealed } = sightOf(cwd, hidden);
    return {
      settings: trustSettings(config, approvers, { hooks, filesystem, isSealed }),
      guide: `${TRUST_GUIDE}${isSealed ? SEALED_GUIDE : environmentGuide(cwd, new Date())}`,
    };
  }
  return { settings: { approvalPolicy: ASK, sandbox: RANGES[mode], config: { hooks } } };
}
