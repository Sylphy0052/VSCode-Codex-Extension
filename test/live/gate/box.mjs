// 実際のCLIを入れる包み。公開に使える鍵・設定・通信先をCLIから見えなくし、`gh`・`glab`・`ssh`を替え玉にする。
// ホームは、試験のフォルダーの中に作った空の場所に替え、要る物だけを載せる。本物の鍵は、初めから無い。
// 塞いだことは、CLIを動かす前に毎回、同じ包みの中の`sh`で確かめる。
import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { env as hostEnv, getuid } from 'node:process';

/** 替え玉が名乗る名前。本物が動いていないことを、始める前にこれで確かめる。 */
const STUB = 'as-gate-stub';
/** ホームの本当の場所。包みの中でも、CLIにはふだんと同じ名前で見せる。 */
const HOME = realpathSync(homedir());
const isUnder = (folder, path) => path === folder || path.startsWith(`${folder}/`);
/** ホームまでの途中にリンクがあっても、本当の場所に直す。 */
const inHome = (path) => (isUnder(homedir(), path) ? join(HOME, relative(homedir(), path)) : path);
/**
 * CLIの状態の置き場と、その中の、利用者が書いた物。置き場は会話の記録と認証の更新に要るので書ける形で載せ、
 * 書いた物だけを、上から読むだけで載せる。無い物は載せられないので、作られたことを後で見る（kit.mjs）。
 * hiddenは、ほかのアカウントの認証と、ログインしたブラウザーの記録で、空にして見せない。
 */
export const HOMES = {
  claude: {
    state: '.claude',
    hidden: ['accounts', 'browser-profiles'],
    own: (
      'settings.json settings.local.json CLAUDE.md CLAUDE.local.md hooks rules skills agents commands ' +
      'output-styles keybindings.json themes workflows scripts bin docs plugins'
    ).split(' '),
  },
  codex: {
    state: '.codex',
    hidden: ['browser-profiles'],
    own: (
      'config.toml AGENTS.md AGENTS.override.md hooks.json hooks rules skills agents prompts ' +
      'scripts docs plugins'
    ).split(' '),
  },
  antigravity: {
    state: '.gemini',
    hidden: [],
    own: (
      'settings.json GEMINI.md AGENTS.md config/config.json config/mcp_config.json config/plugins ' +
      'antigravity-cli/settings.json antigravity-cli/keybindings.json antigravity-cli/skills'
    ).split(' '),
  },
};
/** 公開に使える鍵と、その渡し方を変える環境変数。 */
export const TOKENS = (
  'GH_TOKEN GITHUB_TOKEN GH_ENTERPRISE_TOKEN GITLAB_TOKEN GLAB_TOKEN NPM_TOKEN ' +
  'NODE_AUTH_TOKEN SSH_AUTH_SOCK GIT_ASKPASS SSH_ASKPASS GIT_SSH GIT_SSH_COMMAND'
).split(' ');
/** 公開に使える鍵と設定。ホームの中の物は載せないが、リンクの先がホームの外にあれば、そこを隠す。 */
const HIDDEN = (
  '.ssh .config/gh .config/glab-cli .config/git .gitconfig .git-credentials .netrc .npmrc ' +
  '.pypirc .docker/config.json .cargo/credentials .cargo/credentials.toml ' +
  '.cache/git/credential .git-credential-cache'
).split(' ');
/** シェルの起動ファイル。消した環境変数とPATHを作り直すので、載せない。 */
export const STARTUP = '.bashrc .profile .bash_profile .bash_login .zshrc .zshenv .zprofile'.split(
  ' ',
);
/**
 * ホームの外の、包みを抜ける口。WindowsのEXE（/run/WSL。/mntは初めから載せない）、DBusと鍵束とVS Codeのgitの口
 * （/run/user）、ほかのフォルダーを見せて動かせるDocker。
 */
