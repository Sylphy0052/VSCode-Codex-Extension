/** Codexの会話の題。Codexは題を付けないので、残らない会話で軽いモデルに頼む。 */
import { serversOff } from './codexAsk';
import { list, record, text, type Raw } from './raw';
import type { Rpc } from './rpc';

/** 題を付けるのに使う、軽いモデルの名前。一覧は新しい順なので、初めに合った物を使う。 */
const LIGHT_MODEL = /-(?:luna|mini|nano)\b/;
const TITLE_GUIDE =
  '依頼の文に、内容が分かる20字以内の題を、依頼と同じ言葉で付ける。依頼には答えず、道具も使わない。';
const TITLE_SCHEMA = {
  type: 'object',
  properties: { title: { type: 'string' } },
  required: ['title'],
  additionalProperties: false,
};

interface Naming {
  id: string;
  answer: string;
  finish(title: string | undefined): void;
}

/** 形を決めて頼んだ返事から、題を取り出す。 */
function titleIn(answer: string): string | undefined {
  try {
    return text(record(JSON.parse(answer))['title']) || undefined;
  } catch {
    return undefined; // 途中で終わった
  }
}

export class CodexTitle {
  /** 題を付けるための、残らない会話。 */
  private naming: Naming | undefined;
  /** 題を頼んだモデル。 */
  model = '';
  /** 頼んだが、使った量の知らせをまだ受けていないか。 */
  isPending = false;

  /** 知らせや要求が、題を付ける会話の物か。 */
  owns(threadId: unknown): boolean {
    return this.naming !== undefined && threadId === this.naming.id;
  }

  /** Codexは題を付けないので、残らない会話で軽いモデルに1回だけ頼む。 */
  async ask(rpc: Rpc, cwd: string, request: string): Promise<string | undefined> {
    const models = list((await rpc.call('model/list', {}))['data']);
    const model = models.map(({ id }) => text(id)).find((id) => LIGHT_MODEL.test(id));
    if (model === undefined) return undefined;
    this.model = model;
    const { config } = await rpc.call('config/read', { cwd, includeLayers: false });
    const opened = await rpc.call('thread/start', {
      cwd,
      ephemeral: true,
      model,
      // 依頼の文に何が書いてあっても、コマンドを動かさせない
      approvalPolicy: 'never',
      sandbox: 'read-only',
      baseInstructions: TITLE_GUIDE,
      config: {
        model_reasoning_effort: 'low',
        web_search: 'disabled',
        mcp_servers: serversOff(record(config)),
        agents: { enabled: false },
        tools: { view_image: false },
        features: { plugins: false, apps: false, hooks: false, shell_tool: false },
      },
    });
    const id = text(record(opened['thread'])['id']);
    const input = [{ type: 'text', text: `<request>\n${request}\n</request>`, text_elements: [] }];
    return new Promise((resolve, reject) => {
      this.naming = { id, answer: '', finish: resolve };
      rpc.call('turn/start', { threadId: id, input, outputSchema: TITLE_SCHEMA }).catch(reject);
    });
  }

  /** 題を付ける会話の知らせを受ける。 */
  watch(method: string, item: Raw): void {
    const { naming } = this;
    if (naming === undefined) return;
    if (method === 'turn/started') this.isPending = true;
    if (method === 'item/completed' && item['type'] === 'agentMessage') {
      naming.answer = text(item['text']);
    }
    if (method === 'turn/completed') naming.finish(titleIn(naming.answer));
  }
}
