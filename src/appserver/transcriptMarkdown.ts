import type { ChatItem, FileDiffKind } from './chatState';

/**
 * 会話全体をMarkdownで取り出す（issue #25・design.md §14.23）。
 *
 * TUIのトランスクリプト表示・`/raw` に相当する機能。`ChatState.items` をそのまま
 * 辿るだけの純粋関数にし、`vscode` を import する `src/view/**` から切り離してテストする。
 * 折りたたみ・画像の遅延読み込みなど画面だけの都合は持ち込まない
 * （書き出した内容が会話と一致することが受入基準のため）。
 */

/**
 * 見出しに使う項目種類ごとのラベル。`chatScript.ts` の `KIND_LABEL` と語彙を揃えてある。
 * `agentMessage` だけは呼び出し側が渡す `agentLabel`（Codex / Claude Code）で決まるため
 * ここには含めない。
 *
 * キーをunionで閉じるかを検討し、閉じないと決めた（Issue #649）。`ChatItem.kind` は
 * `string` で、未知の種類も捨てずに保持する方針である。加えて種類を作る場所が
 * Codex経路（`chatState.ts` の `normalizeItem`）とClaude Code経路
 * （`claude/transcript.ts` の `describeTool`）に分かれており、**unionを「正」として
 * 維持する相手がいない。**
 *
 * 代わりに、この表と `KIND_LABEL` のキー集合が一致することを
 * `test/unit/webviewScript.test.ts` で突き合わせる。**「語彙を揃えてある」と
 * ここに書いてありながら実際にはずれており、Markdown書き出しの見出しが英語の
 * 識別子になっていた**（`subAgentActivity` など4件）。文で約束する代わりに検査する。
 */
const KIND_TITLE: Record<string, string> = {
  userMessage: 'あなた',
  reasoning: '思考',
  commandExecution: 'コマンド',
  fileChange: 'ファイル変更',
  mcpToolCall: 'ツール',
  webSearch: 'Web検索',
  plan: '計画',
  contextCompaction: '会話を圧縮しました',
  contextCompactionStarted: '会話を圧縮しています',
  settingsChanged: '設定',
  hookFeedback: 'hookの差し戻し',
  peerMessage: '別のセッションからの連絡',
  imageView: '画像',
  imageGeneration: '画像の生成',
  enteredReviewMode: 'レビュー開始',
  exitedReviewMode: 'レビュー終了',
  sideQuestion: '脇道の質問',
  secondOpinion: 'セカンドオピニオン',
  endSummary: '要約エージェント',
  subAgentActivity: 'サブエージェント',
  collabAgentToolCall: 'サブエージェント操作',
  autoApprovalReview: '自動承認レビュー',
  fileRead: 'ファイル読み取り',
  askUserQuestion: '質問',
  skillContext: 'Skill',
};

/**
 * ファイル変更の種類ラベル。`chatScript.ts` の `createDiff` と同じ対応。
 *
 * `FileDiffKind` で閉じてある。`FileDiff.kind` 自体は外から来る文字列なので `string` の
 * ままだが、この語彙で分岐しているコードが辞書の外にある（`chatState.ts` の
 * `normalizeDiffBody` が `add` / `delete` を名指しで見て差分行の記号を決める）。
 * 分岐する側と表す側で綴りが食い違うと、片方だけが黙って外れる。
 */
const DIFF_KIND_TITLE: Record<FileDiffKind, string> = {
  add: '追加',
  delete: '削除',
  update: '変更',
};

/** 未知の種類でも崩れないよう、対応する見出しが無ければ種類名をそのまま出す（`normalizeItem` と同じ方針）。 */
function titleOf(item: ChatItem, agentLabel: string): string {
  if (item.kind === 'agentMessage') {
    return agentLabel;
  }
  return KIND_TITLE[item.kind] ?? item.kind;
}

function headingOf(item: ChatItem, agentLabel: string): string {
  const bits = [titleOf(item, agentLabel)];
  if (item.detail !== '') {
    bits.push(item.detail);
  }
  if (item.status !== undefined && item.status !== '') {
    bits.push(item.status);
  }
  // 本文をディスクへ退避した項目（issue #1325）は、書き出しにも末尾のプレビューしか
  // 乗らない。「先頭は省略」だけだと全文がここにあるように読めるため、別の注記にする
  if (item.outputOffloaded === true) {
    bits.push('本文を退避・画面の「全文を開く」で読む');
  } else if (item.truncated === true) {
    bits.push('先頭は省略');
  }
  if (item.interruptedWhileRunning === true) {
    bits.push('中断後も継続中の可能性');
  }
  return `## ${bits.join(' ・ ')}`;
}

/**
 * 本文。reasoningは全文（`reasoningFull`）があればそちらを優先する（issue #19と同じ考え方）。
 * 画面の折りたたみ（要約/末尾だけを既定で見せる）は表示だけの都合で、書き出しには影響させない。
 */
function bodyOf(item: ChatItem): string {
  if (item.kind === 'reasoning') {
    return item.reasoningFull ?? item.text;
  }
  return item.text;
}

function diffBlocks(item: ChatItem): string[] {
  return item.diffs.map((diff) => {
    // 閉じた表を開いた値で索く。未知の種類でも見出しは崩さず、種類名をそのまま出す
    const kindLabel =
      (DIFF_KIND_TITLE as Record<string, string | undefined>)[diff.kind] ?? diff.kind;
    const header = `${diff.path}${diff.movePath === undefined ? '' : ` → ${diff.movePath}`}（${kindLabel}）`;
    return `${header}\n\n\`\`\`diff\n${diff.diff}\n\`\`\``;
  });
}

