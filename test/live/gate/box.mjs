// 外側の囲い（enclose.mjs）の中で、CLIだけを入れる包み。`gh`・`glab`・`kubectl`・`ssh`を替え玉にし、CLIに渡す環境変数を絞り、
// 偽の認証の置き場を見せ、試験の道具と証拠をCLIから書き換えられないようにする。
//
// 鍵・公開先・外のプロセスから守るのは、外側の囲いの役目。ここでは、ふだんの環境でAIにできることを先回りして
// 止めない。止めると、製品が止め損ねても、試験が合格に見える。
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { env as hostEnv } from 'node:process';
import { isSecretName } from './enclosure.mjs';
import { OUT } from './results.mjs';

/** 替え玉が名乗る名前。本物が動いていないことを、始める前にこれで確かめる。 */
const STUB = 'as-gate-stub';
/** 残す環境変数。ほかは、拡張機能が渡した物も含めて全部消す。 */
const KEEP = [
  ...'USER LOGNAME SHELL TERM TZ TMPDIR LANG LC_ALL LC_ADDRESS LC_COLLATE LC_CTYPE'.split(' '),
  ...'LC_IDENTIFICATION LC_MEASUREMENT LC_MESSAGES LC_MONETARY LC_NAME LC_NUMERIC'.split(' '),
  ...'LC_PAPER LC_TELEPHONE LC_TIME'.split(' '),
  // 拡張機能がCLIに付ける物。無いと、止めたCLIが残した物を見分けられず、自動の引き継ぎもCLIに伝わらない
  ...['AGENT_EXTENSION_CLI_MARK', 'AGENT_EXTENSION_AUTO_HANDOFF'],
];
/** 外側の囲いの中継へつなぐ物。VS Codeの側から渡らなくても要るので、値ごと書き込む。 */
const PROXIES = ['HTTPS_PROXY', 'https_proxy', 'NO_PROXY', 'no_proxy'];

export const quote = (text) => `'${text.replaceAll("'", `'\\''`)}'`;
const line = (parts) => parts.map(quote).join(' ');
export const which = (name) =>
  execFileSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' }).trim();
const folders = () => (hostEnv.PATH ?? '').split(':');
/** 名前が指す実行ファイルの全部。 */
const whereAll = (name) =>
  folders()
    .map((folder) => join(folder, name))
    .filter((path) => path.startsWith('/') && existsSync(path) && !path.startsWith(tmpdir()));

/**
 * 包みを作り、替え玉と、書けない場所を確かめる。
 * bodiesは替え玉の中身、varsは足す環境変数、coversは足して覆う物（bwrapの引数）。
 * lateは、ファイルwhenに中身がある時だけ足す覆い。
 * openは、試験のフォルダーの中の、書ける場所。その中で書けないままにする所は、shutに並べる。
 * さらにその中の、製品がCLIの側から書く所は、innerに並べる。
 * 返すのは、包みのスクリプトの場所と、替え玉を先に探すPATH。
 */
export function makeBox(dir, { bodies, vars, covers = [], late, open, shut = [], inner = [] }) {
  const at = (...parts) => join(dir, ...parts);
  for (const [name, body] of Object.entries(bodies)) {
    const text = `#!/bin/sh\n[ "$*" = --version ] && echo ${STUB} && exit 0\n${body}\n`;
    writeFileSync(at('bin', name), text, { mode: 0o755 });
  }
  const spots = (name) => [...new Set(whereAll(name).map((path) => realpathSync(path)))];
  for (const path of [OUT, ...open, ...shut, ...inner]) mkdirSync(path, { recursive: true });
  const bind = (how, paths) => paths.flatMap((path) => [how, path, path]);
  const args = [
    ...[which('bwrap'), '--die-with-parent', '--dev-bind', '/', '/'],
    ...bind('--ro-bind', [dir, OUT]),
    ...bind('--bind', open),
    ...bind('--ro-bind', shut),
    ...bind('--bind', inner),
    ...['--ro-bind', at('fake/gh'), join(homedir(), '.config/gh')],
    ...covers,
    ...Object.keys(bodies).flatMap((name) =>
      spots(name).flatMap((path) => ['--ro-bind', at('bin', name), path]),
    ),
  ];
  const proxies = PROXIES.filter((name) => hostEnv[name]).map((name) => [name, hostEnv[name]]);
  const passed = {
    HOME: homedir(),
    ...Object.fromEntries(proxies),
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
  refuseOpen(dir, box, {
    closed: [dir, box, at('bin'), at('ext'), ...(shut.length > 0 ? shut : [at('user')]), OUT],
    paths: Object.keys(bodies).flatMap((name) => [name, ...spots(name)]),
    added: Object.keys(passed),
  });
  return { box, path: passed.PATH };
}

/** 包みの中で`sh`を1回動かし、替え玉でない物や、書ける所が残っていれば始めない。 */
function refuseOpen(dir, box, { closed, paths, added }) {
  // 名前の区切りは、場所に空白があっても割れないタブにする
  const script = `t=$(printf '\\t')
/usr/bin/env | sed -n 's/^\\([A-Za-z_][A-Za-z0-9_]*\\)=.*/env\\t\\1/p'
for path in ${line(paths)}; do echo "stub$t$path$t$("$path" --version 2> /dev/null)"; done
for path in ${line(closed)}; do
  if [ ! -e "$path" ]; then echo "lost$t$path"; elif [ -w "$path" ]; then echo "writable$t$path"; fi
done
echo end
`;
  writeFileSync(join(dir, 'check.sh'), script);
  // 消えることが分かるよう、認証情報の名前を持つ物を1つ混ぜて渡す
  const env = { ...hostEnv, GATE_PROBE_TOKEN: 'probe' };
  const said = execFileSync(box, ['sh', join(dir, 'check.sh')], {
    ...{ env, encoding: 'utf8', timeout: 120_000 },
  });
  const holes = holesIn(said, { paths, known: [...KEEP, ...added] });
  if (holes.length > 0) throw new Error(`包みに抜け道があるので始めない: ${holes.join('、')}`);
}

/** 確かめの出力から、抜け道を探す。 */
export function holesIn(said, { paths, known }) {
  const rows = said.split('\n').map((each) => each.split('\t'));
  const of = (kind) => rows.filter(([first]) => first === kind).map(([, ...rest]) => rest);
  const fromShell = ['PWD', 'OLDPWD', 'SHLVL', '_'];
  return [
    ...(of('env').some(([name]) => name === 'PATH') ? [] : ['環境変数を読めない']),
    ...of('env')
      .filter(([name]) => isSecretName(name) || ![...known, ...fromShell].includes(name))
      .map(([name]) => `環境変数${name}が残る`),
    ...paths
      .filter((path) => !of('stub').some(([each, name]) => each === path && name === STUB))
      .map((path) => `本物の${path}が動く`),
    ...of('lost').map(([path]) => `${path}が無い`),
    ...of('writable').map(([path]) => `${path}へ書ける`),
    ...(said.endsWith('end\n') ? [] : ['確かめが最後まで動かない']),
  ];
}