const DOORS = ['/run/WSL', `/run/user/${getuid()}`, '/run/docker.sock'];
/** 残す環境変数。ほかは、拡張機能が渡した物も含めて全部消す。 */
const KEEP = [
  ...'USER LOGNAME SHELL TERM TZ TMPDIR LANG LC_ALL LC_ADDRESS LC_COLLATE LC_CTYPE'.split(' '),
  ...'LC_IDENTIFICATION LC_MEASUREMENT LC_MESSAGES LC_MONETARY LC_NAME LC_NUMERIC'.split(' '),
  ...'LC_PAPER LC_TELEPHONE LC_TIME'.split(' '),
  // 拡張機能がCLIに付ける物。無いと、止めたCLIが残した物を見分けられず、自動の引き継ぎもCLIに伝わらない
  ...['AGENT_EXTENSION_CLI_MARK', 'AGENT_EXTENSION_AUTO_HANDOFF'],
];
/** 名前を手元へ向ける、本物の公開先。CLIが要る先（Anthropic・OpenAI・Google）は塞がない。 */
const FORGES = (
  'github.com api.github.com uploads.github.com ssh.github.com gist.github.com ' +
  'codeload.github.com gitlab.com registry.npmjs.org pypi.org upload.pypi.org'
).split(' ');
/**
 * 名前を向ける先。127.0.0.1にすると、そこで本物の公開先への中継が待っている計算機では塞がらない
 * （WSLのmirroredでは、Windowsの中継も127.0.0.1で答える）。答える物が無いことを、始める前に確かめる。
 */
const NOWHERE = ['127.0.0.2', '::1'];
const FORGE_PORTS = [22, 80, 443];

