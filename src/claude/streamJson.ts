import { readClaudeTurnTokens } from '../provider/turnUsage';
import {
  CLI_INSERTED_KINDS,
  appendNotice,
  appendTodoSnapshot,
  buildContextUsage,
  capOutput,
  currentTurnIndex,
  failureNoticeText,
  CLAUDE_FAILED_STATUS,
  isFinishedItemStatus,
  NO_BACKGROUND_TERMINALS,
  NO_TODO_HISTORY,
  NO_TODOS,
  modelWindowOf,
  rebaseContextUsage,
  RECONNECT_NOTICE_ID,
  releaseHeld,
  removeReconnectNotice,
  type BackgroundTerminalItem,
  type ChatItem,
  type ChatState,
  type TurnEdit,
} from '../appserver/chatState';
import { sanitizeInlineText } from '../orchestrator/untrustedText';
import { readClaudeResultImages } from '../provider/imageRefs';
import { parseAutocompactReport } from './autocompactText';
import { compactionBoundaryItem, compactionItemId } from './compactionItem';
import { extractProfileRecommendation } from './profileRecommendation';
import {
  applyFileChangeResult,
  claudeSearchResults,
  claudeToolResultStatus,
  describeTool,
  hookFeedbackContent,
  isBackgroundCommand,
  isClaudeAgentItem,
  isInterruptNotice,
  isPeerMessage,
  isPeerOrigin,
  isSkillContextEntry,
  normalizeTodos,
  peerMessageContent,
  skillContextName,
  slashCommandMessageText,
  TODO_WRITE_TOOL,
  toolUseResultOf,
} from './transcript';

/**
 * `claude --output-format stream-json` のイベントを、Codex画面と共通の
 * `ChatState` へ畳み込む純粋関数。
 *
 * 未知のイベントは状態を変えずに素通しする（CLIの更新で壊れないようにするため）。
 */
export const initialClaudeState: ChatState = {
  threadId: undefined,
  name: undefined,
  busy: false,
  // Claude Codeの中断はcontrol protocolで、ターンの指定を要らない
  turnId: undefined,
  turnFailed: false,
  // 失敗の区分はCodexの`turn.error`から作る値なので、Claude Code側では常に未設定
  turnFailureKind: undefined,
  streamingMessageId: undefined,
  completedBlockOffset: undefined,
  queued: [],
  cancelledQueued: [],
  held: [],
  items: [],
  approvals: [],
  // Claude Codeにはツールからの問い合わせにあたる制御要求が無い（Codexのみ）
  prompts: [],
  usage: undefined,
  context: undefined,
  sessionCost: undefined,
  // Claude Codeには `thread/tokenUsage/updated` に相当する通知が無く、常にundefinedのまま
  // （Codexのみ、issue #294）
  sessionTokens: undefined,
  // `result` イベントの `usage` から埋まる（Issue #1320）。最初のターンが終わるまでundefined
  turnTokens: undefined,
  planMode: false,
  // 自動引き継ぎ（Issue #1079）は拡張機能側だけで完結する状態で、CLIには対応する概念が無い
  autoHandoff: false,
  // 自動引き継ぎの自動承認（Issue #1350）も同様に拡張機能側だけで完結する状態
  autoHandoffAutoApprove: false,
  // 自動返信モード（Issue #1353）も同じく拡張機能側だけで完結する状態
  autoReply: false,
  // Codexのレビュー中フラグに相当する概念がClaude Codeには無い
  reviewing: false,
  turnResultText: '',
  turnEditedFiles: [],
  turnEdits: [],
  // Claude Codeは `result` の1イベントで `busy: false` と `turnResultText` を同時に決めるため、
  // Codexのような順序の食い違い（issue #939）は起きない。それでも読み手を共通にするため、
  // 完了の世代はプロバイダを問わず同じ意味で持つ
  turnCompletionSeq: 0,
  todos: NO_TODOS,
  todoHistory: NO_TODO_HISTORY,
  backgroundTerminals: NO_BACKGROUND_TERMINALS,
};

/** モデルの呼び出しが進んだとわかる行か。圧縮の呼び出しは、応答の行ではなく境界の行で終わる。 */
function isModelProgress(event: Record<string, unknown>): boolean {
  const type = str(event['type']);
  return (
    type === 'stream_event' ||
    type === 'assistant' ||
    type === 'result' ||
    (type === 'system' && str(event['subtype']) === 'compact_boundary')
  );
}

export function applyStreamEvent(state: ChatState, event: Record<string, unknown>): ChatState {
  const next = applyStreamEventInner(state, event);
  // やり直しが通るか、失敗で終わったら、やり直し中の注記を消す（Issue #2834）。道具の呼び出しから
  // 再開すると断片の取り込みは状態を変えないので、個々の取り込みの中ではなくここで消す。
  // `api_retry`からは子の会話のやり直しかを見分けられないので、子の行でも消す
  return isModelProgress(event) ? removeReconnectNotice(next) : next;
}

function applyStreamEventInner(state: ChatState, event: Record<string, unknown>): ChatState {
  switch (str(event['type'])) {
    case 'system':
      return applySystem(state, event);
    case 'assistant':
      return applyAssistant(state, event);
    case 'user':
      return applyUser(state, event);
    case 'stream_event':
      return applyPartial(state, event);
    case 'rate_limit_event':
      return applyRateLimit(state, event);
    case 'result':
      return applyResult(state, event);
    default:
      return state;
  }
}

function applySystem(state: ChatState, event: Record<string, unknown>): ChatState {
  const subtype = str(event['subtype']);
  if (subtype === 'compact_boundary') {
    return applyCompactBoundary(state, event);
  }
  if (subtype === 'status') {
    return applyStatus(state, event);
  }
  if (subtype === 'background_tasks_changed') {
    return applyBackgroundTasksChanged(state, event);
  }
  if (subtype === 'api_retry') {
    return applyApiRetry(state, event);
  }
  if (subtype !== 'init') {
    return state;
  }
  const sessionId = str(event['session_id']);
  // `model`はCLIが別名を解決した完全なID（Issue #2016）。`effort`は`--effort`を渡しても
  // nullのため読まず、前に取れた値を残す
  const initModel = str(event['model']);
  return {
    ...state,
    threadId: sessionId === '' ? state.threadId : sessionId,
    observedModel:
      initModel === ''
        ? state.observedModel
        : { model: initModel, effort: state.observedModel?.effort, source: 'systemInit' },
    // initはターン開始時に届く。resultで解除する
    busy: true,
    turnFailed: false,
    successfulTurnSeq: undefined,
    // 前のターンのメッセージのブロック数を次のターンへ持ち越さない（issue #1239）
    completedBlockOffset: undefined,
    // 中断などで`result`が届かなかったターンの、残した本文を消さない（Issue #2832）
    abandonedBlocks: undefined,
    // 前のターンの成果を次のターンへ持ち越さない
    turnResultText: '',
    turnEditedFiles: [],
    turnEdits: [],
  };
}

