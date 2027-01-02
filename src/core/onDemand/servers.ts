/** 都度起動のMCPサーバーの設定を読む。環境変数の値は、どこにも見せない。 */
import { createHash } from 'node:crypto';
import { isRecord } from '../adapters/raw';
import { PEER_SERVER } from '../peers/words';

/** 利用者が設定に書いた、標準入出力で話すMCPサーバー。 */
export interface OnDemandServer {
  name: string;
  command: string;
  args: readonly string[];
  env: Readonly<Record<string, string>>;
}

const NAME = /^[A-Za-z0-9_-]{1,64}$/;
const KEYS = new Set(['type', 'command', 'args', 'env']);

/** 文字で、途中で切れる文字（NUL）を含まないか。含む物は起動できず、失敗の文に値が載る。 */
const isPlain = (value: unknown): value is string =>
  typeof value === 'string' && !value.includes('\0');

/** CLIは道具を`mcp__<サーバー>__<道具>`と呼び、記号を置き換える。会話間のツールの道具に見える名前か。 */
const isLikePeers = (name: string): boolean =>
  `${name}__`.replace(/\W/g, '_').startsWith(`${PEER_SERVER}__`.replace(/\W/g, '_'));

function readEnv(value: unknown): Record<string, string> | string {
  if (value === undefined) return {};
  if (!isRecord(value)) return '`env`を、名前と値の組で書く';
  const entries = Object.entries(value);
  const odd = entries.find(([name, each]) => !/^[^=\0]+$/.test(name) || !isPlain(each));
  if (odd !== undefined) return `\`env\`の値を、文字で書く（${odd[0].slice(0, 64)}）`;
  return Object.fromEntries(entries) as Record<string, string>;
}

function readOne(name: string, value: unknown): OnDemandServer | string {
  if (!NAME.test(name)) return '名前は、英数字と`_`と`-`で、64字までにする';
  if (isLikePeers(name)) return `会話間のツール（${PEER_SERVER}）と紛れる名前は使えない`;
  if (!isRecord(value)) return '`command`などの組で書く';
  const { type, command, args = [] } = value;
  if (value['url'] !== undefined || (type !== undefined && type !== 'stdio')) {
    return 'URLでつなぐサーバーは、ここには書けない。CLIの設定に登録する';
  }
  const odd = Object.keys(value).find((key) => !KEYS.has(key));
  if (odd !== undefined) return `知らない名前がある（${odd}）`;
  if (!isPlain(command) || command.trim() === '') return '`command`に、起動するコマンドを書く';
  if (!Array.isArray(args) || !args.every(isPlain)) return '`args`に、引数の文字を並べる';
  const env = readEnv(value['env']);
  return typeof env === 'string' ? env : { name, command: command.trim(), args, env };
}

/** 設定を読む。読めない項目は、問題として返し、そのサーバーは使わない。 */
export function readServers(value: unknown): { servers: OnDemandServer[]; problems: string[] } {
  if (value === undefined || value === null) return { servers: [], problems: [] };
  if (!isRecord(value)) return { servers: [], problems: ['名前ごとの組（{ }）で書く'] };
  const read = Object.entries(value).map(([name, each]) => [name, readOne(name, each)] as const);
  return {
    servers: read.flatMap(([, each]) => (typeof each === 'string' ? [] : [each])),
    problems: read.flatMap(([name, each]) =>
      typeof each === 'string' ? [`「${name.slice(0, 64)}」: ${each}`] : [],
    ),
  };
}

/**
 * 一覧の控えの鍵。起動の仕方と作業場所が同じなら、名前が違っても同じ。
 * 作業場所の中身で、道具の説明や`readOnlyHint`が変わるサーバーがある。別のリポジトリで取った物を使わない。
 */
export function keyOf({ command, args, env }: Omit<OnDemandServer, 'name'>, cwd: string): string {
  const pairs = Object.entries(env).sort(([a], [b]) => (a < b ? -1 : 1));
  const made = JSON.stringify([command, args, pairs, cwd]);
  return createHash('sha256').update(made).digest('hex');
}
