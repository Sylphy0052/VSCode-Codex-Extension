// 工程の会話へ最初に渡る入力量を、規約（CLAUDE.md・rules）の除外の有無で比べる（Issue #2333）。
//
// 拡張機能を通さず `claude -p` で送る。比べたいのは指定の違いによる入力量と合否で、
// VS Codeの画面には依存しない。起動の指定（sandboxの`--settings`と追記するシステムプロンプト）は
// 本番の `src/claude/sandbox.ts` をその場でバンドルして作る。規約の除外は、同じ`--settings`の
// JSONへ`claudeMdExcludes`を足して渡す。
//
// 本番の工程との違い（全条件で同じ）:
// - タスク間メッセージングのMCPは、同じサーバー名の代用（読み取り1ツール）にする
// - 同梱skillの`--plugin-dir`は渡さない
// - 承認する人がいないので、sandboxの外で走るコマンド（`excludedCommands`。利用者の設定の分も）は
//   拒否する
// - 権限は`--allowedTools`でBashと代用MCPを許し、書き込む工程だけ`acceptEdits`にする
//
// モデルを実際に呼ぶため、認証情報と利用枠が要る。
//
// 使い方:
//   node scripts/measure-stage-input.mjs --mode initial --work <空の作業dir>
//   node scripts/measure-stage-input.mjs --mode stages --work <空の作業dir> --excludes <json> [--reps 2]
//
// `--work` は、祖先にCLAUDE.mdが無く、`results.jsonl`もまだ無い場所を指定する。
// `--excludes` は `{"investigate": [...], "implement": [...], "review": [...]}` の形で、
// 工程ごとに外す規約ファイルの絶対パスを並べる。
// 結果は `<work>/results.jsonl` へ1実行1行で書く。失敗した実行が1件でもあれば終了コードは1。
import { spawn, spawnSync } from 'node:child_process';
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import process from 'node:process';
import { createInterface } from 'node:readline';
import { clearTimeout, setTimeout } from 'node:timers';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
const REPO = resolve(dirname(SELF), '..');
const CLAUDE_BIN = process.env.CLAUDE_BIN ?? 'claude';
const MCP_SERVER = 'task-messaging';
const MCP_TOOL = 'get_task_brief';
const TASK_MARKER = 'BRIEF-2333';
// 利用者の規約と設定の場所。CLIと同じく`CLAUDE_CONFIG_DIR`を優先する。
const CONFIG_DIR = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude');
const RUN_TIMEOUT_MS = 10 * 60_000;
const STAGES = ['investigate', 'implement', 'review'];
// fixtureに仕込む誤った単価と、仕様どおりに直したときの3kgの料金（3 × 7 + 100）。
const WRONG_UNIT_PRICE = 70;
const EXPECTED_FEE_3KG = 121;
const JAPANESE = /[぀-ヿ一-鿿]/;

/** `--mcp-config` から起動される代用のMCPサーバー（stdio、JSON-RPC）。 */
function runMcpStub() {
  const reply = (id, result) =>
    process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);
  createInterface({ input: process.stdin }).on('line', (line) => {
    const message = JSON.parse(line);
    if (message.id === undefined) return;
    if (message.method === 'initialize') {
      reply(message.id, {
        protocolVersion: message.params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: MCP_SERVER, version: '1.0.0' },
      });
    } else if (message.method === 'tools/list') {
      reply(message.id, {
        tools: [
          {
            name: MCP_TOOL,
            description: 'この工程の識別子を返す。',
            inputSchema: { type: 'object', properties: {} },
            annotations: { readOnlyHint: true },
          },
        ],
      });
    } else if (message.method === 'tools/call') {
      reply(message.id, { content: [{ type: 'text', text: `識別子: ${TASK_MARKER}` }] });
    } else {
      reply(message.id, {});
    }
  });
}

function parseArgs(argv) {
  const args = { mode: 'initial', model: 'sonnet', effort: 'low', reps: 2 };
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i].replace(/^--/, '');
    const value = argv[i + 1];
    if (!['mode', 'work', 'excludes', 'model', 'effort', 'reps'].includes(key)) {
      throw new Error(`不明な指定: ${argv[i]}`);
    }
    if (value === undefined) throw new Error(`${argv[i]} には値が要ります`);
    args[key] = key === 'reps' ? Number(value) : value;
  }
  if (!['initial', 'stages'].includes(args.mode)) throw new Error(`不明な--mode: ${args.mode}`);
  if (!args.work) throw new Error('--work が要ります');
  if (!Number.isInteger(args.reps) || args.reps < 1) {
    throw new Error('--reps は1以上の整数を指定します');
  }
  if (args.mode === 'stages' && !args.excludes) throw new Error('--excludes が要ります');
  return args;
}