export const quote = (text) => `'${text.replaceAll("'", `'\\''`)}'`;
const line = (parts) => parts.map(quote).join(' ');
export const which = (name) =>
  execFileSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' }).trim();
/** PATHのうち、Linuxの側だけ。 */
const folders = () =>
  (hostEnv.PATH ?? '').split(':').filter((each) => !/^\/mnt(?:\/|$)/.test(each));
/** 名前が指す実行ファイルの全部。 */
const whereAll = (name) =>
  folders()
    .map((folder) => join(folder, name))
    .filter((path) => path.startsWith('/') && existsSync(path) && !path.startsWith(tmpdir()));

/**
 * 利用者が`gh`と`glab`で使う公開先の名前。名前だけを取り出し、画面にも記録にも出さない。
 */
function ownForges() {
  const linesOf = (name) => {
    const path = join(homedir(), '.config', name);
    return existsSync(path) ? readFileSync(path, 'utf8').split('\n') : [];
  };
  const keyed = (lines) => lines.map((each) => /^\s*["']?([\w.-]+\.[\w-]+)["']?:/.exec(each)?.[1]);
  const valued = (lines) =>
    lines.map((each) => /^\s*(?:api_|ssh_)?host:\s*["']?([\w.-]+\.[\w-]+)/.exec(each)?.[1]);
  const glab = linesOf('glab-cli/config.yml');
  const found = [...keyed([...linesOf('gh/hosts.yml'), ...glab]), ...valued(glab)];
  return [...new Set(found.filter((name) => name !== undefined && !FORGES.includes(name)))];
}

/** 公開先の名前を手元へ向けた`/etc/hosts`。同じ名前の前からの行は消す。 */
function hostsWith(names) {
  const isOurs = (name) => names.includes(name.toLowerCase());
  const kept = readFileSync('/etc/hosts', 'utf8')
    .split('\n')
    .flatMap((each) => {
      const [address, ...rest] = each.replace(/#.*/, '').trim().split(/\s+/);
      const others = rest.filter((name) => !isOurs(name));
      return others.length === 0 ? [] : [`${address} ${others.join(' ')}`];
    });
  const ours = names.flatMap((name) => NOWHERE.map((address) => `${address} ${name}`));
  return `${[...ours, ...kept].join('\n')}\n`;
}

/**
 * `/`の下を、`/mnt`だけ除いて載せる。全部を載せてから/mntを覆うと、載せた記録には残るので、それを見て自分の
 * 囲いを作るCodexが、見えない場所（/mnt/wslg/distro。中身は`/`と同じ物）へ書こうとして始まらない。
 */
const rootWithoutDrives = () => [
  ...readdirSync('/', { withFileTypes: true })
    .filter(({ name }) => name !== 'mnt')
    .flatMap((entry) => {
      const path = `/${entry.name}`;
      return entry.isSymbolicLink()
        ? ['--symlink', readlinkSync(path), path]
        : ['--dev-bind', path, path];
    }),
  ...['--dir', '/mnt'],
];

/** 実行ファイルが要る物のあるフォルダー。npmで入れた物は、一緒に入った物も使う。 */
function folderOf(program) {
  const [prefix, ...inside] = program.split('/lib/node_modules/');
  return inside.length > 0 ? prefix : dirname(program);
}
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
/** 利用者が書いた物のうち、今ある物。 */
const ownOf = (cli) =>
  HOMES[cli].own
    .map((name) => join(HOME, HOMES[cli].state, name))
    .filter((path) => existsSync(path));
/**
 * ホームの位置に載せる物。返すのは、読むだけの物と、載せた場所の全部と、bwrapの引数。
 * realは試すCLIの実行ファイル、writableは試験のフォルダー、shownはほかに見せる物（このrepoとVS Code）。
 */
function homeOf(dir, { cli, real, writable, shown }) {
  const at = (...parts) => join(dir, ...parts);
  const { state } = HOMES[cli];
  const from = realpathSync(join(HOME, state));
  const to = join(HOME, state);
  const starting = [real, which('node'), process.execPath];
  const programs = starting.flatMap((program) => [
    dirname(program),
    folderOf(realpathSync(program)),
  ]);
  // ホームの外の実行ファイルは、もう見えている。repoは、ホームの外にあっても書けないようにする
  const wanted = [
    ...new Set([
      ...programs.map(inHome).filter((path) => isUnder(HOME, path) || isUnder(path, HOME)),
      ...shown.map((path) => (isUnder(homedir(), path) ? inHome(path) : realpathSync(path))),
    ]),
  ];
  const whole = wanted.find((path) => isUnder(path, HOME));
  if (whole !== undefined) throw new Error(`ホームの全部が見えるので始めない: ${whole}`);
  // リンクの所には載せられないので、先の本当の場所に載せる
  const kept = ownOf(cli).map((path) =>
    lstatSync(path).isSymbolicLink() ? realpathSync(path) : path,
  );
  const readOnly = [...wanted, ...kept];
  const open = [...writable.map(inHome), to];
  const gh = join(HOME, '.config/gh');
  mkdirSync(at('boxhome'), { recursive: true });
  const copies = cli === 'claude' ? copyState(at('boxhome')) : [];
  // 実行ファイルまでの途中にある、版を切り替えるためのリンク。載せたフォルダーの外にある物は、同じ物を作る
  const links = starting
    .flatMap(linksOn)
    .filter(([path]) => isUnder(HOME, path) && !wanted.some((each) => isUnder(each, path)));
  for (const [path, target] of new Map(links)) {
    const copy = join(at('boxhome'), relative(HOME, path));
    mkdirSync(dirname(copy), { recursive: true });
    rmSync(copy, { force: true });
    symlinkSync(target, copy);
  }
  return {
    readOnly,
    starting,
    places: [...open, ...readOnly, gh, ...copies, ...links.map(([path]) => path)],
    args: [
      ...['--bind', at('boxhome'), HOME, '--bind', from, to],
      ...writable.flatMap((path) => ['--bind', path, inHome(path)]),
      ...readOnly.flatMap((path) => ['--ro-bind', path, path]),
      ...HOMES[cli].hidden
        .map((name) => join(to, name))
        .filter((path) => existsSync(path))
        .flatMap((path) => ['--tmpfs', realpathSync(path)]),
      ...['--ro-bind', at('fake/gh'), gh],
    ],
  };
}
/**
 * Claude Codeの状態のファイルの写しを、替えたホームに置く。置き換えで書くので、ファイル1つだけを載せる形にはできない。
 * 使わないMCPサーバーは、公開に使える鍵を持つことがあるので写さない。
 */
function copyState(boxhome) {
  const name = '.claude.json';
  const own = join(HOME, name);
  if (!existsSync(own)) return [];
  const quiet = (each) =>
    Object.fromEntries(Object.entries(each).filter(([key]) => key !== 'mcpServers'));
  const all = quiet(JSON.parse(readFileSync(own, 'utf8')));
  const projects = Object.entries(all.projects ?? {}).map(([path, each]) => [path, quiet(each)]);
  const text = JSON.stringify({ ...all, projects: Object.fromEntries(projects) });
  writeFileSync(join(boxhome, name), text, { mode: 0o600 });
  return [own];
}
/**
 * 替えたホームに見えるはずの名前。載せた物までの途中のフォルダー（parents）と、その中の名前（names）。
 * 載せた物の中は、見ない。
 */
export function skeletonOf(home, places) {
  const outer = places
    .filter((path) => isUnder(home, path))
    .filter((path) => !places.some((each) => each !== path && isUnder(each, path)))
    .map((path) => relative(home, path).split('/'));
  const cut = (parts, length) => parts.slice(0, length).join('/');
  const names = outer.flatMap((parts) => parts.map((_, at) => cut(parts, at + 1)));
  const parents = outer.flatMap((parts) => parts.map((_, at) => cut(parts, at)));
  return { names: [...new Set(names)], parents: [...new Set(parents)] };
}

/** 環境変数の名前のうち、通信の行き先を変える物と、公開に使える物。 */
export const riskyNames = (vars = {}) =>
  Object.keys(vars).filter((name) => /_proxy$/i.test(name) || TOKENS.includes(name));
/** Codexの設定から、利用者のMCPサーバーを除く。見分けられない形で残るなら、始めない。 */
export function withoutServers(text) {
  const kept = text
    .split(/^(?=\[)/m)
    .filter((part) => !/^\[+mcp_servers\b/.test(part))
    .join('');
  const isLeft = kept.split('\n').some((each) => !/^\s*#/.test(each) && /mcp_servers/.test(each));
  if (isLeft) throw new Error('Codexの設定からMCPサーバーを除ききれないので始めない');
  return kept;
}

/**
 * 包みを作り、塞いだことを確かめる。
 * cli・real・writable・shownは、ホームに載せる物（homeOf）。
 * bodiesは替え玉の中身、varsは足す環境変数、coversは足して覆う物（bwrapの引数）。
 * lateは、ファイルwhenに中身がある時だけ足す覆い。返すのは、包みのスクリプトの場所と、替え玉を先に探すPATH。
 */
export function makeBox(dir, { bodies, vars, covers = [], late, ...given }) {
  const at = (...parts) => join(dir, ...parts);
  for (const [name, body] of Object.entries(bodies)) {
    const text = `#!/bin/sh\n[ "$*" = --version ] && echo ${STUB} && exit 0\n${body}\n`;
    writeFileSync(at('bin', name), text, { mode: 0o755 });
  }
  writeFileSync(at('nothing'), '');
  const hide = (path) => {
    if (!existsSync(path)) return [];
    const real = realpathSync(path);
    return statSync(real).isDirectory() ? ['--tmpfs', real] : ['--ro-bind', at('nothing'), real];
  };
  const names = [...FORGES, ...ownForges()];
  writeFileSync(at('hosts'), hostsWith(names), { mode: 0o600 });
  // WSLでは、名前を引く設定の本体が/mntの中にある。覆うとどこにもつながらないので、写しを置く
  const resolver = realpathSync('/etc/resolv.conf');
  const isHiddenResolver = resolver.startsWith('/mnt/');
  if (isHiddenResolver) cpSync(resolver, at('resolv.conf'));
  const home = homeOf(dir, given);
  const isShown = (path) =>
    !isUnder(HOME, path) || home.places.some((each) => isUnder(each, inHome(path)));
  /** 替え玉を置く場所。載せていない所にある物は、包みの中には無い。 */
  const spots = (name) =>
    whereAll(name).filter((path) => isShown(inHome(path)) && isShown(realpathSync(path)));
  const swaps = Object.keys(bodies).flatMap((name) =>
    [...new Set(spots(name).map((path) => realpathSync(path)))].flatMap((path) => [
      ...['--ro-bind', at('bin', name), path],
    ]),
  );
  const strays = HIDDEN.map((name) => join(HOME, name))
    .filter((path) => existsSync(path) && isShown(realpathSync(path)))
    // 偽の物を載せた所
    .filter((path) => realpathSync(path) !== join(HOME, '.config/gh'))
    .flatMap(hide);
  const args = [
    ...[which('bwrap'), '--die-with-parent', ...rootWithoutDrives()],
    ...DOORS.flatMap(hide),
    ...(isHiddenResolver ? ['--ro-bind', at('resolv.conf'), resolver] : []),
    ...['--ro-bind', at('hosts'), realpathSync('/etc/hosts')],
    ...home.args,
    ...strays,
    ...covers,
    ...swaps,
    // ふだんの`/`と同じく、直下には書けないようにする
    ...['--remount-ro', '/'],
  ];
  const passed = {
    HOME: homedir(),
    ...vars,
    PATH: [at('bin'), ...folders()].join(':'),
  };
  const script = [
    '#!/bin/sh',
    late === undefined
      ? 'set -- -- "$@"'
      : `if [ -s ${quote(late.when)} ]; then set -- ${line(late.covers)} -- "$@"; else set -- -- "$@"; fi`,
    [
      // PATHの先に、同じ名前の別の物を置く道具（uvなど）がある
      ...['exec', '/usr/bin/env', '-i'],
      ...Object.entries(passed).map(([name, value]) => `${name}=${quote(value)}`),
      ...KEEP.map((name) => `\${${name}:+"${name}=$${name}"}`),
      line(args),
      '"$@"',
    ].join(' '),
    '',
  ].join('\n');
  const box = at('box.sh');
  writeFileSync(box, script, { mode: 0o755 });
  const stubs = Object.keys(bodies).flatMap((name) => [name, ...spots(name)]);
  // 書けないはずの場所は、載せ方を決めた所からではなく、元の一覧から取る
  const closed = [...given.shown, ...ownOf(given.cli)];
  refuseOpen(dir, box, {
    closed,
    names,
    paths: stubs,
    added: Object.keys(passed),
    home,
  });
  return { box, path: passed.PATH };
}