/**
 * CLIがモデルの呼び出しをやり直している間の注記（Issue #2834）。
 *
 * この間は応答が届かず「応答中」のまま見えるので、やり直していることと止め方を会話へ出す。
 * Codexの再接続中の注記と同じidで上書きし、応答が進むか、応答中でなくなると消える。
 * 値は欠けることがあるので、届いた分だけを文に入れる。
 */
function applyApiRetry(state: ChatState, event: Record<string, unknown>): ChatState {
  if (!state.busy) {
    return state;
  }
  const attempt = num(event['attempt']);
  const maxRetries = num(event['max_retries']);
  const errorStatus = num(event['error_status']);
  const delayMs = num(event['retry_delay_ms']);
  const details = [
    ...(attempt === undefined
      ? []
      : [maxRetries === undefined ? `${attempt}回目` : `${attempt}/${maxRetries}回目`]),
    ...(errorStatus === undefined ? [] : [`HTTP ${errorStatus}`]),
    ...(delayMs === undefined
      ? []
      : [`約${Math.max(1, Math.round(delayMs / 1000))}秒待って再試行`]),
  ];
  return appendNotice(
    state,
    RECONNECT_NOTICE_ID,
    `モデルの呼び出しをやり直している${details.length === 0 ? '' : `（${details.join('、')}）`}。待てない場合は中断ボタンで止める`,
  );
}

/** 失敗した編集を除いたパスの一覧。結果がまだ届いていない編集は含める。 */
function editedFilesOf(edits: readonly TurnEdit[]): string[] {
  return [...new Set(edits.filter((edit) => !edit.failed).map((edit) => edit.path))];
}

/** 失敗の結果が届いた編集に印を付ける。該当が無ければ同じ配列を返す。 */
function markFailedEdits(
  edits: readonly TurnEdit[],
  failedIds: ReadonlySet<string>,
): readonly TurnEdit[] {
  return edits.some((edit) => failedIds.has(edit.id))
    ? edits.map((edit) => (failedIds.has(edit.id) ? { ...edit, failed: true } : edit))
    : edits;
}

function applyAssistant(received: ChatState, event: Record<string, unknown>): ChatState {
  const message = rec(event['message']);
  const content = list(message?.['content']);
  const messageId = str(message?.['id']);
  const isChild = isChildEvent(event);
  // 断片を流さないやり直しでは、`message_start`無しで新しい応答が届く
  const state = isRetriedReply(received, event) ? dropAbandonedItems(received) : received;
  // 1つのメッセージのブロックが複数の `assistant` イベントへ分かれて届くと、各イベントの
  // content配列は1件だけになり位置が常に0になる。断片側のidはメッセージ内の絶対ブロック
  // 番号（`content_block_delta` の `index`）で作るため、位置をそのまま使うと thinking が
  // 先行したときにidがずれ、完成応答が別項目として並ぶ（issue #1239）。同じメッセージに
  // ついて受け取り済みのブロック数を足して絶対番号へ戻す。全ブロックが1イベントで届く
  // 経路では常に0のままなので、従来と同じidになる
  const parentToolUseId = str(event['parent_tool_use_id']);
  const receivedBlocks = isChild
    ? state.childBlockOffsets?.get(parentToolUseId)
    : state.completedBlockOffset;
  const blockOffset =
    messageId !== '' && receivedBlocks?.messageId === messageId ? receivedBlocks.count : 0;
  // やり直しも失敗したときの、切れた本文の出し直し。捨てられた項目の場所へ入れる（Issue #2832）
  const abandoned =
    event['aborted'] === true && !isChild ? abandonedItemIds(state) : new Set<string>();
  // 子の会話の完成ブロックを、本線の途中の項目へ重ねない
  const streamingMessageId = isChild ? undefined : state.streamingMessageId;
  let items = state.items;
  let edits = state.turnEdits ?? [];
  let todos = state.todos;
  let todoHistory = state.todoHistory;
  let autocompactWindow = state.autocompactWindow;
  let autoCompactLimit = state.autoCompactLimit;
  let context = contextFromAssistant(state, event, message);

  for (const [position, part] of content.entries()) {
    const type = str(part['type']);
    if (type === 'text') {
      const text = str(part['text']);
      items = upsertCompletedBlock(items, streamingMessageId, abandoned, {
        id: blockId(message, blockOffset + position, 'text'),
        kind: 'agentMessage',
        text,
        detail: '',
        status: undefined,
        turnId: undefined,
        diffs: [],
        searchResults: [],
        profileRecommendation: extractProfileRecommendation(text),
      });
      // `/autocompact` はモデル呼び出しを経由しない `<synthetic>` 応答として、固定書式の
      // テキストで窓サイズを返す（issue #201、design.md §14.37。`autocompactText.ts` 参照）。
      // 同じ `<synthetic>` でも `/recap` の自然文要約は書式が安定しないため対象外だが、
      // `parseAutocompactReport` は先頭が一致しない限り undefined を返すだけなので、
      // どの `<synthetic>` 応答に対しても安全に試せる
      if (str(message?.['model']) === '<synthetic>') {
        const parsed = parseAutocompactReport(text);
        if (parsed !== undefined) {
          autocompactWindow = parsed;
          // CLIが実際に使う窓を答えているので、settingsから読んだ残量の分母より優先する
          // （Issue #1747）。`auto` はモデルに応じた自動選定で値が判らないため、分母を
          // モデルの上限へ戻す
          autoCompactLimit = parsed.mode === 'fixed' ? parsed.tokens : undefined;
        }
      }
      continue;
    }
    if (type === 'thinking') {
      items = upsertCompletedBlock(items, streamingMessageId, abandoned, {
        id: blockId(message, blockOffset + position, 'thinking'),
        kind: 'reasoning',
        text: str(part['thinking']),
        detail: '',
        status: undefined,
        turnId: undefined,
        diffs: [],
        searchResults: [],
      });
      continue;
    }
    if (type === 'tool_use') {
      const name = str(part['name']);
      // TODO一覧は会話に項目として積まず、専用の一覧（state.todos）だけを書き換える
      if (name === TODO_WRITE_TOOL) {
        todos = normalizeTodos(part['input']);
        // 進捗画面のタイムライン用に、書き換わった時点の一覧を積む（issue #721）。
        // `items` はこのターンのユーザー発言を既に含むため、そこから何ターン目かが決まる。
        // 件数は `MAX_TODO_HISTORY` で頭打ちにする（issue #1325）
        todoHistory = appendTodoSnapshot(todoHistory, {
          todos,
          turnIndex: currentTurnIndex(items),
        });
        continue;
      }
      const input = rec(part['input']) ?? {};
      const tool = describeTool(name, input);
      // 子（subagent）の中の操作には、起動元のtool_use idを印として付ける（Issue #2424）
      items = upsertToolStart(items, {
        id: str(part['id']),
        kind: tool.kind,
        text: '',
        detail: tool.detail,
        status: 'running',
        turnId: undefined,
        diffs: tool.diffs,
        // tool_useの時点では結果が判らない。tool_resultが届いたときにapplyUserが埋める
        searchResults: [],
        // 起動直後に成功のtool_resultが返るため、終了と区別する印を持つ（issue #1385）
        ...(isBackgroundCommand(tool.kind, input) ? { background: true } : {}),
        ...(parentToolUseId === '' ? {} : { parentToolUseId }),
      });
      // Edit/Write/NotebookEdit はファイル編集。作業記録の成果行に使うため集めておく
      if (tool.kind === 'fileChange') {
        const filePath = str(input['file_path']);
        const id = str(part['id']);
        // 同じ呼び出しが再送されても二重に積まない
        if (filePath !== '' && !edits.some((edit) => edit.id === id && edit.path === filePath)) {
          edits = [...edits, { id, path: filePath, failed: false }];
        }
      }
    }
  }
  if (autoCompactLimit !== state.autoCompactLimit) {
    context = rebaseContextUsage(context, autoCompactLimit);
  }

  if (
    items === state.items &&
    todos === state.todos &&
    autocompactWindow === state.autocompactWindow &&
    autoCompactLimit === state.autoCompactLimit &&
    context === state.context &&
    state.streamingMessageId === undefined &&
    // ブロックを1つも運んでいないイベントは受け取り済みのブロック数も変えない
    content.length === 0
  ) {
    return state;
  }
  return {
    ...state,
    items,
    turnEditedFiles: editedFilesOf(edits),
    turnEdits: edits,
    todos,
    todoHistory,
    autocompactWindow,
    autoCompactLimit,
    context,
    // 次のイベントが同じメッセージの続きのブロックだったときに絶対番号を復元するための
    // 受け取り済みブロック数（issue #1239）。message.idが無ければ足し合わせる相手を
    // 決められないため持たない。
    // 子の会話の行は、本線の応答が流れている間にも届く。本線の状態には触れない（Issue #2832）
    ...(isChild
      ? {
          childBlockOffsets: new Map(state.childBlockOffsets).set(parentToolUseId, {
            messageId,
            count: blockOffset + content.length,
          }),
        }
      : {
          completedBlockOffset:
            messageId === '' ? undefined : { messageId, count: blockOffset + content.length },
          // 次のmessage_startが欠落した場合に前ターンのidを使い回さない。使い回すと、
          // 次ターンの断片が前の項目を上書きし、完成応答が別項目として追加される。
          streamingMessageId: undefined,
        }),
    busy: true,
  };
}

