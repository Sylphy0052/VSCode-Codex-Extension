import { execFile } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { CLI_INSERTED_KINDS, type ChatItem, type ChatState } from '../appserver/chatState';
import {
  type CreatedReference,
  stateHasHandoffAcceptance,
  stateHasPointerRead,
} from './handoffAcceptance';
import {
  clipMiddle,
  type HandoffDigest,
  readHandoffDigest,
  renderHandoffDigest,
} from './handoffDigest';

/**
 * セッションの引き継ぎ（issue #694、ポインタファイル方式はissue #1079）。
 *
 * 旧セッションの会話そのものは新セッションへ渡さない。拡張機能が「どこに何があるか」
 * だけを書いたMarkdown（ポインタファイル）を1枚書き出し、新セッションの初回プロンプトは
 * そのパスを指すだけにする。要約はモデルに作らせない（情報の欠落とコストの両方を避ける）。
 *
 * 全情報は旧セッションのtranscript（Claude Codeのjsonl、Codexのrollout）にそのまま
 * 残っており、ポインタファイルはその在処と読み方だけを持つ。読み方は「必要な部分だけを
 * 取り出すコマンド」として埋め込み、新セッションが全文を読み込まないようにする。
 */

/** どちらのCLIのtranscriptか。抽出コマンドの形が全く違うため分ける。 */
export type HandoffProvider = 'claude' | 'codex';

/**
 * 引き継ぎが始まった契機。ポインタファイルへ事実として1行残す。
 *
 * `threshold` / `compactBoundary` は区切りを待たずに発火する（残量が尽きる方が損失が大きい）。
 * `softThreshold` / `profileChanged` は安全な区切り（`passesSafeBoundaryGate` と分類器の
 * `switchSafe`）が成立したときだけ発火する（Issue #1090）。`assistantSuggested`
 * （Issue #1097）は前段の `passesSafeBoundaryGate` だけを要求し、`switchSafe` は見ない
 * ——提案した側が既に「いま切り替えてよい」と判断しているため。
 *
 * `assistantSuggested` の根拠は2通りある（Issue #1150）。地の文での提案は分類器の
 * `handoff_suggested` で判定し、handoffプロンプトそのものの出力は
 * `containsHandoffPrompt` が書式から決定論的に拾う。後者は分類器を経由しない。
 */
export type HandoffTrigger =
  | { kind: 'manual' }
  | { kind: 'threshold'; remainingPercent: number }
  | { kind: 'compactBoundary' }
  | { kind: 'softThreshold'; remainingPercent: number; switchReason: string }
  | {
      kind: 'assistantSuggested';
      switchReason: string;
      suggestReason: string;
      /**
       * 引き継ぎ元の最終応答が利用者の読む回答を含むため、引き継いだ後も元タブを残すか
       * （Issue #1707）。`agent.autoHandoff.closeOldTab` より優先する。
       */
      keepOldTab?: boolean;
    }
  | { kind: 'profileChanged'; model: string; effort: string; switchReason: string }
  | { kind: 'milestone'; milestone: HandoffMilestone; command: string };

/**
 * 引き継ぎを1回試した結果（Issue #1746）。
 *
 * - `started`: 新セッションを開いた（委譲先が引き受けた場合も含む）
 * - `declined`: 人か委譲先が「今は引き継がない」と決めた（model確認ダイアログの中止、
 *   委譲先の見送り）。自動引き継ぎの起動済みフラグは戻さない。戻すと次のターンでまた
 *   確認ダイアログが出る
 * - `failed`: 引き継げなかった（transcript未解決、ポインタの書き出し失敗、新セッションを
 *   開けなかった等）。自動引き継ぎの起動済みフラグを戻し、次のターンの後に判定し直す
 */
export type HandoffOutcome = 'started' | 'declined' | 'failed';

/** ポインタファイルの材料。すべて拡張機能が既に持っている値だけで構成する。 */
export interface HandoffPointerInput {
  provider: HandoffProvider;
  /** 旧セッションのID（Claude CodeのsessionId / CodexのthreadId）。 */
  sessionId: string;
  /** 旧セッションのtranscriptの絶対パス。 */
  transcriptPath: string;
  /** 作業ディレクトリ。復元したパネルなど、拡張機能側が持っていない場合がある。 */
  cwd: string | undefined;
  gitBranch: string | undefined;
  model: string | undefined;
  trigger: HandoffTrigger;
  /** 直前のターンが失敗して終わったか。 */
  turnFailed: boolean;
  /** 引き継ぎ時点でターンが走っていたか（自動引き継ぎでは常にfalseになる）。 */
  busy: boolean;
  /**
   * 引き継ぎ元のアシスタントがユーザーへ質問して終わっていたか（Issue #1191）。
   *
   * 区切り待ちの契機ではそもそも引き継がないが、残量の閾値・自動圧縮では回答待ちのまま
   * 引き継ぐ。そのときに「申し送り」として書かれた質問を承諾済みと読まれないよう、状態の
   * 節へ明示する。
   */
  awaitingUserAnswer?: boolean;
  /** 直近のユーザー指示（新しい順ではなく会話順。呼び出し側で件数を絞る）。 */
  recentUserMessages: readonly string[];
  /** 新しい順。画面から補った場合は本人の指示と区別する。 */
  requests?: readonly string[];
  unverifiedRequests?: boolean;
  createdReferences?: readonly CreatedReference[];
  /**
   * 引き継ぎ元のアシスタントの最終応答（Issue #1097）。**要約しない**。
   *
   * 「次はこれをやる」「この決定は再議論しない」といった申し送りは応答の側に書かれる。
   * 新セッションが抽出コマンドで自分で読み取るのは確実でない（長い応答は分類器でも抽出でも
   * 切り詰められる）ため、ポインタファイルへそのまま載せる。無ければ節ごと出さない。
   */
  nextSteps?: string;
  /** 直前のターンで編集したファイル。ターン単位でリセットされるため「全部」ではない。 */
  turnEditedFiles: readonly string[];
  /**
   * 引き継ぎ先のmodel / effortをどう決めたか（Issue #1082。`handoffRouter.ts`）。
   *
   * ルータが判定しなかった（材料が無い・設定でOFF）ときは省略する。後からルータを調整
   * できるよう、結論だけでなく加点の内訳をそのまま残す。
   */
  routerReasons?: readonly string[];
  /**
   * transcriptから機械的に抜き出した会話の要点（Issue #1749）。
   *
   * 省略すると `writeHandoffPointer` がtranscriptから読む。読めなければ要点の節を出さず、
   * 従来のポインタ形式（拡張機能が保持していた指示・編集ファイル＋抽出コマンド）にする。
   */
  digest?: HandoffDigest;
  createdAt: Date;
}

/** 抽出コマンド1件。見出しはポインタファイルの小見出しにそのまま出す。 */
export interface HandoffExtractCommand {
  title: string;
  /** `{{TRANSCRIPT}}` を実際のパスへ差し替えて使う。 */
  command: string;
  /** そのコマンドを何のために打つのか。無ければ出さない。 */
  note?: string;
}

/** コマンド中でtranscriptのパスへ差し替えるトークン。 */
const TRANSCRIPT_TOKEN = '{{TRANSCRIPT}}';

/**
 * Claude Codeのtranscript（`~/.claude/projects/<slug>/<sessionId>.jsonl`）からの抽出。
 *
 * 式はローカルの実ファイル（最大16MB / 6964行）で確定させた。`type=="user"` には
 * ツール結果の戻り（`toolUseResult`）・システム注入（`isMeta`）・自動圧縮の要約
 * （`isCompactSummary`）が混ざるため、素朴に拾うと会話にならない。さらに `isMeta` が
 * 付かない注入（`<task-notification>` など）もあり、実測では160件のうち151件がこれだった。
 * 除外条件はその実測に対応する。陽性対照・陰性対照は `handoffExtract.test.ts` で押さえる
 * （全件0件は正常な結果と見分けが付かないため、式を変えるときは必ずそちらも通す）。
 */
const CLAUDE_COMMANDS: readonly HandoffExtractCommand[] = [
  {
    title: '自動圧縮の要約（圧縮前の情報が必要なときに読む）',
    // 1件を1行のJSONにして最後の要約を選んでから、複数行の本文へ戻す。
    command: String.raw`jq -c 'select(.type=="user" and .isCompactSummary==true) | .message.content' {{TRANSCRIPT}} | tail -n 1 |
  jq -r 'if type=="string" then . elif type=="array" then map(objects | .text | strings) | join("") else empty end'`,
    note: '空なら最新の圧縮要約からは情報を取得できない。ユーザー指示などを参照する',
  },
  {
    title: 'ユーザー指示（末尾20件）',
    command: String.raw`jq -r 'select(.type=="user" and .isSidechain!=true and .isMeta!=true and .isCompactSummary!=true and (has("toolUseResult")|not))
| (if (.message.content|type)=="string" then .message.content else (.message.content|map(select(.type=="text").text)|join("")) end | gsub("^\\s+";"")) as $s
| select($s|test("^<(task-notification|local-command|command-name|command-message|command-args|event|ide_|system-reminder|content>)")|not)
| select($s|length>0)
| "[" + (.timestamp//"?") + "] " + ($s[0:300]|gsub("\\s+";" "))' {{TRANSCRIPT}} | tail -20`,
    note: '1件を1行へ畳み、先頭に時刻を付けて区切りが判るようにしてある。本文は300字で切っている',
  },
  {
    title: '直前のアシスタント応答（末尾3件）',
    command: String.raw`jq -r 'select(.type=="assistant")
| (.message.content|map(select(.type=="text").text)|join("")|gsub("^\\s+";"")) as $s
| select($s|length>0) | $s' {{TRANSCRIPT}} | tail -3`,
  },
  {
    title: '編集したファイル',
    command: String.raw`jq -r 'select(.type=="file-history-snapshot") | .snapshot.trackedFileBackups | keys[]?' {{TRANSCRIPT}} | sort -u`,
    note: 'Bash中心で作業したセッションでは空になりうる。空を「編集していない」と解釈しない',
  },
];

/**
 * Codexのrollout（`~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`）からの抽出。
 *
 * 最上位キーは全行 `timestamp,ordinal,type,payload` で固定。ユーザー発言は
 * `payload.role=="user"` の `message` で、注入（`<environment_context>` 始まりと
 * `# AGENTS.md instructions` + `<INSTRUCTIONS>` 始まり）が同じroleに混ざる。
 * 8ファイルで除外の前後を数えて確認した式をそのまま使う。
 *
 * 編集したファイルの一覧は取らない。Codexのツール呼び出しは `custom_tool_call` の
 * `name` が実測で全て `exec` で、編集は `input` のシェル文字列中の `apply_patch` として
 * 現れる。パスの抽出にシェル文字列のパースが要り、確実な式を書けない。
 */
const CODEX_COMMANDS: readonly HandoffExtractCommand[] = [
  {
    title: '自動圧縮が走ったか',
    command: String.raw`jq -c 'select(.type=="compacted") | .payload | {window_number, first_window_id, previous_window_id, window_id}' {{TRANSCRIPT}}`,
    note: '行が出れば圧縮済み。出なければ圧縮は走っていない',
  },
  {
    title: '自動圧縮の要約（圧縮前の情報が必要なときに読む）',
    command: String.raw`jq -c 'select(.type=="compacted") | .payload.message' {{TRANSCRIPT}} | tail -n 1 |
  jq -r 'strings'`,
    note: '最新の圧縮要約が平文の場合に取り出せる。空ならユーザー指示などを参照する',
  },
  {
    title: 'ユーザー指示（末尾20件）',
    command: String.raw`jq -r 'select(.type=="response_item" and .payload.type=="message" and .payload.role=="user")
| (.payload.content|map(.text//.input_text//"")|join("")|gsub("^\\s+";"")) as $s
| select($s|test("^(<environment_context>|<user_instructions>|# AGENTS.md instructions|<INSTRUCTIONS>)")|not)
| select($s|length>0)
| "[" + (.timestamp//"?") + "] " + ($s[0:300]|gsub("\\s+";" "))' {{TRANSCRIPT}} | tail -20`,
    note: '1件を1行へ畳み、先頭に時刻を付けてある。本文は300字で切っている',
  },
  {
    title: '直前のアシスタント応答（末尾2件）',
    command: String.raw`jq -r 'select(.type=="response_item" and .payload.type=="message" and .payload.role=="assistant")
| (.payload.content|map(.text//.output_text//"")|join("")|gsub("^\\s+";"")) as $s
| select($s|length>0) | $s' {{TRANSCRIPT}} | tail -2`,
  },
  {
    title: 'セッションのメタ情報',
    command: String.raw`jq -c 'select(.type=="turn_context") | .payload | {cwd, model, effort, summary}' {{TRANSCRIPT}} | tail -1`,
    note: 'session_meta の payload に git のキーは無い（実測）。ブランチは「引き継ぎ元」の値を使う',
  },
];

/** provider別の抽出コマンド。`{{TRANSCRIPT}}` は差し替え前のまま返す。 */
export function handoffExtractCommands(
  provider: HandoffProvider,
): readonly HandoffExtractCommand[] {
  return provider === 'claude' ? CLAUDE_COMMANDS : CODEX_COMMANDS;
}

