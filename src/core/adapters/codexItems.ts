/** Codexの作業と要求の見せ方。 */
import type { Question } from '../../shared/model';
import type { Edit } from '../edits';
import { COMPACTED } from '../speech';
import { pictureFailure } from './codexPicture';
import { list, near, oneLine, record, showInput, text, type Raw } from './raw';

export interface ShownItem {
  title: string;
  detail?: string;
  output?: string;
  isFailed?: boolean;
  edits?: Edit[];
}

/** `bash -lc '…'`の中身。1行の見出しと、裏のコマンドの見分けに使い、許可の画面には全文を出す。 */
export function bare(command: string): string {
  const inside = /^\S*\/(?:ba|z)?sh -l?c (['"])([\s\S]*)\1$/.exec(command)?.[2];
  return inside === undefined ? command : inside.replaceAll(`'\\''`, "'");
}

const VERBS: Record<string, string> = { add: '作成', delete: '削除', update: '変更' };
function toEdit(change: Raw): Edit {
  const [path, diff] = [text(change['path']), text(change['diff'])];
  const kind = record(change['kind']);
  const moveTo = text(kind['move_path']);
  switch (kind['type']) {
    case 'add':
      return { path, change: { kind: 'write', content: diff } };
    case 'delete':
      return { path, change: { kind: 'delete' } };
    default:
      return { path, ...(moveTo === '' ? {} : { moveTo }), change: { kind: 'patch', diff } };
  }
}
function describeChanges(item: Raw, cwd: string): { title: string; detail: string; edits: Edit[] } {
  const changes = list(item['changes']).map((change) => {
    const kind = record(change['kind']);
    const moved = text(kind['move_path']);
    const path = near(text(change['path']), cwd);
    const name = moved === '' ? path : `${path} → ${near(moved, cwd)}`;
    return { head: `${VERBS[text(kind['type'])] ?? '変更'}: ${name}`, diff: text(change['diff']) };
  });
  const [first] = changes;
  const more = changes.length > 1 ? ` ほか${changes.length - 1}件` : '';
  return {
    title: `${first?.head ?? 'ファイルの変更'}${more}`,
    detail: changes.map(({ head, diff }) => `${head}\n${diff}`).join('\n\n'),
    edits: list(item['changes']).map(toEdit),
  };
}

/** 経過に出す形。出さない物はundefined。 */
export function describeItem(item: Raw, cwd: string): ShownItem | undefined {
  const status = text(item['status']);
  const isFailed = status === 'failed' || status === 'declined';
  switch (item['type']) {
    case 'commandExecution': {
      const command = text(item['command']);
      const exitCode = item['exitCode'];
      return {
        title: `Bash: ${oneLine(bare(command))}`,
        detail: bare(command),
        output: text(item['aggregatedOutput']),
        isFailed: isFailed || (typeof exitCode === 'number' && exitCode !== 0),
      };
    }
    case 'fileChange':
      return { ...describeChanges(item, cwd), isFailed };
    case 'mcpToolCall': {
      const content = list(record(item['result'])['content']).map((part) => text(part['text']));
      return {
        title: `${text(item['server'])}: ${text(item['tool'])}`,
        detail: showInput(record(item['arguments'])),
        output: text(record(item['error'])['message']) || content.join('\n'),
        isFailed,
      };
    }
    case 'imageGeneration': {
      const [detail, reason] = [text(item['revisedPrompt']), pictureFailure(item)];
      return {
        title: '画像の生成',
        ...(detail === '' ? {} : { detail }),
        ...(reason === undefined ? {} : { output: reason }),
        isFailed: isFailed || reason !== undefined,
      };
    }
    case 'contextCompaction':
      return { title: COMPACTED };
    case 'webSearch':
      return { title: `Web検索: ${oneLine(text(item['query']))}` };
    default:
      return undefined;
  }
}

/** 利用者に見せる許可の内容。応じ方が分からない要求はundefined。 */
export function toPermission(
  method: string,
  params: Raw,
  change: Raw | undefined,
  cwd: string,
): { title: string; detail: string; edits?: Edit[] } | undefined {
  switch (method) {
    case 'item/commandExecution/requestApproval': {
      const command = text(params['command']);
      // コマンドが無いのは、通信先の許可など。項目を選ばず全部見せる
      if (command === '') return { title: 'Codexの操作', detail: showInput(params) };
      const place = text(params['cwd']);
      const extra = record(params['additionalPermissions']);
      return {
        title: `Bash: ${oneLine(bare(command))}`,
        detail: [
          command,
          ...(place === '' || place === cwd ? [] : [`場所: ${place}`]),
          ...(Object.keys(extra).length === 0 ? [] : [`広げる範囲: ${showInput(extra)}`]),
        ].join('\n'),
      };
    }
    case 'item/fileChange/requestApproval': {
      const root = text(params['grantRoot']);
      if (change === undefined) {
        const detail = `変更の中身が届いていない。確かめられないときは断る\n${showInput(params)}`;
        return { title: 'ファイルの変更', detail };
      }
      const shown = describeChanges(change, cwd);
      const range = root === '' ? '' : `\n書き込みを許す場所: ${root}`;
      return { ...shown, detail: `${shown.detail}${range}` };
    }
    case 'item/permissions/requestApproval':
      return { title: '範囲を広げる', detail: showInput(record(params['permissions'])) };
    case 'mcpServer/elicitation/request': {
      const meta = record(params['_meta']);
      // 道具を使う許可だけを扱う。入力やURLを求める物は断る
      if (meta['codex_approval_kind'] !== 'mcp_tool_call') return undefined;
      return {
        title: `${text(params['serverName'])}: ${text(meta['tool_name'])}`,
        detail: `# ${text(params['message'])}\n${showInput(record(meta['tool_params']))}`,
      };
    }
    default:
      return undefined;
  }
}

export function toQuestions(questions: Raw[]): Question[] {
  return questions.map((q) => ({
    id: text(q['id']),
    text: text(q['question']),
    multiple: false,
    options: list(q['options']).map((option) => {
      const description = text(option['description']);
      return { label: text(option['label']), ...(description === '' ? {} : { description }) };
    }),
  }));
}

/** 作業を続けたまま聞いてきた質問。発言に付いて届く。 */
export function toAsides(item: Raw): Question[] {
  return list(item['questions']).map((q, index) => ({
    id: String(index),
    text: text(q['title']),
    multiple: false,
    options: (Array.isArray(q['options']) ? q['options'] : []).map((o) => ({ label: String(o) })),
  }));
}

/** 要求への返事の形。 */
export function decision(method: string, params: Raw, allow: boolean): Raw {
  switch (method) {
    case 'item/permissions/requestApproval':
      return { permissions: allow ? record(params['permissions']) : {}, scope: 'turn' };
    case 'mcpServer/elicitation/request':
      return { action: allow ? 'accept' : 'decline', content: allow ? {} : null, _meta: null };
    default:
      return { decision: allow ? 'accept' : 'decline' };
  }
}

/** 計画への返事を待つ間の断り方。質問には、答えが無いと返す。 */
export const refusal = (method: string, params: Raw): Raw =>
  method === 'item/tool/requestUserInput' ? { answers: {} } : decision(method, params, false);