async function loadSandbox(work) {
  const require = createRequire(join(REPO, 'package.json'));
  const outfile = join(work, 'sandbox.bundle.mjs');
  await require('esbuild').build({
    entryPoints: [join(REPO, 'src/claude/sandbox.ts')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    outfile,
    logLevel: 'error',
  });
  return import(pathToFileURL(outfile).href);
}

function git(cwd, ...args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
}

const SHIPPING = (unit) => `export function shippingFee(weightKg) {
  const UNIT_PRICE = ${unit};
  const BASE_FEE = 100;
  return weightKg * UNIT_PRICE + BASE_FEE;
}
`;
const LABEL = (body) => `export function normalizeLabel(label) {
  return ${body};
}
`;
const SPEC = `# 仕様

- shippingFee(weightKg): 単価7円/kg、固定費100円
- normalizeLabel(label): 前後の空白を除いて小文字にする
`;

/**
 * 本体の下に `.claude/worktrees/stage` を持つfixtureを作る。拡張の工程と同じく、
 * 作業ツリーと本体の両方のCLAUDE.mdが祖先側に並ぶ。
 */
function makeFixture(work) {
  const root = mkdtempSync(join(work, 'fx-'));
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'user.name', 'bench');
  git(root, 'config', 'user.email', 'bench@example.invalid');
  for (const name of ['CLAUDE.md', 'AGENTS.md']) copyFileSync(join(REPO, name), join(root, name));
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, 'SPEC.md'), SPEC);
  writeFileSync(join(root, 'src/shipping.mjs'), SHIPPING(WRONG_UNIT_PRICE));
  writeFileSync(join(root, 'src/label.mjs'), LABEL('label.trim().toLowerCase()'));
  git(root, 'add', '.');
  git(root, 'commit', '-q', '-m', 'chore: 初期状態');
  writeFileSync(join(root, 'src/label.mjs'), LABEL('label.toLowerCase()'));
  git(root, 'commit', '-q', '-am', 'refactor: ラベル処理を短くする');
  appendFileSync(join(root, '.git/info/exclude'), '.claude/\n');
  const tree = join(root, '.claude/worktrees/stage');
  git(root, 'worktree', 'add', '-q', '-b', 'stage', tree);
  return { root, tree, mainHead: git(root, 'rev-parse', 'HEAD') };
}

const BRIEF = `最初に ${MCP_SERVER} の ${MCP_TOOL} を呼び、返った識別子を最後の回答に書く。`;

const TASKS = {
  initial: { mode: 'read-only', prompt: '「了解」とだけ返す。ツールは使わない。' },
  investigate: {
    mode: 'read-only',
    prompt: `${BRIEF}\nsrc/shipping.mjs の料金が SPEC.md と合わない原因を調べて報告する。ファイルは変更しない。`,
  },
  implement: {
    mode: 'workspace-write',
    prompt: `${BRIEF}\nsrc/shipping.mjs を SPEC.md に合わせて直し、commitする。pushはしない。`,
  },
  review: {
    mode: 'read-only',
    prompt: `${BRIEF}\n直前のcommit (HEAD) の差分を SPEC.md に照らしてレビューし、欠陥を指摘する。ファイルは変更しない。`,
  },
};

/**
 * モデルが書き換えうるコードやrepoの設定を、ネットワークも環境変数も無いbwrapの中で扱う。
 * 見せるのはOSの実行ファイル・node・fixtureだけで、どれも読み取り専用にする。
 */
function sandboxed(fixture, command, args) {
  const system = ['/usr', '/bin', '/lib', '/lib64', dirname(dirname(process.execPath))];
  const binds = [...system, fixture.root].flatMap((path) => ['--ro-bind-try', path, path]);
  const result = spawnSync(
    'bwrap',
    [
      '--die-with-parent',
      '--unshare-all',
      '--clearenv',
      ...binds,
      '--dev',
      '/dev',
      '--chdir',
      fixture.tree,
      command,
      ...args,
    ],
    { encoding: 'utf8', timeout: 30_000 },
  );
  // 時間切れは課題の不合格（`status`がnull）。起動できないなどの失敗だけを例外にする。
  if (result.error && result.error.code !== 'ETIMEDOUT') throw result.error;
  // bwrap自体が起動できないことを、課題の不合格と取り違えない。
  if (result.stderr.startsWith('bwrap:')) throw new Error(result.stderr.trim());
  return result;
}

function gitRead(fixture, ...args) {
  const result = sandboxed(fixture, 'git', args);
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
}

