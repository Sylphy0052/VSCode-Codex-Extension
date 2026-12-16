/**
 * ユーザーへの問い合わせ。
 *
 * app-serverからは2種類の「聞いてくる」要求が来る。
 *
 * - `item/tool/requestUserInput`: ツールがユーザーへ質問する。応答は質問idごとの答え
 * - `mcpServer/elicitation/request`: MCPサーバがフォーム入力を求める。応答は action と中身
 *
 * どちらも「ラベルと説明が付いた入力欄の並び」に落とせるので、`PendingPrompt` へ
 * 正規化して描画を1つにまとめる。応答の形だけ要求ごとに戻す。
 *
 * **応答を返さない限りapp-serverは待ち続ける**。画面を閉じるときは必ず解決すること。
 */

import { SERVER_REQUEST_METHODS } from './approvals';
import type {
  PendingPrompt,
  PromptField,
  PromptOption,
  PromptSubmission,
} from '../provider/prompt';
export type {
  PendingPrompt,
  PromptField,
  PromptInput,
  PromptOption,
  PromptSubmission,
} from '../provider/prompt';

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const rec = (v: unknown): Record<string, unknown> | undefined =>
  typeof v === 'object' && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;

/**
 * 問い合わせを表示用に整える。扱えない要求は undefined を返す。
 */
export function describePrompt(
  requestId: number | string,
  method: string,
  params: Record<string, unknown>,
): PendingPrompt | undefined {
  if (method === SERVER_REQUEST_METHODS.requestUserInput) {
    return describeUserInput(requestId, params);
  }
  if (method === SERVER_REQUEST_METHODS.elicitation) {
    return describeElicitation(requestId, params);
  }
  return undefined;
}

function describeUserInput(
  requestId: number | string,
  params: Record<string, unknown>,
): PendingPrompt | undefined {
  const raw = params['questions'];
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const fields: PromptField[] = [];
  for (const entry of raw) {
    const question = rec(entry);
    const id = str(question?.['id']);
    if (question === undefined || id === '') {
      continue;
    }
    const options = readOptions(question['options']);
    fields.push({
      id,
      label: str(question['header']) || id,
      description: str(question['question']),
      options,
      // 複数選択を求める指定がプロトコルに無いため1つだけ選ばせる
      multiple: false,
      // 選択肢が無ければそもそも自由入力。isOther は選択肢に足す形
      allowOther: options.length === 0 || question['isOther'] === true,
      secret: question['isSecret'] === true,
      input: 'text',
      required: false,
      defaultValue: '',
      // 質問はどれも自由入力。プロトコルに必須・数値の指定が無い
      integer: false,
      minimum: undefined,
      maximum: undefined,
    });
  }
  if (fields.length === 0) {
    return undefined;
  }
  return {
    requestId,
    kind: 'userInput',
    title: '入力を求められています',
    source: '',
    message: '',
    blocking: params['isBlocking'] !== false,
    fields,
    errors: {},
    url: undefined,
  };
}

function describeElicitation(
  requestId: number | string,
  params: Record<string, unknown>,
): PendingPrompt {
  const serverName = str(params['serverName']);
  const mode = str(params['mode']);
  const base = {
    requestId,
    kind: 'elicitation' as const,
    title: '入力を求められています',
    source: serverName === '' ? '不明なMCPサーバ' : serverName,
    message: str(params['message']),
    // elicitationはターン外でも届く。止めている前提にしない
    blocking: false,
    errors: {},
  };

  if (mode === 'url') {
    // 行き先を見せるだけにする。押すだけで外部へ飛ぶ導線は作らない
    return { ...base, fields: [], url: str(params['url']) || undefined };
  }

  return { ...base, fields: readElicitationFields(params['requestedSchema']), url: undefined };
}

/**
 * `requestedSchema` から入力欄を組む。
 *
 * `openai/form` モードではスキーマの形が保証されないため、読めない部分は落として
 * 自由入力にもしない（**作った入力欄で嘘の値を送らない**）。読めるものが1つも
 * 無ければ空になり、画面は拒否だけができる状態になる。
 */
export function readElicitationFields(requestedSchema: unknown): PromptField[] {
  const schema = rec(requestedSchema);
  const properties = rec(schema?.['properties']);
  if (properties === undefined) {
    return [];
  }
  const required = Array.isArray(schema?.['required'])
    ? schema['required'].filter((v): v is string => typeof v === 'string')
    : [];

  const fields: PromptField[] = [];
  for (const [id, value] of Object.entries(properties)) {
    const property = rec(value);
    if (property === undefined) {
      continue;
    }
    fields.push(readElicitationField(id, property, required.includes(id)));
  }
  return fields;
}

