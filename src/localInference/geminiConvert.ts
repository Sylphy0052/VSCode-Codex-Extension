/**
 * Antigravity（agy）が送るGemini形式の要求を、Ollamaの`/api/chat`の要求へ変え、
 * Ollamaの応答の1行をGemini形式の応答の1件へ戻す（Issue #2671）。
 *
 * 知らない項目は黙って落とさず、理由を付けて断る。落とすと、会話の内容の一部がモデルへ
 * 届かないまま応答が返り、利用者が気付けないため。項目名はGemini APIとOllamaの公式資料に
 * 合わせ、agy 1.6.1が実際に送った項目（`contents`・`systemInstruction`・`tools`・
 * `generationConfig`）は実測で確かめた。
 */

type JsonRecord = Record<string, unknown>;

export interface OllamaToolCall {
  function: { name: string; arguments: JsonRecord };
}

export interface OllamaMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  images?: string[];
  tool_calls?: OllamaToolCall[];
  /** `role: 'tool'`の結果を返した関数の名前。 */
  tool_name?: string;
}

export interface OllamaChatRequest {
  model: string;
  messages: OllamaMessage[];
  tools?: {
    type: 'function';
    function: { name: string; description: string; parameters: unknown };
  }[];
  stream: true;
  /** 文脈長を超えた要求を黙って切り詰めず、エラーにする。 */
  truncate: false;
  /** 生成が文脈長に達したとき、前半を捨てて続けず止める。 */
  shift: false;
  options: JsonRecord;
}

export interface OllamaTarget {
  modelId: string;
  contextTokens: number;
  /** モデルが画像を受け付けるか（Ollamaの`vision`の申告）。 */
  acceptsImages: boolean;
}

export type GeminiConversion =
  { ok: true; request: OllamaChatRequest } | { ok: false; message: string };

/** Gemini形式の応答の1件（SSEの`data:`の中身）。 */
export interface GeminiChunk {
  candidates: {
    index: 0;
    content: { role: 'model'; parts: JsonRecord[] };
    finishReason?: string;
  }[];
  modelVersion: string;
  usageMetadata?: {
    promptTokenCount: number;
    candidatesTokenCount: number;
    totalTokenCount: number;
  };
}

export type OllamaLineResult =
  | { kind: 'chunk'; chunk: GeminiChunk; isDone: boolean }
  | { kind: 'skip' }
  | { kind: 'error'; message: string };

class Refusal extends Error {}

const refuse = (message: string): never => {
  throw new Refusal(message);
};

function asRecord(value: unknown): JsonRecord | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as JsonRecord)
    : undefined;
}

function asArray(value: unknown, where: string): unknown[] {
  if (value === undefined) {
    return [];
  }
  return Array.isArray(value) ? value : refuse(`${where}が配列ではありません`);
}

function requireRecord(value: unknown, where: string): JsonRecord {
  return asRecord(value) ?? refuse(`${where}がオブジェクトではありません`);
}

function requireText(value: unknown, where: string): string {
  return typeof value === 'string' ? value : refuse(`${where}が文字列ではありません`);
}

function rejectUnknownKeys(record: JsonRecord, known: ReadonlySet<string>, where: string): void {
  const unknown = Object.keys(record).filter((key) => !known.has(key));
  if (unknown.length > 0) {
    refuse(`${where}の項目（${unknown.join('、')}）には対応していません`);
  }
}