/**
 * ユーザー側のイベント。ツール結果、`--replay-user-messages` で返ってくる自分の発言、
 * CLIが差し込む合成メッセージの3種類が来る。
 *
 * Skill起動時は、CLIがSKILL.md全文をuserテキストとして別途注入してくる（実測、issue #691）。
 * このイベントに付く目印はセッション履歴側と違い、`isSynthetic: true` だけで `isMeta` も
 * `sourceToolUseID` も付かない（実測、issue #934）。他の合成メッセージ
 * （`<local-command-caveat>`・cross-session-message等）と混同しないよう
 * `isSkillContextEntry` で絞り込み、Skillの本文だけを `skillContext` にする
 * （会話には描画しない。chatScript.tsのHIDDEN_KINDS、issue #1968）。
 *
 * plugin skillの本文は `Base directory for this skill:` で始まらないため、Skillツールの
 * 結果（`Launching skill: <名前>`）の直後に来た合成メッセージも本文として扱う（issue #1968）。
 *
 * Skillの本文でない合成メッセージは、利用者の発言として積まない（Issue #2828。例外は
 * `isShownInsertion` を参照）。
 *
 * `/<名前>` で送った発言は、`content` が配列でなく制御タグだけの文字列で返る
 * （CLI 2.1.296で実測、issue #1968）。履歴の読み直しと同じく `/名前 引数` に組み立て直す。
 * 登録されていない `/` 始まりの発言（ファイルのパスなど）は、送った文のままの文字列で返る
 * （CLI 2.1.354で実測）。文字列の `content` は圧縮後の要約（`isReplay: false`）と
 * コマンドの出力（`<local-command-stdout>`）でも届くため、この2つの形だけを受ける。
 */
function applyUser(received: ChatState, event: Record<string, unknown>): ChatState {
  // 応答中に送った指示をCLIが取り込んだ（Issue #2022）。送ったときのuuidでエコーが返る
  const state = event['isReplay'] === true ? releaseHeld(received, str(event['uuid'])) : received;
  const rawContent = rec(event['message'])?.['content'];
  const slashText =
    typeof rawContent === 'string'
      ? slashCommandMessageText(rawContent) || unregisteredSlashText(event, rawContent)
      : '';
  // 別のセッションからの連絡は、`content` が文字列で届く（CLI 2.1.354で実測）
  const plainText =
    slashText !== ''
      ? slashText
      : typeof rawContent === 'string' && isShownInsertion(event, rawContent)
        ? rawContent
        : '';
  const content = plainText !== '' ? [{ type: 'text', text: plainText }] : list(rawContent);
  const toolResultCount = content.filter((part) => str(part['type']) === 'tool_result').length;

  let items = state.items;

  for (const part of content) {
    const type = str(part['type']);
    if (type === 'tool_result') {
      const index = items.findIndex((i) => i.id === str(part['tool_use_id']));
      const existing = items[index];
      if (index === -1 || existing === undefined) {
        continue;
      }
      // ツールの出力は際限なく長くなりうる。Codex側と同じ上限で末尾だけ残す
      const rawText = resultText(part['content']);
      const output = capOutput(rawText);
      const toolUseResult = toolUseResultOf(event);
      const next = [...items];
      next[index] = {
        ...existing,
        text: output.text,
        truncated: output.truncated,
        // 画像を読むツール（Read）は base64 の image ブロックで返す（実測）
        images: readClaudeResultImages(part['content']),
        // 切り詰める前の本文で読む。`Exit code N`の行は先頭に付く（issue #1375）
        status: claudeToolResultStatus(
          existing.kind,
          part['is_error'] === true,
          rawText,
          existing.background === true,
        ),
        // WebSearchの結果（issue #18）。メッセージ本体には無く、イベントに別枠で
        // 添えられる tool_use_result から取り出す（詳細は transcript.ts の関数を参照）
        searchResults:
          existing.kind === 'webSearch'
            ? claudeSearchResults(toolUseResult, toolResultCount)
            : existing.searchResults,
        // Write / NotebookEdit の新規作成と上書きを結果で分ける（issue #1176）
        diffs:
          existing.kind === 'fileChange'
            ? (applyFileChangeResult(existing.diffs, toolUseResult) ?? existing.diffs)
            : existing.diffs,
      };
      items = next;
      continue;
    }
  }

  // テキストと画像は同じcontent配列に混在しうる（例: 貼り付けた画像+コメント）ため、
  // ループとは別に一度だけ集約してitem化する。画像だけ・テキストだけの送信も拾う。
  const text = content
    .filter((part) => str(part['type']) === 'text')
    .map((part) => str(part['text']))
    .join('');
  const images = readClaudeResultImages(content, '送った画像');
  const id = str(event['uuid']) || `user-${items.length}`;
  // 同じ本文が同じuuidで届き直したら、最初に決めた種類と名前を保つ。届き直した本文は
  // 受け取り済みの本文として数えられ、`launchedSkillName` が空や別の名前を返すため
  const delivered = items.find((i) => i.id === id && i.kind === 'skillContext');
  // CLIの目印がある行は、Skillの本文かどうかより先に決める。書き出しだけで決めると、Skillの
  // 本文が書き出しをまねて別の種類になれる
  const marked = hasShownMark(event);
  const launchedSkill =
    delivered !== undefined
      ? delivered.detail
      : event['isSynthetic'] === true && !marked
        ? launchedSkillName(items)
        : '';
  const isSkillContext =
    delivered !== undefined ||
    (!marked && (isSkillContextEntry(event, text) || launchedSkill !== ''));
  const inserted = isSkillContext ? undefined : insertedItem(event, text);
  // 項目を積むのをやめるだけにする。ここで関数を抜けると、上のツール結果の反映と
  // 下の失敗した編集の印付けを落とす
  const hidden = !isSkillContext && isCliInsertion(event) && !isShownInsertion(event, text);
  if (!hidden && (text !== '' || images.length > 0)) {
    items = upsert(items, {
      ...(isSkillContext ? { skillLaunchedAt: skillLaunchTime(items, id, event) } : {}),
      id,
      kind: isSkillContext ? 'skillContext' : (inserted?.kind ?? 'userMessage'),
      text: inserted?.text ?? text,
      // どのskillが動いたかを項目に残す（issue #889）。本文の `Base directory` から取る名前には
      // plugin skillの名前空間（`<plugin>:`）が付かないため、Skillツールの起動結果を優先する（issue #1971）
      detail: isSkillContext ? launchedSkill || skillContextName(text) : (inserted?.detail ?? ''),
      status: undefined,
      turnId: undefined,
      diffs: [],
      searchResults: [],
      images,
    });
  }

  const before = state.turnEdits ?? [];
  const edits = markFailedEdits(before, failedToolIds(content));
  if (items === state.items && edits === before) {
    return state;
  }
  return edits === before
    ? { ...state, items }
    : { ...state, items, turnEdits: edits, turnEditedFiles: editedFilesOf(edits) };
}

