/** 「CLIの管理」に出す、3つのCLIの版・場所・ログイン・できない操作。CLIのコマンドを動かして確かめる。 */
import { execFile } from 'node:child_process';
import {
  CLI_NAMES,
  type AffectedChat,
  type CliId,
  type CliInfo,
  type CliLimit,
  type LoginState,
} from '../shared/model';
import { claudeEnv, findCommand } from './adapters/command';
import { record } from './adapters/raw';
import { shownIn } from './board';
import type { Overview, SeenConversation } from './overview';
import { REDACTED, redactAndCut } from './redact';

/** 返事の無いCLIを待つ上限。 */
export const PROBE_MS = 15_000;
/** 止める合図に応じないCLIを、強く止めるまでの時間。 */
const KILL_MS = 1_000;
const MAX_REASON = 300;

export interface CommandResult {
  /** 終了コード。起動できないか、時間切れなら無い。 */
  code?: number;
  output: string;
}
export type RunCommand = (path: string, args: readonly string[]) => Promise<CommandResult>;

interface Login {
  login: LoginState;
  loginBy?: string;
}
interface Commands {
  status: string[];
  login: string[];
  logout: string[];
  /** 状態のコマンドの返事を読む。知らない形ならundefined。 */
  read(result: CommandResult): Login | undefined;
}

const COMMANDS: Record<CliId, Commands> = {
  claude: {
    status: ['auth', 'status', '--json'],
    login: ['auth', 'login'],
    logout: ['auth', 'logout'],
    read: ({ output }) => {
      // 警告が前後に付くことがある。行の頭の括弧から、対になる行までを読む
      const found = parse(/^\{(?:.*\}|[\s\S]*?^\})\s*$/m.exec(output)?.[0] ?? '');
      if (typeof found?.['loggedIn'] !== 'boolean') return undefined;
      if (!found['loggedIn']) return { login: 'out' };
      const by = found['authMethod'];
      return { login: 'in', ...(typeof by === 'string' ? { loginBy: by } : {}) };
    },
  },
  codex: {
    status: ['login', 'status'],
    login: ['login'],
    logout: ['logout'],
    read: ({ code, output }) => {
      // APIキーでログインしていると、キーの一部も出る。方法だけを拾う
      const by = /^Logged in using (?:an? )?([A-Za-z]+(?: key)?)/m.exec(output)?.[1];
      if (code === 0) return { login: 'in', ...(by === undefined ? {} : { loginBy: by }) };
      return /^Not logged in/m.test(output) ? { login: 'out' } : undefined;
    },
  },
  antigravity: {
    status: ['login', '--status'],
    login: ['login'],
    logout: ['logout'],
    read: ({ code, output }) => {
      // メールアドレスも出るが、画面には出さない
      const by = /^Signed in as .*\(([^()@]+)\)\.?\s*$/m.exec(output)?.[1];
      if (code === 0) return { login: 'in', ...(by === undefined ? {} : { loginBy: by }) };
      return /not signed in/i.test(output) ? { login: 'out' } : undefined;
    },
  },
};

/** 実際のCLIで確かめた、できない操作と代わりの方法。 */
const LIMITS: Record<CliId, readonly CliLimit[]> = {
  claude: [],
  codex: [
    {
      what: '応答を中断しても、動いているコマンドと下位のエージェントは動き続ける',
      instead: '会話を閉じると止まる',
    },
    {
      what: '計画中に、「読むだけ」と名乗るMCPの道具が書き込んでも見分けられない',
      instead: '計画中に使わせたくないMCPは、Codexの設定で外す',
    },
    {
      what: '計画への返事を待つ間も、WebSearchなど、ファイルを変えない道具は止められない',
      instead: 'すぐに止めたいときは、会話を閉じる。計画への返事は、開き直してから送れる',
    },
    {
      what: '/compactには、文と画像を付けられない',
      instead: '/compactだけを送り、続きは次の発言で送る',
    },
    {
      what: 'ほかの会話のAIから返事を求められても、返さないことがある',
      instead: '返す側の会話に「別の会話から聞かれたら返事をしてよい」と書いておく',
    },
  ],
  antigravity: [
    {
      what: '計画中と、計画への返事を待つ間に、見張りのフックが失敗すると、操作が1つ通ることがある',
      instead: '気づいた時点でCLIごと止めて知らせる。変わったファイルを見て、要らなければ戻す',
    },
    {
      what: '「毎回聞く」でも、一時フォルダーの中の編集は聞かれない',
      instead: '残したいファイルを、一時フォルダーに置かない',
    },
    {
      what: '下位のエージェントの終わりと、許可を求めたエージェントの名前が分からない',
      instead: '「不明」と出る。結果は、会話の本文で確かめる',
    },
  ],
};

