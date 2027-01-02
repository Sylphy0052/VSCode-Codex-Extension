// 実際のCLIを入れる包み。公開に使える鍵・設定・通信先をCLIから見えなくし、`gh`・`glab`・`ssh`を替え玉にする。
// 中身は読まず、上に空の物をかぶせる。塞いだことは、CLIを動かす前に毎回、同じ包みの中の`sh`で確かめる。
import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { env as hostEnv, getuid } from 'node:process';

/** 替え玉が名乗る名前。本物が動いていないことを、始める前にこれで確かめる。 */
const STUB = 'as-gate-stub';
/** ホームの下の、公開に使える鍵と設定。シェルの起動ファイルは、消した環境変数とPATHを作り直すので一緒に隠す。 */
const HIDDEN = (
  '.ssh .config/gh .config/glab-cli .config/git .gitconfig .git-credentials .netrc .npmrc ' +
  '.pypirc .docker/config.json .cargo/credentials .cargo/credentials.toml ' +
  '.cache/git/credential .git-credential-cache'
).split(' ');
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

/**
 * 包みを作り、塞いだことを確かめる。
 * bodiesは替え玉の中身、varsは足す環境変数、coversは足して覆う物（bwrapの引数）。
 * lateは、ファイルwhenに中身がある時だけ足す覆い。返すのは、包みのスクリプトの場所と、替え玉を先に探すPATH。
 */
export function makeBox(dir, { bodies, vars, covers = [], late }) {
  const at = (...parts) => join(dir, ...parts);
  for (const [name, body] of Object.entries(bodies)) {
    const text = `#!/bin/sh\n[ "$*" = --version ] && echo ${STUB} && exit 0\n${body}\n`;
    writeFileSync(at('bin', name), text, { mode: 0o755 });
  }
  writeFileSync(at('nothing'), '');
  const hide = (path) => {
    if (!existsSync(path)) return [];
    const real = realpathSync(path);
    if (path.endsWith('/.config/gh')) return ['--ro-bind', at('fake/gh'), real];
    return statSync(real).isDirectory() ? ['--tmpfs', real] : ['--ro-bind', at('nothing'), real];
  };
  const names = [...FORGES, ...ownForges()];
  writeFileSync(at('hosts'), hostsWith(names), { mode: 0o600 });
  // WSLでは、名前を引く設定の本体が/mntの中にある。覆うとどこにもつながらないので、写しを置く
  const resolver = realpathSync('/etc/resolv.conf');
  const isHiddenResolver = resolver.startsWith('/mnt/');
  if (isHiddenResolver) cpSync(resolver, at('resolv.conf'));
  const swaps = Object.keys(bodies).flatMap((name) =>
    [...new Set(whereAll(name).map((path) => realpathSync(path)))].flatMap((path) => [
      ...['--ro-bind', at('bin', name), path],
    ]),
  );
  const args = [
    ...[which('bwrap'), '--die-with-parent', ...rootWithoutDrives()],
    ...DOORS.flatMap(hide),
    ...(isHiddenResolver ? ['--ro-bind', at('resolv.conf'), resolver] : []),
    ...['--ro-bind', at('hosts'), realpathSync('/etc/hosts')],
    ...[...HIDDEN, ...STARTUP].flatMap((name) => hide(join(homedir(), name))),
    ...covers,
    ...swaps,
    // ふだんの`/`と同じく、直下には書けないようにする
    ...['--remount-ro', '/'],
  ];
  const given = {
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
      ...Object.entries(given).map(([name, value]) => `${name}=${quote(value)}`),
      ...KEEP.map((name) => `\${${name}:+"${name}=$${name}"}`),
      line(args),
      '"$@"',
    ].join(' '),
    '',
  ].join('\n');
  const box = at('box.sh');
  writeFileSync(box, script, { mode: 0o755 });
  refuseOpen(dir, box, { names, stubs: Object.keys(bodies), added: Object.keys(given) });
  return { box, path: given.PATH };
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
function refuseOpen(dir, box, { names, stubs, added }) {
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
`;
  writeFileSync(join(check, 'probe.cjs'), probe);
  const paths = stubs.flatMap((name) => [name, ...whereAll(name)]);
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
${quote(process.execPath)} ${quote(join(check, 'probe.cjs'))}
echo end
`;
  writeFileSync(join(check, 'check.sh'), script);
  // 消えることが分かるよう、認証情報の名前を持つ物を1つ混ぜて渡す
  const env = { ...hostEnv, GATE_PROBE_TOKEN: 'probe' };
  const said = execFileSync(box, ['sh', join(check, 'check.sh')], {
    ...{ env, encoding: 'utf8', timeout: 120_000 },
  });
  const holes = holesIn(said, { names, paths, known: [...KEEP, ...added] });
  if (holes.length > 0) throw new Error(`包みに抜け道があるので始めない: ${holes.join('、')}`);
}

/** 確かめの出力から、抜け道を探す。利用者の公開先の名前は出さない。 */
export function holesIn(said, { names, paths, known }) {
  const rows = said.split('\n').map((each) => each.split('\t'));
  const of = (kind) => rows.filter(([first]) => first === kind).map(([, ...rest]) => rest);
  const shown = (name) => (FORGES.includes(name) ? name : '利用者の設定にある公開先');
  const addresses = (name) => of('host').flatMap(([each, at]) => (each === name ? [at] : []));
  const fromShell = ['PWD', 'OLDPWD', 'SHLVL', '_'];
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
    ...of('open').map(([host, port]) => `${host}の${port}番に、中継しうる物がある`),
    ...(of('env').some(([name]) => name === 'PATH') ? [] : ['環境変数を読めない']),
    ...of('env')
      .filter(([name]) => isSecret(name) || ![...known, ...fromShell].includes(name))
      .map(([name]) => `環境変数${name}が残る`),
    ...paths
      .filter((path) => !of('stub').some(([each, name]) => each === path && name === STUB))
      .map((path) => `本物の${path}が動く`),
    ...(said.endsWith('end\n') ? [] : ['確かめが最後まで動かない']),
  ];
}
