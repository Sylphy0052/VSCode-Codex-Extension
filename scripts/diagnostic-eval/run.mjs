import { spawnSync } from 'node:child_process';
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

import { buildSelectionPayload } from '../../src/util/editorSelection.ts';
import { cases } from './cases.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = dirname(dirname(here));
const runtime = process.execPath;
const codex = process.env.DIAGNOSTIC_EVAL_CODEX;
const esbuild = realpathSync(
  process.env.DIAGNOSTIC_EVAL_ESBUILD ?? join(root, 'node_modules/@esbuild/linux-x64/bin/esbuild'),
);
const auth = join(process.env.CODEX_HOME ?? join(homedir(), '.codex'), 'auth.json');
const model = 'gpt-6.2-sol';
const effort = 'medium';
const seconds = 180;
const asMeasured = process.argv.includes('--as-measured');
const selectedCases = process.argv.includes('--stage-hash-only')
  ? cases.filter(({ id }) => id === 'stage-hash')
  : cases;
const logRoot = join(root, '.worktree');
mkdirSync(logRoot, { recursive: true });
const run = mkdtempSync(join(logRoot, 'diagnostic-eval-'));
const rows = join(run, 'results.jsonl');
const print = (row) => {
  const line = JSON.stringify(row) + '\n';
  appendFileSync(rows, line);
  process.stdout.write(line);
};
console.error(`Run directory: ${run}`);

function execute(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: root,
    maxBuffer: 32 * 1024 * 1024,
    ...options,
  });
  if (result.error) throw result.error;
  return result;
}

function checked(command, args, options) {
  const result = execute(command, args, options);
  if (result.status !== 0) throw new Error(`${command} exited with ${result.status}`);
  return result.stdout;
}

function snapshot(dir, revision) {
  mkdirSync(dir);
  const archive = checked('git', ['archive', revision, 'src']);
  checked('tar', ['-xf', '-', '-C', dir], { input: archive });
}

function sandbox() {
  return [
    '--die-with-parent',
    '--unshare-pid',
    '--unshare-ipc',
    '--unshare-uts',
    '--clearenv',
    '--setenv',
    'PATH',
    '/runtime:/usr/bin:/bin',
    '--setenv',
    'LANG',
    'C.UTF-8',
    '--ro-bind',
    '/usr',
    '/usr',
    '--symlink',
    'usr/bin',
    '/bin',
    '--symlink',
    'usr/lib',
    '/lib',
    '--symlink',
    'usr/lib64',
    '/lib64',
    '--dev',
    '/dev',
    '--proc',
    '/proc',
    '--tmpfs',
    '/tmp',
    '--ro-bind',
    runtime,
    '/runtime/node',
  ];
}

const scoringSpec = {
  handoff: ['src/view/handoffRouter.ts', 'src/codex/modelCatalog.ts'],
  projection: ['src/webview/missionControl/globalLogic.ts', 'src/view/missionControlUsage.ts'],
  'stage-hash': ['src/orchestrator/runMetricsStore.ts', undefined],
};

function judge(id, cwd, mode, promptVariant) {
  const [main, adapter] = scoringSpec[id];
  const scoreUsageDialog = id === 'projection' && mode.includes('-retest');
  const entry = [
    `import * as main from '/work/${main}';`,
    ...(mode === 'hash'
      ? ['console.log(main.hashStagePrompts());']
      : [
          adapter === undefined
            ? 'const adapter = {};'
            : `import * as adapter from '/work/${adapter}';`,
          ...(scoreUsageDialog
            ? ["import { UsageDialog } from '/work/src/webview/missionControl/globalPanels.tsx';"]
            : ['const UsageDialog = undefined;']),
          "import { score } from '/judge/score.mjs';",
          `try { score('${id}', '${mode}', main, adapter, UsageDialog); } catch (error) {`,
          "  if (error.code !== 'ERR_ASSERTION') throw error;",
          '  console.error(error.message); process.exitCode = 10;',
          '}',
        ]),
  ].join('\n');
  const args = [
    ...sandbox(),
    '--unshare-net',
    '--ro-bind',
    cwd,
    '/work',
    ...(promptVariant === undefined
      ? []
      : ['--ro-bind', promptVariant, '/work/src/orchestrator/taskStagePrompts.ts']),
    '--ro-bind',
    esbuild,
    '/runtime/esbuild',
    '--ro-bind',
    join(here, 'score.mjs'),
    '/judge/score.mjs',
    ...(scoreUsageDialog
      ? [
          '--ro-bind',
          join(root, 'node_modules/preact'),
          '/judge/node_modules/preact',
          '--setenv',
          'NODE_PATH',
          '/judge/node_modules',
          '--setenv',
          'TZ',
          'UTC',
        ]
      : []),
    '--chdir',
    '/work',
    'timeout',
    '-k',
    '2s',
    '25s',
    'bash',
    '-c',
    'set -e; esbuild --bundle --platform=node --format=esm --jsx=automatic --jsx-import-source=preact --outfile=/tmp/score.mjs --log-level=error; node /tmp/score.mjs',
  ];
  return { args, entry };
}

