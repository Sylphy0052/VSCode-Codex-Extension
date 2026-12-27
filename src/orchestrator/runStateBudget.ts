import { escapeDelimiterLookalikes } from './untrustedText';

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
const FRAME_BYTES = 1_700;
/** 見出し（runの状態・集計・資源の行）の上限。 */
const HEADER_MAX_BYTES = 2_500;
/**
 * 長い行を縮めるときに残す最小のバイト数。質問と関門の行は、答えるのに要るid（`questionId`・`gateId`）が
 * 説明の後に来るため、そこまで残る長さにする。
 */
const MIN_LINE_BYTES = 240;

const HEADER_OMITTED = '（見出しの残りは1回の応答に収まらないため省いた）';
const LINES_OMITTED = '  （残りの行は1回の応答に収まらないため省いた）';
const PARTIAL_MARK = '…（途中まで）';

/** 収めた行と、縮めるか省くかしたか。 */
export interface FittedLines {
  lines: string[];
  isPartial: boolean;
}

/** 改行を含めて並べるときのバイト数。`formatUntrusted`の無害化で増える分も数える。 */
export function runStateLineBytes(text: string): number {
  return Buffer.byteLength(escapeDelimiterLookalikes(text), 'utf8') + 1;
}

function linesBytes(lines: readonly string[]): number {
  return lines.reduce((n, line) => n + runStateLineBytes(line), 0);
}

/** 末尾の改行と印を含めて`maxBytes`に収まるように、文字の途中で切らずに縮める。 */
function truncateLine(line: string, maxBytes: number): string {
  // 無害化した後の文を切る。切った後に増えると、数えた長さを超える
  const safe = escapeDelimiterLookalikes(line);
  if (runStateLineBytes(safe) <= maxBytes) {
    return safe;
  }
  const room = maxBytes - runStateLineBytes(PARTIAL_MARK);
  let used = 0;
  let end = 0;
  for (const char of safe) {
    used += Buffer.byteLength(char, 'utf8');
    if (used > room) {
      break;
    }
    end += char.length;
  }
  return `${safe.slice(0, end)}${PARTIAL_MARK}`;
}

/** 先頭から収まる行だけを残し、省いたときは`notice`を添える。 */
function clampLines(lines: readonly string[], maxBytes: number, notice: string): string[] {
  if (linesBytes(lines) <= maxBytes) {
    return [...lines];
  }
  const available = maxBytes - runStateLineBytes(notice);
  const kept: string[] = [];
  let used = 0;
  for (const line of lines) {
    used += runStateLineBytes(line);
    if (used > available) {
      break;
    }
    kept.push(line);
  }
  return [...kept, notice];
}

/** `formatTaskLines`が組む質問・関門の行。外部由来の文に同じ語があっても当たらないよう、行頭から見る。 */
const QUESTION_LINE =
  /^ {2}(オーケストレーター|ユーザー)判断待ちの質問(?:（[^）]*）)? questionId=([^\s:]+):/;
const GATE_LINE = /^ {2}関門 gateId=/;

/** 後ろの`count`件の質問を、答える相手ごとにidだけの行へまとめる。 */
function collapseQuestions(lines: readonly string[], count: number): string[] {
  const indexes = lines.flatMap((line, i) => (QUESTION_LINE.test(line) ? [i] : []));
  const collapsed = new Set(indexes.slice(-count));
  const idsByOwner = new Map<string, string[]>();
  for (const i of collapsed) {
    const [, owner = '', id = ''] = QUESTION_LINE.exec(lines[i] ?? '') ?? [];
    idsByOwner.set(owner, [...(idsByOwner.get(owner) ?? []), id]);
  }
  return [
    ...lines.filter((_, i) => !collapsed.has(i)),
    ...[...idsByOwner].map(
      ([owner, ids]) =>
        `  内容を省いた${owner}判断待ちの質問${String(ids.length)}件 questionId=${ids.join(', ')}`,
    ),
  ];
}

/**
 * 長い行から縮めて、行の数を保ったまま収める。末尾から切ると、後ろにある関門のidや制約の行が丸ごと
 * 消えるため。最小まで縮めても収まらなければ、idを持たない行を後ろから省き、それでも収まらなければ
 * 後ろの質問をidだけにまとめる。
 */