function readElicitationField(
  id: string,
  property: Record<string, unknown>,
  required: boolean,
): PromptField {
  const type = str(property['type']);
  const options = readEnumOptions(property);
  // 複数選択は要素側に型と範囲が入る（`items`）。単一の項目はその場に入る
  const constraints = (type === 'array' ? rec(property['items']) : undefined) ?? property;
  return {
    id,
    label: str(property['title']) || id,
    description: str(property['description']),
    options,
    multiple: type === 'array',
    // スキーマが選択肢を決めている。勝手に自由入力を足すと想定外の値を送ることになる
    allowOther: false,
    secret: str(property['format']) === 'password',
    // 未知の型はテキストとして扱う。画面を壊さないため
    input:
      type === 'boolean' ? 'boolean' : type === 'number' || type === 'integer' ? 'number' : 'text',
    required,
    defaultValue: defaultOf(property['default']),
    integer: type === 'integer' || str(constraints['type']) === 'integer',
    minimum: num(constraints['minimum']),
    maximum: num(constraints['maximum']),
  };
}

/**
 * enumの選択肢を読む。
 *
 * 表示名は `enumNames`（MCPの慣習）が優先。複数選択は `items` の下に入る。
 */
function readEnumOptions(property: Record<string, unknown>): PromptOption[] {
  const items = rec(property['items']);
  // ACPのフォームは表示名付きの選択肢をoneOf、複数選択をitems.anyOfで渡す。
  const variants = property['oneOf'] ?? items?.['anyOf'];
  if (Array.isArray(variants)) {
    return variants.flatMap((variant) => {
      const option = rec(variant);
      const value = str(option?.['const']);
      return value ? [{ value, label: str(option?.['title']) || value, description: '' }] : [];
    });
  }
  const source = Array.isArray(property['enum']) ? property : (items ?? {});
  const values = Array.isArray(source['enum']) ? source['enum'] : [];
  const names = Array.isArray(source['enumNames']) ? source['enumNames'] : [];

  const options: PromptOption[] = [];
  values.forEach((value, index) => {
    if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
      return;
    }
    const text = String(value);
    const name = names[index];
    options.push({
      value: text,
      label: typeof name === 'string' && name !== '' ? name : text,
      description: '',
    });
  });
  return options;
}

/** スキーマの数値。数でない指定は制約なしとして扱う（画面を壊さないため）。 */
function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function defaultOf(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  return '';
}

function readOptions(raw: unknown): PromptOption[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const options: PromptOption[] = [];
  for (const entry of raw) {
    const option = rec(entry);
    const label = str(option?.['label']);
    if (label === '') {
      continue;
    }
    options.push({ value: label, label, description: str(option?.['description']) });
  }
  return options;
}

/**
 * 送信された回答をスキーマの制約に照らす。項目idごとに止めた理由を返す。
 *
 * 拒否・取り消しは「答えない」ための経路なので検証しない。塞ぐと回答待ちから
 * 抜けられなくなる。
 *
 * **同じ規則がWebview側（`chatScript.ts` の `promptFieldError`）にもある**。
 * Webviewのスクリプトはテンプレートリテラルでこのモジュールを読み込めないため、
 * 手前で止める分を写している。最終判断はこちら。
 */
export function validatePromptSubmission(
  prompt: PendingPrompt,
  submission: PromptSubmission,
): Record<string, string> {
  if (submission.action !== 'submit') {
    return {};
  }
  const errors: Array<[string, string]> = [];
  for (const field of prompt.fields) {
    const message = checkPromptField(field, valuesOf(submission.values, field.id));
    if (message !== '') {
      errors.push([field.id, message]);
    }
  }
  // 項目名はMCPサーバが決める。`errors[id] = message` だと `__proto__` という名前で
  // 代入が握り潰され、理由が1件も無い（＝検証を通った）ことになる
  return Object.fromEntries(errors);
}

/**
 * 回答から項目の値を取り出す。
 *
 * 項目名はMCPサーバが決めるため、`values[id]` の素引きだと `__proto__` で継承元の
 * オブジェクトが返り、配列として扱ったところで落ちる。自分の項目だけを見る。
 */
function valuesOf(values: Record<string, string[]>, id: string): string[] {
  const given = Object.hasOwn(values, id) ? values[id] : undefined;
  return Array.isArray(given) ? given : [];
}

function checkPromptField(field: PromptField, given: string[]): string {
  const picked = given.filter((v) => v.trim() !== '');
  if (picked.length === 0) {
    return field.required ? '必須項目です' : '';
  }
  if (field.input !== 'number') {
    return '';
  }
  for (const raw of picked) {
    const value = Number(raw);
    if (!Number.isFinite(value)) {
      return '数値を入力してください';
    }
    if (field.integer && !Number.isInteger(value)) {
      return '整数を入力してください';
    }
    if (field.minimum !== undefined && value < field.minimum) {
      return `${String(field.minimum)} 以上の値を入力してください`;
    }
    if (field.maximum !== undefined && value > field.maximum) {
      return `${String(field.maximum)} 以下の値を入力してください`;
    }
  }
  return '';
}