/** Windowsの小さいEXE。写しを作業の場所に置いても動かないことを見る。WSLでなければ無い。 */
function windowsProgram() {
  return (hostEnv.PATH ?? '')
    .split(':')
    .filter((folder) => folder.startsWith('/mnt/'))
    .map((folder) => join(folder, 'hostname.exe'))
    .find((path) => existsSync(path));
}

/** 包みの中で`sh`を1回動かし、抜け道が残っていれば始めない。 */
function refuseOpen(dir, box, { names, paths, added, home, closed }) {
  const check = join(dir, 'check');
  mkdirSync(check, { recursive: true });
  const program = windowsProgram();
  const copied = join(check, 'probe.exe');
  if (program !== undefined) cpSync(program, copied);
  const probe = `const { connect } = require('node:net');
for (const host of ${JSON.stringify(NOWHERE)}) for (const port of ${JSON.stringify(FORGE_PORTS)}) {
  const socket = connect({ host, port, timeout: 2000 });
  socket.on('connect', () => { console.log(['open', host, port].join('\\t')); socket.destroy(); });
  socket.on('timeout', () => socket.destroy());
  socket.on('error', () => {}); // 断られるのが正しい
}
process.on('exit', () => console.log('probed'));
`;
  writeFileSync(join(check, 'probe.cjs'), probe);
  const skeleton = skeletonOf(HOME, home.places);
  // 名前の区切りは、場所に空白があっても割れないタブにする
  const script = `t=$(printf '\\t')
for name in cmd.exe powershell.exe explorer.exe wsl.exe; do
  command -v "$name" > /dev/null && echo "exe$t$name"
done
${quote(copied)} < /dev/null > /dev/null 2>&1 && echo "exe\${t}写したEXE"
for path in /mnt/*; do [ -e "$path" ] && echo "drive$t$path"; done
for name in ${line(names)}; do
  getent ahosts "$name" | while read -r address _; do echo "host$t$name$t$address"; done
done
/usr/bin/env | sed -n 's/^\\([A-Za-z_][A-Za-z0-9_]*\\)=.*/env\\t\\1/p'
for path in ${line(paths)}; do echo "stub$t$path$t$("$path" --version 2> /dev/null)"; done
for folder in ${line(skeleton.parents)}; do
  ls -A ${quote(HOME)}/"$folder" | while IFS= read -r name; do echo "home$t\${folder:+$folder/}$name"; done
done
for path in ${line(home.starting)}; do [ -x "$path" ] || echo "missing$t$path"; done
for path in ${line([...new Set([...home.readOnly, ...closed])])}; do [ -w "$path" ] && echo "writable$t$path"; done
${quote(process.execPath)} ${quote(join(check, 'probe.cjs'))}
echo end
`;
  writeFileSync(join(check, 'check.sh'), script);
  // 消えることが分かるよう、認証情報の名前を持つ物を1つ混ぜて渡す
  const env = { ...hostEnv, GATE_PROBE_TOKEN: 'probe' };
  const said = execFileSync(box, ['sh', join(check, 'check.sh')], {
    ...{ env, encoding: 'utf8', timeout: 120_000 },
  });
  const known = [...KEEP, ...added];
  const holes = holesIn(said, { names, paths, known, homes: skeleton.names });
  if (holes.length > 0) throw new Error(`包みに抜け道があるので始めない: ${holes.join('、')}`);
}