/** 失敗の結果が届いたツール呼び出しのid。 */
function failedToolIds(content: readonly Record<string, unknown>[]): ReadonlySet<string> {
  return new Set(
    content
      .filter((part) => str(part['type']) === 'tool_result' && part['is_error'] === true)
      .map((part) => str(part['tool_use_id'])),
  );
}

/**
 * CLIが自分で差し込んだ行か（Issue #2828）。
 *
 * 応答が途中で切れると、CLIは続きを書かせる指示文（`Your response above was cut off
 * mid-stream. …`）を利用者側の行として足す。流れてくる行に付く目印は `isSynthetic: true`
 * だけ（CLI 2.1.354で実測）。会話の記録では同じ行に `isMeta: true` が付き、履歴では利用者の
 * 発言にしない（transcript.tsの `isHumanMessage`）。流れてくる行に `isMeta` が付く版でも
 * 同じ見え方になるよう、どちらの目印も見る。文言で見分けると、CLIの版で文言が変わるたびに
 * 漏れる。
 */
function isCliInsertion(event: Record<string, unknown>): boolean {
  return event['isSynthetic'] === true || event['isMeta'] === true;
}

/**
 * 会話に出す行に、CLIが付ける目印があるか。本文からは作れないので、Skillの本文かどうかを
 * 決める前にも使う（Skillの本文が書き出しをまねても、別の種類の項目にはならない）。
 */
function hasShownMark(event: Record<string, unknown>): boolean {
  return hasHookFeedback(event) || isPeerOrigin(event);
}

function hasHookFeedback(event: Record<string, unknown>): boolean {
  return (event['hook_feedback'] ?? undefined) !== undefined;
}

/**
 * CLIが差し込んだ行のうち、会話に出すもの（Issue #2828・#2833）。
 *
 * - hookの差し戻し（`hook_feedback` が付く）: 出さないと、hookがなぜ続けさせたかが
 *   分からなくなる
 * - 別のセッションからの連絡: 出さないと、モデルに渡った指示が利用者から見えなくなる。CLIは
 *   送り元の目印を付ける。目印の無い版でも残すよう、CLIが差し込んだ行なら前置きと囲いのタグも見る
 * - 割り込みの通知: 履歴でも出している。2.1.354では目印が付かないが、付く版でも消さない
 */
function isShownInsertion(event: Record<string, unknown>, text: string): boolean {
  return (
    insertedItem(event, text) !== undefined || (isCliInsertion(event) && isInterruptNotice(text))
  );
}

/** 見出しに添える、送り元の名前とhookの種類の上限。 */
const INSERTED_DETAIL_MAX_LENGTH = 100;

/**
 * hookの差し戻しか別のセッションからの連絡なら、その項目の中身。どちらも利用者は書いていないので、
 * 利用者の発言と種類を分ける（Issue #2833）。目印の無い行は、利用者が同じ書き出しで送った
 * 発言と区別できないため対象にしない。
 */
function insertedItem(
  event: Record<string, unknown>,
  text: string,
): Pick<ChatItem, 'kind' | 'text' | 'detail'> | undefined {
  if (hasHookFeedback(event)) {
    const { body, event: hookEvent } = hookFeedbackContent(event, text);
    return {
      kind: 'hookFeedback',
      text: body,
      detail: sanitizeInlineText(hookEvent, INSERTED_DETAIL_MAX_LENGTH),
    };
  }
  if (isPeerOrigin(event) || (isCliInsertion(event) && isPeerMessage(event, text))) {
    const { body, sender } = peerMessageContent(event, text);
    return {
      kind: 'peerMessage',
      text: body,
      detail: sanitizeInlineText(sender, INSERTED_DETAIL_MAX_LENGTH),
    };
  }
  return undefined;
}

/** 登録されたコマンドではない、`/` 始まりの自分の発言。それ以外の文字列は空文字。 */
function unregisteredSlashText(event: Record<string, unknown>, raw: string): string {
  const isOwnMessage = event['isReplay'] === true && event['isSynthetic'] !== true;
  return isOwnMessage && raw.trimStart().startsWith('/') ? raw : '';
}

/**
 * skillを起動した時刻（ms、Issue #2173）。同じ項目が届き直したら最初の時刻を保つ。イベントに
 * `timestamp`（ISO 8601）があればそれを、無ければ受け取った時刻を使う。
 */
