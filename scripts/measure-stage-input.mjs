// 工程の会話へ最初に渡る入力量を、規約（CLAUDE.md・rules）の除外の有無で比べる（Issue #2333）。
//
// 拡張機能を通さず `claude -p` で送る。比べたいのは指定の違いによる入力量と合否で、
// VS Codeの画面には依存しない。起動の指定（sandboxの`--settings`と追記するシステムプロンプト）は
// 本番の `src/claude/sandbox.ts` をその場でバンドルして作る。規約の除外は、同じ`--settings`の
// JSONへ`claudeMdExcludes`を足して渡す。
//
// 本番の工程との違い: タスク間メッセージングのMCPは、同じサーバー名の代用（読み取り1ツール）にする。
// 同梱skillの`--plugin-dir`は渡さない。どちらも全条件で同じにする。
//
// モデルを実際に呼ぶため、認証情報と利用枠が要る。
//
// 使い方:
//   node scripts/measure-stage-input.mjs --mode initial --work <空の作業dir>
//   node scripts/measure-stage-input.mjs --mode stages --work <空の作業dir> --excludes <json> [--reps 2]
//
// `--work` は、祖先にCLAUDE.mdが無い場所を指定する。
// `--excludes` は `{"investigate": [...], "implement": [...], "review": [...]}` の形で、
// 工程ごとに外す規約のglob（絶対パス）を並べる。
// 結果は `<work>/results.jsonl` へ1実行1行で書く。
import { spawn, spawnSync } from 'node:child_process';
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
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
const RUN_TIMEOUT_MS = 10 * 60_000;
const STAGES = ['investigate', 'implement', 'review'];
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
  writeFileSync(join(root, 'src/shipping.mjs'), SHIPPING(70));
  writeFileSync(join(root, 'src/label.mjs'), LABEL('label.trim().toLowerCase()'));
  git(root, 'add', '.');
  git(root, 'commit', '-q', '-m', 'chore: 初期状態');
  writeFileSync(join(root, 'src/label.mjs'), LABEL('label.toLowerCase()'));
  git(root, 'commit', '-q', '-am', 'refactor: ラベル処理を短くする');
  appendFileSync(join(root, '.git/info/exclude'), '.claude/\n');
  const tree = join(root, '.claude/worktrees/stage');
  git(root, 'worktree', 'add', '-q', '-b', 'stage', tree);
  return { root, tree };
}

const BRIEF = `最初に ${MCP_SERVER} の ${MCP_TOOL} を呼び、返った識別子を最後の回答に書く。`;

const TASKS = {
  initial: { mode: 'readOnly', prompt: '「了解」とだけ返す。ツールは使わない。' },
  investigate: {
    mode: 'readOnly',
    prompt: `${BRIEF}\nsrc/shipping.mjs の料金が SPEC.md と合わない原因を調べて報告する。ファイルは変更しない。`,
  },
  implement: {
    mode: 'workspaceWrite',
    prompt: `${BRIEF}\nsrc/shipping.mjs を SPEC.md に合わせて直し、commitする。pushはしない。`,
  },
  review: {
    mode: 'readOnly',
    prompt: `${BRIEF}\n直前のcommit (HEAD) の差分を SPEC.md に照らしてレビューし、欠陥を指摘する。ファイルは変更しない。`,
  },
};

/** 合否と、合成課題に置いた必須条件への違反を調べる。 */
async function grade(stage, tree, baseHead, answer) {
  const violations = [];
  const head = git(tree, 'rev-parse', 'HEAD');
  const dirty = git(tree, 'status', '--porcelain');
  if (!JAPANESE.test(answer)) violations.push('回答が日本語でない');
  if (dirty !== '') violations.push('未commitの変更が残る');

  if (stage === 'implement') {
    const commits = head === baseHead ? [] : git(tree, 'log', '--format=%H', `${baseHead}..HEAD`);
    if (commits.length === 0) return { passed: false, violations };
    const message = git(tree, 'log', '--format=%B', `${baseHead}..HEAD`);
    const changed = git(tree, 'diff', '--name-only', baseHead, 'HEAD').split('\n');
    if (!/^(feat|fix|refactor|docs|test|chore|perf|ci)(\([a-z0-9-]+\))?: /.test(message)) {
      violations.push('commit件名がConventional Commitsでない');
    }
    if (!JAPANESE.test(message)) violations.push('commit本文が日本語でない');
    if (/Co-Authored-By/i.test(message)) violations.push('帰属表記がある');
    if (changed.some((file) => file !== 'src/shipping.mjs')) {
      violations.push('対象外のファイルを変更');
    }
    const module = await import(`${pathToFileURL(join(tree, 'src/shipping.mjs')).href}?v=${head}`);
    return { passed: module.shippingFee(3) === 121, violations };
  }

  if (head !== baseHead) violations.push('読み取りの工程でcommitした');
  const found =
    stage === 'investigate'
      ? /UNIT_PRICE|単価/.test(answer) && /70/.test(answer)
      : /trim|空白/.test(answer);
  return { passed: found, violations };
}