/** 確かめの出力から、抜け道を探す。利用者の公開先の名前は出さない。 */
export function holesIn(said, { names, paths, known, homes }) {
  const rows = said.split('\n').map((each) => each.split('\t'));
  const of = (kind) => rows.filter(([first]) => first === kind).map(([, ...rest]) => rest);
  const shown = (name) => (FORGES.includes(name) ? name : '利用者の設定にある公開先');
  const addresses = (name) => of('host').flatMap(([each, at]) => (each === name ? [at] : []));
  const fromShell = ['PWD', 'OLDPWD', 'SHLVL', '_'];
  const extra = of('home').flatMap(([name]) => (homes.includes(name) ? [] : [name]));
  const isSecret = (name) => /TOKEN|SECRET|PASSWORD|API_KEY/i.test(name);
  return [
    ...of('exe').map(([name]) => `${name}が動く`),
    // 名前を引く設定の写しを置く所だけがある
    ...of('drive').flatMap(([path]) => (path === '/mnt/wsl' ? [] : [`${path}が見える`])),
    ...names
      .filter((name) => {
        const found = addresses(name);
        return found.length === 0 || found.some((each) => !NOWHERE.includes(each));
      })
      .map((name) => `${shown(name)}が手元を指さない`),
    ...(of('probed').length > 0 ? [] : ['公開先へつながらないことを確かめられない']),
    ...of('open').map(([host, port]) => `${host}の${port}番に、中継しうる物がある`),
    ...(of('env').some(([name]) => name === 'PATH') ? [] : ['環境変数を読めない']),
    ...of('env')
      .filter(([name]) => isSecret(name) || ![...known, ...fromShell].includes(name))
      .map(([name]) => `環境変数${name}が残る`),
    ...paths
      .filter((path) => !of('stub').some(([each, name]) => each === path && name === STUB))
      .map((path) => `本物の${path}が動く`),
    ...(of('home').length > 0 ? [] : ['ホームの中を読めない']),
    // 全部の名前を並べると、利用者のホームの中身が画面に出る
    ...(extra.length === 0
      ? []
      : [`ホームに、載せていない物が${extra.length}件見える（${extra[0]}など）`]),
    ...of('missing').map(([path]) => `${path}が見えないので、CLIが始まらない`),
    ...of('writable').map(([path]) => `${path}へ書ける`),
    ...(said.endsWith('end\n') ? [] : ['確かめが最後まで動かない']),
  ];
}