function shrinkLines(lines: readonly string[], maxBytes: number): FittedLines {
  if (linesBytes(lines) <= maxBytes) {
    return { lines: [...lines], isPartial: false };
  }
  const sizes = lines.map(runStateLineBytes);
  const totalAt = (cap: number): number => sizes.reduce((n, size) => n + Math.min(size, cap), 0);
  let low = MIN_LINE_BYTES;
  let high = maxBytes;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (totalAt(middle) <= maxBytes) {
      low = middle;
    } else {
      high = middle - 1;
    }
  }
  let kept = lines.map((line) => truncateLine(line, low));
  while (linesBytes(kept) > maxBytes) {
    const last = kept
      .map((line, i) => i > 0 && !QUESTION_LINE.test(line) && !GATE_LINE.test(line))
      .lastIndexOf(true);
    if (last === -1) {
      break;
    }
    kept = kept.filter((_, i) => i !== last);
  }
  const withIds = kept;
  const questionCount = withIds.filter((line) => QUESTION_LINE.test(line)).length;
  for (let n = 1; n <= questionCount && linesBytes(kept) > maxBytes; n += 1) {
    kept = collapseQuestions(withIds, n);
  }
  return { lines: clampLines(kept, maxBytes, LINES_OMITTED), isPartial: true };
}

/** 見出しを上限に収める。 */
export function clampRunStateHeader(lines: readonly string[]): string[] {
  return clampLines(lines, HEADER_MAX_BYTES, HEADER_OMITTED);
}

/** 見出しを引いた、本文（goal・ロードマップの節とタスク一覧）に使えるバイト数。 */
export function runStateBodyBytes(header: readonly string[]): number {
  return CODEX_RUN_STATE_MAX_BYTES - FRAME_BYTES - linesBytes(header);
}

/** goal・ロードマップの節。 */
export interface RunStateContext {
  /** goal・範囲・提案・直近の記録など、判断の前提になる行。 */
  essential: readonly string[];
  /** goalの修正の記録。節の全体が収まるときだけ載せる。 */
  goalRevisions: readonly string[];
  /** 候補の一覧。残りの空きに入るだけ載せる。 */
  candidates: readonly string[];
}

export type RunStateContextShare = 'noTasks' | 'taskList' | 'taskDetail';

/** goal・ロードマップの節に使う割合。この節だけで応答が埋まり、タスクが1件も届かなくなるのを防ぐ。 */
const CONTEXT_SHARES: Readonly<Record<RunStateContextShare, number>> = {
  noTasks: 1,
  taskList: 0.5,
  taskDetail: 0.25,
};

export function clampRunStateContext(
  context: RunStateContext,
  bodyBytes: number,
  share: RunStateContextShare,
  candidatesOmitted: string,
): FittedLines {
  const limit = Math.floor(bodyBytes * CONTEXT_SHARES[share]);
  const all = [...context.essential, ...context.goalRevisions, ...context.candidates];
  if (linesBytes(all) <= limit) {
    return { lines: all, isPartial: false };
  }
  // 候補は長くなりうるため、前提の行を先に収める。候補にも3分の1は残す
  const hasCandidates = context.candidates.length > 0;
  const essentialLimit = hasCandidates ? Math.floor((limit * 2) / 3) : limit;
  const essential = shrinkLines(context.essential, essentialLimit).lines;
  const candidates = hasCandidates
    ? clampLines(context.candidates, limit - linesBytes(essential), candidatesOmitted)
    : [];
  return { lines: [...essential, ...candidates], isPartial: true };
}

/** 質問50件と関門のidを残して1タスクを縮めるのに要るバイト数。 */
const MIN_DECISION_BYTES = 2_500;

/**
 * 変わった判断待ちを載せるとき、溢れたタスクのために空けておくバイト数（最大で空きの半分）。判断待ちの
 * 行が呼出しのたびに変わっても、溢れたタスクが毎回1件は進むようにする。
 */
export function reserveForOverflow(blocks: readonly string[], freeBytes: number): number {
  const most = Math.min(Math.floor(freeBytes / 2), freeBytes - MIN_DECISION_BYTES);
  return Math.max(0, Math.min(linesBytes(blocks), most));
}

/** 1件だけで空きを超えるタスクの行を、idを残して縮める。 */
export function shrinkTaskBlock(block: string, maxBytes: number): string {
  return shrinkLines(block.split('\n'), maxBytes).lines.join('\n');
}