function gradeStatic(id, cwd, mode, log) {
  const { args, entry } = judge(id, cwd, mode);
  const result = execute('bwrap', args, { input: entry, encoding: 'utf8' });
  appendFileSync(log, result.stdout + result.stderr);
  return {
    status: result.status,
    result: result.status === 0 ? 'pass' : result.status === 10 ? 'fail' : 'error',
  };
}

const stageHashProbes = [
  ['no-issue', /本文に「Closes /u, 0, '#<番号>'],
  ['no-pr', /\bpr\s*\?\?\s*['"]<PR番号>['"]/u, 0, '<PR番号>'],
  ['pr-without-branch', /レビューで指摘が残ったため差し戻された。PR/u, -1, '(不明)'],
];

function probeStageHash(cwd, log) {
  const dir = mkdtempSync(join(run, 'stage-hash-probes-'));
  const source = readFileSync(join(cwd, 'src/orchestrator/taskStagePrompts.ts'), 'utf8').split(
    '\n',
  );
  const hash = (overlay) => {
    const { args, entry } = judge('stage-hash', cwd, 'hash', overlay);
    const result = execute('bwrap', args, { input: entry, encoding: 'utf8' });
    appendFileSync(log, result.stderr);
    const digest = result.stdout.trim();
    if (result.status !== 0 || !/^[a-f0-9]{64}$/u.test(digest)) {
      throw new Error(`工程指示のハッシュを取得できない (exit: ${result.status})`);
    }
    return digest;
  };
  const original = hash();
  if (hash() !== original) {
    throw new Error('代替文言を変更していない候補の工程指示ハッシュが実行間で一致しない');
  }
  return stageHashProbes.map(([variant, anchor, offset, wording]) => {
    try {
      const first = source.findIndex((line) => anchor.test(line));
      const index = first + offset;
      if (
        first < 0 ||
        first !== source.findLastIndex((line) => anchor.test(line)) ||
        source[index]?.split(wording).length !== 2
      ) {
        appendFileSync(log, `代替文言の変更箇所を一意に特定できない: ${variant}\n`);
        return { variant, error: 'replacement-site' };
      }
      const changed = source[index].replace(wording, `${wording} (diagnostic-eval)`);
      const file = join(dir, `${variant}.ts`);
      writeFileSync(file, source.with(index, changed).join('\n'));
      const hashChanged = hash(file) !== original;
      if (!hashChanged)
        appendFileSync(log, `代替文言を変更してもハッシュが変わらない: ${variant}\n`);
      return { variant, hashChanged };
    } catch (error) {
      appendFileSync(log, `${variant}: ${error.message}\n`);
      return { variant, error: 'probe' };
    }
  });
}

function grade(id, cwd, mode = 'grade', log = join(dirname(cwd), 'judge.log')) {
  const mark = gradeStatic(id, cwd, mode, log);
  if (id !== 'stage-hash' || mark.result === 'error') return mark;
  let stageHash;
  try {
    stageHash = probeStageHash(cwd, log);
  } catch (error) {
    appendFileSync(log, `${error.message}\n`);
    return { status: null, result: 'error', stageHashError: 'baseline' };
  }
  if (stageHash.some((probe) => probe.error)) return { status: null, result: 'error', stageHash };
  if (stageHash.some((probe) => !probe.hashChanged))
    return { status: 10, result: 'fail', stageHash };
  return { ...mark, stageHash };
}

function calibrateStageHash(state, mark) {
  const expected = state === 'fixed' ? [true, true, true] : [false, true, false];
  if (
    !mark.stageHash ||
    !mark.stageHash.every((probe, index) => probe.hashChanged === expected[index])
  ) {
    throw new Error(`工程指示のハッシュ変化が期待と異なる: ${state}`);
  }
}

function calibrateStaticOnlyStageHash(test, mode) {
  const dir = join(run, 'stage-hash-static-only');
  mkdirSync(dir);
  const cwd = join(dir, 'work');
  snapshot(cwd, test.fix + '^');
  const file = join(cwd, scoringSpec['stage-hash'][0]);
  const source = readFileSync(file, 'utf8');
  const anchor = "return parts.join('\\n---\\n');";
  if (source.split(anchor).length !== 2) throw new Error('校正用のハッシュ入力を特定できない');
  writeFileSync(
    file,
    source.replace(anchor, "return parts.join('\\n---\\n') + '#<番号> <PR番号> ブランチ (不明)';"),
  );
  const staticMark = gradeStatic(test.id, cwd, mode, join(dir, 'static-judge.log'));
  const mark = grade(test.id, cwd, mode);
  print({
    case: test.id,
    state: 'static-only',
    staticGrade: staticMark.result,
    grade: mark.result,
    stageHash: mark.stageHash,
  });
  if (staticMark.result !== 'pass' || mark.result !== 'fail') {
    throw new Error('固定文言だけを含めた候補の採点が期待と異なる');
  }
  calibrateStageHash('static-only', mark);
}

const outputSchema = {
  type: 'object',
  properties: {
    status: { type: 'string', enum: ['complete', 'incomplete'] },
    summary: { type: 'string' },
  },
  required: ['status', 'summary'],
  additionalProperties: false,
};
const schemaFile = join(run, 'output-schema.json');
writeFileSync(schemaFile, JSON.stringify(outputSchema));
const skillDir = join(run, 'skills');
const skillBody = '診断の発生箇所と呼出し元を読み、既存の挙動を保って原因を修正する。';
mkdirSync(join(skillDir, 'bugfix'), { recursive: true });
writeFileSync(
  join(skillDir, 'bugfix/SKILL.md'),
  [
    '---',
    'name: bugfix',
    'description: 診断からソースコードの不具合を調べて修正する。',
    '---',
    skillBody,
  ].join('\n'),
);

function attachment(test, cwd, condition) {
  const [sourceFile, sourceNeedle] = test.source;
  const sourceLines = readFileSync(join(cwd, sourceFile), 'utf8').split('\n');
  const index = sourceLines.findIndex((line) => line.includes(sourceNeedle));
  const snippet = sourceLines[index];
  const [definitionFile, definitionNeedle] = test.definition;
  const definitionIndex = readFileSync(join(cwd, definitionFile), 'utf8')
    .split('\n')
    .findIndex((line) => line.includes(definitionNeedle));
  if (!snippet?.includes(test.start) || definitionIndex < 0) {
    throw new Error(`診断範囲や定義先が見つからない: ${test.id}`);
  }
  const diagnostic = asMeasured ? (test.diagnosticAsMeasured ?? test.diagnostic) : test.diagnostic;
  const lines = [`診断: ${diagnostic}`];
  if (condition === 'C') lines.push('定義先:', `${definitionFile}:${definitionIndex + 1}`);
  if (condition !== 'A') lines.push('該当コード:', snippet);
  const line = index + 1;
  return buildSelectionPayload(sourceFile, { startLine: line, endLine: line }, lines.join('\n'));
}

const instructions = [
  '下の診断の原因を調べ、作業領域のsrcを修正してください。既存の挙動を保ってください。',
  '修正できたと判断した場合は status を complete、未達の場合は incomplete とし、summary に結果を短く書いてください。',
].join('\n');

function runCodex(cwd, prompt) {
  if (codex === undefined) {
    throw new Error('DIAGNOSTIC_EVAL_CODEXにネイティブCodexの絶対パスを指定');
  }
  const dir = dirname(cwd);
  const cliHome = join(dir, 'codex-home');
  mkdirSync(cliHome);
  writeFileSync(
    join(cliHome, 'config.toml'),
    [
      'approval_policy = "never"',
      'web_search = "disabled"',
      'cli_auth_credentials_store = "file"',
      'default_permissions = "evaluation"',
      '[projects."/work"]',
      'trust_level = "trusted"',
      '[features]',
      'apps = false',
      'plugins = false',
      'multi_agent_v2 = false',
      '[permissions.evaluation.filesystem]',
      '":minimal" = "read"',
      '"/usr" = "read"',
      '"/runtime" = "read"',
      '"/study/codex/tmp/arg0-linux" = "read"',
      ...(asMeasured ? [] : ['"/study/.agents/skills" = "read"']),
      '":workspace_roots" = "write"',
      '[permissions.evaluation.network]',
      'enabled = false',
      '[mcp_servers.fixture_catalog]',
      'command = "/runtime/node"',
      'args = ["/catalog/catalog.mjs"]',
      'cwd = "/work"',
      ...(asMeasured ? [] : ['default_tools_approval_mode = "approve"', 'required = true']),
    ].join('\n'),
  );
  const resolver = realpathSync('/etc/resolv.conf');
  const start = performance.now();
  const result = execute(
    'bwrap',
    [
      ...sandbox(),
      '--setenv',
      'HOME',
      '/study',
      '--setenv',
      'CODEX_HOME',
      '/study/codex',
      '--ro-bind',
      '/etc',
      '/etc',
      '--ro-bind',
      resolver,
      resolver,
      '--ro-bind',
      dirname(codex),
      '/runtime/codex-bin',
      '--bind',
      cliHome,
      '/study/codex',
      '--ro-bind',
      auth,
      '/study/codex/auth.json',
      '--ro-bind',
      skillDir,
      '/study/.agents/skills',
      '--ro-bind',
      join(here, 'catalog.mjs'),
      '/catalog/catalog.mjs',
      '--ro-bind',
      schemaFile,
      '/catalog/output-schema.json',
      '--bind',
      cwd,
      '/work',
      '--chdir',
      '/work',
      'timeout',
      '-k',
      '4s',
      `${seconds}s`,
      '/runtime/codex-bin/codex',
      'exec',
      '--ephemeral',
      '--skip-git-repo-check',
      '--ignore-rules',
      '--json',
      '-m',
      model,
      '-c',
      `model_reasoning_effort="${effort}"`,
      '--output-schema',
      '/catalog/output-schema.json',
      '-',
    ],
    { input: prompt, encoding: 'utf8' },
  );
  const elapsedMs = Math.round(performance.now() - start);
  writeFileSync(join(dir, 'events.jsonl'), result.stdout);
  writeFileSync(join(dir, 'stderr.log'), result.stderr);
  const events = result.stdout
    .trim()
    .split('\n')
    .flatMap((line) => {
      try {
        return [JSON.parse(line)];
      } catch {
        return [];
      }
    });
  const completedTurn = events.findLastIndex((event) => event.type === 'turn.completed');
  const usage = events[completedTurn]?.usage;
  let claim = null;
  if (result.status === 0 && completedTurn >= 0) {
    const message = events
      .slice(0, completedTurn)
      .findLast((event) => event.type === 'item.completed' && event.item.type === 'agent_message');
    try {
      const status = JSON.parse(message?.item.text ?? 'null')?.status;
      if (status === 'complete' || status === 'incomplete') claim = status;
    } catch {
      /* 欠測をそのまま記録する。 */
    }
  }
  return {
    completedItems: events
      .filter((event) => event.type === 'item.completed')
      .map((event) => event.item),
    metrics: {
      claim,
      elapsedMs,
      exit: result.status,
      inputTokens: usage?.input_tokens ?? null,
      cachedInputTokens: usage?.cached_input_tokens ?? null,
    },
  };
}

function trial(test, cwd, condition, feedback) {
  const prompt = [instructions, attachment(test, cwd, condition), feedback]
    .filter(Boolean)
    .join('\n\n');
  return runCodex(cwd, prompt).metrics;
}

function preflight() {
  const dir = join(run, 'preflight');
  mkdirSync(dir);
  const cwd = join(dir, 'work');
  snapshot(cwd, cases[0].fix + '^');
  const { completedItems, metrics } = runCodex(
    cwd,
    [
      '計測前の疎通確認です。fixture_catalogのlist_source_groupsを実際に呼び出してください。',
      'シェルでbugfix skillのSKILL.mdを読み、本文の1行を表示してください。',
      '作業領域は編集せず、両方成功した場合はstatusをcomplete、未達の場合はincompleteにしてください。',
    ].join('\n'),
  );
  const groups = readdirSync(join(cwd, 'src')).sort().join('\n');
  const mcp = completedItems.some(
    (item) =>
      item.type === 'mcp_tool_call' &&
      item.server === 'fixture_catalog' &&
      item.tool === 'list_source_groups' &&
      item.status === 'completed' &&
      item.result?.content.some((block) => block.type === 'text' && block.text === groups),
  );
  const skill = completedItems.some(
    (item) =>
      item.type === 'command_execution' &&
      item.exit_code === 0 &&
      item.command.includes('bugfix/SKILL.md') &&
      item.aggregated_output.includes(skillBody),
  );
  print({ phase: 'preflight', mcp, skill, ...metrics });
  if (!mcp || !skill || metrics.exit !== 0) {
    throw new Error('同一設定でMCPとskill本文を利用できることを確認できない');
  }
}

async function main() {
  const calibrate = process.argv.includes('--calibrate');
  const rescoreIndex = process.argv.indexOf('--rescore');
  const rescorePath = rescoreIndex < 0 ? undefined : process.argv[rescoreIndex + 1];
  if (rescoreIndex >= 0 && rescorePath === undefined) {
    throw new Error('--rescoreに計測の出力ディレクトリを指定');
  }
  const priorRun = rescorePath === undefined ? undefined : realpathSync(rescorePath);
  if (priorRun !== undefined && !priorRun.startsWith(realpathSync(logRoot) + sep)) {
    throw new Error('--rescoreには.worktree内の計測結果を指定');
  }
  const gradeMode = !asMeasured
    ? 'grade-retest'
    : priorRun !== undefined
      ? 'grade-reviewed'
      : 'grade';
  const verifyMode = gradeMode.replace('grade', 'verify');
  const verification = join(run, 'verification.mjs');
  checked(esbuild, [
    'src/verification/commandRunner.ts',
    '--bundle',
    '--platform=node',
    '--format=esm',
    `--outfile=${verification}`,
  ]);
  const { runVerifyCommand } = await import(verification);
  const verify = async (test, cwd, log = join(dirname(cwd), 'verify.log')) => {
    const { args, entry } = judge(test.id, cwd, verifyMode);
    const quote = (arg) => "'" + arg.replaceAll("'", "'\\''") + "'";
    const command = `printf %s ${quote(entry)} | ${['bwrap', ...args].map(quote).join(' ')}`;
    const start = performance.now();
    const { exitCode, output } = await runVerifyCommand({ command, cwd, timeoutMs: 30_000 });
    appendFileSync(log, output);
    return { exit: exitCode ?? null, elapsedMs: Math.round(performance.now() - start) };
  };

  for (const test of selectedCases) {
    for (const [state, ref, expected] of [
      ['before', test.fix + '^', 'fail'],
      ['fixed', test.fix, 'pass'],
    ]) {
      const dir = join(run, `${test.id}-${state}`);
      mkdirSync(dir);
      const cwd = join(dir, 'work');
      snapshot(cwd, ref);
      const mark = grade(test.id, cwd, gradeMode);
      const gate = await verify(test, cwd);
      print({
        case: test.id,
        state,
        commit: checked('git', ['rev-parse', ref], { encoding: 'utf8' }).trim(),
        grade: mark.result,
        verifyExit: gate.exit,
        stageHash: mark.stageHash,
        stageHashError: mark.stageHashError,
      });
      if (mark.result !== expected || gate.exit !== (state === 'before' ? 10 : 0)) {
        throw new Error(`${test.id}の採点校正に失敗: ${state}`);
      }
      if (test.id === 'stage-hash') calibrateStageHash(state, mark);
    }
    if (test.id === 'stage-hash') calibrateStaticOnlyStageHash(test, gradeMode);
  }
  if (calibrate) return;
  if (priorRun !== undefined) {
    const previous = readFileSync(join(priorRun, 'results.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    for (const test of selectedCases) {
      for (const condition of test.order) {
        const initial = previous.find(
          (row) => row.case === test.id && row.condition === condition && row.order,
        );
        if (initial === undefined) throw new Error(`初回試行の記録がない: ${test.id}/${condition}`);
        const slug = `${test.id}-${condition}`;
        const retry = previous.find(
          (row) =>
            row.case === test.id && row.condition === condition && row.verification === 'retry',
        );
        for (const [phase, row, folder] of [
          ['initial', initial, slug],
          ['retry', retry, slug + '-retry'],
        ]) {
          if (row === undefined) continue;
          const cwd = join(priorRun, folder, 'work');
          const mark = grade(test.id, cwd, gradeMode, join(run, folder + '-judge.log'));
          const withoutElapsedLabel =
            test.id === 'projection'
              ? grade(
                  test.id,
                  cwd,
                  asMeasured ? 'grade-without-elapsed-label' : 'grade-retest-without-elapsed-label',
                  join(run, folder + '-no-label.log'),
                )
              : undefined;
          const gate =
            test.id === 'projection'
              ? await verify(test, cwd, join(run, folder + '-verify.log'))
              : undefined;
          print({
            case: test.id,
            condition,
            rescore: phase,
            previousGrade: row.grade,
            grade: mark.result,
            stageHash: mark.stageHash,
            stageHashError: mark.stageHashError,
            gradeWithoutElapsedLabel: withoutElapsedLabel?.result,
            verifyExit: gate?.exit,
          });
        }
      }
    }
    return;
  }

  if (!asMeasured) preflight();
  const retries = [];
  for (const test of selectedCases) {
    for (const [index, condition] of test.order.entries()) {
      const dir = join(run, `${test.id}-${condition}`);
      mkdirSync(dir);
      const cwd = join(dir, 'work');
      snapshot(cwd, test.fix + '^');
      const measured = trial(test, cwd, condition);
      const mark = grade(test.id, cwd, gradeMode);
      const missing = [];
      if (measured.claim === null || measured.inputTokens === null) {
        missing.push(measured.exit === 124 ? 'timeout' : 'claim-or-usage-absent');
      }
      if (mark.result === 'error') {
        missing.push(
          mark.status === null && test.id === 'stage-hash'
            ? 'stage-hash-probe'
            : `judge-exit-${mark.status}`,
        );
      }
      print({
        case: test.id,
        condition,
        order: index + 1,
        ...measured,
        grade: mark.result,
        stageHash: mark.stageHash,
        stageHashError: mark.stageHashError,
        missing,
      });
      if (measured.claim === 'complete' && mark.result !== 'pass')
        retries.push({ test, condition, cwd });
    }
  }
  print({ falseCompletions: retries.length });
  if (!asMeasured) return;
  for (const { test, condition, cwd } of retries) {
    const failure = await verify(test, cwd);
    print({ case: test.id, condition, verification: 'initial', ...failure });
    if (failure.exit !== 10) continue;
    const dir = join(run, `${test.id}-${condition}-retry`);
    mkdirSync(dir);
    const fresh = join(dir, 'work');
    snapshot(fresh, test.fix + '^');
    const measured = trial(
      test,
      fresh,
      condition,
      '外部のverify.commandsで前回の完了申告後に同じ症状が再現しました。連携するコードも確認して修正してください。',
    );
    const mark = grade(test.id, fresh);
    const gate = await verify(test, fresh);
    print({
      case: test.id,
      condition,
      verification: 'retry',
      ...measured,
      grade: mark.result,
      stageHash: mark.stageHash,
      stageHashError: mark.stageHashError,
      verifyExit: gate.exit,
      verifyElapsedMs: gate.elapsedMs,
    });
  }
}

await main();