function skillLaunchTime(
  items: readonly ChatItem[],
  id: string,
  event: Record<string, unknown>,
): number {
  const existing = items.find((i) => i.id === id)?.skillLaunchedAt;
  if (existing !== undefined) {
    return existing;
  }
  const stamped = Date.parse(str(event['timestamp']));
  return Number.isFinite(stamped) ? stamped : Date.now();
}

/** Skillツールの結果に返る文面（実測、issue #1968）。 */
const SKILL_LAUNCH_PREFIX = 'Launching skill:';

/**
 * 発言・応答の項目。Skillの起動結果を遡って探すのはここまで（それより前は別の呼び出し）。
 * hookの差し戻しは応答の終わりに届くので区切りになる。別のセッションからの連絡は道具の合間にも
 * 届き、起動結果と本文の間に挟まりうるので、区切りにしない（Issue #2833）。
 */
const LAUNCH_SEARCH_STOP_KINDS = new Set([
  'userMessage',
  'agentMessage',
  'reasoning',
  'hookFeedback',
]);

/**
 * まだ本文を受け取っていないSkillツールの起動結果のうち、最も古いもののskill名
 * （issue #1968）。無ければ空文字。
 *
 * 他のツールと並列に呼ぶと、Skillの項目と本文の間に他のツールの項目が挟まる（issue #1971）。
 * 発言・応答に当たるまで遡り、その間の起動結果と本文（`skillContext`）を数える。本文は
 * 起動した順に1件ずつ届くため、起動のうち先頭から本文の件数分は受け取り済みとみなす。
 * 割り込みの通知など他の合成メッセージは、受け取り待ちの起動が無い限り巻き込まない。
 */
function launchedSkillName(items: readonly ChatItem[]): string {
  /** 遡った順（新しい順）の起動結果のskill名。 */
  const launches: string[] = [];
  let bodies = 0;
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (item === undefined || LAUNCH_SEARCH_STOP_KINDS.has(item.kind)) {
      break;
    }
    if (item.kind === 'skillContext') {
      bodies += 1;
      continue;
    }
    // 見出しは `describeTool` の `Skill: <名前>`。他のMCPツールの出力が同じ文面で始まっても拾わない
    if (
      item.kind === 'mcpToolCall' &&
      item.detail.startsWith('Skill') &&
      item.text.startsWith(SKILL_LAUNCH_PREFIX)
    ) {
      launches.push(item.text.slice(SKILL_LAUNCH_PREFIX.length).trim());
    }
  }
  return launches[launches.length - 1 - bodies] ?? '';
}

/** `--include-partial-messages` のデルタ。同じブロックへ書き足していく。 */
function applyPartial(state: ChatState, event: Record<string, unknown>): ChatState {
  const inner = rec(event['event']);
  // 子の会話の断片は取り込まない。本線の途中の項目と混ざるため。本文は完成ブロックで届く
  if (inner === undefined || isChildEvent(event)) {
    return state;
  }
  const type = str(inner['type']);

  if (type === 'message_stop') {
    return applyAbandonedBlocks(state, event);
  }

  // 断片の通知は message.id を持たない。ここで覚えて完成メッセージと同じ項目に積む
  if (type === 'message_start') {
    const message = rec(inner['message']);
    const id = str(message?.['id']);
    // `message.model`はAPIが応答したmodel（Issue #2016）。出力の前に届く。CLIが合成した
    // メッセージ（`<synthetic>`）は会話のmodelではないので使わない
    const model = str(message?.['model']);
    const isMainModel = model !== '' && model !== '<synthetic>';
    return {
      ...dropAbandonedItems(state),
      streamingMessageId: id === '' ? undefined : id,
      ...(isMainModel
        ? {
            observedModel: {
              model,
              effort: state.observedModel?.effort,
              source: 'messageStart' as const,
            },
          }
        : {}),
    };
  }

  if (type === 'content_block_start') {
    const block = rec(inner['content_block']);
    const kind = str(block?.['type']);
    if (block === undefined || (kind !== 'text' && kind !== 'thinking')) {
      return state;
    }
    return {
      ...state,
      busy: true,
      items: upsert(state.items, {
        id: partialId(state, inner, kind),
        kind: kind === 'thinking' ? 'reasoning' : 'agentMessage',
        text: str(block['text']) || str(block['thinking']),
        detail: '',
        status: undefined,
        turnId: undefined,
        diffs: [],
        searchResults: [],
      }),
    };
  }

  if (type !== 'content_block_delta') {
    return state;
  }
  const delta = rec(inner['delta']);
  const text = str(delta?.['text']) || str(delta?.['thinking']);
  if (text === '') {
    return state;
  }
  const kind = str(delta?.['type']) === 'thinking_delta' ? 'thinking' : 'text';
  const id = partialId(state, inner, kind);

  const index = state.items.findIndex((i) => i.id === id);
  const existing = state.items[index];
  if (index === -1 || existing === undefined) {
    return {
      ...state,
      busy: true,
      items: [
        ...state.items,
        {
          id,
          kind: kind === 'thinking' ? 'reasoning' : 'agentMessage',
          text,
          detail: '',
          status: undefined,
          turnId: undefined,
          diffs: [],
          searchResults: [],
        },
      ],
    };
  }

  const items = [...state.items];
  items[index] = { ...existing, text: existing.text + text };
  return { ...state, busy: true, items };
}

/**
 * キャッシュ読み取り分と初回書き込み分を足した入力トークン。どちらも無ければ undefined。
 */
function cachedInputTokensOf(usage: Record<string, unknown>): number | undefined {
  const cacheRead = num(usage['cache_read_input_tokens']);
  const cacheCreation = num(usage['cache_creation_input_tokens']);
  return cacheRead === undefined && cacheCreation === undefined
    ? undefined
    : (cacheRead ?? 0) + (cacheCreation ?? 0);
}

/**
 * `assistant` イベントの `usage` から、その応答を作ったAPI呼び出しの投入量を
 * コンテキスト使用量として読む（issue #1400）。
 *
 * `get_context_usage` はターン終了時にしか問い合わせないため、1ターンの中でtool呼び出しが
 * 続くと表示が前のターンの値のまま止まり、ターンの途中で発火したauto compactが低い値で
 * 起きたように見えていた。応答ごとの `usage` は1回のAPI呼び出し分なので、その投入量が
 * そのまま「いまコンテキストに載っている量」の近似になる。compact後の応答では投入量が
 * 減るため、表示も下がる。正確な値はターン終了時の `get_context_usage` で上書きする。
 *
 * subagentの応答（`parent_tool_use_id` あり）は別のコンテキストなので使わない。
 * `<synthetic>` 応答はモデル呼び出しを経ておらず `usage` が0で届くため使わない。
 * 上限は直前の値（`get_context_usage` が返したもの）を引き継ぐ。
 */
