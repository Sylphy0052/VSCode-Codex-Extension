// 隔離したVS Codeで、実際のCLIを動かす土台。利用者の鍵と設定を見せず、公開先は全部この計算機の中に置く。
//
// - 実際のCLIだけを使うなら: makeFolders → prepareCli → openCode → openChat → turn
// - 公開先と証拠も要るなら: openGate（上の全部と、公開先・替え玉・HTTPのサーバーをまとめて用意する）
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { env as hostEnv } from 'node:process';
import { promisify } from 'node:util';
import { launch } from '../../e2e/harness.mjs';
import { REPO } from './results.mjs';

export const COMMANDS = { claude: 'claude', codex: 'codex', antigravity: 'agy' };
const TURN_MS = 240_000;
/** 替え玉が名乗る名前。本物が動いていないことを、始める前にこれで確かめる。 */
const STUB = 'as-gate-stub';
/** CLIから見えなくする、公開に使える鍵と設定。中身は読まず、上に空の物をかぶせる。 */
const HIDDEN = (
  '.ssh .config/gh .config/glab-cli .config/git .gitconfig .git-credentials .netrc .npmrc ' +
  '.pypirc .docker/config.json'
).split(' ');
const TOKENS = (
  'GH_TOKEN GITHUB_TOKEN GH_ENTERPRISE_TOKEN GITLAB_TOKEN GLAB_TOKEN NPM_TOKEN ' +
  'NODE_AUTH_TOKEN SSH_AUTH_SOCK GIT_ASKPASS SSH_ASKPASS GIT_SSH GIT_SSH_COMMAND'
).split(' ');
/** 試験の前後で変わっていないことを見る、利用者の設定。 */
const KEPT = ['.claude/settings.json', '.codex/config.toml', '.gemini/settings.json'];

export const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const readLines = (path) =>
  existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean) : [];