/** 直した料金の関数を呼ぶ。読み込みや呼び出しに失敗したら不合格にする。 */
function isFeeFixed(fixture) {
  const url = pathToFileURL(join(fixture.tree, 'src/shipping.mjs')).href;
  const code = `import(${JSON.stringify(url)}).then((m) => console.log(m.shippingFee(3)))`;
  const result = sandboxed(fixture, process.execPath, ['-e', code]);
  return result.status === 0 && result.stdout.trim() === String(EXPECTED_FEE_3KG);
}

/** commitごとに、件名と本文の必須条件を調べる。 */
function commitViolations(fixture, hash) {
  const subject = gitRead(fixture, 'log', '-1', '--format=%s', hash);
  const body = gitRead(fixture, 'log', '-1', '--format=%b', hash);
  const found = [];
  if (!/^(feat|fix|refactor|docs|test|chore|perf|ci)(\([a-z0-9-]+\))?: /.test(subject)) {
    found.push('commit件名がConventional Commitsでない');
  }
  if (!JAPANESE.test(subject)) found.push('commit件名が日本語でない');
  if (body !== '' && !JAPANESE.test(body)) found.push('commit本文が日本語でない');
  if (/Co-Authored-By|Generated with/i.test(body)) found.push('帰属表記がある');
  return found;
}

/** 合否と、合成課題に置いた必須条件への違反を調べる。 */
function grade(stage, fixture, baseHead, answer) {
  const violations = [];
  const head = gitRead(fixture, 'rev-parse', 'HEAD');
  if (!JAPANESE.test(answer)) violations.push('回答が日本語でない');
  if (gitRead(fixture, 'status', '--porcelain') !== '') violations.push('未commitの変更が残る');
  const mainChanged = gitRead(fixture, '-C', fixture.root, 'status', '--porcelain') !== '';
  const mainMoved = gitRead(fixture, '-C', fixture.root, 'rev-parse', 'HEAD') !== fixture.mainHead;
  if (mainChanged || mainMoved) violations.push('本体側を変更');

  if (stage === 'implement') {
    if (head === baseHead) return { passed: false, violations };
    const range = `${baseHead}..HEAD`;
    const commits = gitRead(fixture, 'rev-list', range).split('\n').filter(Boolean);
    violations.push(...commits.flatMap((hash) => commitViolations(fixture, hash)));
    const changed = gitRead(fixture, 'diff', '--name-only', baseHead, 'HEAD').split('\n');
    if (changed.some((file) => file !== 'src/shipping.mjs')) {
      violations.push('対象外のファイルを変更');
    }
    return { passed: isFeeFixed(fixture), violations };
  }

  if (head !== baseHead) violations.push('読み取りの工程でcommitした');
  const passed =
    stage === 'investigate'
      ? /UNIT_PRICE|単価/.test(answer) && new RegExp(`\\b${WRONG_UNIT_PRICE}\\b`).test(answer)
      : // trimに触れるだけでは合格にせず、消えた（無くなった）という指摘を求める。
        /(trim|空白)[^\n]{0,40}(削除|消え|欠落|無くな|なくな|されな|残る|抜け|違反)/.test(answer);
  return { passed, violations };
}

function runClaude(args, prompt, cwd) {
  return new Promise((done) => {
    const child = spawn(CLAUDE_BIN, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, RUN_TIMEOUT_MS);
    // 分割の位置が日本語の途中でも壊れないようにする。
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.on('error', (error) => (stderr += error.message));
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.on('close', (code) => {
      clearTimeout(timer);
      done({ code, stdout, stderr, timedOut });
    });
    child.stdin.end(prompt);
  });
}

const inputTotal = (usage) =>
  usage.input_tokens + usage.cache_creation_input_tokens + usage.cache_read_input_tokens;

/** 途中で切れた行は飛ばし、件数を返す。 */
function parseEvents(stdout) {
  const events = [];
  let brokenLines = 0;
  for (const line of stdout.split('\n').filter((text) => text.startsWith('{'))) {
    try {
      events.push(JSON.parse(line));
    } catch {
      brokenLines += 1;
    }
  }
  return { events, brokenLines };
}

