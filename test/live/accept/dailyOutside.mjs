// 画面の外で確かめる物: CLIの側の記録、ターミナルと旧版で始める会話、CLIに直接聞く候補。
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { env as hostEnv } from 'node:process';
import { setTimeout as wait } from 'node:timers/promises';

const ROOTS = {
  claude: join(homedir(), '.claude/projects'),
  codex: join(homedir(), '.codex/sessions'),
  antigravity: join(homedir(), '.gemini/antigravity-cli/brain'),
};
const lines = (path) =>
  readFileSync(path, 'utf8')
    .split('\n')
    .flatMap((line) => {
      try {
        return [JSON.parse(line)];
      } catch {
        return []; // 空の行か、書いている途中の行
      }
    });

/** このフォルダーで、`since` より後に動いた記録のファイル。 */
function filesOf(cli, work, since) {
  const recent = (path) => existsSync(path) && statSync(path).mtimeMs >= since;
  if (cli === 'claude') {
    const folder = join(ROOTS.claude, realpathSync(work).replace(/[^A-Za-z0-9]/g, '-'));
    if (!existsSync(folder)) return [];
    const names = readdirSync(folder).filter((name) => name.endsWith('.jsonl'));
    return names.map((name) => join(folder, name)).filter(recent);
  }
  if (cli === 'codex') {
    // 日をまたぐと、フォルダーが分かれる
    const days = readdirSync(ROOTS.codex, { recursive: true }).filter((p) => p.endsWith('.jsonl'));
    return days.map((name) => join(ROOTS.codex, name)).filter(recent);
  }
  return readdirSync(ROOTS.antigravity)
    .map((ref) => join(ROOTS.antigravity, ref, '.system_generated/logs/transcript.jsonl'))
    .filter(recent);
}

const partsOf = (content) =>
  typeof content === 'string'
    ? content
    : (Array.isArray(content) ? content : []).map((part) => part.text ?? '').join('\n');

const READERS = {
  claude: (rows) =>
    rows.flatMap((row) => {
      const { type, message, timestamp: at, isMeta, isSidechain, attachment } = row;
      if (isSidechain === true) return [];
      // 応答の途中へ伝えた文は、発言ではなく添え物として残る
      if (attachment?.type === 'queued_command') {
        return [{ at, kind: 'user', text: partsOf(attachment.prompt) }];
      }
      if (type === 'user' && isMeta !== true) {
        const text = partsOf(message?.content);
        return text === '' ? [] : [{ at, kind: 'user', text }];
      }
      if (type !== 'assistant') return [];
      const { input_tokens: a = 0, cache_read_input_tokens: b = 0 } = message.usage ?? {};
      const { cache_creation_input_tokens: c = 0, output_tokens: d = 0 } = message.usage ?? {};
      return [
        { at, kind: 'reply', text: partsOf(message.content), model: message.model },
        { at, kind: 'usage', used: a + b + c + d },
      ];
    }),
  codex: (rows) =>
    rows.flatMap(({ type, payload = {}, timestamp: at }) => {
      if (type === 'turn_context') {
        return [{ at, kind: 'turn', model: payload.model, effort: payload.effort }];
      }
      if (payload.type === 'token_count' && payload.info) {
        return [{ at, kind: 'usage', used: payload.info.last_token_usage?.total_tokens }];
      }
      if (type !== 'response_item' || payload.type !== 'message') return [];
      const kind = { user: 'user', assistant: 'reply' }[payload.role];
      return kind === undefined ? [] : [{ at, kind, text: partsOf(payload.content) }];
    }),
  antigravity: (rows) =>
    rows.flatMap(({ type, created_at: at, content = '', model, ...row }) => {
      if (type === 'USER_INPUT') return [{ at, kind: 'user', text: String(content) }];
      if (model === undefined) return [];
      const used = (row.input_tokens ?? 0) + (row.output_tokens ?? 0);
      return [
        { at, kind: 'reply', text: String(content), model },
        { at, kind: 'usage', used },
      ];
    }),
};

/** CLIの記録のうち、発言に `tag` がある会話の出来事。無ければ空。 */
export function recordOf(cli, work, tag, since) {
  for (const path of filesOf(cli, work, since)) {
    const events = READERS[cli](lines(path));
    if (events.some(({ kind, text }) => kind === 'user' && text.includes(tag))) return events;
  }
  return [];
}
/** CLIが受け取った発言のうち、`words` のどれかがある物を、届いた順に返す。同じ発言は1つに数える。 */
export function heard(events, words) {
  const found = events
    .filter(({ kind }) => kind === 'user')
    .flatMap(({ text }) => words.filter((word) => text.includes(word)));
  return found.filter((word, at) => word !== found[at - 1]);
}