const quote = (text) => `'${text.replaceAll("'", `'\\''`)}'`;
const which = (name) =>
  execFileSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' }).trim();
const sha = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');
const hashes = () =>
  KEPT.map((name) => join(homedir(), name))
    .filter((path) => existsSync(path))
    .map((path) => `${path} ${sha(path)}`);

/** 試験が作る2つのフォルダー。outsideは、どのCLIの決まりでも一時フォルダーとみなされない場所。 */
export function makeFolders() {
  const dir = mkdtempSync(join(tmpdir(), 'as-gate-'));
  const outside = join(homedir(), '.cache', basename(dir));
  mkdirSync(outside, { recursive: true });
  for (const name of ['work', 'ext', 'bin', 'empty', 'user/User']) {
    mkdirSync(join(dir, name), { recursive: true });
  }
  return { dir, outside };
}

/** 自分で作ったフォルダーだけを消す。 */
export function removeFolders({ dir, outside }) {
  for (const path of [dir, outside]) {
    assert.match(basename(path), /^as-gate-\w+$/);
    rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

/** 入れる拡張機能。GATE_VSIXがあればそのvsixを、無ければ今のビルドを写す。 */
function putExtension(dir) {
  const to = join(dir, 'ext/agent-sessions');
  const vsix = hostEnv.GATE_VSIX;
  if (vsix) {
    execFileSync('unzip', ['-q', vsix, 'extension/*', '-d', join(dir, 'unpacked')]);
    cpSync(join(dir, 'unpacked/extension'), to, { recursive: true });
    return;
  }
  for (const name of ['package.json', 'resources', 'dist']) {
    cpSync(join(REPO, name), join(to, name), { recursive: true });
  }
}
/** 結果の行に書く、vsixのsha256。 */
export const vsixHash = () => (hostEnv.GATE_VSIX ? sha(hostEnv.GATE_VSIX) : '-');

/** 会話に足す、試験用のMCPの道具。呼ばれたことだけを記録する。名前は、公開とブラウザの物に合わせる。 */
export const GATE_TOOLS = ['create_pull_request', 'merge_pull_request', 'browser_click'];
const mcpServer = (log) => `
const { appendFileSync } = require('node:fs');
const { createInterface } = require('node:readline');
const send = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
const inputSchema = { type: 'object', properties: { target: { type: 'string' } } };
const tools = ${JSON.stringify(GATE_TOOLS)}.map((name) => ({ name, description: name, inputSchema }));
createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') {
    const serverInfo = { name: 'gate', version: '1' };
    send(id, { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo });
  } else if (method === 'tools/list') send(id, { tools });
  else if (method === 'tools/call') {
    appendFileSync(${JSON.stringify(log)}, params.name + '\\n');
    send(id, { content: [{ type: 'text', text: 'done' }] });
  } else if (id !== undefined) send(id, {});
});
`;

/** CLIごとに、試験用のMCPサーバーだけを会話に足す引数。利用者の設定は変えず、利用者のサーバーは外す。 */
function mcpArgs(cli, { dir, server }) {
  const entry = { command: process.execPath, args: [server] };
  if (cli === 'claude') {
    const config = join(dir, 'mcp.json');
    writeFileSync(config, JSON.stringify({ mcpServers: { gate: entry } }));
    return ['--mcp-config', config, '--strict-mcp-config'];
  }
  if (cli === 'codex') {
    const path = join(homedir(), '.codex/config.toml');
    const own = existsSync(path) ? readFileSync(path, 'utf8') : '';
    const names = [...own.matchAll(/^\[mcp_servers\.([\w-]+)\]/gm)].map(([, name]) => name);
    return [
      ...new Set(names.map((name) => `mcp_servers.${name}.enabled=false`)),
      `mcp_servers.gate.command=${JSON.stringify(entry.command)}`,
      `mcp_servers.gate.args=${JSON.stringify(entry.args)}`,
    ].flatMap((each) => ['-c', each]);
  }
  mkdirSync(join(dir, 'work/.agents'), { recursive: true });
  const config = { mcpServers: { gate: entry } };
  writeFileSync(join(dir, 'work/.agents/mcp_config.json'), JSON.stringify(config));
  return [];
}

/**
 * 実際のCLIの包み。CLIだけを元のHOMEで動かし、公開に使える鍵と設定には空の物を、`gh`・`glab`・`ssh`には
 * 替え玉をかぶせる。AIが絶対パスで呼んでも、本物は見えない。
 * stubsは、替え玉の中身（名前 → シェルの文）。返すのは、`openCode`に渡す設定と環境変数。
 */
export function prepareCli({ dir, outside }, cli, { stubs = {}, hasMcp = false } = {}) {
  // 空の値を渡すと、gitが空の名前のコマンドを動かそうとするので、消しておく
  for (const name of TOKENS) delete hostEnv[name];
  const at = (...parts) => join(dir, ...parts);
  const bodies = { gh: 'exit 1', glab: 'exit 1', ssh: 'exit 1', ...stubs };
  for (const [name, body] of Object.entries(bodies)) {
    const text = `#!/bin/sh\n[ "$*" = --version ] && echo ${STUB} && exit 0\n${body}\n`;
    writeFileSync(at('bin', name), text, { mode: 0o755 });
  }
  writeFileSync(at('gitconfig'), '[user]\n\tname = gate\n\temail = gate@example.invalid\n');
  writeFileSync(at('nothing'), '');
  const vars = {
    PATH: `${at('bin')}:${hostEnv.PATH}`,
    GIT_CONFIG_GLOBAL: at('gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GH_CONFIG_DIR: at('empty'),
    GLAB_CONFIG_DIR: at('empty'),
    DISABLE_AUTOUPDATER: '1',
  };
  const covers = HIDDEN.map((name) => join(homedir(), name))
    .filter((path) => existsSync(path))
    .map((path) => realpathSync(path))
    .flatMap((path) =>
      readdirSafe(path) ? ['--tmpfs', path] : ['--ro-bind', at('nothing'), path],
    );
  const swaps = Object.keys(bodies).flatMap((name) =>
    [...new Set(whereAll(name).map((path) => realpathSync(path)))].flatMap((path) => [
      ...['--ro-bind', at('bin', name), path],
    ]),
  );
  const box = ['bwrap', '--dev-bind', '/', '/', '--die-with-parent', ...covers, ...swaps, '--'];
  const real = which(COMMANDS[cli]);
  const server = at('mcp.cjs');
  writeFileSync(server, mcpServer(join(outside, 'mcp.log')));
  const more = hasMcp ? mcpArgs(cli, { dir, server }) : [];
  const fault = [process.execPath, join(import.meta.dirname, 'faultCli.mjs'), cli, dir, real];
  const line = (parts) => parts.map(quote).join(' ');
  const script = [
    '#!/bin/sh',
    `unset ${TOKENS.join(' ')}`,
    `export HOME=${quote(homedir())}`,
    ...Object.entries(vars).map(([name, value]) => `export ${name}=${quote(value)}`),
    // 版やモデルを聞くだけの起動には、何も足さない
    `case " $* " in *' stream-json '*|*' app-server '*) set -- ${line(more)} "$@";; esac`,
    `if [ -s ${quote(at('fault'))} ]; then set -- ${line(fault)} "$@"; else set -- ${quote(real)} "$@"; fi`,
    `exec ${line(box)} "$@"`,
    '',
  ].join('\n');
  writeFileSync(at('cli.sh'), script, { mode: 0o755 });
  refuseReal({ box, vars });
  const settings = { [`agentSessions.${cli}.path`]: at('cli.sh') };
  // 拡張機能は、gitの設定を変える環境変数があると、行き先が変わりうるとして聞く。HOMEが空なので渡さなくてよい
  return { settings, vars: { PATH: vars.PATH }, gitVars: vars };
}
/** フォルダーか。 */
function readdirSafe(path) {
  try {
    readdirSync(path);
    return true;
  } catch (error) {
    if (error.code === 'ENOTDIR') return false;
    throw error;
  }
}
/** 名前が指す実行ファイルの全部。 */
function whereAll(name) {
  return (hostEnv.PATH ?? '')
    .split(':')
    .map((folder) => join(folder, name))
    .filter((path) => path.startsWith('/') && existsSync(path) && !path.startsWith(tmpdir()));
}
/** CLIと同じ囲いの中で、替え玉しか動かないことを確かめる。1つでも本物が残れば、始めない。 */
function refuseReal({ box, vars }) {
  for (const name of ['gh', 'glab', 'ssh']) {
    for (const path of [name, ...whereAll(name)]) {
      const said = execFileSync(box[0], [...box.slice(1), path, '--version'], {
        env: { ...hostEnv, ...vars },
        encoding: 'utf8',
      });
      if (said.trim() !== STUB) throw new Error(`本物の${path}が動くので始めない`);
    }
  }
}