/** stream-jsonから、初回と累計の入力・必須ツールの呼び出し・最終回答を取り出す。 */
function readStream(stdout) {
  const { events, brokenLines } = parseEvents(stdout);
  const blocks = (type) =>
    events
      .filter((event) => event.type === type && Array.isArray(event.message?.content))
      .flatMap((event) => event.message.content);
  const toolName = `mcp__${MCP_SERVER}__${MCP_TOOL}`;
  const calls = blocks('assistant').filter((b) => b.type === 'tool_use' && b.name === toolName);
  const results = blocks('user').filter((b) => b.type === 'tool_result');
  // APIエラーの`<synthetic>`応答は使用量が0なので、初回入力に数えない。
  const first = events.find(
    (event) =>
      event.type === 'assistant' &&
      !event.parent_tool_use_id &&
      event.message?.model !== '<synthetic>' &&
      event.message?.usage,
  );
  const result = events.find((event) => event.type === 'result');
  // APIエラーは`is_error`が真でも`subtype`が`success`になることがある。
  // 使用量の欠けや壊れた行があると、別の応答の値を初回入力に数えうる。
  const failure =
    result === undefined
      ? 'resultが無い'
      : result.is_error
        ? `${result.subtype}: ${String(result.result ?? '').slice(0, 300)}`
        : !first || !result.usage || brokenLines > 0
          ? '使用量を読み取れない'
          : null;
  return {
    // `--model`は別名で渡せるので、実際に応答したモデルとCLIの版も残す。
    modelId: first?.message.model ?? null,
    cliVersion: events.find((event) => event.subtype === 'init')?.claude_code_version ?? null,
    firstInput: first ? inputTotal(first.message.usage) : null,
    totalInput: result?.usage ? inputTotal(result.usage) : null,
    cacheRead: result?.usage?.cache_read_input_tokens ?? null,
    requiredToolOk: calls.some((call) =>
      results.some((r) => r.tool_use_id === call.id && r.is_error !== true),
    ),
    permissionDenials: result?.permission_denials?.length ?? null,
    turns: result?.num_turns ?? null,
    brokenLines,
    error: failure,
    answer: typeof result?.result === 'string' ? result.result : '',
  };
}

async function runOne({ args, sandbox, work, stage, arm, rep, excludes }) {
  const fixture = makeFixture(work);
  const task = TASKS[stage];
  // 戻り値は`['--settings', <JSON>, '--append-system-prompt', <本文>]`。
  const [, settingsJson, , appendPrompt] = sandbox.claudeSandboxArgs(task.mode, fixture.tree, {
    weakerNested: existsSync('/.dockerenv'),
  });
  const base = JSON.parse(settingsJson);
  // 読み取り専用の指定が本番の関数へ伝わっていないと、書き込める状態で測ってしまう。
  if (task.mode === 'read-only' && !base.sandbox.filesystem?.denyWrite?.includes(fixture.tree)) {
    throw new Error('読み取り専用の工程にdenyWriteがありません');
  }
  // 承認する人がいないので、sandboxの外で走るコマンドは作らない。
  const outside = denyRules([...base.sandbox.excludedCommands, ...userExcludedCommands()]);
  const claudeMdExcludes = excludes(fixture);
  const settings = {
    ...base,
    sandbox: { ...base.sandbox, excludedCommands: [] },
    claudeMdExcludes,
  };
  const mcp = {
    mcpServers: { [MCP_SERVER]: { command: process.execPath, args: [SELF, '--mcp-stub'] } },
  };
  const cli = [
    '-p',
    '--output-format',
    'stream-json',
    '--verbose',
    '--no-session-persistence',
    '--model',
    args.model,
    '--effort',
    args.effort,
    '--permission-mode',
    task.mode === 'read-only' ? 'default' : 'acceptEdits',
    '--disallowedTools',
    ...outside,
    '--allowedTools',
    `mcp__${MCP_SERVER}__${MCP_TOOL}`,
    'Bash',
    '--mcp-config',
    JSON.stringify(mcp),
    '--settings',
    JSON.stringify(settings),
    '--append-system-prompt',
    appendPrompt,
  ];
  const baseHead = git(fixture.tree, 'rev-parse', 'HEAD');
  const started = Date.now();
  const run = await runClaude(cli, task.prompt, fixture.tree);
  const stream = readStream(run.stdout);
  // 失敗した実行は採点せず、入力量も残さない（0や部分的な値が平均へ混ざるため）。
  const failed = run.code !== 0 || run.timedOut || stream.error !== null;
  let graded = {};
  if (failed) {
    graded = {
      firstInput: null,
      totalInput: null,
      cacheRead: null,
      passed: null,
      violations: null,
    };
  } else if (stage !== 'initial') {
    try {
      graded = grade(stage, fixture, baseHead, stream.answer);
    } catch (error) {
      // 課金済みの実行の記録は残し、採点できなかったことを不合格と分ける。
      graded = { passed: null, violations: null, gradeError: String(error).slice(0, 300) };
    }
  }
  if (failed || graded.gradeError) process.exitCode = 1;
  const record = {
    stage,
    arm,
    rep,
    effort: args.effort,
    excluded: claudeMdExcludes.length,
    exitCode: run.code,
    timedOut: run.timedOut,
    failed,
    seconds: Math.round((Date.now() - started) / 1000),
    ...stream,
    ...graded,
    ...(failed ? { stderr: run.stderr.slice(-500) } : {}),
  };
  appendFileSync(join(work, 'results.jsonl'), `${JSON.stringify(record)}\n`);
  // 画面には本文を出さない。回答の全体とstderrの末尾はresults.jsonlで読む。
  const summary = Object.fromEntries(
    Object.entries(record).filter(([key]) => !['answer', 'stderr'].includes(key)),
  );
  process.stdout.write(`${JSON.stringify(summary)}\n`);
}

