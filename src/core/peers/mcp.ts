/** MCPの1通に答える。ツールを持つ側に要る分だけを扱う（一覧、呼び出し、生存の確認）。 */
import { isRecord, record, text, type Raw } from '../adapters/raw';

export interface Tool {
  name: string;
  description: string;
  inputSchema: Raw;
  /** ツールの結果の文。Refusalを投げると、できなかった理由としてAIに返る。 */
  run(args: Raw, signal: AbortSignal): Promise<string> | string;
}
/** できない理由。AIが読んで、次の手を決める。 */
export class Refusal extends Error {}

const LATEST = '2025-06-18';
const NO_METHOD = -32601;
const BAD_REQUEST = -32600;

const isId = (value: unknown): value is string | number =>
  typeof value === 'string' || typeof value === 'number';

/** 返事の要らない通知にはundefinedを返す。 */
export async function answerMcp(
  message: unknown,
  server: { name: string; instructions: string; tools: readonly Tool[] },
  signal: AbortSignal,
): Promise<Raw | undefined> {
  if (!isRecord(message) || typeof message['method'] !== 'string') {
    return { jsonrpc: '2.0', id: null, error: { code: BAD_REQUEST, message: 'invalid request' } };
  }
  const { id, method } = message;
  if (!isId(id)) return undefined;
  const reply = (result: Raw): Raw => ({ jsonrpc: '2.0', id, result });
  const params = record(message['params']);
  switch (method) {
    case 'initialize':
      return reply({
        protocolVersion: text(params['protocolVersion']) || LATEST,
        capabilities: { tools: {} },
        serverInfo: { name: server.name, version: '2' },
        instructions: server.instructions,
      });
    case 'ping':
      return reply({});
    case 'tools/list':
      return reply({
        tools: server.tools.map(({ name, description, inputSchema }) => ({
          ...{ name, description, inputSchema },
        })),
      });
    case 'tools/call': {
      const name = text(params['name']);
      const tool = server.tools.find((each) => each.name === name);
      const said = await call(tool, name, record(params['arguments']), signal);
      return reply({
        content: [{ type: 'text', text: said.text }],
        ...(said.isError ? { isError: true } : {}),
      });
    }
    default:
      return { jsonrpc: '2.0', id, error: { code: NO_METHOD, message: `unknown: ${method}` } };
  }
}

async function call(
  tool: Tool | undefined,
  name: string,
  args: Raw,
  signal: AbortSignal,
): Promise<{ text: string; isError: boolean }> {
  if (tool === undefined) return { text: `ツール「${name}」は無い`, isError: true };
  try {
    return { text: await tool.run(args, signal), isError: false };
  } catch (error) {
    if (error instanceof Refusal) return { text: error.message, isError: true };
    // 記録の読み書きの失敗など。黙ると、AIは送れたと思う
    const reason = error instanceof Error ? error.message : String(error);
    return { text: `拡張機能の側で失敗した: ${reason}`, isError: true };
  }
}