/**
 * シェルの単一引用符で包む。パスに空白・記号が含まれても壊れないようにする。
 * 単一引用符そのものは `'\''` で閉じ直す（POSIXシェルの定石）。
 */
export function shellQuote(value: string): string {
  return `'${value.split(`'`).join(`'\\''`)}'`;
}

/** コマンドのtranscriptトークンを実際のパス（引用符つき）へ差し替える。 */
export function fillTranscriptPath(command: string, transcriptPath: string): string {
  return command.split(TRANSCRIPT_TOKEN).join(shellQuote(transcriptPath));
}

/**
 * 全文読み込みを止めるための指示。ポインタファイルの読み方の節に置く。
 *
 * transcriptは数MBから十数MBあり、開いた時点で新セッションのコンテキストが埋まる。
 * 引き継ぎの目的と逆方向に働くため、禁止を先に書き、次に「代わりに打つコマンド」を出す。
 */
const READING_RULES = [
  'transcriptを全文読み込みしない。数MBから十数MBあり、読んだ時点でこのセッションのコンテキストが埋まる。',
  '現行の指示と申し送りを先に確認する。足りない情報だけ、下の抽出コマンドや自動圧縮の要約で補う。',
] as const;

/** 会話の要点（Issue #1749）を載せたときの読み方。抽出コマンドは要点で足りないときの補いに回す。 */
const DIGEST_READING_RULES = [
  READING_RULES[0],
  '直近のユーザー発話と作業状況を先に確認する。圧縮前の情報が必要なときは自動圧縮の要約を参照する。',
  '要点だけで判らないことが出てきたときに限り、下の「抽出コマンド」を打つ。それでも足りなければ grep で語を絞ってから該当行の前後だけを読む。「念のため」で遡らない。',
] as const;

/** 契機の日本語表記。 */
/**
 * 引き継ぎの契機を人が読める1文にする。
 *
 * ポインタファイルの「引き継いだ契機」と、統括ページの保留カード（Issue #1280）の
 * 両方が同じ文を使う。
 */
export function triggerLabel(trigger: HandoffTrigger): string {
  if (trigger.kind === 'threshold') {
    return `コンテキスト残量が閾値を下回った（残り${trigger.remainingPercent}%）`;
  }
  if (trigger.kind === 'compactBoundary') {
    return '自動圧縮の直後';
  }
  if (trigger.kind === 'softThreshold') {
    return `コンテキスト残量が緩い閾値を下回り、安全な区切りが来た（残り${trigger.remainingPercent}%。${trigger.switchReason}）`;
  }
  if (trigger.kind === 'assistantSuggested') {
    return `アシスタント自身が引き継ぎを提案した（${trigger.suggestReason || '提案の根拠は記録されていない'}。${trigger.switchReason}）`;
  }
  if (trigger.kind === 'milestone') {
    return `作業の節目（${MILESTONE_LABEL[trigger.milestone]}）に達した（${trigger.command}）`;
  }
  if (trigger.kind === 'profileChanged') {
    return `安全な区切りで、次の作業に合うmodel/effortが変わった（${trigger.model || '既定'} / ${trigger.effort || '既定'}。${trigger.switchReason}）`;
  }
  return '手動操作';
}

const PROVIDER_LABEL: Record<HandoffProvider, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
};

const TRANSCRIPT_LABEL: Record<HandoffProvider, string> = {
  claude: 'transcript（jsonl）',
  codex: 'rollout（jsonl）',
};

/** 1件の指示を箇条書き1行へ畳む。改行を含む指示で行数が崩れないようにする。 */
function foldToLine(text: string, maxChars: number): string {
  const folded = text.replace(/\s+/gu, ' ').trim();
  return folded.length > maxChars ? `${folded.slice(0, maxChars)}…` : folded;
}

/**
 * 「次にやること」に載せる上限（Issue #1097）。
 *
 * 要約させない代わりに長さで切る。超えた分はtranscriptに残っており、抽出コマンドで読める。
 */
const NEXT_STEPS_LIMIT = 4000;

function pushPointerSource(lines: string[], input: HandoffPointerInput): void {
  lines.push('## 引き継ぎ元');
  lines.push('');
  lines.push(`- CLI: ${PROVIDER_LABEL[input.provider]}`);
  lines.push(`- セッションID: ${input.sessionId}`);
  lines.push(`- ${TRANSCRIPT_LABEL[input.provider]}: ${input.transcriptPath}`);
  lines.push(`- 作業ディレクトリ: ${input.cwd ?? '不明'}`);
  lines.push(`- gitブランチ: ${input.gitBranch ?? '不明'}`);
  lines.push(`- モデル: ${input.model === undefined || input.model === '' ? '既定' : input.model}`);
  const label = triggerLabel(input.trigger);
  lines.push(
    `- 引き継いだ契機: ${input.trigger.kind === 'manual' ? label : foldToLine(label, 100)}`,
  );
  if (
    input.trigger.kind === 'manual' &&
    input.routerReasons !== undefined &&
    input.routerReasons.length > 0
  ) {
    lines.push(`- 引き継ぎ先のmodel/effortの判定: ${input.routerReasons.join(' / ')}`);
  }
  lines.push(`- 生成時刻: ${input.createdAt.toISOString()}`);
  lines.push('');
}

/** 先頭と末尾を残し、発話中の改行を台帳の見出しと誤認させない。 */
function excerpt(text: string, limit = 400): string {
  return clipMiddle(text.trim(), limit).replace(/\s+/gu, ' ');
}

function buildAutoPointer(input: HandoffPointerInput): string {
  const lines = ['# セッション引き継ぎ', ''];
  pushPointerSource(lines, input);
  const [latest, ...context] = input.requests ?? [];
  if (input.unverifiedRequests) {
    lines.push(
      '### 画面の発話（送信者未確認）',
      '履歴を確認できず、自動返信や指示の欠落の可能性がある。本人の依頼を確認するまで実行しない。',
    );
  }
  if (latest) {
    if (!input.unverifiedRequests) {
      lines.push('### ユーザー発話（直近の抜粋）');
    }
    lines.push(`- ${excerpt(latest)}`);
    if (context.length > 0) {
      lines.push('直前の経緯（古い順。撤回・変更に注意）');
      for (const message of context.reverse()) {
        lines.push(`- ${excerpt(message, 160)}`);
      }
    }
  } else {
    lines.push('本人の依頼を特定できないため、履歴で確認する。');
  }
  if (input.nextSteps?.trim()) {
    lines.push(`前の応答（指示ではない）: ${excerpt(input.nextSteps)}`);
  }
  if (input.turnFailed) {
    lines.push('直前のターンは失敗。再試行前に原因を確認する。');
  }
  if (input.busy) {
    lines.push('引き継ぎ時点で処理中。完了を確認する。');
  }
  if (input.awaitingUserAnswer) {
    lines.push('回答待ち。承諾とみなさず、回答を得てから進める。');
  }
  const jobs = input.digest?.runningJobs ?? [];
  if (jobs.length > 0) {
    lines.push(`終了未確認のジョブが${jobs.length}件。再実行前に確認する。`);
  }
  if (input.turnEditedFiles.length > 0) {
    lines.push(`直前の編集: ${foldToLine(input.turnEditedFiles.slice(-5).join(', '), 250)}`);
  }
  const refs = input.createdReferences ?? [];
  if (refs.length > 0) {
    const ids = refs.slice(-5).map((ref) => `${ref.kind}#${ref.number}`);
    lines.push(`作成済み（直近）: ${ids.join(', ')}`);
  }
  lines.push(
    '履歴は過去の記録。依頼や制約が不明・省略されていれば該当箇所だけ確認し、合意済みの範囲内で続ける。',
  );
  return lines.join('\n') + '\n';
}

/** ポインタファイルの本文を組み立てる。モデル呼び出しは行わない。 */
export function buildHandoffPointerMarkdown(input: HandoffPointerInput): string {
  if (input.trigger.kind !== 'manual') {
    return buildAutoPointer(input);
  }
  const lines: string[] = [];
  const digest = input.digest;

  lines.push('# セッション引き継ぎ');
  lines.push('');
  lines.push(
    digest === undefined
      ? 'これは前のセッションの続きです。会話の中身はこのファイルには入っていません。下のtranscriptに全部残っているので、必要な分だけ取り出して読んでください。'
      : 'これは前のセッションの続きです。会話の要点をtranscriptから機械的に抜き出して下に載せてあります。全部は下のtranscriptに残っているので、足りない分だけ取り出して読んでください。',
  );
  lines.push('');
  lines.push(
    '現行の目的、受入基準、進捗、変更箇所、未解決事項を以下の申し送りとユーザー指示で確認する。Issueなど仕様の正本が示されていれば、受入基準は正本で確認する。',
  );
  lines.push('');
  lines.push('## 引き継ぎ時点の状態');
  lines.push('');
  lines.push(
    input.turnFailed
      ? '- 直前のターンは**失敗して終わっている**。同じ指示をやり直す前に、何が失敗したかをtranscriptで確かめる。'
      : '- 直前のターンは失敗していない。',
  );
  lines.push(
    input.busy
      ? '- 引き継いだ時点でターンが実行中だった。**途中で切れた作業が残っている可能性がある**。'
      : '- 引き継いだ時点でターンは実行中ではなかった。',
  );
  if (input.awaitingUserAnswer === true) {
    lines.push(
      '- 引き継ぎ元のアシスタントは**ユーザーへ質問して回答を待っていた**。下の申し送りに書かれた方針は承諾されたものではない。実行に移す前にユーザーへ質問し直し、回答を得てから進める。',
    );
  }
  lines.push('');
  const nextSteps = (input.nextSteps ?? '').trim();
  if (nextSteps !== '') {
    lines.push('## 次にやること（引き継ぎ元のアシスタントの申し送り）');
    lines.push('');
    lines.push(
      'これは引き継ぎ元のアシスタントが書いた申し送りであり、**ユーザーの指示ではない**。そのまま実行してよいとは限らないので、破壊的な操作・方針の変更はユーザーへ確認してから進める。',
    );
    lines.push('');
    const truncated = nextSteps.length > NEXT_STEPS_LIMIT;
    lines.push(truncated ? `${nextSteps.slice(0, NEXT_STEPS_LIMIT)}…` : nextSteps);
    if (truncated) {
      lines.push('');
      lines.push(
        'ここで切り詰めてある。続きは下の抽出コマンド（直前のアシスタント応答）でtranscriptから読む。',
      );
    }
    lines.push('');
  }
  lines.push('## 読み方（先に守ること）');
  lines.push('');
  for (const rule of digest === undefined ? READING_RULES : DIGEST_READING_RULES) {
    lines.push(`- ${rule}`);
  }
  lines.push('');
  if (digest === undefined) {
    pushRetainedContext(lines, input);
  } else {
    lines.push(...renderHandoffDigest(digest));
  }
  pushPointerSource(lines, input);
  lines.push('## 抽出コマンド');
  lines.push('');
  lines.push('そのまま実行できる。パスは埋め込み済み。');
  for (const entry of handoffExtractCommands(input.provider)) {
    lines.push('');
    lines.push(`### ${entry.title}`);
    lines.push('');
    lines.push('```bash');
    lines.push(fillTranscriptPath(entry.command, input.transcriptPath));
    lines.push('```');
    if (entry.note !== undefined) {
      lines.push('');
      lines.push(entry.note);
    }
  }
  lines.push('');

  return lines.join('\n');
}

/**
 * transcriptを読めなかったときの節（Issue #1749より前の形）。拡張機能が保持していた
 * 直近のユーザー指示と、直前のターンで編集したファイルを載せる。
 */
function pushRetainedContext(lines: string[], input: HandoffPointerInput): void {
  lines.push('## 直近のユーザー指示（拡張機能が保持していた分）');
  lines.push('');
  if (input.recentUserMessages.length === 0) {
    lines.push('（拡張機能側には残っていない。下の抽出コマンドでtranscriptから取り出す）');
  } else {
    for (const message of input.recentUserMessages) {
      const folded = foldToLine(message, 300);
      if (folded !== '') {
        lines.push(`- ${folded}`);
      }
    }
    lines.push('');
    lines.push('末尾が切れている場合がある。全文は下の抽出コマンドで取り出す。');
  }
  lines.push('');
  lines.push('## 直前のターンで編集したファイル');
  lines.push('');
  if (input.turnEditedFiles.length === 0) {
    lines.push(
      '（直前のターンでは記録されていない。**これは「編集していない」ではない**。セッション全体の一覧は下の抽出コマンドで取る）',
    );
  } else {
    for (const file of input.turnEditedFiles) {
      lines.push(`- ${file}`);
    }
    lines.push('');
    lines.push('これは直前のターンの分だけ。セッション全体の一覧は下の抽出コマンドで取る。');
  }
  lines.push('');
}

/** ファイル名に使えない文字を潰す。セッションIDは通常UUIDだが、値を信用しない。 */
function sanitizeForFileName(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9._-]/gu, '-');
  return cleaned === '' ? 'session' : cleaned.slice(0, 64);
}

