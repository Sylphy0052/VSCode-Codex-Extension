/** Codexの道具の呼び出しと許可の要求を、審査に掛ける操作に読み替える。 */
import { resolve } from 'node:path';
import type { Action } from '../review/review';
import { list, record, text, type Raw } from './raw';
import { isReadTool } from './readOnly';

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

/** 変更の先。移す変更は、元と先の両方を見る。 */
export const toWrites = (changes: readonly Raw[], cwd: string): Action[] =>
  changes.flatMap((change) => {
    const moved = text(record(change['kind'])['move_path']);
    return [text(change['path']), ...(moved === '' ? [] : [moved])].map((path): Action => ({
      kind: 'file',
      path: resolve(cwd, path),
      isWriting: true,
    }));
  });

export interface HookCall {
  name: string;
  input: Raw;
  /** 道具が動く場所。 */
  cwd: string;
}

/** フックに届いた呼び出し。囲いの外を求めたかは書いていないので、中で動く物として読む。外へ出る物は、要求が別に届く。 */
export function toActions({ name, input, cwd }: HookCall): Action[] {
  const command = input['command'];
  if (name === 'Bash' && typeof command === 'string') {
    return [{ kind: 'command', command, isContained: true }];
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

const SHELL = /^(?:ba|z|da|a|k|fi|c|tc)?sh$/;
const INTERPRETER = /^(?:python[\d.]*|node|deno|bun|ruby|perl|php|lua|irb)$/;
const SQL = /^(?:psql|mysql|mariadb|sqlite3|redis-cli|mongosh?)$/;
/** 後ろに書いた別のコマンドを動かす物。この後ろだけは、途中の語もコマンドの名前として見る。 */
const WRAPPER =
  /^(?:env|sudo|doas|exec|nohup|time|command|nice|stdbuf|setsid|timeout|chroot|unshare|nsenter|script|docker|podman|docker-compose|kubectl)$/;
const CONTAINER = /^(?:docker|podman|docker-compose|kubectl)$/;
/** sshの、値を取る指定。 */
const SSH_VALUES = /^-[BbcDEeFIiJLlmOoPpQRSWw]$/;
const ASKS_ONLY = /^(?:--version|--help|-V)$/;

/** この名前と引数で、命令を待つ画面になるか。 */
function waitsInput(name: string, rest: readonly string[]): boolean {
  if (rest.some((word) => ASKS_ONLY.test(word))) return false;
  const plain = rest.filter((word) => !word.startsWith('-'));
  if (SHELL.test(name)) return plain.length === 0 && !rest.some((word) => /^-\w*c$/.test(word));
  if (INTERPRETER.test(name)) {
    return plain.length === 0 && !rest.some((word) => /^-\w*[cempr]$|^--(?:eval|print)/.test(word));
  }
  if (SQL.test(name)) {
    const isGiven = /^(?:sqlite3|redis-cli)$/.test(name) && plain.length > 1;
    return !isGiven && !rest.some((word) => /^-[cef]$|^--(?:command|file|execute|eval)/.test(word));
  }
  if (name === 'ssh') {
    const words = rest.filter((w, i) => !w.startsWith('-') && !SSH_VALUES.test(rest[i - 1] ?? ''));
    return words.length === 1 && !rest.some((word) => /^-\w*[NfVGQ]/.test(word));
  }
  if (name === 'sudo') return rest.some((word) => /^-[is]$/.test(word)) && plain.length === 0;
  return name === 'su' && !rest.some((word) => /^(?:-c|--command.*)$/.test(word));
}

/**
 * 後から命令を受け取るシェルや対話の画面を開くか。Codexは、動いているコマンドへ後から文字を渡せる。
 * その中身はフックにも許可の要求にも届かない（0.180.0で確かめた）ので、囲いの外では開くときに聞く。
 */
export function opensPrompt(command: string): boolean {
  const parts = command.split(/(\|\||&&|[;&|\n()])/);
  return parts.some((part, i) => {
    // パイプの先と、ファイルから読む物は、渡す中身が文に書いてある
    if (i % 2 === 1 || parts[i - 1] === '|' || part.includes('<')) return false;
    const all = part.trim().split(/\s+/);
    const words = all
      .slice(all.findIndex((word) => !/^\w+=/.test(word)))
      .map((word) => word.replace(/["'\\]/g, ''));
    const nameAt = (at: number): string => words[at]?.split('/').at(-1) ?? '';
    const head = nameAt(0);
    // 端末をつながないコンテナの操作は、命令を待てない
    const isLinked = words.some((word) => /^(?:-\w*[it]\w*|--interactive.*|--tty.*)$/.test(word));
    const isWrapper = WRAPPER.test(head) && (!CONTAINER.test(head) || isLinked);
    return words.some(
      (_, at) => (at === 0 || isWrapper) && waitsInput(nameAt(at), words.slice(at + 1)),
    );
  });
}

/** 許可の要求を読み替えた物。doubtは、審査では分からない、聞く理由。 */
export interface Asked {
  actions: Action[];
  doubt?: string;
}

/** 囲いの外へ出る要求。commandは、フックに届いた元の文。 */
export function toAsked(
  method: string,
  params: Raw,
  { change, command, cwd }: { change?: Raw | undefined; command?: string | undefined; cwd: string },
): Asked | undefined {
  // 中身を審査できない要求に添える、害の無い操作
  const nothing: Action = { kind: 'tool', name: method, isReading: true };
  switch (method) {
    case 'item/commandExecution/requestApproval': {
      const given = command ?? text(params['command']);
      if (given === '') return { actions: [nothing], doubt: '囲いの中から届く相手を広げる' };
      const place = text(params['cwd']);
      const moved =
        place === '' || place === cwd ? '' : `cd '${place.replaceAll("'", `'\\''`)}' && `;
      return {
        actions: [{ kind: 'command', command: `${moved}${given}`, isContained: false }],
        ...(opensPrompt(given) ? { doubt: '囲いの外で、後から命令を渡せる画面を開く' } : {}),
      };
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
      return { actions: [nothing], doubt: '囲いの範囲を広げる' };
    default:
      return undefined;
  }
}