const REQUEST_KEYS: ReadonlySet<string> = new Set([
  'contents',
  'systemInstruction',
  'tools',
  'toolConfig',
  'generationConfig',
  // 安全の設定は推論先のモデルに当てる仕組みが無く、会話の内容でもないため読み捨てる
  'safetySettings',
  'model',
]);
const PART_KEYS: ReadonlySet<string> = new Set([
  'text',
  'thought',
  'thoughtSignature',
  'inlineData',
  'functionCall',
  'functionResponse',
]);
const TOOL_KEYS: ReadonlySet<string> = new Set(['functionDeclarations']);
const DECLARATION_KEYS: ReadonlySet<string> = new Set([
  'name',
  'description',
  'parameters',
  'parametersJsonSchema',
]);
const FUNCTION_RESPONSE_KEYS: ReadonlySet<string> = new Set(['id', 'name', 'response']);
/** 生成の設定のうち、Ollamaの`options`へ写すもの。 */
const GENERATION_OPTIONS: Readonly<Record<string, string>> = {
  temperature: 'temperature',
  topP: 'top_p',
  topK: 'top_k',
  seed: 'seed',
  maxOutputTokens: 'num_predict',
  stopSequences: 'stop',
};
/** 思考の量の指定。Ollamaのモデルは思考の有無を自分で決めるため、読み捨てる。 */
const IGNORED_GENERATION_KEYS: ReadonlySet<string> = new Set(['thinkingConfig']);

/** Gemini形式の`parameters`（型名が大文字のこともある）をJSON Schemaの型名へそろえる。 */
function normalizeSchema(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(normalizeSchema);
  }
  const record = asRecord(value);
  if (record === undefined) {
    return value;
  }
  return Object.fromEntries(
    Object.entries(record).map(([key, item]) => [
      key,
      key === 'type' && typeof item === 'string' ? item.toLowerCase() : normalizeSchema(item),
    ]),
  );
}

function convertTools(value: unknown): NonNullable<OllamaChatRequest['tools']> {
  return asArray(value, 'tools').flatMap((item, index) => {
    const tool = requireRecord(item, `tools[${index}]`);
    rejectUnknownKeys(tool, TOOL_KEYS, `tools[${index}]`);
    return asArray(tool['functionDeclarations'], 'functionDeclarations').map((entry, at) => {
      const declaration = requireRecord(entry, `functionDeclarations[${at}]`);
      rejectUnknownKeys(
        declaration,
        DECLARATION_KEYS,
        `関数の宣言「${String(declaration['name'])}」`,
      );
      const name = requireText(declaration['name'], `functionDeclarations[${at}].name`);
      const description = declaration['description'];
      return {
        type: 'function' as const,
        function: {
          name,
          description: typeof description === 'string' ? description : '',
          parameters: declaration['parametersJsonSchema'] ??
            normalizeSchema(declaration['parameters']) ?? { type: 'object' },
        },
      };
    });
  });
}

function convertToolConfig(value: unknown): void {
  if (value === undefined) {
    return;
  }
  const config = requireRecord(value, 'toolConfig');
  rejectUnknownKeys(config, new Set(['functionCallingConfig']), 'toolConfig');
  const calling = asRecord(config['functionCallingConfig']);
  const mode = calling?.['mode'];
  // Ollamaには関数の呼び出しを強いる・禁じる指定が無い。既定（AUTO）以外は守れないので断る
  if (calling !== undefined) {
    rejectUnknownKeys(calling, new Set(['mode']), 'functionCallingConfig');
  }
  if (mode !== undefined && mode !== 'AUTO') {
    refuse(`関数の呼び出しの指定（${String(mode)}）には対応していません`);
  }
}

function convertGenerationConfig(value: unknown): JsonRecord {
  if (value === undefined) {
    return {};
  }
  const config = requireRecord(value, 'generationConfig');
  const options: JsonRecord = {};
  for (const [key, item] of Object.entries(config)) {
    const target = GENERATION_OPTIONS[key];
    if (target !== undefined) {
      options[target] = item;
    } else if (!IGNORED_GENERATION_KEYS.has(key)) {
      refuse(`生成の設定（${key}）には対応していません`);
    }
  }
  return options;
}

function convertSystem(value: unknown): OllamaMessage[] {
  if (value === undefined) {
    return [];
  }
  const instruction = requireRecord(value, 'systemInstruction');
  const text = asArray(instruction['parts'], 'systemInstruction.parts')
    .map((item, index) => {
      const part = requireRecord(item, `systemInstruction.parts[${index}]`);
      rejectUnknownKeys(part, new Set(['text']), 'systemInstruction');
      return requireText(part['text'], `systemInstruction.parts[${index}].text`);
    })
    .join('');
  return text === '' ? [] : [{ role: 'system', content: text }];
}