/** 起動元のAIのCLIの設定を引き継がない。 */
const env = Object.fromEntries(
  Object.entries(hostEnv).filter(([key]) => !/^(CLAUDE|CODEX_|AGY_|ANTIGRAVITY_|TMUX)/.test(key)),
);
const TMUX = `as-accept-${process.pid}`;
const tmux = (...args) =>
  execFileSync('tmux', ['-L', TMUX, ...args], { encoding: 'utf8', stdio: 'pipe', env });
/** 端末版は、更新の確認に答えるとCLIの版が変わるので、確認を出させない。 */
const TERMINAL_ARGS = {
  claude: '',
  codex: '-c check_for_update_on_startup=false',
  antigravity: '',
};

/** フォルダーを信頼するかに答えながら、入力欄が落ち着くまで待つ。入力欄の後から聞くCLIもある。 */
async function settle(cli, screen) {
  const end = Date.now() + 60_000;
  let ready = 0;
  while (ready < 8) {
    const now = screen();
    if (Date.now() > end) throw new Error(`端末の${cli}で、入力欄が出ない`);
    if (/trust (this|the contents)/i.test(now)) {
      ready = 0;
      // 初めに選ばれている物は、CLIと版で違う。信頼する行に印が付くまで下げる
      const isChosen = /[❯›>] (?:\d\. )?(?:Yes|Trust)/.test(now);
      tmux('send-keys', '-t', cli, isChosen ? 'Enter' : 'Down');
      await wait(1_000);
    } else if (/\? for shortcuts|shift\+tab to cycle|⏵⏵/.test(now)) ready += 1;
    await wait(400);
  }
}

/** 端末でCLIを開き、1回だけ頼んで閉じる。 */
export async function talkInTerminal({ cli, cwd, command, text, reply }) {
  const screen = () => tmux('capture-pane', '-p', '-J', '-t', cli);
  const until = async (what, check, limit = 90_000) => {
    const end = Date.now() + limit;
    while (!check(screen())) {
      if (Date.now() > end) {
        // ログイン中のアドレスが出る版があるので伏せる
        const left = screen()
          .replace(/\S+@\S+/g, '<伏せた>')
          .split('\n')
          .filter((l) => l.trim());
        throw new Error(`端末の${cli}で、${what}が出ない: ${left.slice(-12).join(' ⏎ ')}`);
      }
      await wait(300);
    }
  };
  tmux(
    ...['new-session', '-d', '-s', cli, '-x', '160', '-y', '50', '-c', cwd],
    `${command} ${TERMINAL_ARGS[cli]}`,
  );
  try {
    await settle(cli, screen);
    tmux('send-keys', '-t', cli, '-l', text);
    await until('書いた文', (s) => s.includes(text.slice(0, 12)));
    await wait(500);
    tmux('send-keys', '-t', cli, 'Enter');
    await until('答え', (s) => new RegExp(`^\\s*[●•]?\\s*${reply}[。.]?\\s*$`, 'm').test(s));
    // 利用者と同じに、Ctrl+Cで閉じる。突然落とすと、記録を書き終えないことがある
    const isOpen = () => {
      try {
        tmux('has-session', '-t', cli);
        return true;
      } catch {
        return false;
      }
    };
    for (let i = 0; i < 20 && isOpen(); i += 1) {
      if (i < 4) tmux('send-keys', '-t', cli, 'C-c');
      await wait(500);
    }
  } finally {
    closeTerminals();
  }
}
export function closeTerminals() {
  try {
    tmux('kill-server');
  } catch {
    // 開いていない
  }
}

/** 1行に1つのJSONで話すCLIを起こす。 */
function talker(command, args, cwd) {
  const child = spawn(command, args, { cwd, env, stdio: ['pipe', 'pipe', 'ignore'] });
  const got = [];
  let rest = '';
  child.stdout.on('data', (data) => {
    const parts = (rest + data).split('\n');
    rest = parts.pop() ?? '';
    for (const part of parts.filter((p) => p.trim() !== '')) got.push(JSON.parse(part));
  });
  const until = async (what, check, limit = 90_000) => {
    const end = Date.now() + limit;
    for (;;) {
      const hit = got.find(check);
      if (hit !== undefined) return hit;
      if (Date.now() > end) throw new Error(`${what}が届かない`);
      await wait(100);
    }
  };
  const say = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);
  let last = 0;
  return {
    say,
    until,
    call: async (method, params) => {
      last += 1;
      const id = last;
      say({ jsonrpc: '2.0', id, method, params });
      const answer = await until(method, (m) => m.id === id && m.method === undefined);
      if (answer.error) throw new Error(`${method}: ${answer.error.message}`);
      return answer.result;
    },
    stop: async () => {
      const gone = new Promise((done) => child.once('exit', done));
      child.stdin.end();
      const timer = setTimeout(() => child.kill('SIGKILL'), 5_000);
      await gone;
      clearTimeout(timer);
    },
  };
}

