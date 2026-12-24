import type { ChatItem, ChatState } from '../appserver/chatState';
import { isCrossSessionMessage } from '../claude/transcript';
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
/** 見出しで方針を尋ねる問い（「この方針で進めますか？」）。「なぜ〜ますか？」は説明の見出しとみなす。 */
const ASKS_IN_HEADING = /^(?!なぜ|どう|何|いつ|どこ).*ますか[?？]?$/u;
/** 選択を求める問い。疑問符が無くても、行の終わりにあれば拾う。「〜したか」は確認項目の列挙とみなす。 */
const ASKS_CHOICE = /(?:どちら|どれ|どの案|どの方(?![法式針向])).*(?<!た)か[。．]?$/u;
/** 括弧書きの前にある問い。「件数が減るか（A・B）」のような確認項目の列挙は含めない。 */
const ASKS_BEFORE_NOTE = /(?:よい|良い|いい|ます|です|しょう)か[。．]?$/u;
/** 問いに添えた推奨。 */
const RECOMMENDS = /[（(]\s*(?:推奨|おすすめ|お勧め)/u;
/** これから質問を並べる前置き（「確認したいことは次の2件です」）。 */
const ANNOUNCES_QUESTIONS =
  /(?:確認したい|判断して(?:ほしい|いただきたい)|決めて(?:ほしい|いただきたい)|お聞きしたい)(?:こと|点)(?:は|が)[^。]*(?:次の|以下の|あります)/u;
/** 回答を求める依頼。「再読み込みしてください」のような作業の案内は含めない。 */
const REQUESTS_ANSWER =
  /(?:(?:回答|返信|返答|判断|指示|選択|承認|許可)を?お願い(?:します|いたします|致します)|(?:教えて|知らせて|お知らせ|選んで|選択して|決めて|指定して|指示して|指示を|判断して|ご?判断|返信して|返答して|回答して|ご回答|ご返信|答えて)(?:ください|下さい))[。．]?$/u;
/** 途中の行の依頼は、操作の手順（「一覧から選んでください」）と分けるため、問う内容があるものだけを拾う。 */
const NAMES_WHAT_TO_ANSWER =
  /か(?:どうか)?[をに、]?(?:ご|お)?(?:教えて|知らせ|選んで|選択|決めて|指定|指示|判断|返信|返答|回答|答えて)|教えて|知らせ|答えて|判断|回答|返答|承認|許可|どちら|どれ|どの案|どの方(?![法式針向])/u;
/** 「不明点があれば教えてください」のような結びの挨拶。 */
const COURTESY =
  /(?:何か|質問|不明|疑問|問題|不具合|要望|気になる|気づ)[^。]*(?:あれば|あったら|ましたら|場合は|際は)/u;
/**
 * 新しいセッションへ移る案内。質問ではないので、引き継ぎを止めない（Issue #1707）。
 * 「引き継ぎの方式を選んでください」は今の会話での質問なので、移動先を示す言い方だけを外す。
 */
const MENTIONS_NEW_SESSION =
  /(?:(?:新しい|新規|次の|別の?|新)(?:セッション|チャット)|引き継ぎ先)(?:で|から|[にへ](?:移|切り替|引き継))|引き継いで|handoff`?(?:で|を実行)/u;

/** 行末の括弧書き。「進めるか？（推奨: 進める）」の問いを読むために落とす。 */
const TRAILING_NOTE = /\s*(?:（[^（）]*）|\([^()]*\))[。．]?$/u;
/** 会話へ差し込まれる、利用者の発言ではない本文の先頭。 */
const INJECTED_MESSAGE = /^\s*<(?:task-notification|event|cross-session-message)\b/u;

/** 応答に、利用者の回答が要る質問が含まれているか。 */
export function hasUnansweredQuestion(text: string): boolean {
  const lines = proseLines(text).filter((line) => line.trim() !== '' && !QUOTE_OR_TABLE.test(line));
  return (
    lines.some((line, index) => asksQuestion(line, lines[index + 1])) ||
    endsAskingUser(lines.at(-1) ?? '')
  );
}

function asksQuestion(line: string, next: string | undefined): boolean {
  const prose = proseOf(line);
  const label = QUESTION_LABEL.exec(line);
  if (label !== null) {
    const rest = stripLineDecoration(line.slice(label[0].length));
    const content = rest === '' ? stripLineDecoration(next ?? '') : rest;
    return (
      content !== '' &&
      !NONE.test(content) &&
      // 見出し語があれば自問ではないので、行の途中の疑問符も問いとして扱う
      (rest === '' ||
        /[?？]/u.test(rest) ||
        ENDS_AS_QUESTION.test(rest) ||
        ASKS_MID_LINE.test(rest))
    );
  }
  if (ANNOUNCES_QUESTIONS.test(prose)) {
    return true;
  }
  if (HEADING.test(line)) {
    return ASKS_PERMISSION.test(prose) || ASKS_IN_HEADING.test(prose);
  }
  return (
    ENDS_WITH_QUESTION_MARK.test(prose) ||
    ASKS_MID_LINE.test(prose.replace(QUOTED_PARTS, '')) ||
    ASKS_CHOICE.test(prose) ||
    // 「進めてよいですか（推奨: はい）」は、括弧書きを落とすと「か」で終わる
    ASKS_BEFORE_NOTE.test(prose) ||
    (RECOMMENDS.test(line) && ENDS_AS_QUESTION.test(prose)) ||
    (requestsAnswer(prose) && NAMES_WHAT_TO_ANSWER.test(lastSentenceOf(prose)))
  );
}

/**
 * 「同じ症状が出たら教えてください」のような条件付きの案内。今答えるものは無い。
 * 「終わったら知らせてください」「よかったら教えてください」は返事を待つので含めない。
 */
const CONDITIONAL_OFFER =
  /(?:(?<!終わっ|済ん|でき|よかっ|良かっ)(?:たら|だら)|場合は)[^。]*(?:教えて|知らせて)(?:ください|下さい)/u;

function proseOf(line: string): string {
  return stripLineDecoration(stripLineDecoration(line).replace(TRAILING_NOTE, ''));
}

function lastSentenceOf(prose: string): string {
  return prose.split(/[。．](?=.)/u).at(-1) ?? '';
}

function requestsAnswer(prose: string): boolean {
  const sentence = lastSentenceOf(prose);
  return (
    REQUESTS_ANSWER.test(sentence) &&
    !MENTIONS_NEW_SESSION.test(sentence) &&
    !COURTESY.test(sentence) &&
    !CONDITIONAL_OFFER.test(sentence)
  );
}

/** 最後の行は、疑問符の無い問い（「進めるか。」）と、回答を求める依頼を広く拾う。 */
function endsAskingUser(line: string): boolean {
  const prose = proseOf(line);
  return ENDS_AS_QUESTION.test(prose) || requestsAnswer(prose);
}

/** 承認・問い合わせが未応答で残っているか。 */
export function hasPendingRequest(state: Pick<ChatState, 'approvals' | 'prompts'>): boolean {
  return state.approvals.length > 0 || state.prompts.length > 0;
}

/**
 * 利用者がまだ答えていない質問を含む応答のID。無ければ `undefined`。
 *
 * ターンが終わるたびに呼び、前回の戻り値を `knownId` に渡す。質問の後にバックグラウンド処理の
 * 完了などで応答が増えても、利用者が発言するまでは同じ質問を待ち続ける。ターンの途中の応答まで
 * さかのぼって調べないのは、作業中の自問を質問と読み違えないため。
 *
 * `taskManaged` は無人で走るタスク用の会話か。回答する相手が別のセッションなので、そこから届いた
 * 連絡を回答とみなす。それ以外の会話では、利用者への質問が残っているため回答に数えない。
 */
export function findOpenQuestionId(
  items: readonly ChatItem[],
  knownId?: string,
  taskManaged = false,
): string | undefined {
  const lastReply = items.map((item) => isReply(item, taskManaged)).lastIndexOf(true);
  const answers = items
    .slice(lastReply + 1)
    .filter((item) => item.kind === 'agentMessage' && item.text.trim() !== '');
  if (knownId !== undefined && answers.some((item) => item.id === knownId)) {
    return knownId;
  }
  const last = answers.at(-1);
  return last !== undefined && hasUnansweredQuestion(last.text) ? last.id : undefined;
}

function isReply(item: ChatItem, taskManaged: boolean): boolean {
  // CLIの機能で届いた連絡（Issue #2833）。拡張機能が送る連絡と同じに扱う
  if (item.kind === 'peerMessage') {
    return taskManaged;
  }
  if (item.kind !== 'userMessage') {
    return false;
  }
  return !INJECTED_MESSAGE.test(item.text) || (taskManaged && isCrossSessionMessage(item.text));
}

/** 直前の応答のID。Reflexが本文を回答待ちと判定したとき、待つ対象として控える。 */
export function lastAnswerId(items: readonly ChatItem[]): string | undefined {
  return items.filter((item) => item.kind === 'agentMessage' && item.text.trim() !== '').at(-1)?.id;
}