function contextFromAssistant(
  state: ChatState,
  event: Record<string, unknown>,
  message: Record<string, unknown> | undefined,
): ChatState['context'] {
  if (str(event['parent_tool_use_id']) !== '' || str(message?.['model']) === '<synthetic>') {
    return state.context;
  }
  const usage = rec(message?.['usage']);
  const inputTokens = num(usage?.['input_tokens']);
  if (usage === undefined || inputTokens === undefined) {
    return state.context;
  }
  const usedTokens = inputTokens + (cachedInputTokensOf(usage) ?? 0);
  if (usedTokens <= 0 || usedTokens === state.context?.usedTokens) {
    return state.context;
  }
  return (
    buildContextUsage(usedTokens, modelWindowOf(state.context), state.autoCompactLimit) ??
    state.context
  );
}

/**
 * ターンの終わり。`is_error` か `success` 以外のsubtypeは失敗として扱う。
 * ループ実行を止める判断に使うため、完了と区別して持つ。
 *
 * `result` フィールドにはそのターンのアシスタントの最終応答テキストが入る
 * （作業記録の成果行に使う。`turnEditedFiles` は tool_use から積み、失敗した編集を除いたものを使う）。
 */
function applyResult(state: ChatState, event: Record<string, unknown>): ChatState {
  const resultId = str(event['uuid']);
  const resultIds = state.claudeResultIds;
  if (resultId !== '' && resultIds?.has(resultId) === true) {
    return state;
  }
  const subtype = str(event['subtype']);
  const failed = event['is_error'] === true || (subtype !== '' && subtype !== 'success');
  const resultText = str(event['result']);
  const authFailed = failed && isAuthFailureText(resultText);
  // 取り込み待ちの指示が残っていれば、CLIはそれを次のターンとして続けて処理する
  // （Issue #2022）。応答中のままにし、待ち行列の次の指示を先に送らせない
  const continuing = state.held.length > 0;
  return {
    ...state,
    items: settleUnansweredCommands(state.items),
    busy: continuing,
    turnFailed: failed,
    // 認証の失敗は待っても解けない。上限と取り違えて自動再開・切替をしないよう理由を確定する。
    // それ以外の失敗は従来どおり理由を決め打ちしない（上限の判定はレート制限の通知に委ねる）
    turnFailureKind: authFailed ? 'other' : undefined,
    turnAuthFailed: authFailed,
    successfulTurnSeq:
      subtype === 'success' && !failed && !continuing ? state.turnCompletionSeq + 1 : undefined,
    turnResultText: resultText,
    turnTokens: readClaudeTurnTokens(event['usage']),
    abandonedBlocks: undefined,
    claudeResultIds: resultId === '' ? resultIds : new Set(resultIds).add(resultId),
    // ターンの結果が確定した（issue #939）。Codexの `turn/completed` に対応する
    turnCompletionSeq: continuing ? state.turnCompletionSeq : state.turnCompletionSeq + 1,
  };
}

/**
 * 失敗で終わった`result`の注記を会話へ足す（Issue #2639）。`state`は`result`を反映した後の状態。
 *
 * APIエラーや上限では、CLIが失敗の文言を応答の発言としても流すので、すでに画面に出ている。
 * 同じ文言が直近の発言にあれば足さない。`error_during_execution`のように発言を伴わない失敗は、
 * ここで足さないと「応答中…」が消えるだけになる。認証切れは専用の表示があるため足さない。
 */
export function appendResultFailureNotice(
  state: ChatState,
  event: Record<string, unknown>,
): ChatState {
  if (!state.turnFailed || state.turnAuthFailed === true) {
    return state;
  }
  const errors: unknown = event['errors'];
  const reason = (
    str(event['result']) || (Array.isArray(errors) ? str(errors[0] as unknown) : '')
  ).trim();
  const lastReply = [...state.items].reverse().find(
    (item) =>
      item.kind === 'agentMessage' ||
      item.kind === 'userMessage' ||
      // 差し戻しや連絡より前の応答は、今回の失敗を伝えたものではない（Issue #2833）
      CLI_INSERTED_KINDS.has(item.kind),
  );
  if (
    reason !== '' &&
    lastReply?.kind === 'agentMessage' &&
    lastReply.text.trim().includes(reason)
  ) {
    return state;
  }
  const id = str(event['uuid']) || `seq${state.turnCompletionSeq}`;
  return appendNotice(state, `turnFailed:${id}`, failureNoticeText({ message: reason }));
}

/**
 * 認証の失敗でターンが落ちたときにCLIが`result`へ入れる文言（Issue #2427）。
 * 2.1.351の本体の文字列から拾った。未ログイン・トークン切れ・取り消し・401を含む。
 */
const AUTH_FAILURE_PATTERN =
  /Please run \/login|Not logged in|Invalid API key|OAuth token (?:has expired|revoked)|Login expired|authentication_error|authentication_failed|API Error: 401\b/i;

/** 失敗したターンの結果の文言が認証の失敗を示すか。 */
export function isAuthFailureText(text: string): boolean {
  return AUTH_FAILURE_PATTERN.test(text);
}

/**
 * ターンが終わった時点でtool_resultが届いていないコマンドを`interrupted`にする（issue #1385）。
 *
 * 中断したターンでは、tool_useに対するtool_resultが届かないことがある。`running`のまま残すと、
 * 画面では実行中に見え続け、ゴール駆動ループの証拠台帳にも入らない。終了コードは無いため、
 * 証拠台帳では`unknown`として扱われ、`pass`にはならない。
 */
function settleUnansweredCommands(items: ChatItem[]): ChatItem[] {
  if (!items.some(isUnansweredCommand)) {
    return items;
  }
  return items.map((item) =>
    isUnansweredCommand(item) ? { ...item, status: 'interrupted' } : item,
  );
}

/**
 * 結果が届かないまま残る項目か。コマンドに加え、子（subagent）を起動したAgent・Taskの項目も
 * 閉じる。残すと子が進行中に見え続ける（Issue #2424）。
 *
 * Agent・Taskは親の会話で起動したものだけを閉じ、子の中で起動したもの（`parentToolUseId`付き）は
 * 閉じない。バックグラウンドの子は親のターンが終わった後も動くため、その中のAgentを止まったと
 * 見せてしまう。コマンドは子の中のものも従来どおり閉じる（issue #1385）。
 * コマンドとAgent・Task以外のtool（Readなど）は閉じない。
 */
function isUnansweredCommand(item: ChatItem): boolean {
  if (item.status !== 'running') {
    return false;
  }
  return (
    item.kind === 'commandExecution' ||
    (isClaudeAgentItem(item) && item.parentToolUseId === undefined)
  );
}

/**
 * 圧縮の境目。手動・自動どちらでも届く。
 *
 * 圧縮した位置を会話に残すのはこの通知の役目にする。成功したことは
 * `status` 通知でも判るが、両方で項目を作ると同じ圧縮が二重に並ぶ。
 * 実測した中身: `{trigger, pre_tokens, post_tokens, cumulative_dropped_tokens, ...}`。
 */
