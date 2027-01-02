/** Codexの道具の呼び出しと許可の要求を、審査に掛ける操作に読み替える。 */
import { resolve } from 'node:path';
import type { Action } from '../review/review';
import { parse } from '../review/shell';
import { list, record, text, type Raw } from './raw';
import { isReadTool } from './readOnly';
import { toTyping, type Asked } from './trust';

/** 手元に閉じていて、作業場所も外も変えない道具の、名前の始まり。下位のエージェントの操作は、1つずつ別に届く。 */
const LOCAL =
  /^(?:collaboration|clock|web_*(?:run|search)|image_gen|update_plan|wait|sleep|request_user_input|send_message_to_user|list_agent|list_mcp|read_mcp)/;

/** `apply_patch`の文を、Codexが知らせる変更の形に直す。 */
export function changesOf(patch: string): Raw[] {
  const changes: { path: string; kind: Raw; lines: string[] }[] = [];
  for (const line of patch.split(/\r?\n/)) {
    const [, verb, path] = /^\s*\*\*\* (Add|Update|Delete) File: (.+?)\s*$/.exec(line) ?? [];
    const moved = /^\s*\*\*\* Move to: (.+?)\s*$/.exec(line)?.[1];
    const last = changes.at(-1);
    if (verb !== undefined && path !== undefined) {
      changes.push({ path, kind: { type: verb.toLowerCase() }, lines: [] });
    } else if (moved !== undefined && last !== undefined) {
      last.kind = { ...last.kind, move_path: moved };
    } else if (!/^\s*\*\*\* (?:Begin|End) /.test(line)) last?.lines.push(line);
  }
  return changes.map(({ path, kind, lines }) => ({
    path,
    kind,
    diff: (kind['type'] === 'add' ? lines.map((each) => each.replace(/^\+/, '')) : lines).join(
      '\n',
    ),
  }));
}

/** 変更の先。移す変更は、元の場所から消える。 */
export const toWrites = (changes: readonly Raw[], cwd: string): Action[] =>
  changes.flatMap((change): Action[] => {
    const { type, move_path } = record(change['kind']);
    const [from, moved] = [resolve(cwd, text(change['path'])), text(move_path)];
    const isRemoving = type === 'delete' || moved !== '';
    return [
      { kind: 'file', path: from, isWriting: true, isRemoving },
      ...(moved === ''
        ? []
        : [{ kind: 'file' as const, path: resolve(cwd, moved), isWriting: true }]),
    ];
  });

export interface HookCall {
  name: string;
  input: Raw;
  /** 道具が動く場所。 */
  cwd: string;
}

/**
 * フックに届いた呼び出し。囲いの外を求めたかは書いていないので、中で動く物として読む。外へ出る物は、要求が別に届く。
 * mayLeave: 利用者の許可ルールで、要求が届かないまま外へ出ることがあるか。あれば、外で動く物として読む。
 */
export function toActions({ name, input, cwd }: HookCall, mayLeave: boolean): Action[] {
  const command = input['command'];
  if (name === 'Bash' && typeof command === 'string') {
    return [{ kind: 'command', command, at: cwd, isContained: !mayLeave }];
  }
  if (name === 'apply_patch') return toWrites(changesOf(text(command)), cwd);
  if (name === 'view_image') {
    return [{ kind: 'file', path: resolve(cwd, text(input['path'])), isWriting: false }];
  }
  const [, server = '', ...tool] = name.startsWith('mcp__') ? name.split('__') : [];
  const isReading = server === '' ? LOCAL.test(name) : isReadTool(server, tool.join('__'));
  return [{ kind: 'tool', name, isReading }];
}

/** 経過と許可の画面に出す形へ、そのまま渡せる項目。 */
export function toItem({ name, input }: HookCall): Raw | undefined {
  if (name === 'Bash') return { type: 'commandExecution', command: input['command'] };
  if (name === 'apply_patch') {
    return { type: 'fileChange', changes: changesOf(text(input['command'])) };
  }
  const [, server, ...tool] = name.startsWith('mcp__') ? name.split('__') : [];
  return server === undefined
    ? undefined
    : { type: 'mcpToolCall', server, tool: tool.join('__'), arguments: input };
}

/** 囲いの外で動いているコマンドへ渡す文字。Codexは、1語に包んだコマンドの形で知らせる。 */
function typedIn(command: string): string | undefined {
  const words = parse(command).steps[0]?.words.map(({ text: word }) => word) ?? [];
  return words.length === 4 && words[0] === 'write_stdin' ? words[3] : undefined;
}

/** シェルに包んで届く文の、中のコマンド。 */
function unwrapped(command: string): string {
  const words = parse(command).steps[0]?.words.map(({ text: word }) => word) ?? [];
  return words.length === 3 && /^-\w*c$/.test(words[1] ?? '') ? (words[2] ?? '') : command;
}

/** isOther: フックで通したコマンドと同じ番号で届いた、別の頼みか。 */
export type OutsideAsked = Asked & { isOther?: boolean };

/** 囲いの外へ出る要求を読み替える。commandは、フックに届いた元の文。 */
export function toAsked(
  method: string,
  params: Raw,
  { change, command, cwd }: { change?: Raw | undefined; command?: string | undefined; cwd: string },
): OutsideAsked | undefined {
  switch (method) {
    case 'item/commandExecution/requestApproval': {
      const own = text(params['command']);
      // 番号は、元のコマンドと同じ。元の文で審査すると、別の頼みを見落とす
      if (own === '' || Object.keys(record(params['networkApprovalContext'])).length > 0) {
        return { actions: [], doubt: '囲いの中から届く相手を広げる' };
      }
      if (params['kind'] === 'writeStdin') return toTyping(typedIn(own) ?? own);
      // approvalIdがあれば、元のコマンドの中から動いた、別のコマンドのことがある
      const isOther = text(params['approvalId']) !== '' && unwrapped(own) !== command;
      const given = isOther || command === undefined ? own : command;
      const at = text(params['cwd']) || cwd;
      return { actions: [{ kind: 'command', command: given, at, isContained: false }], isOther };
    }
    case 'item/fileChange/requestApproval': {
      const isWide = text(params['grantRoot']) !== '';
      return {
        // 変更の中身が届いていなければ空になり、聞く
        actions: toWrites(list(change?.['changes']), cwd),
        ...(isWide ? { doubt: '書き込める場所を広げる' } : {}),
      };
    }
    case 'item/permissions/requestApproval':
      return { actions: [], doubt: '囲いの範囲を広げる' };
    default:
      return undefined;
  }
}
