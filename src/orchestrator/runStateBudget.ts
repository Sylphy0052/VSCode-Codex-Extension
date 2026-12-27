/**
 * Codexのrunで`get_run_state`の応答を収めるための、UTF-8のバイト数での予算（Issue #2895）。
 *
 * Codex CLIはツールの出力を自分の上限で切り詰めてからモデルへ渡し、拡張機能にはそれを知らせない。
 * 切り詰められたタスクも「見せた」と記録されるため、次の差分では「変化なし」に埋もれる。
 * CLI 0.179.0の模擬計測で最も小さく切り詰められた応答は12,020バイトだった。それを下回る大きさで
 * 拡張機能が先に区切り、残りを次の呼出しで返す。
 */
export const CODEX_RUN_STATE_MAX_BYTES = 10_000;
/** 囲いの罫線・「表示:」の行・続きの案内の分。残りを見出しと本文で使う。 */
const FRAME_BYTES = 1_500;
/** 見出し（runの状態・集計・資源の行）の上限。 */
const HEADER_MAX_BYTES = 2_500;
/** 行の途中まで載せる意味がある最小の空き。これより狭ければ行ごと省く。 */
const MIN_PARTIAL_LINE_BYTES = 200;

const HEADER_OMITTED = '（見出しの残りは1回の応答に収まらないため省いた）';
const CONTEXT_OMITTED = '  （goal・ロードマップの節の残りは1回の応答に収まらないため省いた）';
const PARTIAL_MARK = '…（途中まで）';
const PARTIAL_BLOCK_MARK = '…\n  （このタスクの表示は途中まで。1件だけで1回の応答に収まらない）';

/** `text`を1行以上のまとまりとして並べるときのバイト数（末尾の改行を含む）。 */
export function utf8LineBytes(text: string): number {
  return Buffer.byteLength(text, 'utf8') + 1;
}

function linesBytes(lines: readonly string[]): number {
  return lines.reduce((n, line) => n + utf8LineBytes(line), 0);
}

/** 末尾の改行と`mark`を含めて`maxBytes`に収まるように、文字の途中で切らずに縮める。 */
function truncateToBytes(text: string, maxBytes: number, mark: string): string {
  if (utf8LineBytes(text) <= maxBytes) {
    return text;
  }
  const room = maxBytes - utf8LineBytes(mark);
  let used = 0;
  let end = 0;
  for (const char of text) {
    used += Buffer.byteLength(char, 'utf8');
    if (used > room) {
      break;
    }
    end += char.length;
  }
  return `${text.slice(0, end)}${mark}`;
}

/** 先頭から収まる行だけを残し、省いたときは`notice`を添える。`notice`も入らなければ空にする。 */
function clampLines(lines: readonly string[], maxBytes: number, notice: string): string[] {
  if (linesBytes(lines) <= maxBytes) {
    return [...lines];
  }
  const available = maxBytes - utf8LineBytes(notice);
  if (available < 0) {
    return [];
  }
  const kept: string[] = [];
  let used = 0;
  for (const line of lines) {
    const size = utf8LineBytes(line);
    if (used + size > available) {
      const room = available - used;
      if (room >= MIN_PARTIAL_LINE_BYTES) {
        kept.push(truncateToBytes(line, room, PARTIAL_MARK));
      }
      break;
    }
    kept.push(line);
    used += size;
  }
  return [...kept, notice];
}

/** 見出しを上限に収める。 */
export function clampRunStateHeader(lines: readonly string[]): string[] {
  return clampLines(lines, HEADER_MAX_BYTES, HEADER_OMITTED);
}

/** 見出しを引いた、本文（goal・ロードマップの節とタスク一覧）に使えるバイト数。 */
export function runStateBodyBytes(header: readonly string[]): number {
  return CODEX_RUN_STATE_MAX_BYTES - FRAME_BYTES - linesBytes(header);
}

/** goal・ロードマップの節。候補の一覧は長くなりうるため、ほかの行を先に収めて残りへ入れる。 */
export interface RunStateContext {
  head: readonly string[];
  candidates: readonly string[];
  tail: readonly string[];
}

/**
 * goal・ロードマップの節を収める。タスクがあるときは本文の半分までにし、この節だけで応答が埋まって
 * タスクが1件も届かなくなるのを防ぐ。
 */
export function clampRunStateContext(
  context: RunStateContext,
  bodyBytes: number,
  hasTasks: boolean,
  candidatesOmitted: string,
): string[] {
  const limit = hasTasks ? Math.floor(bodyBytes / 2) : bodyBytes;
  const head = clampLines(context.head, limit, CONTEXT_OMITTED);
  const tail = clampLines(context.tail, limit - linesBytes(head), CONTEXT_OMITTED);
  const rest = limit - linesBytes(head) - linesBytes(tail);
  return [...head, ...clampLines(context.candidates, rest, candidatesOmitted), ...tail];
}

/** 1件だけで空きを超えるタスクを、途中までの表示だと分かる形で収める。 */
export function truncateTaskBlock(block: string, maxBytes: number): string {
  return truncateToBytes(block, maxBytes, PARTIAL_BLOCK_MARK);
}
