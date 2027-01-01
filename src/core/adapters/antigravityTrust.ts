/**
 * Antigravityの「確認を省く」権限。見張りが全部の道具を聞かせ、届いた許可の要求を審査する。
 *
 * CLIの囲い（`--sandbox`）は通信を切るが、認証のファイルは隠せない（1.6.6で確かめた）。囲いが効いたかを知る方法も無い。
 * そのため、囲いの中のコマンドも、外で動く物と同じ厳しさで審査する。
 */
import type { Action } from '../review/review';
import { list, text, type Raw } from './raw';
import { isReadTool } from './readOnly';
import { HIDDEN_NAMES, toTyping, type Asked } from './trust';

/** 会話を開いた後の、最初の発言に添える決まり。囲いの中では作業場所にも書けない（1.6.6で確かめた）。 */
export const TRUST_GUIDE =
  '「確認を省く」での決まり: コマンドは、通信ができず、作業場所も読むだけの囲いの中で動く。調べるだけでないコマンド（ファイルを書く物、ビルド、テスト、git、通信する物）は、初めからBypassSandboxをtrueにして実行する。聞くべき操作かは拡張機能が見分けるので、許可を気にして別の方法を探さない。';

const READERS = new Set('read_file view_file'.split(' '));
const SEARCHERS = new Set(
  'list_dir list_directory grep_search file_search find_by_name codebase_search'.split(' '),
);
/** 手元に閉じていて、作業場所も外も変えない道具。下位のエージェントの操作は、1つずつ別に届く。 */
const LOCAL = new Set(
  (
    'search_web web_search read_url_content ask_question command_status task_status update_steps ' +
    'define_subagent invoke_subagent manage_subagents swarm schedule'
  ).split(' '),
);
const WRITERS = /^(?:write|edit|create|append|replace|patch)_/;

/** 触る場所。1回で何か所も直す道具は、場所ごとに書くことがある。 */
const placesIn = (args: Raw): string[] =>
  [args, ...list(args['Edits'])]
    .flatMap((each) => [each['Path'], each['TargetFile'], each['AbsolutePath']])
    .map(text)
    .filter(Boolean);

/** helpers: この会話と、下位のエージェントの会話の番号。 */
export function toAsked(name: string, args: Raw, helpers: ReadonlySet<string>): Asked {
  // 動いているコマンドへ、後から文字を渡せる
  if (name === 'manage_task') return toTyping(text(args['Input']));
  const places = placesIn(args);
  const isWriting = WRITERS.test(name);
  if ((isWriting || READERS.has(name)) && places.length > 0) {
    return { actions: places.map((path) => ({ kind: 'file', path, isWriting })) };
  }
  return { actions: [toAction(name, args, helpers)] };
}

function toAction(name: string, args: Raw, helpers: ReadonlySet<string>): Action {
  if (name === 'run_command') {
    const [command, at] = [text(args['CommandLine']), text(args['Cwd'])];
    return { kind: 'command', command, isContained: false, ...(at === '' ? {} : { at }) };
  }
  if (name === 'send_message') {
    return helpers.has(text(args['Recipient']))
      ? { kind: 'tool', name, isReading: true }
      : { kind: 'speak' };
  }
  if (name === 'call_mcp_tool') {
    const [server, tool] = [text(args['ServerName']), text(args['ToolName'])];
    return { kind: 'tool', name: `${server}: ${tool}`, isReading: isReadTool(server, tool) };
  }
  if (SEARCHERS.has(name)) {
    const isSearching = name === 'grep_search' || name === 'codebase_search';
    const place = placesIn(args)[0] ?? (text(args['SearchPath'] ?? args['DirectoryPath']) || '.');
    return { kind: 'file', path: place, isWriting: false, isSearching };
  }
  return { kind: 'tool', name, isReading: LOCAL.has(name) };
}

/** 囲いは環境変数を隠さないので、CLIへ渡さない。CLI自身がつなぐのに使う物は残す。 */
export function environmentOf(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const hidden = new Set(HIDDEN_NAMES.filter((name) => name !== 'GEMINI_API_KEY'));
  return Object.fromEntries(Object.entries(environment).filter(([name]) => !hidden.has(name)));
}

/** Windowsの囲いは確かめていない。 */
export const whyNoTrust = (platform: string = process.platform): string | undefined =>
  platform === 'win32' ? 'Windowsでは、囲いの効き方を確かめていない（WSLなら使える）' : undefined;