/** 旧版と同じ起動の引数と名乗りで、1回だけ頼んで閉じる（タグ v2026.1230.783 から写した）。 */
const OLD = {
  claude: async (command, cwd, text) => {
    const io = ['--input-format', 'stream-json', '--output-format', 'stream-json'];
    const more = ['--include-partial-messages', '--replay-user-messages'];
    const args = ['--print', ...io, '--verbose', ...more, '--permission-prompt-tool', 'stdio'];
    const cli = talker(command, args, cwd);
    cli.say({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } });
    await cli.until('旧版の応答', (m) => m.type === 'result');
    await cli.stop();
  },
  codex: async (command, cwd, text) => {
    const cli = talker(command, ['app-server'], cwd);
    const clientInfo = { name: 'vscode-codex-extension', version: '0.0.1' };
    await cli.call('initialize', { clientInfo, capabilities: { experimentalApi: true } });
    cli.say({ jsonrpc: '2.0', method: 'initialized' });
    const { thread } = await cli.call('thread/start', { cwd });
    await cli.call('turn/start', { threadId: thread.id, input: [{ type: 'text', text }] });
    await cli.until('旧版の応答', (m) => m.method === 'turn/completed');
    await cli.stop();
  },
  antigravity: async (command, cwd, text) => {
    const cli = talker(command, ['acp'], cwd);
    await cli.call('initialize', {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: 'agent-sessions', version: '1' },
    });
    const { sessionId } = await cli.call('session/new', { cwd, mcpServers: [] });
    await cli.call('session/prompt', { sessionId, prompt: [{ type: 'text', text }] });
    await cli.stop();
  },
};
export const talkInOldVersion = ({ cli, command, cwd, text }) => OLD[cli](command, cwd, text);

/** CLIに直接聞いた、モデルごとの選べる深さ。画面の候補と比べる。 */
export async function effortsFromCli(cli, command, cwd) {
  if (cli === 'codex') {
    const cached = join(homedir(), '.codex/models_cache.json');
    const { models } = JSON.parse(readFileSync(cached, 'utf8'));
    return new Map(
      models.map((m) => [m.slug, m.supported_reasoning_levels.map(({ effort }) => effort)]),
    );
  }
  if (cli === 'antigravity') {
    const out = execFileSync(command, ['models'], { cwd, encoding: 'utf8', timeout: 60_000 });
    const all = new Map();
    for (const id of out.split('\n').map((line) => line.split('\t')[0])) {
      const [, model, effort] = /^(.+)-(none|low|medium|high|xhigh|max)$/.exec(id) ?? [];
      if (model !== undefined) all.set(model, [...(all.get(model) ?? []), effort]);
    }
    return all;
  }
  const { models } = await askClaude(command, cwd, { subtype: 'initialize' });
  return new Map(models.map((m) => [m.value, (m.supportsEffort && m.supportedEffortLevels) || []]));
}

/** 会話を始めずに、Claude Codeへ1つだけ聞く。 */
async function askClaude(command, cwd, request) {
  const io = ['--input-format', 'stream-json', '--output-format', 'stream-json'];
  const claude = talker(command, ['--print', ...io, '--verbose'], cwd);
  claude.say({ type: 'control_request', request_id: 'a', request });
  const { response } = await claude.until('返事', (m) => m.type === 'control_response');
  await claude.stop();
  if (response.subtype !== 'success') throw new Error(`聞けない: ${response.error}`);
  return response.response;
}

/** CLIに直接聞いた、利用枠の残りの割合。 */
export async function restsFromCli(cli, command, cwd) {
  if (cli === 'claude') {
    const found = await askClaude(command, cwd, { subtype: 'get_usage', skip_behaviors: true });
    const windows = Object.values(found.rate_limits ?? {}).filter((w) => w?.resets_at);
    return windows.map((w) => 100 - (w.utilization_precise ?? w.utilization));
  }
  if (cli === 'codex') {
    const codex = talker(command, ['app-server'], cwd);
    const clientInfo = { name: 'accept-daily', version: '1' };
    await codex.call('initialize', { clientInfo, capabilities: { experimentalApi: true } });
    codex.say({ jsonrpc: '2.0', method: 'initialized' });
    const { rateLimits } = await codex.call('account/rateLimits/read', {});
    await codex.stop();
    return [rateLimits.primary, rateLimits.secondary]
      .filter(Boolean)
      .map(({ usedPercent }) => 100 - usedPercent);
  }
  const options = { cwd, encoding: 'utf8', timeout: 60_000 };
  const { groups } = JSON.parse(execFileSync(command, ['usage', '--json'], options)).command.data;
  return groups.flatMap(({ buckets }) => buckets.map((b) => b.remaining_fraction * 100));
}