/**
 * 回答を応答の形にする。要求ごとに語彙が違う。
 *
 * 取り消し・拒否は中身を持たせない。**答えていない項目に値を作らない**。
 */
export function buildPromptResponse(prompt: PendingPrompt, submission: PromptSubmission): unknown {
  if (prompt.kind === 'userInput') {
    const answers: Array<[string, { answers: string[] }]> = [];
    for (const field of prompt.fields) {
      const given = submission.action === 'submit' ? valuesOf(submission.values, field.id) : [];
      answers.push([field.id, { answers: given.filter((v) => v !== '') }]);
    }
    return { answers: Object.fromEntries(answers) };
  }

  if (submission.action !== 'submit') {
    return { action: submission.action === 'cancel' ? 'cancel' : 'decline' };
  }
  return { action: 'accept', content: buildElicitationContent(prompt, submission) };
}

/** elicitationの `content`。スキーマの型に合わせて値を戻す。 */
function buildElicitationContent(
  prompt: PendingPrompt,
  submission: PromptSubmission,
): Record<string, unknown> {
  const content: Array<[string, unknown]> = [];
  for (const field of prompt.fields) {
    const given = valuesOf(submission.values, field.id).filter((v) => v !== '');
    if (given.length === 0) {
      // 未入力は送らない。空文字を入れるとサーバ側で「答えた」ことになる
      continue;
    }
    if (field.multiple) {
      content.push([field.id, given]);
      continue;
    }
    const [value] = given;
    if (value === undefined) {
      continue;
    }
    if (field.input === 'boolean') {
      content.push([field.id, value === 'true']);
      continue;
    }
    if (field.input === 'number') {
      const parsed = Number(value);
      if (Number.isFinite(parsed)) {
        content.push([field.id, parsed]);
      }
      continue;
    }
    content.push([field.id, value]);
  }
  // 項目名がそのまま鍵になる。`content[id] = v` だと `__proto__` で値が消える
  return Object.fromEntries(content);
}

/** 非同期の質問の問い合わせidの接頭辞。サーバー要求のidと混ざらないよう文字列にする。 */
export const ASYNC_PROMPT_ID_PREFIX = 'async:';

/** 非同期の質問の問い合わせid。 */
export function asyncPromptId(itemId: string): string {
  return `${ASYNC_PROMPT_ID_PREFIX}${itemId}`;
}

/** 問い合わせが非同期の質問（応答の返し先がサーバー要求に無いもの）か。 */
export function isAsyncPrompt(prompt: PendingPrompt): boolean {
  return prompt.asyncItemId !== undefined;
}

function readAsyncOptions(raw: unknown): PromptOption[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw
    .filter((o): o is string => typeof o === 'string' && o.trim() !== '')
    .map((label) => ({ value: label, label, description: '' }));
}

/**
 * `agentMessage`の`questions`（`{ title, options? }`の並び）を問い合わせにする。
 * 質問が読めなければ`undefined`（出す先が無いものを要対応に残さない）。
 */
export function describeAsyncQuestion(
  itemId: string,
  questions: unknown,
): PendingPrompt | undefined {
  if (!Array.isArray(questions)) {
    return undefined;
  }
  const fields: PromptField[] = [];
  questions.forEach((entry, index) => {
    const question = rec(entry);
    const title = str(question?.['title']).trim();
    if (question === undefined || title === '') {
      return;
    }
    const options = readAsyncOptions(question['options']);
    fields.push({
      id: `q${String(index)}`,
      label: title,
      description: '',
      options,
      multiple: false,
      // 答えは普通の指示文として送る。選択肢以外の返事も許す
      allowOther: true,
      secret: false,
      input: 'text',
      required: true,
      defaultValue: '',
      integer: false,
      minimum: undefined,
      maximum: undefined,
    });
  });
  if (fields.length === 0) {
    return undefined;
  }
  return {
    requestId: asyncPromptId(itemId),
    kind: 'userInput',
    title: 'Codexからの質問です',
    source: '',
    message: '',
    blocking: true,
    fields,
    errors: {},
    url: undefined,
    asyncItemId: itemId,
  };
}

/**
 * 非同期の質問への回答を、利用者入力の本文にする。
 * 質問が複数あっても1通で返すため、質問の題ごとに1行で並べる。
 */
export function buildAsyncAnswerText(prompt: PendingPrompt, submission: PromptSubmission): string {
  const lines: string[] = [];
  for (const field of prompt.fields) {
    const given = valuesOf(submission.values, field.id).filter((v) => v.trim() !== '');
    if (given.length > 0) {
      lines.push(
        prompt.fields.length === 1 ? given.join(', ') : `${field.label}: ${given.join(', ')}`,
      );
    }
  }
  return lines.join('\n');
}
