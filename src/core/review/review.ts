/**
 * 確認を省く権限の審査。3つのCLIで共通に使う。
 *
 * 聞くのは、公開・取り消せない操作・セキュリティに関わる操作と、読み取れない操作だけ。ほかは聞かずに通す。
 * Autoモードでは全部を通す。ただし、変数が空だと根元から消える`rm`は、書き直させる（人は待たない）。
 */
import { statSync, readFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { redact } from '../redact';
import { isOwnPath, REMOVING, reviewCommand } from './command';
import type { Finding } from './finding';
import type { ForgeText } from './forge';
import { holdsCredentials, isCredential, isGuard, isLauncher, locate, type Place } from './paths';

/** CLIがしようとしている操作。 */
export type Action =
  | {
      kind: 'command';
      command: string;
      /** 動く場所。会話の作業場所と違うときに書く */ at?: string;
      /** 囲いの中で動くか */ isContained: boolean;
    }
  | {
      kind: 'file';
      path: string;
      isWriting: boolean;
      /** 下をまとめて探すか */ isSearching?: boolean;
      /** 消すか、よそへ移すか */ isRemoving?: boolean;
    }
  /** 別の会話へ文を送る。 */
  | { kind: 'speak' }
  | {
      kind: 'tool';
      name: string;
      /** 読むだけか、手元に閉じていると分かっているか */ isReading: boolean;
    };

export type Verdict =
  | { how: 'allow'; /** Autoモードでなければ聞いていた理由 */ waived?: string }
  | { how: 'ask'; reason: string }
  | { how: 'deny'; reason: string };

export const BLIND_REASON =
  '変数が空だと、根元からの場所を消してしまう。変数を"${名前:?}"と書くか、決まった場所を直に書いて、もう一度実行する。';
const CREDENTIAL_REASON = '認証情報のファイルに触る';
const MAX_FILE = 1_000_000;
const TEMPS = [...new Set([tmpdir(), '/tmp', '/var/tmp', '/private/tmp', '/dev/shm'])];

export function placeOf(cwd: string): Place {
  return { cwd, root: cwd, home: homedir(), temps: TEMPS };
}

/** 書くだけでマージや承認が起きる文。GitLabの`/merge`、GitHubで動くボットへの命令。 */
const ORDER =
  /(?:^(?:-\w=?)?|[="]|\\n)[^\S\r\n\u2028\u2029]*\/[a-z_]+(?=\s|["\\]|$)|@dependabot\s+(?:squash|merge)/im;
/** JSONとURLの書き方で符号にした字を、戻した文。送った先では、戻した文として読まれる。 */
const decoded = (text: string): string =>
  text
    .replace(/\\u([0-9a-f]{4})|%([0-9a-f]{2})/gi, (_, wide?: string, narrow?: string) =>
      String.fromCharCode(parseInt(wide ?? narrow ?? '', 16)),
    )
    .replace(/\\\//g, '/');
const isOrder = (text: string): boolean => ORDER.test(text) || ORDER.test(decoded(text));
const ORDER_REASON = '送る文の中の命令で、マージなどが起きうる';

/** 送る文に認証情報があるか、確かめられない理由。 */
function whyNotSend({ text, files }: ForgeText, place: Place): string | undefined {
  if (redact(text) !== text) return '送る文に、認証情報らしい物がある';
  if (isOrder(text)) return ORDER_REASON;
  for (const file of files) {
    const path = file === '-' ? undefined : locate(file, place);
    try {
      // パイプなどを読むと、相手が書き終わるまで拡張機能ごと止まる
      const stat = path === undefined ? undefined : statSync(path);
      if (path === undefined || stat?.isFile() !== true || stat.size > MAX_FILE) {
        throw new Error(file);
      }
      const body = readFileSync(path, 'utf8');
      if (redact(body) !== body) return '送るファイルに、認証情報らしい物がある';
      if (isOrder(body)) return ORDER_REASON;
    } catch {
      return '送るファイルの中身を確かめられない';
    }
  }
  return undefined;
}

function reasonsOf(action: Action, place: Place): { reasons: string[]; isBlind: boolean } {
  const none = { reasons: [], isBlind: false };
  switch (action.kind) {
    case 'command': {
      const { command, at, isContained } = action;
      const here = at === undefined ? place : { ...place, cwd: locate(at, place) };
      const { findings, sending, isBlind } = reviewCommand(command, here, isContained);
      const unsent = sending.flatMap((text) => whyNotSend(text, here) ?? []);
      // 認証情報のフォルダーの中で動かすと、場所を書かなくても中身を読める
      const isInside = at !== undefined && isCredential(at, place);
      const secret = isInside ? [CREDENTIAL_REASON] : [];
      return {
        reasons: [...secret, ...findings.map((f: Finding) => f.reason), ...unsent],
        isBlind,
      };
    }
    case 'file':
      if (
        isCredential(action.path, place) ||
        (action.isSearching === true && holdsCredentials(action.path, place))
      ) {
        return { ...none, reasons: [CREDENTIAL_REASON] };
      }
      if (action.isWriting && (isGuard(action.path, place) || isLauncher(action.path, place))) {
        return { ...none, reasons: ['確認や起動の設定を書き換える'] };
      }
      return action.isRemoving === true && !isOwnPath(action.path, place)
        ? { ...none, reasons: [REMOVING] }
        : none;
    case 'speak':
      return { ...none, reasons: ['別の会話へ文を送る'] };
    case 'tool':
      return action.isReading
        ? none
        : { ...none, reasons: ['外部の道具で、何を変えるかが分からない'] };
  }
}

/** doubtは、CLIの安全確認が止めた理由。 */
export function review(action: Action, cwd: string, isAuto: boolean, doubt?: string): Verdict {
  const { reasons: found, isBlind } = reasonsOf(action, placeOf(cwd));
  const reasons = found.length === 0 && doubt !== undefined ? [doubt] : found;
  if (isAuto && isBlind) return { how: 'deny', reason: BLIND_REASON };
  const [first] = reasons;
  if (first === undefined) return { how: 'allow' };
  const reason = [...new Set(reasons)].join('、');
  return isAuto ? { how: 'allow', waived: reason } : { how: 'ask', reason };
}