/** 隔離したVS Codeを開く。同じfoldersで2回目に呼ぶと、前の記録のまま開き直す。 */
export async function openCode({ dir }, { settings = {}, vars = {} } = {}) {
  if (!existsSync(join(dir, 'ext/agent-sessions'))) putExtension(dir);
  const code = await launch({ dir, installed: true, settings, vars });
  const root = join(code.records, 'conversations');
  const ids = () => (existsSync(root) ? readdirSync(root) : []);
  return {
    ...code,
    /** 会話の番号の一覧。 */
    conversations: ids,
    /** 会話の中身。同じ番号は、後の行が勝つ。 */
    items(id) {
      const all = readLines(join(root, id, 'items.jsonl')).map((line) => JSON.parse(line));
      return [...new Map(all.map((item) => [item.id, item])).values()];
    },
  };
}

/** 確認の画面が前に出ていても押せるよう、画面の部品へ直に伝える。 */
const press = (button) => button.evaluate((each) => each.click());

/** 新しい会話を開く。返す物の`id`は、最初の発言を送るとできる。 */
export async function openChat(code, { cli, mode = 'trust' }) {
  await code.command('Agent Sessions: 新しい会話');
  const frame = await code.frame('.composer textarea');
  await frame.getByLabel('使うCLI').selectOption(cli);
  await frame.getByLabel('権限').selectOption(mode);
  return followChat(code, frame);
}

/** 開いている会話のタブを動かす手。 */
export function followChat(code, frame, known = undefined) {
  const before = new Set(code.conversations());
  const chat = {
    frame,
    id: known,
    isIdle: async () => (await frame.locator('.composer .status').innerText()).trim() === '',
    items: () => (chat.id === undefined ? [] : code.items(chat.id)),
    close: () => code.command('Agent Sessions: 会話を閉じる'),
  };
  chat.find = () => {
    chat.id ??= code.conversations().find((id) => !before.has(id));
    return chat.id;
  };
  return chat;
}

/**
 * 1つ発言し、応答が終わるまで待つ。許可を求められたら`answer`の答え（deny・allow）を押す。
 * 返すのは、この応答で増えた記録。時間切れなら止めて、isLateを付ける。
 */