function readImage(value: unknown, target: OllamaTarget): string {
  const blob = requireRecord(value, 'inlineData');
  const mimeType = requireText(blob['mimeType'], 'inlineData.mimeType');
  if (!mimeType.startsWith('image/')) {
    refuse(`添付の形式（${mimeType}）には対応していません`);
  }
  if (!target.acceptsImages) {
    refuse(`モデル「${target.modelId}」は画像に対応していません`);
  }
  return requireText(blob['data'], 'inlineData.data');
}

function readFunctionResponse(value: unknown): OllamaMessage {
  const response = requireRecord(value, 'functionResponse');
  rejectUnknownKeys(response, FUNCTION_RESPONSE_KEYS, 'functionResponse');
  return {
    role: 'tool',
    tool_name: requireText(response['name'], 'functionResponse.name'),
    content: JSON.stringify(response['response'] ?? {}),
  };
}

function readFunctionCall(value: unknown): OllamaToolCall {
  const call = requireRecord(value, 'functionCall');
  rejectUnknownKeys(call, new Set(['id', 'name', 'args']), 'functionCall');
  return {
    function: {
      name: requireText(call['name'], 'functionCall.name'),
      arguments: asRecord(call['args']) ?? {},
    },
  };
}

/** 1件の`contents`を、部品の順を保ってOllamaのメッセージの並びへ変える。 */
function convertContent(value: unknown, index: number, target: OllamaTarget): OllamaMessage[] {
  const content = requireRecord(value, `contents[${index}]`);
  const role = content['role'] === 'model' ? 'assistant' : 'user';
  const messages: OllamaMessage[] = [];
  let text = '';
  let images: string[] = [];
  let calls: OllamaToolCall[] = [];
  const flush = (): void => {
    if (text !== '' || images.length > 0 || calls.length > 0) {
      messages.push({
        role,
        content: text,
        ...(images.length > 0 ? { images } : {}),
        ...(calls.length > 0 ? { tool_calls: calls } : {}),
      });
    }
    text = '';
    images = [];
    calls = [];
  };
  asArray(content['parts'], `contents[${index}].parts`).forEach((item, at) => {
    const part = requireRecord(item, `contents[${index}].parts[${at}]`);
    rejectUnknownKeys(part, PART_KEYS, '会話の部品');
    // 思考の部分はモデルが前のターンで考えた中身で、送り返す仕組みがOllamaに無い
    if (part['thought'] === true) {
      return;
    }
    if (part['text'] !== undefined) {
      text += requireText(part['text'], 'text');
    } else if (part['inlineData'] !== undefined) {
      images = [...images, readImage(part['inlineData'], target)];
    } else if (part['functionCall'] !== undefined) {
      calls = [...calls, readFunctionCall(part['functionCall'])];
    } else if (part['functionResponse'] !== undefined) {
      flush();
      messages.push(readFunctionResponse(part['functionResponse']));
    }
  });
  flush();
  return messages;
}

/** Gemini形式の要求の本文を、Ollamaの`/api/chat`の要求へ変える。変えられない項目があれば断る。 */
export function geminiToOllama(body: unknown, target: OllamaTarget): GeminiConversion {
  try {
    const request = requireRecord(body, '要求の本文');
    rejectUnknownKeys(request, REQUEST_KEYS, '要求');
    convertToolConfig(request['toolConfig']);
    const tools = convertTools(request['tools']);
    const messages = [
      ...convertSystem(request['systemInstruction']),
      ...asArray(request['contents'], 'contents').flatMap((item, index) =>
        convertContent(item, index, target),
      ),
    ];
    return {
      ok: true,
      request: {
        model: target.modelId,
        messages,
        ...(tools.length > 0 ? { tools } : {}),
        stream: true,
        truncate: false,
        shift: false,
        options: {
          ...convertGenerationConfig(request['generationConfig']),
          num_ctx: target.contextTokens,
        },
      },
    };
  } catch (error) {
    if (error instanceof Refusal) {
      return { ok: false, message: error.message };
    }
    throw error;
  }
}