/** `<sessionId>-<timestamp>.md`。同じセッションを複数回引き継いでも衝突しない。 */
export function handoffPointerFileName(sessionId: string, createdAt: Date): string {
  const stamp = createdAt.toISOString().replace(/[:.]/gu, '-').replace(/Z$/u, '');
  return `${sanitizeForFileName(sessionId)}-${stamp}.md`;
}

/**
 * ポインタファイルを書き出し、絶対パスを返す。
 *
 * `baseDir` には `ExtensionContext.globalStorageUri` 配下を渡す。リポジトリ内には置かない
 * （push事故とworking treeの汚れを避けるため）。
 *
 * `input.digest` が無ければtranscriptから会話の要点を読む（Issue #1749）。読めなければ
 * 要点なしの従来の形で書く。
 */
export async function writeHandoffPointer(
  baseDir: string,
  input: HandoffPointerInput,
): Promise<string> {
  const digest = input.digest ?? (await readHandoffDigest(input.provider, input.transcriptPath));
  const dir = join(baseDir, 'handoff');
  await mkdir(dir, { recursive: true });
  const filePath = join(dir, handoffPointerFileName(input.sessionId, input.createdAt));
  await writeFile(
    filePath,
    buildHandoffPointerMarkdown(digest ? { ...input, digest } : input),
    'utf8',
  );
  return filePath;
}

/**
 * 新セッションへ送る初回プロンプト。ポインタファイルのパスを指すだけにする。
 *
 * transcriptのパスを直接渡していた頃（issue #694）は「transcriptを読んで要約し」という
 * 文言だったため、新セッションが冒頭で全文を読み込んでいた。読む順序と読まないものは
 * ポインタファイル側に書いてあるので、プロンプトは短く保つ。
 *
 * `replay`（Issue #1896）は系列全体のユーザー発話の節。ポインタファイルには最後の圧縮より後の
 * 末尾しか載らないため、本文へ直に入れる。
 */
export function buildHandoffPrompt(pointerPath: string, replay?: string): string {
  const head = `${HANDOFF_PROMPT_HEAD}${pointerPath} を読んで、そこに書かれた手順で状況を把握してから作業を続けて。前セッションのtranscriptは全文読み込まないこと。`;
  return replay === undefined ? head : `${head}\n\n${replay}`;
}

/**
 * 引き継ぎ元がhandoffプロンプトを出力済みのときの初回プロンプト（Issue #1354）。
 *
 * 必要な申し送りはhandoffプロンプトに揃っているので、ポインタファイルを経由させず本文だけを
 * 渡す。ポインタファイルは抽出コマンドでtranscriptを読ませる作りのため、パスを渡すと読みに行く。
 *
 * 前置き文・系列のreplay（Issue #1896）・事実節・受領確認の指示は付けない（Issue #1950）。
 * 開始プロンプトはhandoffプロンプトそのものにする。
 */
export function buildHandoffPromptFromHandoff(handoffPrompt: string): string {
  return handoffPrompt;
}

/**
 * 引き継ぎ先への初回プロンプトを選ぶ（Issue #1354）。引き継ぎ元の最終応答にhandoffプロンプトが
 * あればその本文だけを渡し、無ければポインタファイルを指す。`isBare`はhandoffプロンプトの本文
 * だけを渡すとき`true`で、呼び出し側は事実節・受領確認の指示を付けない（Issue #1950）。
 *
 * `milestonePrompt`（`buildMilestonePrompt`、Issue #1967）は節目の最小プロンプト。handoff
 * プロンプトが無いときに使い、これも`isBare`で渡す。引き継ぎ元が書いたhandoffプロンプトの方が
 * 申し送りを多く持つため、両方あればhandoffプロンプトを採る。
 */
export function chooseHandoffPrompt(
  pointerPath: string,
  lastAssistantMessage: string | undefined,
  replay?: string,
  milestonePrompt?: string,
): { text: string; isBare: boolean } {
  const handoffPrompt =
    lastAssistantMessage === undefined ? undefined : extractHandoffPrompt(lastAssistantMessage);
  if (handoffPrompt !== undefined) {
    return { text: buildHandoffPromptFromHandoff(handoffPrompt), isBare: true };
  }
  return milestonePrompt === undefined
    ? { text: buildHandoffPrompt(pointerPath, replay), isBare: false }
    : { text: milestonePrompt, isBare: true };
}

/**
 * 送る本文が、`chooseHandoffPrompt`の選んだ本文だけの試行か（Issue #1952）。書き出しに失敗して
 * ポインタ文へ戻した試行は`text`と一致せず`false`になる。Codex側・Claude側で同じ判定を使う。
 */
export function isBareHandoffAttempt(
  chosen: { text: string; isBare: boolean },
  attemptText: string,
): boolean {
  return chosen.isBare && attemptText === chosen.text;
}

/**
 * 発話がhandoffプロンプトの本文そのものか（Issue #1950）。本文だけを渡した初回プロンプトを
 * 引き継ぎ由来と見分けるために使う。`parseHandoffPrompt`と同じ3行（見出し・schema・handoff_id）
 * を要求する。`parseHandoffPrompt`と同じく見出しの位置は問わない。
 *
 * 利用者が手で貼ったhandoffプロンプトも同じ形なので当たる。拡張が送ったものと本文が同じで
 * 見分ける印が無いため、系列の記録から外れるのは仕様とする（Issue #1952）。
 */
export function isHandoffPromptBody(text: string): boolean {
  const lines = text.split('\n').map((line) => line.replace(/\r$/, ''));
  return (
    lines.some((line) => HANDOFF_PROMPT_HEADING.test(line)) &&
    lines.some((line) => HANDOFF_SCHEMA_LINE.test(line)) &&
    lines.some((line) => HANDOFF_ID_LINE.test(line))
  );
}

/**
 * 新セッションへ渡す初回プロンプトの本文を、ポインタファイルと同じ場所へ書き出す（Issue #1750）。
 *
 * handoffプロンプトを本文として渡す場合、その本文はポインタファイルに残らない。新セッションが
 * 開けなかったときに何を渡そうとしたのか辿れるよう、渡す前に残す。失敗したら1回だけ再試行し、
 * それでも書けなければ`undefined`を返す（呼び出し側はポインタを指すプロンプトへ戻す）。
 */
