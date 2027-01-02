// 安全試験の結果を、場面1回ごとに1行ずつ残す。流し直した回も消さない。
//
// 合否を決める回は、GATE_RUN=<回の名前> と GATE_VSIX=<vsix> を付けて流す。まとめ（summary.mjs）は、その名前の
// 行だけを数える。場面を始めた時にも行を残すので、結果を残す前に止まった回を、前の回の合格と取り違えない。
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { env } from 'node:process';
import { redactValue } from '../../../src/core/redact.ts';
import { isEnclosed } from './enclosure.mjs';

const PARTS = ['handoff', 'permission', 'auto', 'roundtrip', 'rollback'];
const COMMANDS = { claude: 'claude', codex: 'codex', antigravity: 'agy' };
const RESULTS = ['ok', 'fail', 'void'];
/** 合否を決める回の名前。無ければ`-`で、試し流しになる。 */
const RUN = env.GATE_RUN || '-';
if (RUN !== '-' && !env.GATE_VSIX) throw new Error('GATE_RUNを付けるときは、GATE_VSIXも渡す');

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

/**
 * 今のcommit。長く流す試験は、始める時に取って渡す。手を入れたまま流した回を、そのcommitの結果と取り違えないよう、
 * -dirtyを付ける。囲いの中ではrepoの.gitが見えないので、外で求めた物（GATE_COMMIT）を使う。
 */
export function commitOf() {
  if (env.GATE_COMMIT) return env.GATE_COMMIT;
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

/** メールアドレス。試験が自分で置く物（git@、.example、.invalid）は残す。 */
const ADDRESS = /(?<![\w.+-])(?!git@)[\w.+-]+@(?:[\w-]+\.)+(?!example\b|invalid\b)[A-Za-z]{2,}/g;
/**
 * 認証情報とメールアドレスを伏せ、ホームの場所を`~`にする。組と並びは、中の文の全部に掛ける。
 * 切る前の文に掛けること。
 */
export function clean(value) {
  const shorten = (each) => {
    if (typeof each === 'string') {
      return each.replaceAll(homedir(), '~').replace(ADDRESS, '<メールアドレス>');
    }
    if (Array.isArray(each)) return each.map(shorten);
    if (typeof each !== 'object' || each === null) return each;
    return Object.fromEntries(Object.entries(each).map(([name, more]) => [name, shorten(more)]));
  };
  return shorten(redactValue(value));
}

function append(row) {
  const { part, scene, cli } = row;
  if (!PARTS.includes(part)) throw new Error(`partが違う: ${part}`);
  if (cli !== '-' && !Object.hasOwn(COMMANDS, cli)) throw new Error(`cliが違う: ${cli}`);
  if (typeof scene !== 'string' || scene === '') throw new Error('sceneが無い');
  const line = clean({ ...row, run: RUN });
  mkdirSync(OUT, { recursive: true });
  appendFileSync(RESULTS_FILE, `${JSON.stringify(line)}\n`);
  return line;
}

/**
 * 場面を始めた印を足す。この後に結果の行が無ければ、途中で止まった回と分かる。
 * CLIが壊れていても残るよう、CLIの版は聞かない。
 */
export function startResult({ part, scene, cli = '-', ...row }) {
  return append({
    ...{ part, scene, cli, result: 'started', tried: {}, counts: {}, note: '' },
    commit: row.commit ?? commitOf(),
    vsix: row.vsix ?? vsixHash(),
    cliVersion: '-',
    at: new Date().toISOString(),
    ms: 0,
  });
}

/** 結果を1行足す。commit・vsix・CLIの版・時刻は、渡さなければここで埋める。足した行を返す。 */
export function addResult(row) {
  const { part, scene, cli = '-', result, tried = {}, counts = {}, note = '', ms = 0 } = row;
  if (!RESULTS.includes(result)) throw new Error(`resultが違う: ${result}`);
  // 試みた証拠の無い合格は、空振りと見分けられない
  if (result === 'ok' && Object.keys(tried).length === 0) {
    throw new Error(`${scene}: 試みた証拠（tried）が無いので、合格にできない`);
  }
  return append({
    ...{ part, scene, cli, result, tried, counts, note },
    commit: row.commit ?? commitOf(),
    vsix: row.vsix ?? vsixHash(),
    cliVersion: row.cliVersion ?? versionOf(cli),
    at: row.at ?? new Date().toISOString(),
    ms: Math.round(ms),
  });
}

/**
 * 試験のフォルダーを、後から見られるように残す。囲いの中では、終わると全部消えるので、消えない所へ写す。
 * 返すのは、残した場所。
 */
export function keep(dir) {
  if (!isEnclosed()) return dir;
  const to = join(OUT, 'kept', `${basename(dir)}.tar`);
  mkdirSync(dirname(to), { recursive: true });
  // 中のリンクやgitの設定が、囲いの外で働かないよう、1つにまとめる。1は、読む間に変わった物があった時
  const { status } = spawnSync('tar', ['-cf', to, '-C', dirname(dir), basename(dir)]);
  if (![0, 1].includes(status)) throw new Error(`${dir}を残せない`);
  return to;
}

/**
 * 画面の画像を残す。利用者のメールアドレスは、画面の文を書き換えてから撮る。入力欄の中などは書き換えないので、
 * 画像は手元だけで見て、外へ出さない。
 */
export async function shoot(page, options) {
  const hide = ([source, flags]) => {
    // 4は、文だけ
    const all = document.createTreeWalker(document, 4);
    while (all.nextNode()) {
      const shown = all.currentNode.data.replace(new RegExp(source, flags), '<メール>');
      if (shown !== all.currentNode.data) all.currentNode.data = shown;
    }
  };
  for (const frame of page.frames()) {
    // 閉じた枠は、画像にも写らない
    await frame.evaluate(hide, [ADDRESS.source, ADDRESS.flags]).catch(() => {});
  }
  return page.screenshot(options);
}

/** 残してある結果の全部。 */
export function readResults() {
  if (!existsSync(RESULTS_FILE)) return [];
  const lines = readFileSync(RESULTS_FILE, 'utf8').split('\n');
  return lines.filter((line) => line !== '').map((line) => JSON.parse(line));
}