const FINISH_REASONS: Readonly<Record<string, string>> = { stop: 'STOP', length: 'MAX_TOKENS' };

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

function readToolCalls(value: unknown, newId: () => string): JsonRecord[] | string {
  const calls: JsonRecord[] = [];
  for (const item of Array.isArray(value) ? value : []) {
    const fn = asRecord(asRecord(item)?.['function']);
    const name = fn?.['name'];
    if (typeof name !== 'string' || name === '') {
      return 'ローカルのモデルが、名前の無い関数の呼び出しを返しました';
    }
    let args: unknown = fn?.['arguments'] ?? {};
    if (typeof args === 'string') {
      try {
        args = JSON.parse(args) as unknown;
      } catch {
        return `ローカルのモデルが、関数「${name}」の引数を読めない形で返しました`;
      }
    }
    const record = asRecord(args);
    if (record === undefined) {
      return `ローカルのモデルが、関数「${name}」の引数をオブジェクト以外で返しました`;
    }
    calls.push({ functionCall: { id: newId(), name, args: record } });
  }
  return calls;
}

/** Ollamaの応答の1行を、Gemini形式の応答の1件へ変える。エラーの行と読めない行は`error`で返す。 */
export function ollamaLineToGemini(
  line: string,
  modelId: string,
  newId: () => string,
): OllamaLineResult {
  if (line.trim() === '') {
    return { kind: 'skip' };
  }
  let item: JsonRecord | undefined;
  try {
    item = asRecord(JSON.parse(line));
  } catch {
    item = undefined;
  }
  if (item === undefined) {
    return { kind: 'error', message: 'ローカルの推論先の応答を読めませんでした' };
  }
  if (item['error'] !== undefined) {
    return {
      kind: 'error',
      message: `ローカルの推論先がエラーを返しました（${String(item['error'])}）`,
    };
  }
  const message = asRecord(item['message']) ?? {};
  const parts: JsonRecord[] = [];
  if (typeof message['thinking'] === 'string' && message['thinking'] !== '') {
    parts.push({ text: message['thinking'], thought: true });
  }
  if (typeof message['content'] === 'string' && message['content'] !== '') {
    parts.push({ text: message['content'] });
  }
  const calls = readToolCalls(message['tool_calls'], newId);
  if (typeof calls === 'string') {
    return { kind: 'error', message: calls };
  }
  parts.push(...calls);
  const isDone = item['done'] === true;
  if (!isDone && parts.length === 0) {
    return { kind: 'skip' };
  }
  const reason = item['done_reason'];
  const chunk: GeminiChunk = {
    candidates: [
      {
        index: 0,
        // 終わりの1件に部品が無いと、agyは空の応答として扱うことがある
        content: { role: 'model', parts: parts.length > 0 ? parts : [{ text: '' }] },
        ...(isDone
          ? { finishReason: (typeof reason === 'string' && FINISH_REASONS[reason]) || 'OTHER' }
          : {}),
      },
    ],
    modelVersion: modelId,
  };
  if (isDone) {
    // `prompt_eval_count`は要求の全量で、`prompt_eval_cached_count`はその内数。足すと
    // キャッシュの分を二重に数え、agyの使用量が上限を超える（Ollama 0.34.4で実測。Issue #2677）
    const prompt = count(item['prompt_eval_count']);
    const output = count(item['eval_count']);
    chunk.usageMetadata = {
      promptTokenCount: prompt,
      candidatesTokenCount: output,
      totalTokenCount: prompt + output,
    };
  }
  return { kind: 'chunk', chunk, isDone };
}