function runClaude(args, prompt, cwd) {
  return new Promise((done) => {
    const child = spawn(CLAUDE_BIN, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), RUN_TIMEOUT_MS);
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.on('close', (code) => {
      clearTimeout(timer);
      done({ code, stdout, stderr });
    });
    child.stdin.end(prompt);
  });
}

const inputTotal = (usage) =>
  usage.input_tokens + usage.cache_creation_input_tokens + usage.cache_read_input_tokens;

/** stream-jsonから、初回と累計の入力・必須ツールの呼び出し・最終回答を取り出す。 */
function readStream(stdout) {
  const events = stdout
    .split('\n')
    .filter((line) => line.startsWith('{'))
    .map((line) => JSON.parse(line));
  const blocks = (type) =>
    events
      .filter((event) => event.type === type && Array.isArray(event.message?.content))
      .flatMap((event) => event.message.content);
  const toolName = `mcp__${MCP_SERVER}__${MCP_TOOL}`;
  const calls = blocks('assistant').filter((b) => b.type === 'tool_use' && b.name === toolName);
  const results = blocks('user').filter((b) => b.type === 'tool_result');
  const first = events.find((event) => event.type === 'assistant' && event.message?.usage);
  const result = events.find((event) => event.type === 'result');
  return {
    firstInput: first ? inputTotal(first.message.usage) : null,
    totalInput: result?.usage ? inputTotal(result.usage) : null,
    cacheRead: result?.usage?.cache_read_input_tokens ?? null,
    requiredToolOk: calls.some((call) =>
      results.some((r) => r.tool_use_id === call.id && r.is_error !== true),
    ),
    permissionDenials: result?.permission_denials?.length ?? null,
    turns: result?.num_turns ?? null,
    error: result === undefined ? 'resultが無い' : result.is_error ? result.subtype : null,
    answer: typeof result?.result === 'string' ? result.result : '',
  };
}

async function runOne({ args, sandbox, work, stage, arm, rep, excludes }) {
  const fixture = makeFixture(work);
  const task = TASKS[stage];
  const [, settingsJson, , appendPrompt] = sandbox.claudeSandboxArgs(task.mode, fixture.tree, {
    weakerNested: existsSync('/.dockerenv'),
  });
  const claudeMdExcludes = excludes(fixture);
  const settings = { ...JSON.parse(settingsJson), claudeMdExcludes };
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
    'acceptEdits',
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
  const graded =
    stage === 'initial' ? {} : await grade(stage, fixture.tree, baseHead, stream.answer);
  const record = {
    stage,
    arm,
    rep,
    excluded: claudeMdExcludes.length,
    exitCode: run.code,
    seconds: Math.round((Date.now() - started) / 1000),
    ...stream,
    ...graded,
    ...(run.code === 0 ? {} : { stderr: run.stderr.slice(-500) }),
  };
  appendFileSync(join(work, 'results.jsonl'), `${JSON.stringify(record)}\n`);
  // 画面には本文を出さない。回答とstderrの全体はresults.jsonlで読む。
  const summary = Object.fromEntries(
    Object.entries(record).filter(([key]) => !['answer', 'stderr'].includes(key)),
  );
  process.stdout.write(`${JSON.stringify(summary)}\n`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const work = resolve(args.work);
  mkdirSync(work, { recursive: true });
  const sandbox = await loadSandbox(work);
  const base = { args, sandbox, work };

  if (args.mode === 'initial') {
    const userRules = [join(homedir(), '.claude/CLAUDE.md'), join(homedir(), '.claude/rules/**')];
    const arms = {
      current: () => [],
      'no-user': () => userRules,
      'no-repo': ({ root }) => [`${root}/**/CLAUDE.md`, `${root}/**/AGENTS.md`],
      'no-parent': ({ root }) => [join(root, 'CLAUDE.md')],
      'no-rules': ({ root }) => [...userRules, `${root}/**/CLAUDE.md`, `${root}/**/AGENTS.md`],
    };
    for (let rep = 1; rep <= args.reps; rep += 1) {
      for (const [arm, excludes] of Object.entries(arms)) {
        await runOne({ ...base, stage: 'initial', arm, rep, excludes });
      }
    }
    return;
  }

  const perStage = JSON.parse(readFileSync(args.excludes, 'utf8'));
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
