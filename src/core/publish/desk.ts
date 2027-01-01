/** 行き先と中身を確かめるための、git・gh・glabへの問い合わせ。シェルを通さず、入力を待たせない。 */
import { execFile } from 'node:child_process';
import { env as hostEnv } from 'node:process';
import { findCommand } from '../adapters/command';
import { record, type Raw } from '../adapters/raw';
import { git } from '../git';

/** 確かめられないか、許した範囲と言えない。文は、利用者に聞く理由に足す。 */
export class Unsure extends Error {}

/** 1回の出力の上限。送る中身がこれを超えたら、確かめきれないとみなす。 */
export const MAX_OUTPUT = 20 * 1024 * 1024;

/** gitの動く場所か送り先を、外から変える環境変数。こちらの問い合わせでは外すので、答えがずれる。 */
const GIT_MOVERS =
  /^GIT_(?:DIR|COMMON_DIR|WORK_TREE|NAMESPACE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|CONFIG\w*|SSH\w*|PROXY_COMMAND|EXEC_PATH)$/;
/**
 * ghとglabの相手を、外から変える環境変数。hostsは、許したリポジトリと同じホストなら相手を変えない。
 * 名前は、ghの`gh help environment`と、glabの公式文書の一覧（1.117.0）から取った。
 */
const FORGE_MOVERS = {
  gh: { hosts: /^GH_HOST$/, others: /^GH_REPO$/ },
  glab: {
    hosts: /^(?:GITLAB_(?:HOST|URI|API_HOST)|GL_HOST)$/,
    others:
      /^(?:GITLAB_(?:REPO|HEAD_REPO|GROUP|SUBFOLDER|SSH_HOST)|(?:GLAB_|GIT_)?REMOTE_ALIAS|(?:GIT_)?REMOTE_NICKNAME|GIT_REMOTE_URL_VAR)$/,
  },
};
const hostIn = (value: string): string =>
  value
    .toLowerCase()
    .replace(/^https:\/\//, '')
    .replace(/\/+$/, '');

/** 環境変数で、行き先が変わりうるなら断る。hostは、許したリポジトリのホスト。 */
export function refuseMovers(tool: 'git' | 'gh' | 'glab', host = ''): void {
  const isMoving = (name: string, value: string): boolean => {
    if (value === '') return false;
    if (GIT_MOVERS.test(name)) return true;
    if (tool === 'git') return false;
    const { hosts, others } = FORGE_MOVERS[tool];
    return others.test(name) || (hosts.test(name) && hostIn(value) !== host);
  };
  const found = Object.entries(hostEnv).find(([name, value = '']) => isMoving(name, value));
  if (found !== undefined) throw new Unsure(`環境変数${found[0]}で、行き先が変わりうる`);
}

export class Desk {
  constructor(
    /** 動く場所。 */
    readonly at: string,
    private readonly signal: AbortSignal,
  ) {}

  /** 入力を待つ問いと、置き換えた履歴と、親の控えは使わない。フックと見張りは、gitの側で止めてある。 */
  async git(args: readonly string[], input?: string): Promise<string> {
    const plain = ['-c', 'core.commitGraph=false', '--no-replace-objects'];
    const out = await git(this.at, [...plain, ...args], {
      vars: { GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', GIT_GRAFT_FILE: '/dev/null' },
      ...(input === undefined ? {} : { input }),
      ...{ signal: this.signal, max: MAX_OUTPUT },
    });
    return out.toString('utf8');
  }

  /** ghかglabの出力。 */
  async forge(name: 'gh' | 'glab', args: readonly string[]): Promise<string> {
    const command = findCommand(name);
    if (command === undefined) throw new Unsure(`${name}が見つからない`);
    const env = { ...hostEnv, GH_PROMPT_DISABLED: '1', NO_PROMPT: '1', NO_COLOR: '1' };
    const limits = { signal: this.signal, maxBuffer: MAX_OUTPUT };
    return new Promise((resolve, reject) => {
      const child = execFile(command, args, { cwd: this.at, env, ...limits }, (error, stdout) => {
        if (error === null) resolve(stdout);
        else reject(new Unsure(`${name}に聞けなかった`));
      });
      child.stdin?.on('error', () => undefined);
      child.stdin?.end();
    });
  }
  async json(name: 'gh' | 'glab', args: readonly string[]): Promise<Raw> {
    return record(JSON.parse(await this.forge(name, args)));
  }
}