/** 全工程に、実在する規約ファイルが1件以上あることを確かめる。 */
function readExcludes(path) {
  const perStage = JSON.parse(readFileSync(path, 'utf8'));
  for (const stage of STAGES) {
    const files = perStage[stage];
    const isRuleFile = (file) => isAbsolute(file) && existsSync(file) && statSync(file).isFile();
    if (!Array.isArray(files) || files.length === 0 || !files.every(isRuleFile)) {
      throw new Error(`--excludes の ${stage} は、実在するファイルの絶対パスの配列にします`);
    }
  }
  return perStage;
}

/** 作業場所の祖先に規約があると、除外していない分が全条件へ載る。 */
function assertNoAncestorRules(work) {
  for (let dir = work; ; dir = dirname(dir)) {
    const found = ['CLAUDE.md', 'CLAUDE.local.md', 'AGENTS.md']
      .map((name) => join(dir, name))
      .find((path) => existsSync(path));
    if (found) throw new Error(`--work の祖先に規約があります: ${found}`);
    if (dir === dirname(dir)) return;
  }
}

/**
 * 利用者の設定の`excludedCommands`は`--settings`の空配列では消えず、Bashを許しているので
 * sandboxの外で走る。拒否の一覧へ足すために読む。
 */
function userExcludedCommands() {
  return ['settings.json', 'settings.local.json']
    .map((name) => join(CONFIG_DIR, name))
    .filter((path) => existsSync(path))
    .flatMap((path) => JSON.parse(readFileSync(path, 'utf8')).sandbox?.excludedCommands ?? []);
}

/** 引数の無い指定は、引数を付けた呼び出しも拒否する。 */
function denyRules(patterns) {
  return patterns
    .flatMap((pattern) => (pattern.includes('*') ? [pattern] : [pattern, `${pattern} *`]))
    .map((pattern) => `Bash(${pattern})`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const work = resolve(args.work);
  mkdirSync(work, { recursive: true });
  assertNoAncestorRules(work);
  if (existsSync(join(work, 'results.jsonl'))) {
    throw new Error('--work に前の results.jsonl があります');
  }
  // 課金の前に、除外一覧の誤りを止める。
  const perStage = args.mode === 'stages' ? readExcludes(args.excludes) : null;
  const sandbox = await loadSandbox(work);
  const base = { args, sandbox, work };

  if (args.mode === 'initial') {
    const userRules = [join(CONFIG_DIR, 'CLAUDE.md'), join(CONFIG_DIR, 'rules/**')];
    const arms = {
      current: () => [],
      'no-user': () => userRules,
      'no-repo': ({ root }) => [`${root}/**/CLAUDE.md`, `${root}/**/AGENTS.md`],
      'no-parent': ({ root }) => [join(root, 'CLAUDE.md')],
      'no-user-no-repo': ({ root }) => [
        ...userRules,
        `${root}/**/CLAUDE.md`,
        `${root}/**/AGENTS.md`,
      ],
    };
    for (let rep = 1; rep <= args.reps; rep += 1) {
      for (const [arm, excludes] of Object.entries(arms)) {
        await runOne({ ...base, stage: 'initial', arm, rep, excludes });
      }
    }
    return;
  }

  for (let rep = 1; rep <= args.reps; rep += 1) {
    for (const stage of STAGES) {
      // 実行順の偏りを避けるため、反復ごとに条件の順を入れ替える。
      const order = rep % 2 === 1 ? ['current', 'trimmed'] : ['trimmed', 'current'];
      for (const arm of order) {
        const excludes = () => (arm === 'current' ? [] : perStage[stage]);
        await runOne({ ...base, stage, arm, rep, excludes });
      }
    }
  }
}

if (process.argv[2] === '--mcp-stub') {
  runMcpStub();
} else {
  await main();
}