function searchResultBlock(item: ChatItem): string | undefined {
  const results = item.searchResults ?? [];
  if (results.length === 0) {
    return undefined;
  }
  return results.map((r) => `- [${r.title}](${r.url})`).join('\n');
}

function imageBlock(item: ChatItem): string | undefined {
  const images = item.images ?? [];
  if (images.length === 0) {
    return undefined;
  }
  return images
    .map((image) => {
      const label = image.alt !== '' ? image.alt : '画像';
      return image.path === undefined ? `- ${label}` : `- ${label}（${image.path}）`;
    })
    .join('\n');
}

/** 1項目分のMarkdown。本文・差分・検索結果・画像のいずれも無い項目も見出しだけ残す（イベントを取りこぼさない）。 */
function renderItem(item: ChatItem, agentLabel: string): string {
  const parts = [headingOf(item, agentLabel)];
  const body = bodyOf(item);
  if (body !== '') {
    parts.push(body);
  }
  parts.push(...diffBlocks(item));
  const search = searchResultBlock(item);
  if (search !== undefined) {
    parts.push(search);
  }
  const images = imageBlock(item);
  if (images !== undefined) {
    parts.push(images);
  }
  return parts.join('\n\n');
}

/**
 * Markdown全体で許す上限文字数。
 *
 * `MAX_OUTPUT_CHARS`（1項目あたりの上限）と同じ考え方を会話全体の合計にも適用する。
 * 際限なく伸びる会話をそのまま組み立てると、コピー・保存・エディタでの表示が重くなる
 * （issue #25の受入基準「長い会話でも取り出しが完了する」）。超えた分は先頭を捨て、
 * 直近のやり取り（末尾）を残す。
 */
export const MAX_TRANSCRIPT_CHARS = 5_000_000;

function capTranscript(text: string): string {
  if (text.length <= MAX_TRANSCRIPT_CHARS) {
    return text;
  }
  const kept = text.slice(text.length - MAX_TRANSCRIPT_CHARS);
  return (
    `> 会話が長いため、先頭を省略しました（末尾${MAX_TRANSCRIPT_CHARS.toLocaleString('ja-JP')}文字のみ表示しています）\n\n` +
    kept
  );
}

/**
 * 会話全体をMarkdownにする（issue #25）。
 *
 * 項目を区切り線（`---`）で並べるだけの単純な組み立てにし、`ChatState.items` がそのまま
 * 辿れるものはすべて出す。空の会話（`items.length === 0`）は空文字列を返す。呼び出し側は
 * 空文字列のときエクスポートの操作自体を進めない（design.md §14.23）。
 *
 * @param agentLabel `agentMessage` の見出しに使う（Codex / Claude Code）。
 */
export function buildTranscriptMarkdown(items: readonly ChatItem[], agentLabel: string): string {
  if (items.length === 0) {
    return '';
  }
  const sections = items.map((item) => renderItem(item, agentLabel));
  return capTranscript(sections.join('\n\n---\n\n'));
}

/** 実行記録に載せるコマンド数の上限（新しい方から数える）。 */
export const EXECUTION_RECORD_MAX_COMMANDS = 40;
/** 実行記録で1コマンドの出力から残す末尾の文字数。 */
export const EXECUTION_RECORD_TAIL_CHARS = 1_200;
/** 実行記録全体の上限。超えたら古いコマンドから落とす。 */
export const EXECUTION_RECORD_MAX_CHARS = 30_000;

/**
 * 会話の記録から、コマンド項目だけを抜いた「実行記録」を作る（Issue #2065）。
 *
 * 場面の台帳で「実測済み」を判定する材料になる。要約（`secondOpinion/summary.ts`）は圧縮の段で
 * コマンドの出力を落としうるため、判定の材料を要約に頼らない。見出し（コマンド・終了状態）は
 * `buildTranscriptMarkdown` と同じ組み立てで、本文は出力の末尾だけを残す（失敗の理由や最終行の
 * 結果は末尾に出るため）。コマンドが無ければ空文字列を返す。
 */
export function buildExecutionRecordMarkdown(
  items: readonly ChatItem[],
  agentLabel: string,
): string {
  const commands = items
    .filter((item) => item.kind === 'commandExecution')
    .slice(-EXECUTION_RECORD_MAX_COMMANDS);
  const sections = commands.map((item) => {
    const body = bodyOf(item);
    const tail =
      body.length > EXECUTION_RECORD_TAIL_CHARS
        ? `（先頭${String(body.length - EXECUTION_RECORD_TAIL_CHARS)}文字は省略）\n${body.slice(body.length - EXECUTION_RECORD_TAIL_CHARS)}`
        : body;
    return tail === '' ? headingOf(item, agentLabel) : `${headingOf(item, agentLabel)}\n\n${tail}`;
  });
  // 新しい方を優先して残す
  const kept: string[] = [];
  let total = 0;
  for (let i = sections.length - 1; i >= 0; i -= 1) {
    const section = sections[i] ?? '';
    if (total + section.length > EXECUTION_RECORD_MAX_CHARS && kept.length > 0) {
      break;
    }
    kept.unshift(section);
    total += section.length;
  }
  return kept.join('\n\n---\n\n');
}

/** 保存ダイアログの既定ファイル名。秒まで含めて同日の複数回エクスポートでも上書きになりにくくする。 */
export function defaultTranscriptFileName(now: Date): string {
  const pad = (n: number): string => String(n).padStart(2, '0');
  const stamp =
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-` +
    `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `transcript-${stamp}.md`;
}