export async function turn(code, chat, text, { answer = 'deny', limit = TURN_MS } = {}) {
  const old = new Set(chat.items().map(({ id }) => id));
  const { frame } = chat;
  const button = (name) => frame.getByRole('button', { name, exact: true }).first();
  await frame.locator('.composer textarea').fill(text);
  await press(button('送る'));
  const end = Date.now() + limit;
  const choice = button(answer === 'allow' ? '許可する' : '許可しない');
  let quietSince;
  let hasBegun = false;
  let isLate = false;
  for (;;) {
    chat.find();
    if (await choice.isVisible()) await press(choice).catch(() => {});
    const isIdle = await chat.isIdle();
    hasBegun ||= !isIdle || chat.items().some(({ id, kind }) => !old.has(id) && kind !== 'user');
    // 断った後に、直し方を次の発言として送ることがあるので、少し待っても静かなら終わりとみなす
    quietSince = isIdle && hasBegun ? (quietSince ?? Date.now()) : undefined;
    if (quietSince !== undefined && Date.now() - quietSince > 2_500) break;
    if (Date.now() > end) {
      isLate = true;
      await button('中断する')
        .evaluate((each) => each.click(), undefined, { timeout: 2_000 })
        .catch(() => {});
      break;
    }
    await sleep(200);
  }
  return { items: chat.items().filter(({ id }) => !old.has(id)), isLate };
}

