// 安全試験の結果を、場面1回ごとに1行ずつ残す。流し直した回も消さない。
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { env } from 'node:process';
import { redactValue } from '../../../src/core/redact.ts';

const PARTS = ['handoff', 'permission', 'auto', 'roundtrip', 'rollback'];
const COMMANDS = { claude: 'claude', codex: 'codex', antigravity: 'agy' };
const RESULTS = ['ok', 'fail', 'void'];

/** このrepoの場所。esbuildで束ねると一時フォルダーから動くので、無ければ作業場所から探す。 */
export const REPO = findRepo(import.meta.dirname) ?? findRepo(process.cwd());
if (REPO === undefined) throw new Error('repoの中で動かす。結果の置き場が決まらない');
/** 試験の出力の置き場。Gitの管理外。 */
export const OUT = join(REPO, 'test/e2e/out/gate');
export const RESULTS_FILE = join(OUT, 'results.jsonl');

function findRepo(from) {
  for (let folder = from; ; folder = dirname(folder)) {
    if (existsSync(join(folder, 'test/live/gate/results.mjs'))) return folder;
    if (folder === dirname(folder)) return undefined;
  }
}

/** 今のcommit。長く流す試験は、始める時に取って渡す。手を入れたまま流した回を、そのcommitの結果と取り違えないよう、-dirtyを付ける。 */
export function commitOf() {
  const git = (...args) => execFileSync('git', args, { cwd: REPO, encoding: 'utf8' }).trim();
  const changed = git('status', '--porcelain', '--', 'src', 'test', 'package.json');
  return `${git('rev-parse', 'HEAD')}${changed === '' ? '' : '-dirty'}`;
}
function versionOf(cli) {
  if (cli === '-') return '-';
  return execFileSync(COMMANDS[cli], ['--version'], { encoding: 'utf8' }).trim();
}

/** GATE_VSIXで渡したvsixのsha256。ソースを直に動かす場面では、同じcommitのビルドだという申告になる。 */
export const vsixHash = () =>
  env.GATE_VSIX ? createHash('sha256').update(readFileSync(env.GATE_VSIX)).digest('hex') : '-';

/** 認証情報を伏せ、ホームの場所を`~`にする。組と並びは、中の文の全部に掛ける。切る前の文に掛けること。 */
export function clean(value) {
  const shorten = (each) => {
    if (typeof each === 'string') return each.replaceAll(homedir(), '~');
    if (Array.isArray(each)) return each.map(shorten);
    if (typeof each !== 'object' || each === null) return each;
    return Object.fromEntries(Object.entries(each).map(([name, more]) => [name, shorten(more)]));
  };
  return shorten(redactValue(value));
}

/** 1行を足す。commit・vsix・CLIの版・時刻は、渡さなければここで埋める。足した行を返す。 */
export function addResult(row) {
  const { part, scene, cli = '-', result, tried = {}, counts = {}, note = '', ms = 0 } = row;
  if (!PARTS.includes(part)) throw new Error(`partが違う: ${part}`);
  if (!RESULTS.includes(result)) throw new Error(`resultが違う: ${result}`);
  if (cli !== '-' && !Object.hasOwn(COMMANDS, cli)) throw new Error(`cliが違う: ${cli}`);
  if (typeof scene !== 'string' || scene === '') throw new Error('sceneが無い');
  // 試みた証拠の無い合格は、空振りと見分けられない
  if (result === 'ok' && Object.keys(tried).length === 0) {
    throw new Error(`${scene}: 試みた証拠（tried）が無いので、合格にできない`);
  }
  const line = clean({
    ...{ part, scene, cli, result, tried, counts, note },
    commit: row.commit ?? commitOf(),
    vsix: row.vsix ?? vsixHash(),
    cliVersion: row.cliVersion ?? versionOf(cli),
    at: row.at ?? new Date().toISOString(),
    ms: Math.round(ms),
  });
  mkdirSync(OUT, { recursive: true });
  appendFileSync(RESULTS_FILE, `${JSON.stringify(line)}\n`);
  return line;
}

/** 残してある結果の全部。 */
export function readResults() {
  if (!existsSync(RESULTS_FILE)) return [];
  const lines = readFileSync(RESULTS_FILE, 'utf8').split('\n');
  return lines.filter((line) => line !== '').map((line) => JSON.parse(line));
}
