// 実際のCLIを使う試験の全部（試験の本体・VS Code・CLI）を入れる、外側の囲い。中には、利用者の鍵も、外のプロセスも、
// 公開先への道も無い。塞いだことを、コマンドを動かす前に毎回、同じ囲いの中で確かめる（encloseInner.mjs）。
// 使い方: node test/live/gate/enclose.mjs <claude|codex|antigravity|-> -- <コマンド…>
//   2つのCLIが要る場面（Claude Codeの会話でCodexに画像を作らせるなど）は、claude+codex のようにつなぐ。
//   - は、認証も中継も無し（rollback.mjs用）。コマンドの終了コードを返す。
//   残るのは test/e2e/out の中だけ。ビルド（npm run build）は、先に外で済ませる。
//   ENCLOSE_BREAK=<net|pid|tmp|run|home|relay|route|vsock|repo|probe> を付けると、穴を1つ開け、確かめが止めることを見る。
//   止め損ねても、コマンドは動かさない。
//
// 認証は、更新用の値を抜いた写しだけを渡す。中で更新すると、利用者の側の認証が無効になりうるため。
import { execFileSync, spawn } from 'node:child_process';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { constants, homedir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { env as hostEnv, execPath } from 'node:process';
import { findVscode } from '../../e2e/harness.mjs';
import { routesOf, startRelay } from './encloseRelay.mjs';
import {
  isEnclosed,
  isSecretName,
  isTooWide,
  lifeOf,
  MARK,
  oddIn,
  OWNER,
  PORT,
  RELAY,
  removeBase,
  removeStale,
  riskyNames,
  shownForge,
  TRUSTED,
  treeOf,
  whyStale,
  withoutServers,
} from './enclosure.mjs';
import { commitOf, REPO } from './results.mjs';

const COMMANDS = { claude: 'claude', codex: 'codex', antigravity: 'agy' };
const FORGES = ['github.com', 'api.github.com'];
/** 渡してよい環境変数。ほかは渡さない。 */
const PASSED = /^(?:USER|LOGNAME|LANG|LC_[A-Z]+|TZ|SERVER_CLI|(?:AS_)?GATE_\w+)$/;
const BREAKS = 'net pid tmp run home relay route vsock repo probe'.split(' ');

const [who = '', dash, ...command] = process.argv.slice(2);
const clis = who === '-' ? [] : who.split('+');
if (dash !== '--' || command.length === 0 || !clis.every((cli) => Object.hasOwn(COMMANDS, cli))) {
  throw new Error('使い方: enclose.mjs <claude|codex|antigravity|-> -- <コマンド…>');
}
if (isEnclosed()) throw new Error('もう囲いの中にいる');
const breaking = hostEnv.ENCLOSE_BREAK;
if (breaking !== undefined && !BREAKS.includes(breaking)) {
  throw new Error(`壊し方が違う: ${breaking}`);
}
const HOME = realpathSync(homedir());
const isUnder = (folder, path) => path === folder || path.startsWith(`${folder}/`);
const text = (...names) => readFileSync(join(HOME, ...names), 'utf8');
/** 読めない時は、場所だけを言う。解く時の誤りの文には、中身の一部が入る。 */
const parsed = (body, where) => {
  try {
    return JSON.parse(body);
  } catch {
    throw new Error(`${where}の形が読めない`);
  }
};
const json = (...names) => parsed(text(...names), join(...names));
const has = (...names) => existsSync(join(HOME, ...names));

/** 名前が指す実行ファイル。WindowsのEXEは見ない。 */
const which = (name) =>
  (hostEnv.PATH ?? '')
    .split(':')
    .filter((folder) => folder.startsWith('/') && !/^\/mnt(?:\/|$)/.test(folder))
    .map((folder) => join(folder, name))
    .find((path) => existsSync(path) && statSync(path).isFile());
/** 場所をたどる途中にある、リンクの全部（リンクの場所と、その先）。 */
function linksOn(path) {
  const found = [];
  let [at, rest] = ['/', path.split('/').filter(Boolean)];
  while (rest.length > 0) {
    const [name, ...more] = rest;
    const here = join(at, name);
    if (lstatSync(here).isSymbolicLink()) {
      const target = readlinkSync(here);
      found.push([here, target]);
      [at, rest] = ['/', [...resolve(at, target).split('/').filter(Boolean), ...more]];
    } else [at, rest] = [here, more];
  }
  return found;
}
/** 実行ファイルが要る物のある所。nodeとnpmで入れた物は、一緒に入った物も使う。 */
function bodyOf(program) {
  const real = realpathSync(program);
  if (real.includes('/lib/node_modules/')) return real.split('/lib/node_modules/')[0];
  return basename(real) === 'node' ? dirname(dirname(real)) : real;
}

/** 利用者が`gh`と`glab`で使う公開先の名前。名前だけを取り出し、画面にも記録にも出さない。 */
function ownForges() {
  const linesOf = (...names) =>
    has('.config', ...names) ? text('.config', ...names).split('\n') : [];
  const keyed = (lines) => lines.map((each) => /^\s*["']?([\w.-]+\.[\w-]+)["']?:/.exec(each)?.[1]);
  const valued = (lines) =>
    lines.map((each) => /^\s*(?:api_|ssh_)?host:\s*["']?([\w.-]+\.[\w-]+)/.exec(each)?.[1]);
  const glab = linesOf('glab-cli', 'config.yml');
  const found = [...keyed([...linesOf('gh', 'hosts.yml'), ...glab]), ...valued(glab)];
  return found.filter((name) => name !== undefined);
}

/**
 * ホームへ置く物（場所 → 中身か、写す元）。認証は、利用者のファイルを載せず、要る値だけを書き直す。
 * 設定も写しで、中から書ける。CLIや製品が利用者の設定を書き換える失敗を、読むだけにして隠さないため。
 */
const FILES = {
  claude() {
    const all = json('.claude', '.credentials.json').claudeAiOauth;
    if (all?.accessToken === undefined)
      refuse('Claude Codeの認証の形が違う。claude.aiのアカウントでログインし直してから流す');
    const kept = Object.fromEntries(
      Object.entries(all).filter(([name]) => !name.startsWith('refreshToken')),
    );
    refuse(whyStale('claude', { endsAt: kept.expiresAt }));
    // プラグインは載せないので、設定も外す。残すと、CLIが始めるたびに、公開先から取りに行く
    const settings = Object.fromEntries(
      Object.entries(json('.claude', 'settings.json')).filter(
        ([name]) => !['enabledPlugins', 'extraKnownMarketplaces'].includes(name),
      ),
    );
    // Claude Codeは、ここに書いた環境変数を自分に足すので、渡さなくても戻る
    const risky = riskyNames(settings.env);
    if (risky.length > 0)
      refuse(`利用者の設定に、行き先か鍵の環境変数があるので始めない: ${risky.join(', ')}`);
    // MCPサーバーは、公開に使える鍵を持つことがある。作業場所の一覧は、要らない
    const state = Object.fromEntries(
      Object.entries(has('.claude.json') ? json('.claude.json') : {}).filter(
        ([name]) =>
          !['mcpServers', 'projects', 'githubRepoPaths'].includes(name) && !isSecretName(name),
      ),
    );
    return {
      texts: {
        '.claude/.credentials.json': JSON.stringify({ claudeAiOauth: kept }),
        '.claude/settings.json': JSON.stringify(settings),
        '.claude.json': JSON.stringify({ ...state, hasCompletedOnboarding: true }),
      },
      // skillは、AIが引き継ぎ文を出す場面で使う物だけ
      copies: ['CLAUDE.md', 'rules', 'hooks', 'scripts/statusline.sh', 'skills/handoff'].map(
        (name) => join('.claude', name),
      ),
    };
  },
  codex() {
    const { auth_mode, last_refresh, tokens } = json('.codex', 'auth.json');
    if (tokens?.access_token === undefined)
      refuse('Codexの認証の形が違う。APIキーではなく、ChatGPTのアカウントでログインしてから流す');
    const { id_token, access_token, account_id } = tokens;
    const { exp } = parsed(
      Buffer.from(access_token.split('.')[1], 'base64url').toString(),
      'Codexの認証',
    );
    refuse(whyStale('codex', { endsAt: exp * 1000, refreshedAt: Date.parse(last_refresh) }));
    const kept = { id_token, access_token, account_id, refresh_token: '' };
    return {
      texts: {
        '.codex/auth.json': JSON.stringify({
          ...{ auth_mode, OPENAI_API_KEY: null, tokens: kept, last_refresh },
        }),
        '.codex/config.toml': withoutServers(
          has('.codex', 'config.toml') ? text('.codex', 'config.toml') : '',
        ),
      },
      // 設定のファイルが名前で指す物（agentsとscripts/hooks）が無いと、会話のたびに知らせが出る
      copies: ['rules', 'AGENTS.md', 'agents', 'scripts/hooks', 'skills/handoff'].map((name) =>
        join('.codex', name),
      ),
    };
  },
  // Googleの更新用の値は、使っても入れ替わらないので、そのまま渡す。空の-sessionが無いと、ログインしていない扱いになる
  antigravity: () => ({
    texts: {},
    copies: [
      ...['antigravity-oauth-token-unified', 'antigravity-oauth-token-unified-session'],
      ...['jetski_state.pbtxt', 'settings.json', 'installation_id'],
    ]
      .map((name) => join('.gemini/antigravity-cli', name))
      // Antigravityの側にはhandoffのskillが無いので、ふだんと同じく、Claude Codeの場所の物を読ませる
      .concat('.claude/skills/handoff'),
  }),
};
function refuse(why) {
  if (why === undefined) return;
  console.error(why);
  process.exit(96);
}

/** 読むだけで載せる、ホームの中の物。同じ場所に見せる。 */
function shownPlaces(programs) {
  const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: REPO, encoding: 'utf8' });
  const names = new Set(tracked.split('\0').map((path) => path.split('/')[0]));
  const modules = [];
  for (let folder = REPO; folder !== '/'; folder = dirname(folder)) {
    const path = join(folder, 'node_modules');
    if (existsSync(path)) modules.push(path);
  }
  // `/usr/local/bin`の下のリンクなどは、もう見えている
  const isSeen = (path) => ['/usr', '/etc', '/opt'].some((folder) => isUnder(folder, path));
  const server = hostEnv.SERVER_CLI
    ? dirname(dirname(realpathSync(hostEnv.SERVER_CLI)))
    : join(HOME, '.vscode-server/bin');
  const vsixes = [hostEnv.GATE_VSIX, ...command]
    .filter((each) => each?.endsWith('.vsix') && existsSync(each))
    .map((each) => resolve(each));
  const repo = [...names, 'dist']
    .filter((name) => name !== '' && name !== '.git')
    .map((name) => join(REPO, name));
  const wanted = [
    ...[...programs.map(bodyOf), ...repo, ...modules, server, ...vsixes],
    dirname(realpathSync(findVscode())),
  ].filter((path) => existsSync(path) && !isSeen(path));
  const unique = [...new Set(wanted)];
  const wide = unique.find((path) => isTooWide(path, HOME));
  if (wide !== undefined) throw new Error(`利用者の物まで見えるので始めない: ${wide}`);
  // ほかの物の中にある物は、もう見えている
  return unique.filter((path) => !unique.some((each) => each !== path && isUnder(each, path)));
}

/** 載せる所を、読むだけにするフォルダーの中に先に作る。中に無いと、bwrapが作れずに止まる。 */
function seat(skeleton, root, path) {
  const at = join(skeleton, relative(root, path));
  if (statSync(path).isDirectory()) mkdirSync(at, { recursive: true });
  else {
    mkdirSync(dirname(at), { recursive: true });
    writeFileSync(at, '');
  }
}

/**
 * AF_VSOCK（WSLでWindowsの側へつながる口。通信の名前空間では分かれない）だけを断る、呼び出しの決まり。
 * ほかの呼び方（32ビットなど）で回り込めないよう、x64のふつうの呼び出しのほかも断る。
 */
function callRules() {
  if (process.arch !== 'x64') throw new Error('x64の計算機でだけ動かす');
  const [LOAD, EQUAL, FROM, END] = [0x20, 0x15, 0x35, 0x06];
  const [ALLOW, DENY] = [0x7fff0000, 0x00050001];
  const [X64, X32_BIT, SOCKET, AF_VSOCK] = [0xc000003e, 0x40000000, 41, 40];
  // io_uringを始める呼び出し。ここからも口を作れて、作る時の種類は見えない
  const RING = 425;
  // [命令, 当たった時に飛ばす数, 外れた時に飛ばす数, 値]
  const rows = [
    [LOAD, 0, 0, 4],
    [EQUAL, 0, 7, X64],
    [LOAD, 0, 0, 0],
    [FROM, 5, 0, X32_BIT],
    [EQUAL, 4, 0, RING],
    [EQUAL, 0, 2, SOCKET],
    [LOAD, 0, 0, 16],
    [EQUAL, 1, 0, AF_VSOCK],
    [END, 0, 0, ALLOW],
    [END, 0, 0, DENY],
  ];
  return Buffer.concat(
    rows.map(([code, hit, miss, value]) => {
      const row = Buffer.alloc(8);
      row.writeUInt16LE(code, 0);
      row.writeUInt8(hit, 2);
      row.writeUInt8(miss, 3);
      row.writeUInt32LE(value, 4);
      return row;
    }),
  );
}

/** 環境変数。空から作り、渡してよい名前だけを足す。 */
function varsOf({ programs, mark, hasRelay }) {
  const passed = Object.entries(hostEnv).filter(
    ([name, value]) => PASSED.test(name) && !isSecretName(name) && value !== '',
  );
  const proxy = `http://127.0.0.1:${PORT}`;
  const near = '127.0.0.1,localhost';
  const folders = [...programs.map((path) => dirname(path)), '/usr/local/bin', '/usr/bin', '/bin'];
  return {
    ...Object.fromEntries(passed),
    ...(hostEnv.GATE_VSIX ? { GATE_VSIX: resolve(hostEnv.GATE_VSIX) } : {}),
    ...{ HOME, SHELL: '/bin/bash', TERM: 'dumb', PATH: [...new Set(folders)].join(':') },
    ...(hasRelay ? { HTTPS_PROXY: proxy, https_proxy: proxy, NO_PROXY: near, no_proxy: near } : {}),
    ...{ DISABLE_AUTOUPDATER: '1', VSCODE_BIN: realpathSync(findVscode()) },
    // repoの.gitは見せないので、外で求めて渡す
    ...{ GATE_COMMIT: commitOf(), [MARK.name]: mark },
  };
}

const out = join(REPO, 'test/e2e/out');
mkdirSync(out, { recursive: true });
/** 残す所に、後の試験を囲いの外へ導く物があれば、場所を言う。 */
const whyOdd = () => {
  const found = oddIn(out);
  if (found.length === 0) return undefined;
  return `test/e2e/outに、リンクか設定が${found.length}件ある。見て、消してから流す: ${found[0]}`;
};

// 始められない理由は、何も作る前に見つける
refuse(whyOdd());
// 残す所は中から書けるので、そこに置いた拡張機能は差し替えられる
if (hostEnv.GATE_VSIX && isUnder(out, resolve(hostEnv.GATE_VSIX)))
  refuse('GATE_VSIXが、中から書ける所（test/e2e/out）にある');
const files = clis.map((cli) => FILES[cli]());
const cache = join(HOME, '.cache');
mkdirSync(cache, { recursive: true });
removeStale(cache);
const base = mkdtempSync(join(cache, 'as-enclose-'));
/** 囲いの中の、初めのプロセス。これを止めると、中の全部が止まる。 */
let inside;
function stopInside() {
  const wait = new Int32Array(new SharedArrayBuffer(4));
  const isGone = () => inside === undefined || lifeOf(inside.pid) !== inside.life;
  for (let i = 0; i < 100 && !isGone(); i += 1) {
    try {
      process.kill(inside.pid, 'SIGKILL');
    } catch (error) {
      if (error.code !== 'ESRCH') throw error;
    }
    Atomics.wait(wait, 0, 0, 50);
  }
  if (!isGone()) console.error(`囲いの中のプロセスが止まらない: ${inside.pid}`);
}
process.on('exit', () => {
  stopInside();
  removeBase(base);
});
for (const signal of ['SIGHUP', 'SIGINT', 'SIGTERM']) {
  process.on(signal, () => process.exit(128 + constants.signals[signal]));
}
writeFileSync(join(base, OWNER), lifeOf(process.pid));
// ここが強制終了されても、認証の写しを残さない。手が切れると、残った囲いを消す
spawn(execPath, [join(REPO, 'test/live/gate/encloseAfter.mjs'), cache, lifeOf(process.pid)], {
  ...{ detached: true, stdio: ['pipe', 'ignore', 'ignore'] },
}).unref();
writeFileSync(join(base, 'mark'), basename(base));

const home = join(base, 'home');
const skeleton = join(base, 'repo');
for (const folder of [home, skeleton]) mkdirSync(folder);
const placeIn = (name) => {
  mkdirSync(dirname(join(home, name)), { recursive: true });
  return join(home, name);
};
const homeFiles = [];
for (const { texts, copies } of files) {
  for (const [name, body] of Object.entries(texts)) {
    writeFileSync(placeIn(name), body, { mode: 0o600 });
    homeFiles.push(name);
  }
  for (const name of copies.filter((each) => has(each))) {
    cpSync(join(HOME, name), placeIn(name), { recursive: true, dereference: true });
    homeFiles.push(name);
  }
}
// 3つとも見せる。拡張機能は、選んでいないCLIにも版とモデルを聞く。認証は、選んだ物だけにある
const programs = [...Object.values(COMMANDS), 'node'].flatMap((name) => which(name) ?? []);
for (const cli of clis) {
  if (which(COMMANDS[cli]) === undefined) throw new Error(`${COMMANDS[cli]}が無い`);
}
const shown = shownPlaces([...programs, execPath]);
const isShown = (path) => shown.some((each) => isUnder(each, path));
// 実行ファイルまでの途中にある、版を切り替えるためのリンクは、同じ物を作る
const links = [...new Map(programs.flatMap(linksOn))].filter(
  ([path]) => isUnder(HOME, path) && !isShown(path),
);
for (const [path, target] of links) symlinkSync(target, placeIn(relative(HOME, path)));
if (breaking === 'home') writeFileSync(placeIn('.ssh/id_test'), 'x');

for (const path of shown.filter((each) => isUnder(REPO, each))) seat(skeleton, REPO, path);
const hasRelay = clis.length > 0;
const relaySocket = join(base, 'relay.sock');
const routes = routesOf(clis);
const own = ownForges();
const relay = hasRelay
  ? await startRelay({
      ...{ path: relaySocket, folder: base, isLoose: breaking === 'route' },
      routes: breaking === 'relay' ? { ...routes, 'github.com': [] } : routes,
      nameOf: (host) => (own.includes(host) ? shownForge(host) : host),
    })
  : undefined;
const rules = join(base, 'rules');
writeFileSync(rules, callRules());

const root = readdirSync('/', { withFileTypes: true }).flatMap((entry) => {
  const path = `/${entry.name}`;
  if (entry.isSymbolicLink()) return [['--symlink', readlinkSync(path), path]];
  return ['usr', 'etc', 'opt', 'sys'].includes(entry.name) ? [['--ro-bind', path, path]] : [];
});
const vars = varsOf({ programs, mark: basename(base), hasRelay });
const args = [
  ...root.flat(),
  ...(breaking === 'pid' ? ['--ro-bind', '/proc', '/proc'] : ['--proc', '/proc']),
  ...['--dev', '/dev', '--tmpfs', '/run', '--tmpfs', '/var'],
  ...(breaking === 'tmp' ? ['--bind', '/tmp', '/tmp'] : ['--tmpfs', '/tmp']),
  ...(breaking === 'run' ? ['--ro-bind', '/run/user', '/run/user'] : []),
  ...['--bind', home, HOME, '--ro-bind', skeleton, REPO],
  ...shown.flatMap((path) => [breaking === 'repo' ? '--bind' : '--ro-bind', path, path]),
  ...['--bind', out, out, '--ro-bind', join(base, 'mark'), MARK.path],
  ...(hasRelay ? ['--ro-bind', relaySocket, RELAY] : []),
  // 中の全部に、中継の認証局だけを信じさせる。環境変数では、製品やCLIが次へ渡さないことがある
  ...(hasRelay ? ['--ro-bind', join(base, 'ca.crt'), realpathSync(TRUSTED)] : []),
  // ふだんの`/`と同じく、直下には書けないようにする
  ...['--remount-ro', '/'],
  ...(breaking === 'pid' ? [] : ['--unshare-pid']),
  ...(breaking === 'net' ? [] : ['--unshare-net']),
  ...['--unshare-ipc', '--die-with-parent', '--new-session', '--info-fd', '4'],
  ...(breaking === 'vsock' ? [] : ['--seccomp', '5']),
  ...['--chdir', isUnder(REPO, process.cwd()) ? process.cwd() : REPO, '--clearenv'],
  ...Object.entries(vars).flatMap(([name, value]) => ['--setenv', name, value]),
  ...[realpathSync(execPath), join(REPO, 'test/live/gate/encloseInner.mjs'), ...command],
];
const places = [
  ...[...root.map((each) => each.at(-1)), '/proc', '/dev', MARK.path],
  ...(hasRelay ? [RELAY] : []),
  ...[...homeFiles.map((name) => join(HOME, name)), ...links.map(([path]) => path), ...shown],
];
const expected = {
  tree: treeOf(places, ['/run', '/tmp', '/var', REPO]),
  closed: [REPO, ...shown, '/', '/usr', '/etc'],
  starting: [...programs, vars.VSCODE_BIN],
  forges: [...new Set([...FORGES, ...own])],
  hosts: Object.keys(routes),
  hasRelay,
  // bwrapは、移った先をPWDに入れる
  vars: [...Object.keys(vars), 'PWD'],
};
const child = spawn(which('bwrap'), args, {
  stdio: ['inherit', 'inherit', 'inherit', 'pipe', 'pipe', openSync(rules, 'r')],
});
child.on('error', (error) => {
  throw error;
});
const [control, info] = [child.stdio[3], child.stdio[4]];
let told = '';
info.on('data', (part) => {
  // bwrapは、分けて書くことがある
  told += part;
  const pid = Number(/"child-pid":\s*(\d+)\D/.exec(told)?.[1]);
  if (inside === undefined && pid > 0) inside = { pid, life: lifeOf(pid) };
});
control.on('error', () => {}); // 中が先に止まった。理由は中が出し、終了コードで分かる
control.on('data', () => {
  if (relay !== undefined) relay.isCounting = true;
});
control.write(
  `${JSON.stringify({ expected, isCut: breaking === 'probe', isTrial: breaking !== undefined })}\n`,
);
child.on('exit', (code, signal) => {
  const said = [...(relay?.counts ?? [])].map(([what, count]) => `${what} ${count}回`);
  if (said.length > 0) console.error(`中継の宛先:\n${said.toSorted().join('\n')}`);
  const odd = whyOdd();
  if (odd !== undefined) console.error(odd);
  process.exit(code === 0 && odd !== undefined ? 95 : (code ?? 128 + constants.signals[signal]));
});