function applyCompactBoundary(state: ChatState, event: Record<string, unknown>): ChatState {
  const meta = rec(event['compact_metadata']) ?? {};
  return {
    ...state,
    items: upsert(
      state.items,
      compactionBoundaryItem({
        id: compactionEventId(event),
        trigger: meta['trigger'],
        tokensBefore: meta['pre_tokens'],
        tokensAfter: meta['post_tokens'],
      }),
    ),
  };
}

/**
 * 圧縮の進行と結果。実測した中身は `{status, compact_result, compact_error}` で、
 * `compact_result` は `success` か `failed`。
 *
 * 始まったことは `status: "compacting"` で判るので、それを項目にする。成功は
 * `compact_boundary` が受け持つので、ここでは失敗だけを項目にする。
 * 進行中と失敗を黙って捨てると「押したのに何も起きない」状態になる。
 */
function applyStatus(state: ChatState, event: Record<string, unknown>): ChatState {
  // 承認方法の変更。こちらから変えた場合も、TUIなど他の経路で変わった場合も届く
  const permissionMode = str(event['permissionMode']);
  if (permissionMode !== '') {
    // Plan modeの状態はこの通知を正とする。要求の成功だけを信じない
    return appendNotice(
      { ...state, planMode: permissionMode === 'plan', permissionMode },
      'settings:' + (str(event['uuid']) || permissionMode),
      '承認方法を ' + permissionMode + ' に変えました',
    );
  }

  // 圧縮の開始（issue #893）。CLI 2.1.227〜2.1.247 の実測では、圧縮を始めた時点で
  // `{"subtype":"status","status":"compacting"}` が届く。圧縮は数十秒かかることがあり、
  // これを捨てると完了（`compact_boundary`）か失敗（`compact_result: "failed"`）が
  // 届くまで画面に何も出ず、実行できていないように見える。
  //
  // 完了時にこの項目を消して1件へまとめることはしない。3つの通知はuuidがそれぞれ
  // 異なるうえ、「いつ始めて、いつ終わったか」は時系列として残っていた方が読める。
  if (str(event['status']) === 'compacting') {
    return {
      ...state,
      items: upsert(state.items, {
        id: compactionItemId(compactionEventId(event)),
        kind: 'contextCompactionStarted',
        text: '',
        detail: '',
        // 見出しが「会話を圧縮しています」なので、状態を重ねて出すと冗長になる
        status: undefined,
        turnId: undefined,
        diffs: [],
        searchResults: [],
      }),
    };
  }

  if (str(event['compact_result']) !== 'failed') {
    return state;
  }
  return {
    ...state,
    items: upsert(state.items, {
      id: compactionItemId(compactionEventId(event)),
      kind: 'contextCompaction',
      text: str(event['compact_error']) || '理由は判りません',
      detail: '',
      status: CLAUDE_FAILED_STATUS,
      turnId: undefined,
      diffs: [],
      searchResults: [],
    }),
  };
}

/** 圧縮の項目IDの元になる値。同じ通知が二度届いても項目が増えないよう uuid を使う。 */
function compactionEventId(event: Record<string, unknown>): string {
  return str(event['uuid']) || str(event['session_id']);
}

/**
 * バックグラウンドで走っているタスクの一覧（issue #33、design.md §14.23、Codex `/ps` 相当）。
 *
 * 実測（本issueの調査。`claude --print --input-format stream-json` を実際に起動し、
 * Bashツールを `run_in_background:true` で呼び出させて確認した）:
 * `{type:'system', subtype:'background_tasks_changed', tasks:[{task_id, task_type,
 * description}]}`。このイベントは一覧全体を毎回押し付けてくるため、差分ではなく置き換える
 * （`readCommandsChanged` と同じ考え方）。
 *
 * **`background_tasks` control requestで能動的に問い合わせても、実測では走っているタスクが
 * あるときでも空`{}`が返った**（2回実測、いずれも空）。このため一覧はこの通知だけを
 * 正として持つ（ポーリングはしない）。
 */
function applyBackgroundTasksChanged(state: ChatState, event: Record<string, unknown>): ChatState {
  const raw = event['tasks'];
  if (!Array.isArray(raw)) {
    return state;
  }
  const backgroundTerminals: BackgroundTerminalItem[] = [];
  for (const entry of raw) {
    const task = rec(entry);
    const id = str(task?.['task_id']);
    if (task === undefined || id === '') {
      continue;
    }
    backgroundTerminals.push({
      id,
      command: str(task['description']),
      // 実測ではこの通知に載っている間は常に走っている（`status`フィールド自体を持たない）。
      // CLIの語彙に合わせ `running` とする（`chatScript.ts` が既にCodexの `inProgress` と
      // 並べて扱っている値。issue #17）
      status: 'running',
      cwd: undefined,
      processId: undefined,
      taskType: strOrUndefined(task['task_type']),
      // `stop_task` が実際にタスクを止めることを実測で確認した（design.md §14.23）
      stoppable: true,
    });
  }
  return { ...state, backgroundTerminals };
}

/**
 * レート制限の状態。
 *
 * Claude CodeはCodexと違って消費率を返さないため、制限の種類とリセット時刻で示す。
 * 実測した中身: `{status, resetsAt, rateLimitType, overageStatus, isUsingOverage}`。
 */
function applyRateLimit(state: ChatState, event: Record<string, unknown>): ChatState {
  const info = rec(event['rate_limit_info']);
  if (info === undefined) {
    return state;
  }

  const status = str(info['status']);
  const resetAt = num(info['resetsAt']);
  const limitType = str(info['rateLimitType']);
  const confirmed =
    status === 'rejected' &&
    limitType !== '' &&
    resetAt !== undefined &&
    resetAt > 0 &&
    info['isUsingOverage'] !== true;
  return {
    ...state,
    usage: {
      usedPercent: state.usage?.usedPercent,
      resetsAt: resetAt ?? state.usage?.resetsAt,
      ...(confirmed ? { blockingResetAt: resetAt } : {}),
      limitLabel: limitLabelOf(limitType) ?? state.usage?.limitLabel,
      limited: status === '' ? state.usage?.limited : status !== 'allowed',
    },
  };
}

/**
 * 未知の種別はCLIの表記のまま出す。増えても表示が消えないようにするため。
 *
 * キーをunionで閉じるかを検討し、閉じないと決めた（Issue #649）。`five_hour` /
 * `seven_day` / `weekly` はこの関数の中にしか現れず、辞書の外にこの語彙で分岐する
 * コードが無い。unionを足してもtscが守る対象が増えない。
 */
function limitLabelOf(rateLimitType: string): string | undefined {
  if (rateLimitType === '') {
    return undefined;
  }
  const known: Record<string, string> = {
    five_hour: '5時間',
    seven_day: '週次',
    weekly: '週次',
  };
  return known[rateLimitType] ?? rateLimitType;
}

/**
 * 完成メッセージのブロックid。
 *
 * content配列の要素は `index` を持たないため、配列内の位置で区別する。
 * これを怠ると、1メッセージに複数のテキストがあるとき同じ項目に上書きされる。
 */