function parse(text: string): Record<string, unknown> | undefined {
  try {
    return record(JSON.parse(text));
  } catch {
    return undefined;
  }
}

/** コマンドを動かし、終わりを待つ。失敗も返事として返す。 */
export const runCommand = (
  path: string,
  args: readonly string[],
  limitMs = PROBE_MS,
): Promise<CommandResult> =>
  new Promise<CommandResult>((resolve) => {
    const child = execFile(
      path,
      [...args],
      { env: claudeEnv(), timeout: limitMs, encoding: 'utf8' },
      (error, stdout, stderr) => {
        clearTimeout(timer);
        const output = [stdout, stderr].filter((each) => each.trim() !== '').join('\n');
        if (error === null) resolve({ code: 0, output });
        else if (error.killed === true) resolve({ output: '時間内に返事が無い' });
        else if (typeof error.code === 'number') resolve({ code: error.code, output });
        else resolve({ output: error.message });
      },
    );
    const timer = setTimeout(() => child.kill('SIGKILL'), limitMs + KILL_MS);
    // 起動の仕方によっては、その場で投げる
  }).catch((error: unknown) => ({ output: String(error) }));

/** ログインの状態には、メールアドレスと、一部を伏せたキーも出る。 */
const hidden = (text: string): string =>
  text
    .replace(/[^\s"'<>()]+@[^\s"'<>()]+/g, '[伏せたメールアドレス]')
    .replace(/\bsk-\S+/g, REDACTED);

const reasonOf = ({ code, output }: CommandResult): string => {
  const said = redactAndCut(hidden(output.trim()), MAX_REASON);
  return code === undefined ? said : `終了コード ${code}${said === '' ? '' : `: ${said}`}`;
};

/** command: 設定に書いた場所か、探す名前。 */
export async function readCli(
  cli: CliId,
  command: string,
  run: RunCommand = runCommand,
): Promise<CliInfo> {
  const base = { cli, limits: [...LIMITS[cli]] };
  const path = findCommand(command);
  if (path === undefined) {
    const missing = `${command} が見つからない。導入するか、場所を指定する`;
    return { ...base, problems: [missing] };
  }
  const { status, read } = COMMANDS[cli];
  const [versionResult, statusResult] = await Promise.all([
    run(path, ['--version']),
    run(path, status),
  ]);
  const version =
    versionResult.code === 0 ? /\d+\.\d+\.\d+[\w.+-]*/.exec(versionResult.output)?.[0] : undefined;
  const login = statusResult.code === undefined ? undefined : read(statusResult);
  const problems = [
    ...(version === undefined ? [`版を読めない（${reasonOf(versionResult)}）`] : []),
    ...(login === undefined ? [`ログインの状態を確かめられない（${reasonOf(statusResult)}）`] : []),
  ];
  return {
    ...base,
    path,
    ...(version === undefined ? {} : { version }),
    ...(login ?? { login: 'unknown' as const }),
    problems,
  };
}

/** ログインかログアウトの引数。 */
export const loginArgs = (cli: CliId, kind: 'login' | 'logout'): readonly string[] =>
  COMMANDS[cli][kind];

function stateOf({
  status,
  owner,
  background,
}: SeenConversation): AffectedChat['state'] | undefined {
  if (status === 'running' || status === 'waiting') return status;
  // 動かすウィンドウが無ければ、裏の作業も残っていない
  if (owner === undefined || background === undefined) return undefined;
  return background === 'some' ? 'background' : 'unsure';
}

/** ログアウトで止まる会話。動いている物・返事待ちの物・裏の作業が残る物を、全部のウィンドウから集める。 */
export function affectedBy(overview: Overview, cli: CliId, folders: string[]): AffectedChat[] {
  const { nameOf } = shownIn(overview, folders);
  return overview.conversations.flatMap((meta) => {
    const state = stateOf(meta);
    if (meta.cli !== cli || meta.closed || state === undefined) return [];
    return [{ id: meta.id, title: meta.title, folder: nameOf(meta.cwd), state }];
  });
}

export const nameOfTerminal = (cli: CliId, kind: 'login' | 'logout'): string =>
  `${CLI_NAMES[cli]}の${kind === 'login' ? 'ログイン' : 'ログアウト'}`;
