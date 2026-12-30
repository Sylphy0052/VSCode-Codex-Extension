/** 許可を求められたファイルの変更を、変える前と後の全文にする。 */
import { mkdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { isMissing, readJson, replace } from './files';
import { assertId } from './letters';
import { redact } from './redact';

/** CLIが頼んだ、1つのファイルの変更。 */
export interface Edit {
  path: string;
  /** 名前も変えるなら、変えた後のパス。 */
  moveTo?: string;
  change:
    | { kind: 'write'; content: string }
    | { kind: 'replace'; parts: { from: string; to: string; isAll?: boolean }[] }
    /** `@@`から始まる差分。 */
    | { kind: 'patch'; diff: string }
    | { kind: 'delete' }
    /** 変えることは分かるが、変えた後の全文は作れない。 */
    | { kind: 'unknown'; reason: string };
}
/** beforeが無ければ新しいファイル、afterが無ければ消すファイル。problemがあれば、どちらも無い。 */
export interface EditedFile {
  path: string;
  before?: string;
  after?: string;
  problem?: string;
}

/** 道具の知らせに載せる、変えるファイル。ファイルを変えない道具なら載せない。 */
export const pathsOf = (edits: readonly Edit[] | undefined): { paths?: string[] } =>
  edits === undefined
    ? {}
    : {
        paths: edits.flatMap(({ path, moveTo }) =>
          moveTo === undefined ? [path] : [path, moveTo],
        ),
      };

const MB = 1024 * 1024;
const MAX_SIZE = 2 * MB;
const NOT_MATCHED = '今の中身が、CLIの示した変更前と合わない';

/** 文として見せられる中身。無ければundefined。見せられなければ、理由を投げる。 */
export function readText(path: string): string | undefined {
  try {
    const stat = statSync(path);
    // 名前付きパイプなどを読むと、相手が書くまで戻らない
    if (!stat.isFile()) throw new Error('ふつうのファイルではない');
    if (stat.size > MAX_SIZE) throw new Error(`${MAX_SIZE / MB}MBより大きい`);
    return toText(readFileSync(path));
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}
export function toText(data: Buffer): string {
  if (data.includes(0)) throw new Error('文字のファイルではない');
  return data.toString('utf8');
}

/** 変更を当てた後の全文。消すならundefined。当てられなければ投げる。 */
export function applyEdit(before: string | undefined, { change }: Edit): string | undefined {
  switch (change.kind) {
    case 'write':
      return change.content;
    case 'delete':
      return undefined;
    case 'unknown':
      throw new Error(change.reason);
    case 'patch':
      return applyPatch(before ?? '', change.diff);
    case 'replace':
      return change.parts.reduce((now, part) => {
        // CLIは、改行がCRLFのファイルも、LFに直した文で変更を示す
        const isCrlf = now.includes('\r\n') && !now.includes(part.from);
        const [from, to] = [part.from, part.to].map((text) =>
          isCrlf ? text.replace(/\r?\n/g, '\r\n') : text,
        ) as [string, string];
        const { isAll } = part;
        // 空の文からの置き換えは、新しいファイルか空のファイルへの書き込み
        if (from === '' && now === '') return to;
        if (from === '' || !now.includes(from)) throw new Error(NOT_MATCHED);
        return isAll === true ? now.replaceAll(from, () => to) : now.replace(from, () => to);
      }, before ?? '');
  }
}

function applyPatch(before: string, diff: string): string {
  const hadEnd = before.endsWith('\n');
  const old = before === '' ? [] : (hadEnd ? before.slice(0, -1) : before).split('\n');
  const out: string[] = [];
  let at = 0;
  let hasEnd = hadEnd || before === '';
  let [oldLeft, newLeft, mark] = [0, 0, ''];
  for (const line of diff.split('\n')) {
    const isBetween = oldLeft === 0 && newLeft === 0;
    const head = isBetween ? /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line) : null;
    if (head !== null) {
      [oldLeft, newLeft] = [Number(head[2] ?? 1), Number(head[3] ?? 1)];
      // 1行も消さない差分の番号は、足す場所の前の行を指す
      const start = Number(head[1]) - (oldLeft === 0 ? 0 : 1);
      if (start < at || start > old.length) throw new Error(NOT_MATCHED);
      out.push(...old.slice(at, start));
      at = start;
      continue;
    }
    // 「\ No newline at end of file」は、すぐ前の行に付く
    if (line.startsWith('\\')) hasEnd = mark === '-';
    if (line.startsWith('\\') || isBetween) continue;
    // 空の行は、前の空白を省いて届くことがある
    mark = line === '' ? ' ' : line.charAt(0);
    const body = line.slice(1);
    if (mark !== '+') {
      if (old[at] !== body) throw new Error(NOT_MATCHED);
      at += 1;
      oldLeft -= 1;
    }
    if (mark !== '-') {
      out.push(body);
      newLeft -= 1;
    }
  }
  if (oldLeft !== 0 || newLeft !== 0) throw new Error('差分が途中で切れている');
  out.push(...old.slice(at));
  return out.length === 0 ? '' : out.join('\n') + (hasEnd ? '\n' : '');
}

/** 今のファイルを読み、変更を当てる。どちらの中身も、認証情報を伏せて返す。 */
export function previewEdits(edits: readonly Edit[], cwd: string): EditedFile[] {
  return edits.map((edit) => {
    const path = resolve(cwd, edit.path);
    try {
      const before = readText(path);
      const after = applyEdit(before, edit);
      return {
        path,
        ...(before === undefined ? {} : { before: redact(before) }),
        ...(after === undefined ? {} : { after: redact(after) }),
      };
    } catch (error) {
      return { path, problem: error instanceof Error ? error.message : String(error) };
    }
  });
}

/** 許可の要求ごとの、変える前と後。答えた後や、ほかのウィンドウからも見られるように残す。 */
export class EditBox {
  constructor(private readonly folderOf: (conversationId: string) => string) {}

  write(conversationId: string, itemId: string, files: readonly EditedFile[]): void {
    const folder = this.folderOf(conversationId);
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    replace(join(folder, `${itemId}.json`), JSON.stringify(files));
  }

  /** 残っていなければundefined。 */
  read(conversationId: string, itemId: string, index: number): EditedFile | undefined {
    assertId(itemId, '許可の要求');
    const path = join(this.folderOf(conversationId), `${itemId}.json`);
    return readJson<EditedFile[]>(path)?.[index];
  }
}