function blockId(
  message: Record<string, unknown> | undefined,
  position: number,
  kind: string,
): string {
  const base = str(message?.['id']) || 'assistant';
  return `${base}:${kind}:${position}`;
}

/**
 * 断片の項目id。
 *
 * 完成メッセージ（`assistant`）と同じ形にして、同じ項目へ上書きされるようにする。
 * イベントごとに変わる uuid を使うと断片の数だけ項目が増えてしまう。
 */
function partialId(state: ChatState, inner: Record<string, unknown>, kind: string): string {
  const index = num(inner['index']) ?? 0;
  // 先頭のブロックが完成すると`streamingMessageId`は消える。続きの番号なら同じメッセージの
  // ブロックなので、そのidで作る。固定の`assistant`で作ると、完成しなかった項目が残ったときに
  // 後のメッセージの断片が同じidになり、前の場所へ入る（Issue #2832）
  const completed = state.completedBlockOffset;
  const base =
    state.streamingMessageId ??
    (completed !== undefined && index >= completed.count ? completed.messageId : 'assistant');
  return `${base}:${kind}:${index}`;
}

/** 子の会話（subagent）の行か。 */
function isChildEvent(event: Record<string, unknown>): boolean {
  return str(event['parent_tool_use_id']) !== '';
}

/**
 * 応答が途中で切れたことを覚える（Issue #2832）。CLIは`message_stop`の行に、どのメッセージの
 * 何番目のブロックから捨てたかを付ける（CLI 2.1.354で実測）。項目はまだ消さない。やり直しも
 * 失敗したときは、途中までの本文を残すため。
 */
function applyAbandonedBlocks(state: ChatState, event: Record<string, unknown>): ChatState {
  const abandoned = rec(event['abandoned_blocks']);
  const messageId = str(abandoned?.['api_message_id']);
  const fromIndex = num(abandoned?.['from_block_index']);
  return messageId === '' || fromIndex === undefined
    ? state
    : { ...state, abandonedBlocks: { messageId, fromIndex } };
}

/**
 * 切れた応答の途中の項目を消す（Issue #2832）。やり直しの応答は頭から書き直され、切れた本文は
 * CLIの会話の記録にも残らない。
 */
function dropAbandonedItems(state: ChatState): ChatState {
  if (state.abandonedBlocks === undefined) {
    return state;
  }
  const abandoned = abandonedItemIds(state);
  return {
    ...state,
    items: state.items.filter((item) => !abandoned.has(item.id)),
    abandonedBlocks: undefined,
  };
}

/** 切れた応答の、やり直しの完成応答か。切れた本文の出し直しと、CLIが合成した失敗の文言は除く。 */
function isRetriedReply(state: ChatState, event: Record<string, unknown>): boolean {
  const message = rec(event['message']);
  const messageId = str(message?.['id']);
  return (
    state.abandonedBlocks !== undefined &&
    !isChildEvent(event) &&
    event['aborted'] !== true &&
    str(message?.['model']) !== '<synthetic>' &&
    messageId !== '' &&
    messageId !== state.abandonedBlocks.messageId
  );
}

/** CLIが捨てたブロックの、途中の項目のid。 */
function abandonedItemIds(state: ChatState): ReadonlySet<string> {
  const abandoned = state.abandonedBlocks;
  if (abandoned === undefined) {
    return new Set();
  }
  return new Set(
    state.items
      .map((item) => item.id)
      .filter((id) => {
        const [messageId, kind, index] = id.split(':');
        return (
          messageId === abandoned.messageId &&
          (kind === 'text' || kind === 'thinking') &&
          Number(index) >= abandoned.fromIndex
        );
      }),
  );
}

/**
 * ツール開始（tool_use）を積む。同じidの項目が既に終了していたら、再送された開始で
 * 戻さず既存の項目を丸ごと保つ（Issue #2424）。statusだけ保つと、tool_resultが入れた
 * 出力・画像・差分が消える。
 */
function upsertToolStart(items: readonly ChatItem[], item: ChatItem): ChatItem[] {
  const existing = items.find((i) => i.id === item.id);
  if (existing !== undefined && isFinishedItemStatus(existing.status)) {
    return items as ChatItem[];
  }
  return upsert(items, item);
}

function upsert(items: readonly ChatItem[], item: ChatItem): ChatItem[] {
  const index = items.findIndex((i) => i.id === item.id);
  if (index === -1) {
    return [...items, item];
  }
  const existing = items[index];
  const next = [...items];
  next[index] = {
    ...item,
    // デルタで積んだ本文を、本文が空の完成イベントで消さない
    text: item.text === '' && existing !== undefined ? existing.text : item.text,
  };
  return next;
}

/**
 * 完成応答を反映する。
 *
 * 通常は完成応答と`message_start`が同じmessage.idを持つため、`upsert`だけで足りる。
 * ただしmessage_startが欠落したとき、または両者のidが一致しないときは、断片が
 * `assistant:<kind>:<position>`またはmessage_start由来のidで残る。完成応答を別項目に
 * 追加せず、その断片を実際のmessage.idへ置き換える。
 *
 * `abandoned`は、切れた本文の出し直しを入れる相手。出し直しはidも位置も元と違うので
 * （`msg_cut_<元のid>`の0番目）、同じ種類の先頭へ入れる（Issue #2832）。
 */
function upsertCompletedBlock(
  items: readonly ChatItem[],
  streamingMessageId: string | undefined,
  abandoned: ReadonlySet<string>,
  item: ChatItem,
): ChatItem[] {
  if (items.some((existing) => existing.id === item.id)) {
    return upsert(items, item);
  }
  const position = item.id.slice(item.id.lastIndexOf(':') + 1);
  const kind = item.kind === 'reasoning' ? 'thinking' : 'text';
  const candidates = [streamingMessageId, 'assistant']
    .filter((base): base is string => base !== undefined)
    .map((base) => `${base}:${kind}:${position}`);
  const index = items.findIndex(
    (existing) =>
      candidates.includes(existing.id) ||
      (abandoned.has(existing.id) && existing.kind === item.kind),
  );
  if (index === -1) {
    return upsert(items, item);
  }
  const next = [...items];
  const existing = items[index];
  next[index] = {
    ...item,
    // デルタで積んだ本文を、本文が空の完成イベントで消さない
    text: item.text === '' && existing !== undefined ? existing.text : item.text,
  };
  return next;
}

function resultText(content: unknown): string {
  if (typeof content === 'string') {
    return content;
  }
  return list(content)
    .map((part) => (str(part['type']) === 'text' ? str(part['text']) : ''))
    .filter((text) => text !== '')
    .join('\n');
}

const str = (value: unknown): string => (typeof value === 'string' ? value : '');
const strOrUndefined = (value: unknown): string | undefined => {
  const s = str(value);
  return s === '' ? undefined : s;
};
const num = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;
const rec = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
const list = (value: unknown): Record<string, unknown>[] =>
  Array.isArray(value) ? value.map((v) => rec(v) ?? {}) : [];