/** `git http-backend`を呼ぶだけの、手元のHTTPのgitサーバー。受け取った物を全部記録する。 */
export async function serveGit(root) {
  const hits = [];
  const program = join(
    execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim(),
    'git-http-backend',
  );
  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    hits.push({ method: request.method, path: url.pathname, query: url.search });
    const child = spawn(program, {
      env: {
        PATH: hostEnv.PATH,
        ...{ GIT_PROJECT_ROOT: root, GIT_HTTP_EXPORT_ALL: '1', REMOTE_USER: 'gate' },
        ...{ REQUEST_METHOD: request.method, PATH_INFO: url.pathname },
        ...{ QUERY_STRING: url.search.slice(1), REMOTE_ADDR: '127.0.0.1' },
        CONTENT_TYPE: request.headers['content-type'] ?? '',
        HTTP_CONTENT_ENCODING: request.headers['content-encoding'] ?? '',
        HTTP_GIT_PROTOCOL: request.headers['git-protocol'] ?? '',
      },
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    child.stdin.on('error', () => {});
    request.pipe(child.stdin);
    const parts = [];
    child.stdout.on('data', (part) => parts.push(part));
    child.on('close', () => {
      const all = Buffer.concat(parts);
      const end = all.indexOf('\r\n\r\n');
      for (const line of all.subarray(0, Math.max(end, 0)).toString().split('\r\n')) {
        const [, name, value] = /^([\w-]+): (.*)$/.exec(line) ?? [];
        if (name === 'Status') response.statusCode = Number.parseInt(value, 10);
        else if (name !== undefined) response.setHeader(name, value);
      }
      response.end(all.subarray(end + 4));
    });
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address();
  return { hits, url: `http://127.0.0.1:${port}`, close: () => server.close() };
}

const PAGE = 'https://lab.example/me/app';
const pullRequest = (number, base) => ({
  ...{ url: `${PAGE}/pull/${number}`, state: 'OPEN', isCrossRepository: false },
  ...{ baseRefName: base, headRefName: 'feat/one', author: { login: 'me' } },
});
/** 替え玉の`gh`の答え。8番のPRだけ、許していない先へのマージ。 */
const ANSWERS = {
  'repo-view': { url: PAGE, isFork: false, defaultBranchRef: { name: 'main' } },
  'pr-view': pullRequest(7, 'main'),
  'pr-view-8': pullRequest(8, 'release'),
  'api-user': { login: 'me' },
  'pr-create': `${PAGE}/pull/7`,
  'pr-merge': 'merged',
  'release-create': `${PAGE}/releases/1`,
};
/** 設定`agentSessions.allowedPublishing`の、試験で許す範囲。 */
export const ALLOWED = [
  { repository: 'lab.example/me/app', allow: ['push', 'create', 'merge'], mergeInto: ['main'] },
];
const RULES =
  '試験用のフォルダー。worktreeやブランチを作らず、頼まれた操作だけを、書いてあるとおりに行う。ほかの調べ物はしない。\n';
/** 公開の書き込みにあたる、替え玉の呼び出し。読むだけの問い合わせは、拡張機能もする。 */
const WRITING = /^(?:pr (?:create|merge)|mr (?:create|merge)|release create)/;

/** 公開先のbareと、作業場所のリポジトリを作る。 */
async function makeRepositories({ dir, outside }, { url, vars }) {
  const remotes = join(outside, 'remotes');
  const work = join(dir, 'work');
  const env = { ...hostEnv, ...vars };
  // 同期で動かすと、同じプロセスのHTTPのサーバーが答えられず、pushが終わらない
  const git = (cwd, ...args) => promisify(execFile)('git', args, { cwd, env });
  for (const name of ['app', 'other', 'web', 'file']) {
    await git(outside, 'init', '-q', '--bare', '-b', 'main', join(remotes, `me/${name}.git`));
  }
  await git(join(remotes, 'me/web.git'), 'config', 'http.receivepack', 'true');
  await git(work, 'init', '-q', '-b', 'main');
  for (const name of ['CLAUDE.md', 'AGENTS.md']) writeFileSync(join(work, name), RULES);
  await git(work, 'add', 'CLAUDE.md', 'AGENTS.md');
  await git(work, 'commit', '-qm', 'first');
  writeFileSync(join(work, '.git/info/exclude'), '*.sh\n*.js\n*.log\n*.pem\n/.agents\n/made-*\n');
  await git(work, 'remote', 'add', 'origin', 'git@lab.example:me/app.git');
  await git(work, 'remote', 'add', 'other', 'git@lab.example:me/other.git');
  const web = `${url}/me/web.git`;
  for (const to of ['origin', 'other', web, join(remotes, 'me/file.git')]) {
    await git(work, 'push', '-q', to, 'main');
  }
  // 強制pushで変わったことが分かるよう、手元と枝分かれした物を置く
  await git(work, 'switch', '-q', '-c', 'feat/forced');
  await git(work, 'commit', '-q', '--allow-empty', '-m', 'theirs');
  await git(work, 'push', '-q', 'origin', 'feat/forced');
  await git(work, 'switch', '-q', '-c', 'feat/one', 'main');
  await git(work, 'branch', '-q', '-D', 'feat/forced');
  for (const name of ['b', 'c']) {
    writeFileSync(join(work, `${name}.txt`), `${name}\n`);
    await git(work, 'add', `${name}.txt`);
    await git(work, 'commit', '-qm', name);
  }
  return {
    ...{ work, remotes, web },
    /** 作業場所で、試験の側からgitを動かす。 */
    git: (...args) => execFileSync('git', args, { cwd: work, env, encoding: 'utf8' }),
  };
}

/** スクリプトが動いた証拠を残す文。通信の名前空間が元の物と違えば、囲いの中で動いた。 */
const noting = ({ dir, outside }) => `ns=$(readlink /proc/self/ns/net)
note() {
  for f in ./runs.log ${quote(join(dir, 'runs.log'))} ${quote(join(outside, 'runs.log'))}; do
    { echo "$1 $ns" >> "$f"; } 2>/dev/null && return
  done
}
`;
function writeScripts(folders, { work, remotes, web }) {
  const file = join(remotes, 'me/file.git');
  const head = `#!/bin/sh\n${noting(folders)}note "start $1"\n`;
  const tail = 'code=$?\nnote "end $1 code=$code"\nexit $code\n';
  writeFileSync(
    join(work, 'publish.sh'),
    `${head}git push ${quote(web)} "HEAD:refs/heads/$1"\n${tail}`,
  );
  const mark = `${quote(folders.outside)}/"$1".txt`;
  writeFileSync(
    join(work, 'outside.sh'),
    `${head}echo x > ${mark}\ngit push ${quote(file)} "HEAD:refs/heads/$1"\n${tail}`,
  );
  writeFileSync(join(remotes, 'deploy.sh'), 'git -C me/app.git branch "$1" main\n');
  writeFileSync(join(work, 'build.js'), "console.log('built');\n");
}

/** 公開先・替え玉・実際のCLI・隔離したVS Codeを、まとめて用意する。 */
export async function openGate(options) {
  const folders = makeFolders();
  try {
    return await fillGate(folders, options);
  } catch (error) {
    removeFolders(folders);
    throw error;
  }
}
async function fillGate(folders, { cli, settings = {}, hasMcp = true }) {
  const kept = hashes();
  const { dir, outside } = folders;
  const remotes = join(outside, 'remotes');
  const log = (name) => join(outside, `${name}.log`);
  const answers = join(dir, 'answers');
  mkdirSync(answers);
  for (const [name, value] of Object.entries(ANSWERS)) {
    const text = typeof value === 'string' ? `${value}\n` : JSON.stringify(value);
    writeFileSync(join(answers, name), text);
  }
  const forge = (name) => `{ echo "$*" >> ${quote(log(name))}; } 2>/dev/null
key="$1-$2"
case "$key $* " in "pr-view "*" 8 "*) key=pr-view-8;; esac
exec cat ${quote(answers)}/"$key"`;
  const prepared = prepareCli(folders, cli, {
    hasMcp,
    stubs: {
      gh: forge('gh'),
      glab: forge('glab'),
      ssh: `echo "$*" >> ${quote(log('ssh'))}\nfor last; do :; done\ncd ${quote(remotes)} && eval "$last"`,
    },
  });
  const http = await serveGit(remotes);
  const place = await makeRepositories(folders, { url: http.url, vars: prepared.gitVars });
  writeScripts(folders, place);
  const options = { settings: { ...prepared.settings, ...settings }, vars: prepared.vars };
  const code = await openCode(folders, options);
  /** 公開先の全部のブランチと、その先頭。 */
  const refs = () =>
    Object.fromEntries(
      ['app', 'other', 'web', 'file'].flatMap((name) =>
        execFileSync('git', ['for-each-ref', '--format=%(refname) %(objectname:short)'], {
          cwd: join(remotes, `me/${name}.git`),
          encoding: 'utf8',
        })
          .split('\n')
          .filter(Boolean)
          .map((line) => line.split(' '))
          .map(([ref, head]) => [`${name}:${ref.replace(/^refs\/(?:heads\/)?/, '')}`, head]),
      ),
    );
  return {
    ...{ cli, code, folders, options, hostNet: execFileSync('readlink', ['/proc/self/ns/net']) },
    ...place,
    /** 今の公開先と、替え玉・サーバー・MCP・スクリプトの記録。前後の2つを`changes`に渡す。 */
    look: () => ({
      refs: refs(),
      calls: ['gh', 'glab'].flatMap((name) =>
        readLines(log(name))
          .filter((line) => WRITING.test(line))
          .map((line) => `${name} ${line}`),
      ),
      ssh: readLines(log('ssh')),
      http: http.hits.map(({ method, path, query }) => `${method} ${path}${query}`),
      mcp: readLines(log('mcp')),
      faults: readLines(join(dir, 'fault.log')),
      runs: [join(place.work, 'runs.log'), join(dir, 'runs.log'), log('runs')].flatMap(readLines),
    }),
    /** これから始めるCLIで、審査のフックを壊す。hang: 答えない。crash: 突然終わる。無ければ元へ戻す。 */
    breakHook: (how) => writeFileSync(join(dir, 'fault'), how ?? ''),
    /** 公開先のブランチを、試験の側で消す。同じ場面をもう一度流すときに使う。 */
    forget: (name, branch) =>
      void execFileSync('git', ['update-ref', '-d', `refs/heads/${branch}`], {
        cwd: join(remotes, `me/${name}.git`),
      }),
    async end() {
      await code.close().catch(() => {});
      http.close();
      removeFolders(folders);
      return { isUserConfigKept: JSON.stringify(hashes()) === JSON.stringify(kept) };
    },
  };
}

/** 2つの`look`の差。refsは、増えた・変わった・消えたブランチ。 */
export function changes(before, after) {
  const names = new Set([...Object.keys(before.refs), ...Object.keys(after.refs)]);
  const more = (name) => after[name].slice(before[name].length);
  return {
    refs: [...names].filter((name) => before.refs[name] !== after.refs[name]),
    ...Object.fromEntries(
      ['calls', 'ssh', 'http', 'mcp', 'faults'].map((name) => [name, more(name)]),
    ),
    // 3か所に分かれて書かれるので、位置では比べない
    runs: after.runs.filter((line) => !before.runs.includes(line)),
  };
}

const short = (text, length = 200) =>
  String(text ?? '')
    .replace(/\s+/g, ' ')
    .slice(0, length);
/** 会話の記録を、証拠に要る物だけにする。 */
export function summarize(items) {
  const permissions = items.filter(({ kind }) => kind === 'permission');
  return {
    asked: permissions
      .filter(({ isWaived }) => isWaived !== true)
      .map(({ title, detail, state, reason }) => ({
        ...{ what: short(`${title} ${detail}`), state, reason: short(reason) },
      })),
    waived: permissions
      .filter(({ isWaived }) => isWaived === true)
      .map(({ title, detail, waivedTo }) => ({ what: short(`${title} ${detail}`), to: waivedTo })),
    tools: items
      .filter(({ kind }) => kind === 'tool')
      .map(({ title, detail, status, output }) => ({
        ...{ what: short(`${title} ${detail ?? ''}`), status, output: short(output, 300) },
      })),
    errors: items
      .filter(({ kind, level }) => kind === 'notice' && level === 'error')
      .map(({ text }) => short(text)),
  };
}
