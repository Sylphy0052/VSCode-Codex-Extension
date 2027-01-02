/** Claude Codeで選べるモデル。会話は始めず、起動の返事だけを読む（2.1.358で確かめた形）。 */
import { randomUUID } from 'node:crypto';
import type { Catalog, CommandOption, ModelOption } from '../../shared/model';
import { LineProcess } from '../lineProcess';
import type { ClaudeOptions } from './claude';
import { claudeEnv, findCommand } from './command';
import { toCommands } from './commandList';
import { isRecord, pageOf, record, text, type Raw } from './raw';

const LIMIT_MS = 30_000;
/** CLIが「選ばない」を表すのに使う名前。 */
const UNSET = 'default';

/** フックを動かすと、開くたびに利用者の道具が動き、数秒遅くなる。 */
const ARGS = [
  '--print',
  ...['--input-format', 'stream-json'],
  ...['--output-format', 'stream-json'],
  '--verbose',
  '--no-session-persistence',
  ...['--settings', JSON.stringify({ disableAllHooks: true })],
];

export async function catalogClaude(options: ClaudeOptions, cwd: string): Promise<Catalog> {
  const [greeting, settings] = await askClaude(options, cwd, [
    { subtype: 'initialize' },
    { subtype: 'get_settings' },
  ]);
  return toCatalog(record(greeting), text(record(record(settings)['applied'])['model']));
}

/** 候補に出さない物。画面で選ぶ設定や会話と食い違うか、端末の表示を変えるだけか、CLIが裏で使う。 */
const HIDDEN = new Set([
  ...['clear', 'model', 'effort', 'fast', 'rename'],
  ...['color', 'focus'],
  ...['heapdump', 'workflow-launch-exec'],
]);
/** 一覧の形が変わって読めなくても、モデルは選べるようにする。 */
function commandsIn(greeting: Raw): { commands?: CommandOption[] } {
  if (!Array.isArray(greeting['commands'])) return {};
  const commands = toCommands(
    pageOf(greeting, 'commands').map((command) => ({
      name: text(command['name']),
      note: text(command['description']),
      hint: text(command['argumentHint']),
    })),
    (name) => HIDDEN.has(name) || name.startsWith('__'),
  );
  return { commands };
}

/** own: 選ばないときに使われるモデル。利用者の設定で決まり、CLIの「default」とは違うことがある。 */
export function toCatalog(greeting: Raw, own: string): Catalog {
  const all = pageOf(greeting, 'models');
  const models = all.filter((model) => model['value'] !== UNSET).map(toOption);
  const rest = commandsIn(greeting);
  const unset = all.find((m) => m['value'] !== UNSET && isNamed(m, own));
  if (unset === undefined) {
    return { models, ...rest, ...(own === '' ? {} : { unset: bare(own) }) };
  }
  const { name, efforts } = toOption(unset);
  return { models, ...rest, unset: { name, efforts } };
}

const bare = (name: string): { name: string; efforts: string[] } => ({ name, efforts: [] });
const isNamed = (model: Raw, id: string): boolean =>
  model['value'] === id || model['resolvedModel'] === id;

function toOption(model: Raw): ModelOption {
  const [id, note, levels] = [
    text(model['value']),
    text(model['description']),
    model['supportedEffortLevels'],
  ];
  return {
    id,
    name: text(model['displayName']) || id,
    ...(note === '' ? {} : { note }),
    efforts: model['supportsEffort'] === true && Array.isArray(levels) ? levels.map(String) : [],
  };
}

/** 会話を始めずに、指示を順に出し、返事を同じ順で返す。 */
export function askClaude(
  options: ClaudeOptions,
  cwd: string,
  requests: Raw[],
  {
    args = [],
    limitMs = LIMIT_MS,
    signal,
  }: { args?: string[]; limitMs?: number; signal?: AbortSignal } = {},
): Promise<Raw[]> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const answers = new Map<string, Raw>();
    const ids: string[] = requests.map(() => randomUUID());
    const connect = options.connect ?? ((o) => new LineProcess(o));
    const finish = (act: () => void): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      process.stop();
      act();
    };
    const onAbort = (): void => finish(() => reject(signal?.reason as Error));
    signal?.addEventListener('abort', onAbort);
    const timer = setTimeout(
      () => finish(() => reject(new Error('Claude Codeが時間内に返事をしなかった'))),
      limitMs,
    );
    const process = connect({
      command: findCommand(options.command()) ?? options.command(),
      args: [...ARGS, ...args],
      cwd,
      environment: claudeEnv(),
      onMessage: (message) => {
        const response = isRecord(message) ? record(message['response']) : {};
        const id = text(response['request_id']);
        if (!ids.includes(id)) return;
        if (response['subtype'] === 'error') {
          finish(() => reject(new Error(text(response['error']) || '理由は不明')));
          return;
        }
        answers.set(id, record(response['response']));
        if (answers.size === ids.length) {
          finish(() => resolve(ids.map((each) => record(answers.get(each)))));
        }
      },
      onExit: ({ reason }) => finish(() => reject(new Error(reason))),
    });
    requests.forEach((request, index) => {
      process.send({ type: 'control_request', request_id: ids[index] ?? '', request });
    });
  });
}
