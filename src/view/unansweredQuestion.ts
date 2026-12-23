import type { ChatState } from '../appserver/chatState';
import { proseLines, stripLineDecoration } from './handoff';

/**
 * 利用者への質問が未回答のまま残っているかの検知（Issue #2727）。
 *
 * `endsWithUserQuestion` は最後の1行だけを見るため、質問の後に推奨や根拠を続けた応答を
 * 見落とす。ここでは応答全体から質問を探す。代わりに、完了報告を質問と読み違えないよう、
 * 引用・表・見出しだけの疑問形・かぎ括弧の中は対象から外す。
 */

/** 引用と表。他人の発言や資料の写しで、利用者への質問ではない。 */
const QUOTE_OR_TABLE = /^\s*(?:>|\|)/;
const HEADING = /^\s*#{1,6}\s/;
/** 質問文の判定に使わない部分（コード・URL・引用した言葉）。 */
const QUOTED_PARTS = /`[^`]*`|https?:\/\/[^\s)）]+|「[^」]*」|『[^』]*』/gu;

/** 質問の見出し語。「**確認したいこと（1件）**:」のように使う。 */
const QUESTION_LABEL =
  /^[\s*_#\d.)-]*(?:質問|確認したい(?:こと|点)|判断して(?:ほしい|いただきたい)(?:こと|点)|決めて(?:ほしい|いただきたい)(?:こと|点)|お聞きしたいこと)(?:\s*[（(][^）)]*[）)])?[\s*_]*(?:[:：][\s*_]*|$)/u;
/** 見出し語の後に続く「なし」。 */
const NONE = /^(?:特に)?(?:なし|無し|ありません|ない|無い)(?:です)?[。．]?$/u;

const ENDS_WITH_QUESTION_MARK = /[?？]$/u;
const ENDS_AS_QUESTION = /(?:[?？]|か[。．]?)$/u;
/** 行の途中にあっても問いかけと読める形。自問（「原因はここか？」）は含めない。 */
const ASKS_MID_LINE =
  /(?:よい|良い|いい|ます|です|しょう)か[。．?？]|(?:して|で)(?:よい|良い|いい)[?？]/u;
/** 許可を求める問い。見出しでは、説明の見出し（「なぜ遅いのか？」）と分けるためこの形だけを拾う。 */
const ASKS_PERMISSION =
  /(?:よい|良い|いい)(?:です)?か[。．?？]?$|(?:して|で)(?:よい|良い|いい)[?？]$/u;
/** 回答を求める依頼。「再読み込みしてください」のような作業の案内は含めない。 */
const REQUESTS_ANSWER =
  /(?:教えて|選んで|決めて|指定して|指示して|指示を|判断して|ご?判断|返信して|返答して|回答して|答えて)(?:ください|下さい)[。．]?$/u;
/** 新しいセッションへ移る案内。質問ではないので、引き継ぎを止めない（Issue #1707）。 */
const MENTIONS_NEW_SESSION =
  /(?:新しい|新規|次の|別の?|新)(?:セッション|チャット)|\/?handoff|引き継/u;

/** 応答に、利用者の回答が要る質問が含まれているか。 */
export function hasUnansweredQuestion(text: string): boolean {
  const lines = proseLines(text).filter((line) => line.trim() !== '' && !QUOTE_OR_TABLE.test(line));
  return (
    lines.some((line, index) => asksQuestion(line, lines[index + 1])) ||
    endsAskingUser(lines.at(-1) ?? '')
  );
}

function asksQuestion(line: string, next: string | undefined): boolean {
  const prose = stripLineDecoration(line);
  const label = QUESTION_LABEL.exec(line);
  if (label !== null) {
    const rest = stripLineDecoration(line.slice(label[0].length));
    const content = rest === '' ? stripLineDecoration(next ?? '') : rest;
    return (
      content !== '' &&
      !NONE.test(content) &&
      (rest === '' || ENDS_AS_QUESTION.test(rest) || ASKS_MID_LINE.test(rest))
    );
  }
  if (HEADING.test(line)) {
    return ASKS_PERMISSION.test(prose);
  }
  return ENDS_WITH_QUESTION_MARK.test(prose) || ASKS_MID_LINE.test(prose.replace(QUOTED_PARTS, ''));
}

/** 最後の行は、疑問符の無い問い（「どちらにするか。」）と、回答を求める依頼も拾う。 */
function endsAskingUser(line: string): boolean {
  const prose = stripLineDecoration(line);
  if (ENDS_AS_QUESTION.test(prose)) {
    return true;
  }
  const lastSentence = prose.split(/[。．](?=.)/u).at(-1) ?? '';
  return REQUESTS_ANSWER.test(lastSentence) && !MENTIONS_NEW_SESSION.test(lastSentence);
}

/**
 * 利用者の回答・承認を待っているか。待っている間は、契機を問わず自動引き継ぎを始めない。
 *
 * 質問の後に利用者の発言があれば、回答済みとして扱う。
 */
export function isAwaitingUser(state: Pick<ChatState, 'approvals' | 'prompts' | 'items'>): boolean {
  if (state.approvals.length > 0 || state.prompts.length > 0) {
    return true;
  }
  const last = state.items
    .filter(
      (item) =>
        item.kind === 'userMessage' || (item.kind === 'agentMessage' && item.text.trim() !== ''),
    )
    .at(-1);
  return last?.kind === 'agentMessage' && hasUnansweredQuestion(last.text);
}
