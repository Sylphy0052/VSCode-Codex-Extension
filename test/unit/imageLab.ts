/** 画像のテストで使う、本物の形の画像と、Codexの代わり。 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import type { Connect } from '../../src/core/adapters/rpc';

type Raw = Record<string, unknown>;
const HEADS = {
  png: Buffer.from('89504e470d0a1a0a', 'hex'),
  jpg: Buffer.from('ffd8ffe0', 'hex'),
  webp: Buffer.from('RIFF0000WEBP', 'latin1'),
  gif: Buffer.from('GIF89a', 'latin1'),
};
/** 中身がtextごとに違う画像。 */
export const picture = (type: keyof typeof HEADS = 'png', text = 'a'): Buffer =>
  Buffer.concat([HEADS[type], Buffer.from(text)]);

/** できた画像の知らせ。 */
export const done = (more: Raw = {}): Raw => ({
  ...{ type: 'imageGeneration', id: 'ig1', status: 'completed', failure: null },
  ...{ revisedPrompt: '青い丸の絵', result: picture().toString('base64') },
  ...more,
});

interface Call {
  method: string;
  params: Raw;
}
export interface CodexRun {
  calls: Call[];
  isStopped: boolean;
  cwd: string;
  /** 発言が届いた時に、入力の画像の場所から読めた中身。 */
  inputs: { path: string; data: Buffer }[];
  /** 作業場所の権限。 */
  mode: number;
  note(method: string, params: Raw): void;
  exit(reason: string): void;
}

/** 呼び出しに応える。画像は、itemsで決めておくか、テストが後から届ける。 */
export class FakeCodex {
  readonly runs: CodexRun[] = [];
  /** 決まった応えを替える。 */
  replies: Record<string, Raw> = {};
  /** 発言が届いたら、すぐ届ける項目。 */
  items: Raw[] = [done()];
  /** 画像を届けたら、すぐ応答を終えるか。終えないと、量の知らせを待たれる。 */
  isEnding = true;

  get run(): CodexRun {
    const last = this.runs.at(-1);
    if (last === undefined) throw new Error('Codexが動いていない');
    return last;
  }
  params(method: string): Raw {
    const found = this.run.calls.find((call) => call.method === method);
    if (found === undefined) throw new Error(`${method}が呼ばれていない`);
    return found.params;
  }
  item(item: Raw): void {
    this.run.note('item/completed', { item });
  }
  end(turn: Raw = { status: 'completed' }): void {
    this.run.note('turn/completed', { turn });
  }

  readonly connect: Connect = ({ cwd, onMessage, onExit }) => {
    const run: CodexRun = {
      ...{ calls: [], isStopped: false, cwd, inputs: [], mode: statSync(cwd).mode & 0o777 },
      note: (method, params) => {
        const tell = (name: string, more: Raw): void =>
          onMessage({ method: name, params: { threadId: 'th1', ...more } });
        tell(method, params);
        const item = params['item'] as Raw | undefined;
        const isDrawn = method === 'item/completed' && item?.['type'] === 'imageGeneration';
        if (isDrawn && this.isEnding) tell('turn/completed', { ...params, turn: {} });
      },
      exit: (reason) => onExit({ reason, code: 1 }),
    };
    this.runs.push(run);
    const replies: Record<string, Raw> = {
      'account/read': { account: { type: 'chatgpt' }, requiresOpenaiAuth: true },
      'config/read': { config: { mcp_servers: { mine: { command: 'x' } } } },
      ...this.replies,
    };
    const answer = (id: number, { method, params }: Call): void => {
      if (run.isStopped) return;
      const opened = {
        thread: { id: 'th1' },
        activePermissionProfile: { id: params?.['permissions'] },
      };
      onMessage({ id, result: replies[method] ?? (method === 'thread/start' ? opened : {}) });
      if (method !== 'turn/start') return;
      for (const { type, path } of params['input'] as { type: string; path: string }[]) {
        if (type !== 'localImage') continue;
        run.inputs.push({ path, data: existsSync(path) ? readFileSync(path) : Buffer.of() });
      }
      for (const item of this.items) run.note('item/completed', { item });
    };
    return {
      send: (message) => {
        const { id, method, params } = message as Call & { id?: number };
        run.calls.push({ method, params });
        if (id !== undefined) queueMicrotask(() => answer(id, { method, params }));
        return true;
      },
      stop: () => void (run.isStopped = true),
    };
  };
}