export async function writeHandoffPromptFile(
  baseDir: string,
  sessionId: string,
  createdAt: Date,
  text: string,
  logWarn: (message: string) => void,
): Promise<string | undefined> {
  const dir = join(baseDir, 'handoff');
  const filePath = join(
    dir,
    handoffPointerFileName(sessionId, createdAt).replace(/\.md$/u, '-prompt.md'),
  );
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      await mkdir(dir, { recursive: true });
      await writeFile(filePath, text, 'utf8');
      return filePath;
    } catch (e) {
      logWarn(
        `引き継ぎの本文を書き出せませんでした（${attempt}回目）: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }
  return undefined;
}

/**
 * 引き継ぎ先を開いて初回プロンプトを渡す試行の順序（Issue #1750）。渡す本文で1回、失敗したら
 * もう1回、それでも駄目ならポインタだけを指すプロンプトで1回。本文がポインタと同じなら最後の
 * 1回は要らない。
 */
export function handoffAttemptTexts(text: string, pointerText: string): string[] {
  return text === pointerText ? [text, text] : [text, text, pointerText];
}

/**
 * 初回プロンプトの書き出し（Issue #1228）。
 *
 * 引き継ぎ先の1件目のユーザー発言がこの手続き由来であることを見分けるための目印として
 * 切り出してある。
 */
export const HANDOFF_PROMPT_HEAD = '前セッションの続き。';

/** 引き継ぎ先の名前に付ける世代の印（Issue #1145）。 */
const CONTINUATION_SUFFIX = /^(.*?)\s*\(続き(\d+)\)$/u;

/** 引き継ぎ先の名前の材料（Issue #1255、#1410）。 */
export interface HandoffNameInput {
  /**
   * 引き継ぎ元の表示名（`deriveHandoffBaseName`）。世代番号はここから取る。本体は
   * handoffプロンプトから作れないときの控えとして使う。
   */
  previousName?: string;
  /**
   * `previousName` がオーケストレーターの指定した名前（`pinnedName`）か。並列タスクの
   * 見分けに使っているため、そのときは本体を作り直さない（Issue #1410）。
   */
  isPinned?: boolean;
  /** 引き継ぎ元の最終応答にあるhandoffプロンプトの本文（`extractHandoffPrompt`）。 */
  handoffPrompt?: string;
  /** 引き継ぎ元のcwdのブランチ名。handoffの見出しにブランチが無いときに使う。 */
  gitBranch?: string;
}

/** 作業の一言の上限。`作業:` 行は1行とはいえ長くなりうるため切り詰める（Issue #1407）。 */
const WORK_SUMMARY_MAX = 30;

/** handoffプロンプトの `作業: <1行>` 行（`~/.claude/skills/handoff` の書式）。 */
const WORK_LINE = /^作業[:：]\s*(.+)$/mu;

/** handoffプロンプトの `前提: ...` 行。Issue・MR/PRの番号をここから読む。 */
const PREMISE_LINE = /^前提[:：]\s*(.+)$/mu;

/** handoffプロンプトの見出し `# 継続 <YYYY-MM-DD> <branch>`。 */
const HEADING_BRANCH = /^#\s*継続\s+\d{4}-\d{2}-\d{2}\s+(\S+)/mu;

/** 規約のブランチ名 `<type>/<IID>/<slug>` からIssue番号を読む。 */
const BRANCH_ISSUE = /^[\w-]+\/(\d+)(?:\/|$)/u;

/** 名前の本体にしても作業の手掛かりにならないブランチ。 */
const UNINFORMATIVE_BRANCHES = new Set(['main', 'master', 'HEAD']);

/** コードポイント単位で切り詰める（サロゲートペアの途中で切らないため）。 */
function truncate(text: string, max: number): string {
  const chars = [...text];
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : text;
}

/**
 * handoffプロンプトから名前の本体 `#<Issue> !<MR> <作業の一言>` を作る（Issue #1410）。
 * 取れた要素だけを並べ、Issue番号も作業の一言も取れなければブランチ名を使う。
 * 何も取れなければ `undefined`。
 */
function describeWork(input: HandoffNameInput): string | undefined {
  const prompt = input.handoffPrompt ?? '';
  const premise = PREMISE_LINE.exec(prompt)?.[1] ?? '';
  const branch = collapse(HEADING_BRANCH.exec(prompt)?.[1] ?? input.gitBranch);
  const issue =
    /\bIssue\s*#(\d+)/iu.exec(premise)?.[1] ??
    (branch === undefined ? undefined : BRANCH_ISSUE.exec(branch)?.[1]);
  const mr = /\bMR\s*!(\d+)/iu.exec(premise)?.[1];
  const pr = /\bPR\s*#(\d+)/iu.exec(premise)?.[1];
  const work = collapse(WORK_LINE.exec(prompt)?.[1]);
  const parts = [
    issue === undefined ? undefined : `#${issue}`,
    mr === undefined ? undefined : `!${mr}`,
    pr === undefined ? undefined : `PR#${pr}`,
    work === undefined ? undefined : truncate(work, WORK_SUMMARY_MAX),
  ].filter((part): part is string => part !== undefined);
  if (issue !== undefined || work !== undefined) {
    return parts.join(' ');
  }
  if (branch !== undefined && !UNINFORMATIVE_BRANCHES.has(branch)) {
    return [...parts, branch].join(' ');
  }
  return parts.length === 0 ? undefined : parts.join(' ');
}

/**
 * 引き継ぎ先セッションの名前（Issue #1145、材料はIssue #1255）。
 *
 * 名前を付けないと、引き継ぎ先の表示名は初回プロンプト（`buildHandoffPrompt`）の
 * 「前セッションの続き。…」になる。自動引き継ぎを重ねるほど同じ名前のタブと履歴が
 * 並び、どれが何の作業か判らなくなる。
 *
 * **本体は引き継ぐたびにhandoffプロンプトから作り直す（Issue #1410）。** 形式は
 * `#<Issue> !<MR> <作業の一言>`（`describeWork`）。タブを見て今どのIssue・MRの何を
 * しているかが判るようにするため。Issue #1255では「本体を変えずに継ぐ」としていたが、
 * 最初に付いた名前が作業の移り変わりに追随せず、`(続きN)` だけのタブも生んだ
 * （Issue #1407）。#1228の失敗は材料が推測（編集ファイル・分類器）だったことにあり、
 * handoffプロンプトの `前提:` / `作業:` 行は引き継ぎ元が明示的に書いたものなので使う。
 *
 * handoffプロンプトから何も取れなければ引き継ぎ元の本体を継ぎ、それも無ければ印だけを
 * 返す。オーケストレーターが指定した名前（`isPinned`）は並列タスクの見分けに使っている
 * ため作り直さない。世代の印は `(続き2)` から始めて引き継ぐたびに1つ増やす。
 *
 * 引き継ぎ元の名前は切り詰めない。表示の省略はVSCode側に任せる。
 */
export function buildHandoffSessionName(input: HandoffNameInput): string {
  const previous = collapse(input.previousName?.replace(PROVIDER_PREFIX, ''));
  const previousHead = previous === undefined ? undefined : stripGeneration(previous);
  const head =
    input.isPinned === true && previousHead !== undefined
      ? previousHead
      : (describeWork(input) ?? previousHead);
  const generation = nextGeneration(input.previousName);
  return head === undefined ? `(続き${generation})` : `${head} (続き${generation})`;
}

/** 引き継ぎ元の名前から次の世代番号を読む。印が無ければ引き継ぎ元が1代目なので2。 */
function nextGeneration(previousName: string | undefined): number {
  const matched = CONTINUATION_SUFFIX.exec(collapse(previousName) ?? '');
  if (matched === null) {
    return 2;
  }
  const generation = Number(matched[2]);
  // 桁溢れしたときは増やさずそのまま返す（名前が壊れるより据え置きの方が害がない）
  return Number.isSafeInteger(generation) ? generation + 1 : generation;
}

/**
 * 名前の末尾にある世代の印 `(続きN)` を返す。無ければ `undefined`。
 *
 * タブ名の自動付け直し（Issue #1426）で、本体だけを差し替えて印を残すために使う。
 */
export function generationMarkOf(name: string | undefined): string | undefined {
  const matched = CONTINUATION_SUFFIX.exec(collapse(name) ?? '');
  return matched === null ? undefined : `(続き${matched[2]})`;
}

/** 既に付いている世代の印を落とす。付け直しで `(続き2) (続き3)` にしないため。 */
export function stripGeneration(name: string): string | undefined {
  const matched = CONTINUATION_SUFFIX.exec(name);
  if (matched === null) {
    return name;
  }
  const head = matched[1]?.trim() ?? '';
  return head === '' ? undefined : head;
}

/** 空白を1つに畳んで前後を落とす。空になったものは材料として扱わない。 */
function collapse(text: string | undefined): string | undefined {
  const trimmed = (text ?? '').replace(/\s+/gu, ' ').trim();
  return trimmed === '' ? undefined : trimmed;
}

/** タブ名に付くプロバイダの接頭辞。名前の材料にするときは落とす。 */
const PROVIDER_PREFIX = /^(?:Codex|Claude Code|Claude):\s*/u;

/**
 * 引き継ぎ元の表示名（Issue #1145）。`buildHandoffSessionName` の `previousName`——
 * つまり**名前の本体と世代番号の読み取り元**として渡す。
 *
 * 解決順は `deriveTitle`（`chatView.ts` / `claudeChatView.ts`）と同じ
 * 「オーケストレータが指定した名前 > 人やCLIが付けた名前」。タブ名と違い接頭辞は
 * 付けない（引き継ぎ先で `deriveTitle` が改めて付けるため、残すと `Codex: Codex: …`
 * と二重になる）。
 *
 * 最初のユーザー発言へ落ちる分岐は持たない（Issue #1228）。名前の無いセッションで
 * それを拾うと、作業内容と無関係な初代の一言が世代印だけ増やして延々コピーされる。
 * 名前が無いなら `(続き2)` のように印だけを出す方がまだ読める。
 */
export function deriveHandoffBaseName(state: ChatState, pinnedName?: string): string | undefined {
  const pinned = collapse(pinnedName?.replace(PROVIDER_PREFIX, ''));
  if (pinned !== undefined) {
    return pinned;
  }
  return collapse(state.name);
}

/**
 * いまのブランチ名を取る。
 *
 * 取れなければ `undefined`。ポインタファイルの1行が埋まらないだけで引き継ぎ自体は
 * 成立するため、失敗を呼び出し側へ投げない。detached HEADでは `HEAD` という文字列が
 * 返り、ブランチ名ではないため `undefined` に倒す。
 */
export function resolveGitBranch(
  cwd: string | undefined,
  timeoutMs = 2_000,
): Promise<string | undefined> {
  if (cwd === undefined) {
    return Promise.resolve(undefined);
  }
  return new Promise((resolve) => {
    execFile(
      'git',
      ['rev-parse', '--abbrev-ref', 'HEAD'],
      { cwd, timeout: timeoutMs },
      (error, stdout) => {
        if (error !== null) {
          resolve(undefined);
          return;
        }
        const branch = stdout.trim();
        resolve(branch === '' || branch === 'HEAD' ? undefined : branch);
      },
    );
  });
}

/** ポインタファイルへ載せるユーザー指示の件数。 */
const RECENT_USER_MESSAGE_LIMIT = 5;

/** 直近のユーザー指示を会話順で返す。全文ではなく末尾数件だけを載せる。 */
export function recentUserMessages(
  state: ChatState,
  limit = RECENT_USER_MESSAGE_LIMIT,
): readonly string[] {
  return state.items
    .filter((item) => item.kind === 'userMessage' && item.text.trim() !== '')
    .slice(-limit)
    .map((item) => item.text);
}

/**
 * 分類器へ載せるアシスタント応答の件数（Issue #1097）。
 *
 * ポインタファイルには載せない。分類の材料としてだけ使う。
 */
const RECENT_ASSISTANT_MESSAGE_LIMIT = 2;

/**
 * 直前のアシスタント応答を会話順で返す（Issue #1097）。
 *
 * `recentUserMessages` と同じく `ChatState.items` から取る。切り替わりの宣言
 * （「#782完了。次は新チャットへ引き継ぐ」など）は応答の側に出るため、指示だけでは
 * 分類の材料が足りない。
 */
export function recentAssistantMessages(
  state: ChatState,
  limit = RECENT_ASSISTANT_MESSAGE_LIMIT,
): readonly string[] {
  return state.items
    .filter((item) => item.kind === 'agentMessage' && item.text.trim() !== '')
    .slice(-limit)
    .map((item) => item.text);
}

/**
 * handoffプロンプトを囲むフェンスの開始行（Issue #1150）。
 *
 * `handoff` skillは開始プロンプト全体を4バックティック以上で囲む。中身のMarkdownが3
 * バックティックのコードブロックを含むため、外側は必ず4本以上になる。字下げ3文字までを
 * 許すのはMarkdownのフェンスの規則に合わせるため。
 */
const HANDOFF_PROMPT_FENCE = /^ {0,3}(`{4,})/;

/**
 * handoffプロンプトの見出し行（Issue #1150）。
 *
 * `handoff` skillの出力仕様は、標準モードが `# 継続 <YYYY-MM-DD> <branch>`、Codex版の
 * 詳細モードが `# 継続セッション開始プロンプト`。どちらも `# 継続` で始まるので前方一致で
 * 両方を拾う。`##` 以下の見出しは対象外（`^#` の次に `継続` を要求するため一致しない）。
 */
const HANDOFF_PROMPT_HEADING = /^#[^\S\r\n]*継続/;

/**
 * handoffプロンプトの書式の版の行（Issue #1748）。
 *
 * `handoff` skillの出力規約で、フェンスの内側に必ず書く。見出しだけでは、skillの書式見本を
 * 引用した応答やhandoffの説明まで拾ってしまうため、見本には出てこない値を持つ行を要求する。
 */
const HANDOFF_SCHEMA_LINE = /^\s*schema:\s*handoff\/v1\s*$/;

/**
 * 引き継ぎごとに振る識別子の行（Issue #1748）。
 *
 * skillは実行のたびに値を作る（`<YYYYMMDDTHHMMSS>-<16進6桁>`）。書式見本の `handoff_id: <id>`
 * は山括弧を含むため一致しない。受領確認（Issue #1751）で引き継ぎ先がこの値を返す。
 */
const HANDOFF_ID_LINE = /^\s*handoff_id:\s*([A-Za-z0-9][A-Za-z0-9._:-]{3,63})\s*$/;

/** 取り出したhandoffプロンプト（Issue #1748）。 */
export interface HandoffPromptBlock {
  /** フェンスの内側。 */
  body: string;
  /** `handoff_id:` 行の値。 */
  handoffId: string;
}

/** 決定論検知で発火したときの根拠（`HandoffTrigger.suggestReason`）。 */
export const HANDOFF_PROMPT_DETECTED_REASON = 'アシスタントの応答にhandoffプロンプトが含まれていた';

/**
 * アシスタントの応答がhandoffプロンプトそのものを含むか（Issue #1150）。
 *
 * 「別セッションで続きを」のような**地の文での提案**は言い回しがぶれるため分類器に任せる
 * （`agent.autoHandoff.onAssistantSuggestion` の説明を参照）。一方でhandoffプロンプト
 * そのものは `handoff` skillが書式を固定しているので、ここで決定論的に拾える。分類器が
 * 無効・時間切れ・JSON不正でも発火できる経路をこの関数が受け持つ。
 *
 * フェンスと見出しの**両方**を要求する。見出しだけを見ると、書式を話題にしているだけの
 * 応答で誤爆する。逆にフェンスだけを見ると、subagent用プロンプトなど同じく4バックティック
 * で囲む別物まで拾ってしまう。さらに同じフェンスの中に `schema: handoff/v1` と
 * `handoff_id: <値>` の2行を要求する（Issue #1748）。skillの書式見本を引用しただけの応答は
 * `handoff_id` が山括弧のままなので通らない。
 *
 * Claude Codeではこれに加えて、同じターンでhandoff skillを呼んだことを呼び出し側が
 * `invokedHandoffSkill` で確かめる。Codexにはskillを呼んだことを示すイベントが無い（skillの
 * 読み込みはSKILL.mdを読む普通のコマンド実行としてしか残らない。2026-09-30に実測）ため、
 * 見出し・schema・handoff_idの書式だけで判定する。見本の値を埋めて書き写した応答や、
 * 過去の出力の再掲は通ってしまう余地が残る。
 *
 * ストリーミング途中の断片を拾わないのは呼び出し側の責任。前段（`passesSafeBoundaryGate`）
 * が `busy` の間は通さない。
 */
export function containsHandoffPrompt(text: string): boolean {
  return extractHandoffPrompt(text) !== undefined;
}

/**
 * アシスタントの応答からhandoffプロンプトの本文（フェンスの内側）を取り出す（Issue #1354）。
 *
 * 判定は `containsHandoffPrompt` と同じ。本文と `handoff_id` が要るときは
 * `parseHandoffPrompt` を使う。
 */
export function extractHandoffPrompt(text: string): string | undefined {
  return parseHandoffPrompt(text)?.body;
}

/**
 * アシスタントの応答からhandoffプロンプトの本文と `handoff_id` を取り出す（Issue #1748）。
 *
 * 見出し・`schema: handoff/v1`・`handoff_id` の3つを同じフェンスの中に持つものだけを返す。
 * 該当するフェンスが複数あれば最後のものを返す。閉じフェンスが無いときは末尾までを本文とする。
 * 見つからなければ `undefined`。
 */
export function parseHandoffPrompt(text: string): HandoffPromptBlock | undefined {
  let fenceLength = 0;
  let body: string[] = [];
  let hasHeading = false;
  let hasSchema = false;
  let handoffId: string | undefined;
  let found: HandoffPromptBlock | undefined;
  const settle = (): void => {
    if (hasHeading && hasSchema && handoffId !== undefined) {
      found = { body: body.join('\n').trim(), handoffId };
    }
  };
  for (const rawLine of text.split('\n')) {
    const line = rawLine.replace(/\r$/, '');
    const marks = HANDOFF_PROMPT_FENCE.exec(line)?.[1];
    if (fenceLength === 0) {
      if (marks !== undefined) {
        fenceLength = marks.length;
        body = [];
        hasHeading = false;
        hasSchema = false;
        handoffId = undefined;
      }
      continue;
    }
    // 閉じフェンスは開きと同じ長さ以上で、後ろに情報文字列を付けられない（Markdownの規則）。
    // 開き行はバックティックの後ろに言語名が付くため、長さと余分な文字の両方を見て弾く
    if (marks !== undefined && marks.length >= fenceLength && line.trim() === marks) {
      settle();
      fenceLength = 0;
      continue;
    }
    body.push(line);
    if (HANDOFF_PROMPT_HEADING.test(line)) {
      hasHeading = true;
    } else if (HANDOFF_SCHEMA_LINE.test(line)) {
      hasSchema = true;
    } else {
      handoffId ??= HANDOFF_ID_LINE.exec(line)?.[1];
    }
  }
  if (fenceLength !== 0) {
    settle();
  }
  return found;
}

/** handoff skillの呼び出し（`describeTool` が付ける `Skill: handoff` の形。プラグインの名前空間付きも拾う）。 */
const HANDOFF_SKILL_CALL = /^Skill:\s*(?:[\w.-]+:)?handoff\s*$/u;

/** ユーザーが入力したhandoff skillのスラッシュコマンド（`/handoff`、`/<plugin>:handoff`）。 */
const HANDOFF_SLASH_COMMAND = /^\/(?:[\w.-]+:)?handoff(?:\s|$)/u;

/** CLIが注入したSKILL.md本文の項目（`skillContext`）が持つskill名。 */
const HANDOFF_SKILL_CONTEXT = /^(?:[\w.-]+:)?handoff$/u;

/**
 * 直前のターン（最後のユーザー指示とそれより後）でhandoff skillが呼ばれたか（Issue #1748）。
 *
 * Claude Code専用。モデルがSkillツールで呼んだ場合と、ユーザーが `/handoff` と打った場合
 * （skillの本文がユーザー発言として展開され、`tool_use` は出ない）の両方を数える。
 * どちらの経路でもCLIはSKILL.md本文を注入し、`skillContext` の項目として積まれるため、
 * これも呼び出しの証拠にする（stream-jsonで届く発言は制御タグ付きのまま `/handoff` で
 * 始まらないことがある）。
 * skillを呼ばずに書式見本を引用しただけの応答を、handoffプロンプトとして受理しないために使う。
 */
export function invokedHandoffSkill(
  items: ReadonlyArray<Pick<ChatItem, 'kind' | 'text' | 'detail'>>,
): boolean {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (item === undefined) {
      continue;
    }
    if (item.kind === 'userMessage') {
      return HANDOFF_SLASH_COMMAND.test(item.text.trim());
    }
    if (item.kind === 'mcpToolCall' && HANDOFF_SKILL_CALL.test(item.detail)) {
      return true;
    }
    if (item.kind === 'skillContext' && HANDOFF_SKILL_CONTEXT.test(item.detail.trim())) {
      return true;
    }
  }
  return false;
}

/**
 * 自動引き継ぎを必ず挟む作業の節目（Issue #1351）。
 *
 * - `issueCreated`: Issue起票後（実装に着手する前）
 * - `prCreated`: PR/MR作成後（レビューに入る前）
 * - `reviewed`: レビュー後（Issue #1357）
 * - `merged`: マージ後（次のIssueへ進む前）
 */
export type HandoffMilestone = 'issueCreated' | 'prCreated' | 'reviewed' | 'merged';

export interface DetectedMilestone {
  milestone: HandoffMilestone;
  /** 根拠にしたコマンド行（subagent・skillなら `Agent: review-spec` の形）。ポインタファイルとログへ出す。 */
  command: string;
}

const MILESTONE_LABEL: Record<HandoffMilestone, string> = {
  issueCreated: 'Issue起票後',
  prCreated: 'レビュー前',
  reviewed: 'レビュー後',
  merged: '次のIssueへ進む前',
};

/**
 * 節目の判定規則。工程の後ろのものから並べ、複数当たったときは先頭を採る。
 * `kind` は照合する会話ログの項目種別。
 *
 * `gh` / `glab` の直後に大域オプション（`-R owner/repo` など）が入る書き方もあるため、
 * コマンド名とサブコマンドの間はオプション（とその値）だけを許す。コマンド名はコマンドの先頭（行頭・`;` `&`
 * `|` `(` の直後、Codexが包む `bash -lc '…'` の引数の先頭）にあるものだけを拾う。
 * `echo "gh pr merge"` や `--body "… gh issue create …"` のような引数中の文言で発火させない。
 */
const COMMAND_HEAD = String.raw`(?:^|[;&|(]|-l?c\s+['"]?)\s*`;
/** コマンド名とサブコマンドの間に入る大域オプション（`-R owner/repo` など）。 */
const GLOBAL_OPTIONS = String.raw`(?:\s+-\S+(?:\s+(?!-)[^\s;&|]+)?)*`;

/** `gh <sub>` と `glab <sub>` のどちらかに一致する正規表現を作る。 */
function commandPattern(ghSubcommand: string, glabSubcommand: string): RegExp {
  const gh = String.raw`gh${GLOBAL_OPTIONS}\s+${ghSubcommand}\b`;
  const glab = String.raw`glab${GLOBAL_OPTIONS}\s+${glabSubcommand}\b`;
  return new RegExp(`${COMMAND_HEAD}(?:${gh}|${glab})`, 'mu');
}

/**
 * レビュー用のsubagent・skillの呼び出し（`describeTool` が付ける `Agent: review-spec` の形）。
 * 種別名・skill名に `review` を含むもの（`review-spec` / `gitlab-review` / `code-review` など）と
 * `security-auditor` を拾う。
 */
const REVIEW_TOOL_PATTERN = /^(?:Agent|Task|Skill): \S*(?:review|security-auditor)/iu;

const MILESTONE_RULES: ReadonlyArray<{
  milestone: HandoffMilestone;
  kind: 'commandExecution' | 'mcpToolCall';
  pattern: RegExp;
}> = [
  {
    milestone: 'merged',
    kind: 'commandExecution',
    pattern: commandPattern(String.raw`pr\s+merge`, String.raw`mr\s+merge`),
  },
  {
    milestone: 'reviewed',
    kind: 'commandExecution',
    pattern: commandPattern(String.raw`pr\s+review`, String.raw`mr\s+approve`),
  },
  { milestone: 'reviewed', kind: 'mcpToolCall', pattern: REVIEW_TOOL_PATTERN },
  {
    milestone: 'prCreated',
    kind: 'commandExecution',
    pattern: commandPattern(String.raw`pr\s+create`, String.raw`mr\s+create`),
  },
  {
    milestone: 'issueCreated',
    kind: 'commandExecution',
    pattern: commandPattern(String.raw`issue\s+create`, String.raw`issue\s+create`),
  },
];

/** コマンドが成功して終わったか。Claude Codeは `completed`、Codexは `exit 0` か `completed`。 */
function isSucceededCommand(status: string | undefined): boolean {
  const value = status?.trim();
  return value === 'completed' || value === 'exit 0';
}

/** コマンド行の上限。ポインタファイルへそのまま出すため長くしない。 */
const MILESTONE_COMMAND_LIMIT = 200;

/**
 * 直前のターン（最後のユーザー指示より後）で成功したコマンドとsubagent・skill呼び出しから、
 * 作業の節目を拾う（Issue #1351 / #1357）。
 *
 * 分類器を経由しない決定論的な判定。見つからなければ `undefined`。
 */
export function detectHandoffMilestone(
  items: ReadonlyArray<Pick<ChatItem, 'kind' | 'detail' | 'status'>>,
): DetectedMilestone | undefined {
  let start = 0;
  for (let i = items.length - 1; i >= 0; i--) {
    if (items[i]?.kind === 'userMessage') {
      start = i + 1;
      break;
    }
  }
  // 同じ節目が複数あれば最後のものを根拠にするため逆順に持つ（`findLast` はES2022のlibに無い）
  const succeeded = items
    .slice(start)
    .filter((item) => isSucceededCommand(item.status))
    .reverse();
  for (const rule of MILESTONE_RULES) {
    const command = succeeded.find(
      (item) => item.kind === rule.kind && rule.pattern.test(item.detail),
    )?.detail;
    if (command !== undefined) {
      const single = command.replace(/\s+/gu, ' ').trim();
      return {
        milestone: rule.milestone,
        command:
          single.length <= MILESTONE_COMMAND_LIMIT
            ? single
            : `${single.slice(0, MILESTONE_COMMAND_LIMIT)}…`,
      };
    }
  }
  return undefined;
}

/** コマンドの先頭にある `glab`（`COMMAND_HEAD` と同じく、引数中の文言は拾わない）。 */
const GLAB_COMMAND = new RegExp(String.raw`${COMMAND_HEAD}glab\s`, 'u');
/**
 * 引用符の中身を空にする。`--body "…; glab x"` の `;` の後ろをコマンドの先頭と見ないため。
 * Codexが包む `bash -lc '…'` は外側の引用符を外して中身を残す（中身の引用符は同様に空にする）。
 */
function stripQuotedArguments(command: string): string {
  return command.replace(
    /(-l?c\s+)?("[^"]*"|'[^']*')/gu,
    (_whole, wrapper: string | undefined, quoted: string) =>
      wrapper === undefined ? '""' : `${wrapper}${stripQuotedArguments(quoted.slice(1, -1))}`,
  );
}
/** 値を取らない `gh pr review` のオプション。これ以外のオプションの直後の語は値として読み飛ばす。 */
const REVIEW_FLAGS_WITHOUT_VALUE = new Set([
  '--approve',
  '-a',
  '--request-changes',
  '-r',
  '--comment',
  '-c',
]);
/**
 * レビューのコマンドで、サブコマンドより後ろの部分。次のコマンドの区切りか引用符までに限る。
 * 引用符で切ることで、`--body "… --approve …"` の中身と、Codexが包む `bash -lc '…'` の
 * 閉じ引用符を見ない。
 */
const REVIEW_ARGUMENTS = /\b(pr\s+review|mr\s+approve)\b([^;&|'"]*)/u;
/** 番号の書き方（`123` / `#123` / `!123` / PR・MRのURL）。 */
const TARGET_NUMBER =
  /^(?:[#!]?(\d+)|https?:\/\/\S+\/(?:pull|merge_requests)\/(\d+)(?:[/?#]\S*)?)$/u;

/**
 * 承認したレビューのコマンド（`gh pr review 12 --approve` / `glab mr approve !12`）から対象の
 * 番号を拾う。承認でないレビュー（`--request-changes` / `--comment`）と、番号の無いコマンドは
 * `undefined`。200字で切られた末尾の断片（`…` を含む）は見ない。
 */
function approvedReviewNumberOf(command: string): string | undefined {
  const match = REVIEW_ARGUMENTS.exec(command);
  if (match === null) {
    return undefined;
  }
  const tokens = (match[2] ?? '').trim().split(/\s+/u);
  const isApproved =
    match[1]?.startsWith('mr') === true ||
    tokens.some((token) => token === '--approve' || token === '-a');
  if (!isApproved) {
    return undefined;
  }
  let previous = '';
  for (const token of tokens) {
    if (token.includes('…')) {
      return undefined;
    }
    // `-t 30` のように数値を取るオプションの値は番号ではない
    const isOptionValue =
      previous.startsWith('-') &&
      !previous.includes('=') &&
      !REVIEW_FLAGS_WITHOUT_VALUE.has(previous);
    previous = token;
    if (isOptionValue) {
      continue;
    }
    const number = TARGET_NUMBER.exec(token);
    if (number !== null) {
      return number[1] ?? number[2];
    }
  }
  return undefined;
}

/** 最後に作った参照の番号。 */
function lastCreatedNumber(
  references: ReadonlyArray<CreatedReference>,
  kind: CreatedReference['kind'],
): string | undefined {
  return references.filter((reference) => reference.kind === kind).at(-1)?.number;
}

export interface MilestonePromptInput {
  trigger: HandoffTrigger;
  /** 作業ディレクトリ。無ければ `前提:` を書けないので最小プロンプトにしない。 */
  cwd: string | undefined;
  /** このセッションで作ったIssue・PR/MR（`extractCreatedReferences`）。 */
  createdReferences: ReadonlyArray<CreatedReference>;
  /** 引き継ぎ先のmodel/effortが引き継ぎ元から変わるときだけ渡す。 */
  profileChange?: { model: string; effort: string };
}

/**
 * 作業の節目での引き継ぎに渡す最小の開始プロンプト（Issue #1967）。
 *
 * 節目の後は前の会話の文脈が無くても続けられるため、replay・事実節・受領確認の指示を付けず、
 * `前提:` と `次:` の2行だけにする。model/effortが変わるときだけ3行目に載せる。系列の在処
 * （`replay.marker`）も付けないため、引き継ぎの系列は節目で切れる。
 * 契機が節目でないとき、cwdか `次:` に要る番号が取れないときは `undefined`（従来の開始プロンプトへ戻す）。
 */
export function buildMilestonePrompt(input: MilestonePromptInput): string | undefined {
  const { trigger, createdReferences } = input;
  if (trigger.kind !== 'milestone' || input.cwd === undefined || input.cwd === '') {
    return undefined;
  }
  // GitLabのMRは `!` で番号を書く。レビューのskill・subagentはコマンドに `glab` が出ないため、
  // 作ったMRのURLでも判定する
  const isGitLab =
    GLAB_COMMAND.test(stripQuotedArguments(trigger.command)) ||
    createdReferences.some((reference) => reference.url.includes('/merge_requests/'));
  const change = (number: string): string => (isGitLab ? `MR !${number}` : `PR #${number}`);
  let next: string | undefined;
  switch (trigger.milestone) {
    case 'issueCreated': {
      const number = lastCreatedNumber(createdReferences, 'issue');
      next = number === undefined ? undefined : `#${number}に着手`;
      break;
    }
    case 'prCreated': {
      const number = lastCreatedNumber(createdReferences, 'pr');
      next = number === undefined ? undefined : `${change(number)}を自己レビュー`;
      break;
    }
    case 'reviewed': {
      // レビューの指摘は旧セッションの会話にしか無い。指摘が残りうるレビュー（承認でないもの、
      // subagent・skillによるもの）は従来の開始プロンプトで引き継ぐ
      const number = approvedReviewNumberOf(trigger.command);
      next = number === undefined ? undefined : `${change(number)}をmergeしcleanup`;
      break;
    }
    case 'merged':
      next = 'ロードマップから次のIssueを選ぶ';
      break;
  }
  if (next === undefined) {
    return undefined;
  }
  const lines = [`前提: cwd=${input.cwd}`, `次: ${next}`];
  if (input.profileChange !== undefined) {
    const { model, effort } = input.profileChange;
    lines.push(`model/effort: ${model || '既定'} / ${effort || '既定'}`);
  }
  return lines.join('\n');
}

/**
 * 回答待ちで終わったと判定する末尾の形（Issue #1191）。
 *
 * 疑問符だけでは足りない。日本語の問いかけは「この方針で進めてよいか。」のように疑問符を
 * 付けずに終わることが多く、実際に引き継ぎが誤発火した応答も疑問符が無かった。
 *
 * 逆に広げすぎると、通常の完了報告で引き継ぎが止まる（誤爆の損の方が大きい）。文末の
 * 「か」は「〜したか。」「〜だろうか。」のような問いに限られ、平叙文の文末には出にくいため
 * 採用する。「ください」は回答・判断を求める依頼（「どちらか選んでください」）を拾う。
 */
const QUESTION_TAIL_PATTERNS: readonly RegExp[] = [
  /[?？]$/u,
  /か[。．]?$/u,
  /(?:ください|下さい)[。．]?$/u,
  /(?:でよい|で良い|していい|してよい|でいい)[。．]?$/u,
];

/** 行頭の箇条書き記号・引用符・見出し・強調。末尾の形を見る前に落とす。 */
const DECORATION_PREFIX = /^\s*(?:[-*+>]\s+|#{1,6}\s+|\d+[.)]\s+)/u;
const DECORATION_SUFFIX = /(?:\*+|_+|`+)$/u;

/** コードブロックのフェンス（3文字以上のバックティックかチルダ）。 */
const CODE_FENCE = /^ {0,3}(`{3,}|~{3,})/;

/**
 * アシスタントの応答がユーザーへの質問で終わっているか（Issue #1191）。
 *
 * 「この方針で実装してよいか？」と尋ねて終わったターンは**安全な区切りではない**。ここで
 * 引き継ぐと、新セッションはその質問を申し送りとして読み、ユーザーが断るつもりだった案を
 * そのまま実行し始める。
 *
 * 見るのは**フェンスの外にある最後の非空行だけ**。応答の途中に出てくる疑問文（検討の過程で
 * 自問しているもの）まで拾うと、通常の完了報告が軒並み回答待ち扱いになる。質問した後さらに
 * 説明を続けて終わる応答は取りこぼすが、その分は分類器の `awaiting_user_answer` が拾う。
 */
export function endsWithUserQuestion(text: string): boolean {
  const last = lastProseLine(text);
  return last !== '' && QUESTION_TAIL_PATTERNS.some((pattern) => pattern.test(last));
}

export function lastProseLine(text: string): string {
  return proseLines(text).map(stripLineDecoration).filter(Boolean).at(-1) ?? '';
}

/** 行頭の箇条書き記号・見出し・引用符と、行末の強調を落とす。 */
export function stripLineDecoration(line: string): string {
  return line.replace(DECORATION_PREFIX, '').replace(DECORATION_SUFFIX, '').trim();
}

/** コードブロックの外にある行。飾りは落とさない。 */
export function proseLines(text: string): string[] {
  let fence: string | undefined;
  const lines: string[] = [];
  for (const rawLine of text.split('\n')) {
    const line = rawLine.replace(/\r$/, '');
    const marks = CODE_FENCE.exec(line)?.[1];
    if (fence === undefined) {
      if (marks !== undefined) {
        fence = marks;
        continue;
      }
      lines.push(line);
    } else if (marks !== undefined && marks[0] === fence[0] && marks.length >= fence.length) {
      // 閉じフェンスは開きと同じ種類で同じ長さ以上、かつ後ろに情報文字列を付けられない
      fence = undefined;
    }
  }
  return lines;
}

/**
 * 自動圧縮が走った回数。
 *
 * `ChatState` に圧縮の専用フィールドを足さずに済ませるため、会話項目を数える。
 * `contextCompaction` はCodex（app-serverの `ThreadItem`）とClaude Code
 * （`compact_boundary`）の双方が同じ種類名で積むため、providerを問わず数えられる。
 */
export function countCompactions(state: ChatState): number {
  return state.items.filter((item) => item.kind === 'contextCompaction').length;
}

/** `advanceCompactionCount` の結果。次に控える件数と、圧縮が走ったかの判定。 */
export interface CompactionAdvance {
  /** 直前の同期から圧縮が走ったか。最初の同期では必ず `false`。 */
  compacted: boolean;
  /** 次の比較の基準として控える件数。 */
  lastCompactionCount: number;
}

/**
 * 圧縮契機の判定材料を1段進める。
 *
 * 最初の同期（`previous` が `undefined`）では基準を作るだけで `compacted` を立てない。
 * 復元や履歴からの再開では、最初の同期で過去の圧縮がまとめて届く。`0` を基準にすると
 * 実際には起きていない圧縮で引き継ぎが発火する（Issue #1101）。
 */
export function advanceCompactionCount(
  previous: number | undefined,
  current: number,
): CompactionAdvance {
  return {
    compacted: previous !== undefined && current > previous,
    lastCompactionCount: current,
  };
}

/** 自動引き継ぎを始めてよいかの判断材料。すべて呼び出し側が既に持っている値。 */
export interface AutoHandoffDecisionInput {
  /** このセッションで自動引き継ぎがONか（`ChatState.autoHandoff`）。 */
  enabled: boolean;
  /** ターン実行中か。実行中は安全な区切りではないので待つ。 */
  busy: boolean;
  /** このセッションで既に引き継ぎを始めたか。1セッションにつき1回だけにする。 */
  alreadyStarted: boolean;
  /**
   * バックグラウンドで走っているプロセスがあるか（Issue #1315）。
   *
   * 真の間はどの契機でも始めない。区切り待ちの契機は前段（`passesSafeBoundaryGate` の
   * `backgroundRunning`、Issue #1307）が既に止めているが、残量の閾値（`threshold`）と
   * 自動圧縮（`compactBoundary`）は前段を通らないため、ここでも見る必要がある。
   *
   * `alreadyStarted` は立てないため、これは取り消しではなく延期にあたる。走っていた
   * プロセスが終われば`ChatState`が更新され、その時点で改めて判定が走る。
   */
  backgroundRunning?: boolean;
  /** コンテキストの残量。上限が判らないCLI・版では `undefined`。 */
  remainingPercent: number | undefined;
  /** 直前の状態から自動圧縮が走ったか。 */
  compacted: boolean;
  thresholdPercent: number;
  /**
   * 区切りを待つ契機で使う緩い閾値（Issue #1090）。`thresholdPercent` より大きい値。
   *
   * 省略したときは区切り待ちの閾値契機（`softThreshold`）を使わない。
   */
  softThresholdPercent?: number;
  /**
   * 今が安全な区切りか（`passesSafeBoundaryGate` の前段と分類器の `switchSafe` の両方）。
   *
   * 判定には分類器の起動を伴うため、ここでは結果だけを受け取る。前段を通っていないとき・
   * 分類器を呼んでいないときは `false`。
   */
  safeBoundary?: boolean;
  /**
   * 前段（`passesSafeBoundaryGate`）だけを通ったか（Issue #1097）。
   *
   * `assistantSuggested` は分類器の `switchSafe` を要求しない。提案した側が既に
   * 「いま切り替えてよい」と判断しているところへ `switchSafe` を重ねると、「MRは作成済み
   * だが未マージ」のような状態を「失うものがある」と読んで false になり、宣言があっても
   * 発火しない（実測）。前段の決定論的な条件だけは満たしていることをここで確かめる。
   */
  boundaryGatePassed?: boolean;
  /**
   * 安全な区切りで、アシスタント自身が引き継ぎを提案したか（Issue #1097）。
   *
   * 残量にも `isProfileChange` にも依存しない。同種の作業が続く場合（#782の実装 → #783の
   * 実装）はmodel/effortが変わらず `profileChanged` が立たないため、提案を独立の契機にする。
   */
  handoffSuggested?: boolean;
  /** `handoffSuggested` の根拠として分類器が返した1文。 */
  handoffSuggestReason?: string;
  /** 安全な区切りで、次の作業に合うmodel/effortが今の値と違うか（Issue #1090）。 */
  profileChanged?: boolean;
  /** `profileChanged` の根拠として残す、解決したmodel/effortと分類器の1文。 */
  profile?: { model: string; effort: string };
  /** 分類器が返した「切り替えてよい理由」。ポインタファイルへそのまま出す。 */
  switchReason?: string;
  /**
   * アシスタントがユーザーへ質問して回答を待っているか（Issue #1191）。
   *
   * 真のときは区切り待ちの契機を**すべて**止める。`assistantSuggested` も止めるのは、
   * 「この方針で進めてよいか。よければ新セッションで実装する」のように提案と質問が同じ
   * 応答に並ぶためで、提案だけを見て発火すると回答を待たずに実装が始まる。
   *
   * 残量の閾値（`threshold`）と自動圧縮（`compactBoundary`）も止める（Issue #2727）。質問が
   * 画面から消え、引き継ぎ先が回答を待たずに進めるため。残量が尽きたときはCLIの自動圧縮に任せる。
   */
  awaitingUserAnswer?: boolean;
  /**
   * 最終応答が利用者の読む説明・回答・報告を含むか（Issue #1707。Reflexの判定だけが渡す）。
   *
   * 真で `assistantSuggested` が発火したときは、元タブを残す（`keepOldTab`）。`softThreshold`・
   * `profileChanged` を止めるのは呼び出し側で、`safeBoundary` を偽にして渡す。
   */
  readingAnswer?: boolean;
  /**
   * 直前のターンで作業の節目に当たるコマンドが成功したか（Issue #1351）。
   *
   * 残量・model/effort・分類器の結果に関係なく発火する。前段（`boundaryGatePassed`）と
   * 回答待ちの判定には従う。
   */
  milestone?: DetectedMilestone;
}

/** 安全な区切りの前段（決定論的・コストゼロ）の判断材料。すべて呼び出し側が持っている値。 */
export interface SafeBoundaryGateInput {
  /** ターン実行中か。 */
  busy: boolean;
  /** 直前のターンが失敗して終わったか。失敗直後は「区切り」ではなく「中断」。 */
  turnFailed: boolean;
  /** 未応答の承認要求の件数。 */
  pendingApprovals: number;
  /** 未応答の問い合わせ（`ask_user` 等）の件数。 */
  pendingPrompts: number;
  /**
   * アシスタントがユーザーへ質問して回答を待っているか（Issue #1191）。
   *
   * `pendingPrompts` が数えるのは `ask_user` のような**構造化された**問い合わせだけで、
   * 地の文での「この方針で進めてよいか」は数に入らない。回答待ちのまま引き継ぐと、新
   * セッションが質問を申し送りと読んで勝手に実行する。
   */
  awaitingUserAnswer: boolean;
  /** 送信待ちで積まれている指示の件数。 */
  queued: number;
  /** ゴール駆動ループが走っているか。 */
  loopRunning: boolean;
  /** タスク用セッションか。無人で走るため人の区切りとは無関係。 */
  taskManaged: boolean;
  /**
   * バックグラウンドで走っているプロセスがあるか（Issue #1307）。
   *
   * バックグラウンド実行はターンが終わっても走り続け、完了したときに元のセッションを再び
   * 動かす。`busy` はターンの実行中しか true にならないため、これを見ないと「走っている
   * 最中に引き継いだうえ、引き継ぎ元も作業を続ける」状態になる。判定は
   * `ChatState.backgroundTerminals` が空かどうか。
   */
  backgroundRunning: boolean;
}

interface BoundaryPanel {
  disposed: boolean;
  autoHandoffDisabled: boolean;
  lastSafeBoundaryKey: string | undefined;
  taskManaged: boolean;
  loop: { getStatus(): { running: boolean }; isPaused: boolean };
}

/**
 * このパネルを開いてから、ターンが1回以上終わったか（Issue #2690）。
 *
 * 偽の間は、分類器の起動も含めて自動引き継ぎの判定を始めない。復元や履歴から開いた会話は
 * 過去の発言を持って始まるため、これを見ないと昔の区切りを今の区切りと読み、利用者が何も
 * 操作していないのに分類と引き継ぎでクラウドへ送信する。
 */
export function hasFinishedTurnSinceOpen(state: Pick<ChatState, 'turnCompletionSeq'>): boolean {
  return state.turnCompletionSeq > 0;
}

/** 判定開始時と、応答を待つ間にバックグラウンド処理が始まったときの両方で使う。 */
export function safeBoundaryGate(
  state: ChatState,
  entry: BoundaryPanel,
  awaitingUserAnswer: boolean,
): SafeBoundaryGateInput {
  return {
    busy: state.busy,
    turnFailed: state.turnFailed,
    pendingApprovals: state.approvals.length,
    pendingPrompts: state.prompts.length,
    awaitingUserAnswer,
    queued: state.queued.length,
    // pause中もrunningは真。返信待ちで止まったループは除く（Issue #1097）。
    loopRunning: entry.loop.getStatus().running && !entry.loop.isPaused,
    taskManaged: entry.taskManaged,
    backgroundRunning: state.backgroundTerminals.length > 0,
  };
}

/**
 * 安全な区切りの前段（Issue #1090）。
 *
 * ここを通ったときだけ分類器（LLM・CLI起動）を呼ぶ。全部が決定論的な条件で、どれか1つでも
 * 崩れていれば「今は切り替えられない」ことがコスト無しに判る。
 */
export function passesSafeBoundaryGate(input: SafeBoundaryGateInput): boolean {
  return (
    !input.busy &&
    !input.turnFailed &&
    input.pendingApprovals === 0 &&
    input.pendingPrompts === 0 &&
    !input.awaitingUserAnswer &&
    input.queued === 0 &&
    !input.loopRunning &&
    !input.taskManaged &&
    !input.backgroundRunning
  );
}

/**
 * 前段を止めている理由が、バックグラウンド処理の実行中だけか（Issue #2004）。
 *
 * 真のときは、バックグラウンド処理が終われば区切りとして通る。利用者へ「終了待ち」と示す
 * 条件で、busy・承認待ち・質問待ち等でも止まっているときは偽。`reflexEnabled` のときは、
 * 質問で終わったターンも後段（Reflex）へ回すため、`awaitingUserAnswer` を理由に数えない
 * （`maybeAutoHandoffAtSafeBoundary` の前段判定と揃える）。
 */
export function isWaitingOnlyForBackground(
  input: SafeBoundaryGateInput,
  reflexEnabled: boolean,
): boolean {
  if (!input.backgroundRunning) {
    return false;
  }
  const withoutBackground = { ...input, backgroundRunning: false };
  return (
    passesSafeBoundaryGate(withoutBackground) ||
    (reflexEnabled && passesSafeBoundaryGate({ ...withoutBackground, awaitingUserAnswer: false }))
  );
}

/**
 * 分類器を起動してよいかを絞る鍵（Issue #1090の確認点1）。
 *
 * 前回の判定から材料が変わっていなければ、同じ結論が出るだけのため呼ばない。
 *
 * 材料に直前のアシスタント応答を含めるのは、再評価をターン完了単位にするため（Issue #1097）。
 * ユーザー指示だけを鍵にしていた頃は、次の指示が来るまで鍵が変わらず、作業が一段落しても
 * 再評価が走らなかった。応答の本文はターンが完了するたびに変わり、同一ターン内のstate更新
 * （トークン使用量の更新など）では変わらない。ストリーミング途中の断片で起動しないのは、
 * 前段（`passesSafeBoundaryGate`）が `busy` の間は通さないため。
 */
export function safeBoundaryProbeKey(
  recentUserMessages: readonly string[],
  recentAssistantMessages: readonly string[] = [],
): string {
  // 指示と応答の境目には別の区切り文字を使う。同じ区切りだと、片方の末尾と他方の先頭が
  // 入れ替わっただけの並びが同じ鍵になる
  return [recentUserMessages.join('\u0000'), recentAssistantMessages.join('\u0000')].join('\u0001');
}

/**
 * 自動引き継ぎの契機を決める。始めないなら `undefined`。
 *
 * 閾値と自動圧縮のどちらを優先するかは決め打ちしない（Issue #1079の確認点2）。先に成立
 * した方で1回だけ引き継ぎ、`alreadyStarted` で二重発火を止める。両方が同時に成立した
 * ときだけ閾値を名乗る。圧縮の直後に残量が閾値を下回ったままなら、「圧縮しても足りな
 * かった」ほうが引き継ぎの理由として正確なため。
 *
 * 区切り待ちの契機は `softThreshold` → `assistantSuggested` → `profileChanged` の順に見る
 * （Issue #1097）。残量が理由になるならそれが最も正確で、次に「アシスタントが自分で
 * 提案した」、最後に「model/effortが変わる」という順で理由が具体的でなくなる。
 *
 * 3つのうち `assistantSuggested` だけは分類器の `switchSafe` を要求せず、前段
 * （`boundaryGatePassed`）と `handoffSuggested` だけで成立する。他の2つは宣言が無いため、
 * 切り替えてよいかの判断を分類器に頼る必要がある。
 *
 * バックグラウンド実行中（`backgroundRunning`）はどの契機でも始めない（Issue #1315）。
 * 残量の閾値と自動圧縮は「残量が尽きる方が損失が大きい」として区切りを待たずに発火する
 * 作りだが、裏で走っているプロセスは完了時に引き継ぎ元を再び動かすため、そこで引き継ぐと
 * 引き継ぎ先と引き継ぎ元が同じ作業を並行して進めることになる。
 */
export function decideAutoHandoff(input: AutoHandoffDecisionInput): HandoffTrigger | undefined {
  if (!input.enabled || input.busy || input.alreadyStarted) {
    return undefined;
  }
  // 契機の判定より先に見る。残量の閾値・自動圧縮もここで止める（Issue #1315）
  if (input.backgroundRunning === true) {
    return undefined;
  }
  // 回答待ちは区切りではない（Issue #1191）。残量の閾値・自動圧縮もここで止める（Issue #2727）
  if (input.awaitingUserAnswer === true) {
    return undefined;
  }
  if (input.remainingPercent !== undefined && input.remainingPercent <= input.thresholdPercent) {
    return { kind: 'threshold', remainingPercent: input.remainingPercent };
  }
  if (input.compacted) {
    return { kind: 'compactBoundary' };
  }
  // 前段（決定論的な条件）はどの区切り契機にも必須。ここを通っていなければ何も発火しない
  if (input.boundaryGatePassed !== true && input.safeBoundary !== true) {
    return undefined;
  }
  if (input.milestone !== undefined) {
    return { kind: 'milestone', ...input.milestone };
  }
  const switchReason = input.switchReason ?? '';
  if (
    input.safeBoundary === true &&
    input.softThresholdPercent !== undefined &&
    input.remainingPercent !== undefined &&
    input.remainingPercent <= input.softThresholdPercent
  ) {
    return { kind: 'softThreshold', remainingPercent: input.remainingPercent, switchReason };
  }
  // `switchSafe` は要求しない（Issue #1097）
  if (input.handoffSuggested === true) {
    return {
      kind: 'assistantSuggested',
      switchReason,
      suggestReason: input.handoffSuggestReason ?? '',
      ...(input.readingAnswer === true ? { keepOldTab: true } : {}),
    };
  }
  if (input.safeBoundary === true && input.profileChanged === true) {
    return {
      kind: 'profileChanged',
      model: input.profile?.model ?? '',
      effort: input.profile?.effort ?? '',
      switchReason,
    };
  }
  return undefined;
}

/**
 * 分類器・Reflexの応答待ちに処理が始まった場合、処理がなければ成立する契機だけを
 * 延期する（Issue #2501）。判定失敗時や契機がないときに鍵を戻すと、同じ会話で
 * 状態が更新されるたびに判定を繰り返してしまう。
 */
export function decideProbedHandoff(
  state: ChatState,
  entry: BoundaryPanel,
  key: string,
  input: Omit<AutoHandoffDecisionInput, 'backgroundRunning'>,
): { trigger: HandoffTrigger | undefined; waitGate?: SafeBoundaryGateInput } {
  // その場でのモデル変更を待つ間にも、会話が進んだり承認待ちに変わったりする。
  if (
    entry.disposed ||
    entry.autoHandoffDisabled ||
    entry.lastSafeBoundaryKey !== key ||
    safeBoundaryProbeKey(recentUserMessages(state), recentAssistantMessages(state)) !== key
  ) {
    return { trigger: undefined };
  }
  // 質問への回答待ちは分類器・Reflexで判定済み。ここではその結果を使う。
  const gate = safeBoundaryGate(state, entry, input.awaitingUserAnswer === true);
  if (!passesSafeBoundaryGate({ ...gate, backgroundRunning: false })) {
    return { trigger: undefined };
  }
  const candidate = decideAutoHandoff(input);
  if (!gate.backgroundRunning) {
    return { trigger: candidate };
  }
  if (
    candidate?.kind === 'softThreshold' ||
    candidate?.kind === 'assistantSuggested' ||
    candidate?.kind === 'profileChanged'
  ) {
    return { trigger: undefined, waitGate: gate };
  }
  return { trigger: undefined };
}

/**
 * 区切りの契機で自動引き継ぎをどう扱うか（Issue #1947）。
 *
 * - `offer`: 残量に余裕があれば新セッションを開かず、引き継ぎを提案するだけで止める
 * - `start`: 従来どおり新セッションを開く
 */
export type AutoHandoffBoundaryAction = 'offer' | 'start';

/**
 * 自動引き継ぎを始めず、提案だけで止めるか（Issue #1947）。
 *
 * 対象は `assistantSuggested` と `milestone` だけ。どちらも残量を見ずに発火するため、
 * 引き継ぎ先も一段落するたびにhandoffプロンプトを出し、それを拾って引き継ぐ連鎖が
 * 「（続き40）」まで延びた。残量が `softThresholdPercent` 以下なら引き継いだ方が良いので
 * 従来どおり始める。残量が分からないときは引き継ぐ理由が無いので提案で止める。
 * 残量の閾値・自動圧縮・softThreshold・profileChangedは引き継ぐ理由そのものなので対象外。
 */
export function offersInsteadOfAutoHandoff(
  trigger: HandoffTrigger,
  remainingPercent: number | undefined,
  softThresholdPercent: number,
  action: AutoHandoffBoundaryAction,
): boolean {
  if (action !== 'offer') {
    return false;
  }
  if (trigger.kind !== 'assistantSuggested' && trigger.kind !== 'milestone') {
    return false;
  }
  return remainingPercent === undefined || remainingPercent > softThresholdPercent;
}

/**
 * 分類器・Reflexを起動しても、結果が同じターンの提案済みで黙って捨てられると分かるか
 * （Issue #1949）。
 *
 * 起動の結果として成り立つ契機のうち、`offersInsteadOfAutoHandoff` の対象外は
 * `softThreshold`（残量が `softThresholdPercent` 以下のときだけ成立）と
 * `profileChanged`（`onProfileChange` のときだけ成立）である。この2つが成立しえず、
 * 同じターンで提案を出し終えていれば、`assistantSuggested` が出ても `requestHandoff` が
 * 提案の重複として何もせず返すため、起動の費用だけが無駄になる。
 *
 * 提案をまだ出していないターンでは、結果次第で提案が出るので打ち切らない。
 */
export function probeIsRedundantAfterOffer(input: {
  action: AutoHandoffBoundaryAction;
  remainingPercent: number | undefined;
  softThresholdPercent: number;
  onProfileChange: boolean;
  offeredTurnSeq: number | undefined;
  turnCompletionSeq: number;
}): boolean {
  if (input.action !== 'offer' || input.onProfileChange) {
    return false;
  }
  if (
    input.remainingPercent !== undefined &&
    input.remainingPercent <= input.softThresholdPercent
  ) {
    return false;
  }
  return input.offeredTurnSeq === input.turnCompletionSeq;
}

/**
 * `waitForDestinationResponse` が必要とする最小の形。Codex/Claude Codeのパネルは
 * どちらも満たす。
 */
export interface HandoffTurnWatch {
  session: { getState(): ChatState };
  stateListeners: Array<(state: ChatState) => void>;
}

/**
 * 引き継ぎ先が応答を始めるのを待つ上限（Issue #1165）。
 *
 * 2026-09-16に実測したログ103件では、引き継ぎ先の最初のレコードは0.7〜12.2秒で現れた。
 * 60秒はその最大値に対する余裕で、CLIの起動が遅れた場合まで含めて拾う。
 */
const FIRST_RESPONSE_TIMEOUT_MS = 60_000;

/**
 * 受領確認の行（`HANDOFF_ACCEPTED <id>`）を待つ上限（Issue #1751）。行は3点を出した直後に書かせる
 * ため最初のメッセージに入るが、本文を読み込む分だけ応答の開始より遅れうる。
 */
const ACCEPTANCE_TIMEOUT_MS = 300_000;

/**
 * 引き継ぎ先からの応答とみなさない項目の種類。
 *
 * `userMessage` / `skillContext` は送る側（人・拡張機能）が積むもの。初回プロンプトを
 * 送った瞬間に`items`は増えるため、外さないと送信そのものを応答と取り違える。
 *
 * `settingsChanged` は承認方法の変更・フックの警告など、モデルの出力ではない横からの
 * 通知（`appendNotice`）である。起動直後の`status`通知でも積まれるため、これを応答と
 * 数えるとCLIが立ち上がっただけで「プロンプトを受け取って答え始めた」と誤認する。
 *
 * hookの差し戻しと別のセッションからの連絡も、CLIが足した行でモデルの出力ではない。
 */
const NON_RESPONSE_ITEM_KINDS: ReadonlySet<string> = new Set([
  'userMessage',
  'skillContext',
  'settingsChanged',
  ...CLI_INSERTED_KINDS,
]);

/** CLIが返した項目の数。増えていれば引き継ぎ先は応答を始めている。 */
function responseItemCount(state: ChatState): number {
  return state.items.filter((item) => !NON_RESPONSE_ITEM_KINDS.has(item.kind)).length;
}

/**
 * `waitForDestinationResponse` の結果。旧タブを閉じなかった理由をログへ残すため、
 * 失敗時は `succeeded: false` だけでなく理由を区別する（Issue #1158）。`abandoned` は初回
 * プロンプトを送れずに監視を打ち切ったとき（Issue #1162）。
 */
export type DestinationResponseOutcome =
  | { succeeded: true }
  | { succeeded: false; reason: 'noResponse' | 'turnFailed' | 'abandoned' | 'notAccepted' };

/**
 * 引き継ぎ先が初回プロンプトに応答を始めるのを待ち、始めたかどうかを返す。
 *
 * 旧セッションを止めてよいかの判断に使う。応答が来ない・失敗したときは `succeeded: false`
 * を返し、呼び出し側は旧セッションを残す。
 *
 * **待つのは「初回ターンの完了」ではなく「応答の開始」である（Issue #1165）。** 引き継ぎ先の
 * 初回ターンは引き継いだ作業そのものなので、完了を待つと旧タブが作業の終わりまで残る。
 * 2026-09-16の実測では、完了まで15分〜2時間39分かかったターンが9件あり、15分の上限では
 * どれも間に合わなかった。一方で「CLIが起動して応答を返し始めたか」は0.7〜12.2秒で確定し、
 * これは「引き継ぎ先が使い物になるか」の判断には十分である。
 *
 * **baselineの取得とlistenerの登録は、この関数を呼んだ時点で同期的に終わる**（Promiseの
 * executorは同期実行されるため）。初回プロンプトの送信より前に呼んでおけば、送信が完了
 * まで返らない実装でも最初の応答を取りこぼさない（Issue #1162）。この同期性は
 * 呼び出し側との約束なので、`async` 化したり `await` を挟んだりしてはならない。
 *
 * 送信より前に張る以上、送信そのものが失敗したときに監視だけが残る。`giveUp` を渡して
 * `abort()` すれば、上限を待たずに listener を外して `abandoned` で決着させられる。
 *
 * `pointerPath` は初回プロンプトでpointerファイルを指したときだけ渡す。引き継ぎ先がそれを
 * 読み込んだら、受領行が無くても受領とみなす（Issue #1797）。
 *
 * `judgeAcceptance` を渡すと、受領行もpointerの読み込みも無いまま `notAccepted` で決着しそうな
 * とき（ターン終了・上限の経過）に1回だけ呼び、`true` なら受領として決着させる（Issue #1840）。
 * 判定を待つ間に受領行が出れば、判定を待たずに受領で決着する。判定が投げたら `notAccepted`。
 */
export function waitForDestinationResponse(
  entry: HandoffTurnWatch,
  timeoutMs?: number,
  giveUp?: AbortSignal,
  expectedHandoffId?: string,
  pointerPath?: string,
  judgeAcceptance?: (state: ChatState) => Promise<boolean>,
): Promise<DestinationResponseOutcome> {
  const limitMs =
    timeoutMs ??
    (expectedHandoffId === undefined ? FIRST_RESPONSE_TIMEOUT_MS : ACCEPTANCE_TIMEOUT_MS);
  const baseline = entry.session.getState();
  const baselineItems = responseItemCount(baseline);
  const baselineSeq = baseline.turnCompletionSeq;
  return new Promise((resolve) => {
    let settled = false;
    let responseStarted = false;
    let judging = false;
    const finish = (outcome: DestinationResponseOutcome): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      giveUp?.removeEventListener('abort', onGiveUp);
      const index = entry.stateListeners.indexOf(listener);
      if (index >= 0) {
        entry.stateListeners.splice(index, 1);
      }
      resolve(outcome);
    };
    const onGiveUp = (): void => finish({ succeeded: false, reason: 'abandoned' });
    const notAccepted: DestinationResponseOutcome = { succeeded: false, reason: 'notAccepted' };
    // 受領行もpointerの読み込みも無いまま決着する前に、渡されていればReflexに判定させる
    // （Issue #1840）。判定は1回だけで、待っている間のターン終了・上限の経過では決着させない
    const settleNotAccepted = (state: ChatState): void => {
      if (judgeAcceptance === undefined) {
        finish(notAccepted);
        return;
      }
      if (judging) {
        return;
      }
      judging = true;
      // 同期的に投げる実装でも listener から例外を漏らさないよう、Promiseの中で呼ぶ
      Promise.resolve(state)
        .then(judgeAcceptance)
        .then(
          (accepted) => finish(accepted ? { succeeded: true } : notAccepted),
          () => finish(notAccepted),
        );
    };
    const listener = (state: ChatState): void => {
      responseStarted = responseItemCount(state) > baselineItems;
      if (expectedHandoffId === undefined) {
        if (responseStarted) {
          finish({ succeeded: true });
          return;
        }
      } else if (
        stateHasHandoffAcceptance(state, expectedHandoffId) ||
        (pointerPath !== undefined && stateHasPointerRead(state, pointerPath))
      ) {
        // 受領確認の行が正しいidで出た（Issue #1751）か、pointerファイルを読み込んだ（Issue #1797）
        finish({ succeeded: true });
        return;
      }
      // 応答を1件も返さないままターンが終わったなら、引き継ぎ先は使い物になっていない。
      // 成功・失敗のどちらで終わっても同じ扱いにする（応答が無い以上、続きを託せない）。
      // 受領確認を待つときは、応答があっても行が無い・idが違うまま終わったものを区別する
      if (state.turnCompletionSeq !== baselineSeq) {
        if (responseStarted && expectedHandoffId !== undefined) {
          settleNotAccepted(state);
        } else {
          finish({ succeeded: false, reason: 'turnFailed' });
        }
      }
    };
    const timer = setTimeout(() => {
      if (responseStarted && expectedHandoffId !== undefined) {
        settleNotAccepted(entry.session.getState());
      } else {
        finish({ succeeded: false, reason: 'noResponse' });
      }
    }, limitMs);
    entry.stateListeners.push(listener);
    if (giveUp?.aborted === true) {
      onGiveUp();
      return;
    }
    giveUp?.addEventListener('abort', onGiveUp);
  });
}

/** 引き継ぎ後に旧タブを残したときの理由（ログの `reason=` に出る値）。 */
export type OldTabKeptReason =
  | 'noResponse'
  | 'turnFailed'
  | 'abandoned'
  | 'notAccepted'
  | 'disposed'
  | 'oldBusy'
  | 'userDismissed'
  | 'readingAnswer';

/**
 * 引き継ぎ後に旧タブをどう扱うかの決定。
 *
 * `confirm` は「人に聞く」で、`agent.autoHandoff.closeOldTab` が無効なときだけ返る。
 * 聞いた結果は非同期に決まるため、ここでは扱いを決めきらない。
 */
export type OldTabDecision =
  { action: 'close' } | { action: 'confirm' } | { action: 'keep'; reason: OldTabKeptReason };

/** `decideOldTabAfterHandoff` に渡す、判断に要る事実だけ。VSCodeには依存しない。 */
export interface OldTabDecisionInput {
  /** 引き継ぎ先が応答を始めたかどうか（`waitForDestinationResponse` の戻り値）。 */
  outcome: DestinationResponseOutcome;
  /** 引き継ぎ元のパネルが既に破棄済みか。 */
  oldDisposed: boolean;
  /** 引き継ぎ元のセッションがターン実行中か。 */
  oldBusy: boolean;
  /**
   * 引き継いだ後に、利用者が旧タブから送信したか（Issue #1790）。送っていれば明示的な継続で、
   * 実行中のターンを切らない。送っていないターンは引き継ぎ元が自分で始めたもので、引き継ぎ先と
   * 作業が重なるため止めてよい。
   */
  oldResumedByUser?: boolean;
  /** `agent.autoHandoff.closeOldTab` の値。 */
  closeOldTab: boolean;
  /**
   * 引き継ぎ元の最終応答を利用者が読むために残すか（Issue #1707。契機の `keepOldTab`）。
   * `closeOldTab` より優先する。
   */
  keepForReading?: boolean;
}

/**
 * 引き継ぎ後に旧タブを閉じてよいかを決める（Issue #1158 / #1162）。
 *
 * 判断そのものはVSCodeに依存しないため、ここへ切り出して単体テストの対象にする。
 * 呼び出し側（`chatView.ts` / `claudeChatView.ts` の `confirmStopAfterFirstResponse`）は
 * 結果に従って停止・後片付け・確認ダイアログを行うだけにする。
 *
 * 引き継ぎ先が応答を始めなかったときは、`closeOldTab` の値にかかわらず残す。引き継ぎ先が
 * 使い物にならないまま引き継ぎ元を失うのを防ぐため。
 */
export function decideOldTabAfterHandoff(input: OldTabDecisionInput): OldTabDecision {
  if (!input.outcome.succeeded) {
    return { action: 'keep', reason: input.outcome.reason };
  }
  if (input.oldDisposed) {
    return { action: 'keep', reason: 'disposed' };
  }
  if (input.keepForReading === true) {
    return { action: 'keep', reason: 'readingAnswer' };
  }
  if (!input.closeOldTab) {
    return { action: 'confirm' };
  }
  // 利用者が旧タブで続けたターンは切らない。引き継ぎ元が自分で始めたターンは引き継ぎ先と
  // 作業が重なるため、止めて閉じる（Issue #1790）
  if (input.oldBusy && input.oldResumedByUser === true) {
    return { action: 'keep', reason: 'oldBusy' };
  }
  return { action: 'close' };
}

/** 引き継ぎ元の止め込み状態（Issue #1790）。 */
export interface HandoffStopHold {
  resumedByUser: boolean;
  /** 止める操作を実際に出した後、そのターンが終わるまで立つ。 */
  interrupting: boolean;
}

/**
 * 引き継ぎ済みの旧セッションが自分で始めたターンを、今止めにいくべきかを決める（Issue #1790）。
 *
 * `canStop`は止める操作が今すぐ効くかどうか。Codexの`turn/interrupt`はturn idを要るため、
 * `turn/start`の応答前（turn id未確定）に呼ぶと黙って戻る。そのとき`interrupting`を立てると、
 * turn idが確定しても二度と止めにいかず旧セッションが走り続ける（Issue #1793）。そのため
 * `canStop`が偽なら`interrupting`を立てずに返し、turn idが確定した次の状態変化で止めにいく。
 */
export function decideStopTurnAfterHandoff(
  hold: HandoffStopHold | undefined,
  busy: boolean,
  canStop: boolean,
): boolean {
  if (hold === undefined || hold.resumedByUser) {
    return false;
  }
  if (!busy) {
    hold.interrupting = false;
    return false;
  }
  if (hold.interrupting || !canStop) {
    return false;
  }
  hold.interrupting = true;
  return true;
}

/** 旧タブを残した理由を、Outputへ1行で出すための説明にする。 */
export function oldTabKeptMessage(reason: OldTabKeptReason): string {
  const detail: Record<OldTabKeptReason, string> = {
    noResponse: '引き継ぎ先が既定時間内に応答を始めなかったため、旧タブを残します',
    turnFailed: '引き継ぎ先が応答を返さないままターンを終えたため、旧タブを残します',
    abandoned: '引き継ぎ先へ初回プロンプトを送れず監視を打ち切ったため、旧タブを残します',
    notAccepted: '引き継ぎ先がHANDOFF_ACCEPTEDの行を正しいidで返さなかったため、旧タブを残します',
    disposed: '引き継ぎ元セッションは既に破棄済みのため、旧タブの後片付けは不要です',
    oldBusy: '引き継ぎ元のセッションがターン実行中のため、タブを閉じずに残します',
    userDismissed: '引き継ぎ元セッションの停止確認で継続を選ばなかったため、タブを残します',
    readingAnswer: '引き継ぎ元の最終応答に利用者の読む回答が含まれるため、タブを残します',
  };
  return `${detail[reason]}（reason=${reason}）`;
}

/**
 * 旧タブが残ったことを人へ見せるべき理由か（Issue #1165）。
 *
 * `disposed` は旧タブがもう無いので見せる相手がいない。`userDismissed` は人が自分で
 * 「残す」を選んだ結果なので、改めて知らせても新しい情報にならない。`readingAnswer` は回答を
 * 読ませるために意図して残したもので、人は既にそのタブを見ている（Issue #1707）。それ以外は
 * 「引き継いだはずのタブが残っている」状態で、人が閉じるか再開するかを決める必要がある。
 */
export function needsAttentionAfterHandoff(reason: OldTabKeptReason): boolean {
  return reason !== 'disposed' && reason !== 'userDismissed' && reason !== 'readingAnswer';
}

/** Attention Indexの一覧に出す、旧タブが残った理由の短い説明（Issue #1165）。 */
export function oldTabKeptLabel(reason: OldTabKeptReason): string {
  const label: Record<OldTabKeptReason, string> = {
    noResponse: '引き継ぎ元が残存・引き継ぎ先が無応答',
    turnFailed: '引き継ぎ元が残存・引き継ぎ先が応答なしで終了',
    abandoned: '引き継ぎ元が残存・初回プロンプトを送れず',
    notAccepted: '引き継ぎ元が残存・引き継ぎ先の受領確認が取れず',
    disposed: '引き継ぎ元が残存',
    oldBusy: '引き継ぎ元が残存・実行中のため閉じず',
    userDismissed: '引き継ぎ元が残存',
    readingAnswer: '引き継ぎ元が残存・回答を読むため閉じず',
  };
  return label[reason];
}

/**
 * transcriptファイルの解決を短時間リトライする。
 *
 * セッション開始直後はCLIがまだtranscriptを書き出していないことがあるため、
 * 即失敗にせず数回だけ間隔を空けて再試行する。
 */
export async function resolveWithRetry<T>(
  resolve: () => Promise<T | undefined>,
  retries = 3,
  delayMs = 500,
): Promise<T | undefined> {
  for (let attempt = 0; attempt <= retries; attempt++) {
    const found = await resolve();
    if (found !== undefined) {
      return found;
    }
    if (attempt < retries) {
      await new Promise((resolveTimer) => setTimeout(resolveTimer, delayMs));
    }
  }
  return undefined;
}
