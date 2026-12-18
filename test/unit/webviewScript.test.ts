import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { chatScript } from '../../src/view/chatScript';
import { approvalLevelMeta } from '../../src/provider/approvalLevel';
import { controlPanelScript } from '../../src/view/controlPanelScript';
import { progressScript } from '../../src/view/progressScript';
import { progressStyles } from '../../src/view/progressStyles';
import { workflowScript } from '../../src/view/workflowScript';
import { workflowStyles } from '../../src/view/workflowStyles';

/**
 * Webviewのスクリプトはテンプレートリテラルの中身で、型検査もlintも効かない。
 * 壊れると画面が黙って動かなくなるため、構文だけは機械的に確かめる。
 *
 * `new Function` は本体を実行せず構文解析だけ行うので、`acquireVsCodeApi` などの
 * ブラウザ側APIが無い環境でも検査できる。
 */
const parses = (source: string): void => {
  new Function(source);
};

describe('chatScript', () => {
  it('構文として成立している', () => {
    expect(() => parses(chatScript('Codex', { mode: 'quickPick' }))).not.toThrow();
  });

  it('承認レベルのメタを注入してもスクリプトが壊れず、両プロバイダで同じ語彙になる', () => {
    const meta = JSON.stringify(approvalLevelMeta());
    for (const provider of ['codex', 'claude'] as const) {
      const source = chatScript(
        'Codex',
        { mode: 'quickPick' },
        false,
        ['ask', 'auto'],
        false,
        true,
        'ctrlEnter',
        meta,
        provider,
      );
      expect(() => parses(source)).not.toThrow();
      expect(source).toContain('全確認');
      // Shift+Tabは3段階を回す。生の承認方法を直接送る経路は残っていない
      expect(source).toContain("type: 'approvalLevel'");
      expect(source).not.toContain("type: 'config', key: 'approvalMode'");
    }
  });

  it('プロバイダ名を差し替えても壊れない', () => {
    expect(() =>
      parses(chatScript('Claude Code', { mode: 'command', commandName: 'code-review' })),
    ).not.toThrow();
  });

  it('showRewindを立てても構文として成立している（Claude Code画面のみ使う）', () => {
    expect(() =>
      parses(chatScript('Claude Code', { mode: 'command', commandName: 'code-review' }, true)),
    ).not.toThrow();
  });

  it('外周の枠色は、バックグラウンドターミナルが残っていれば黄になる（Issue #905）', () => {
    const source = chatScript('Codex', { mode: 'quickPick' });

    // 枠色の判定は1か所（applyBackgroundRunning）に集約し、状態更新とメッセージ受信の
    // 両方から呼ぶ。片方だけでクラスを付け外しすると、次の状態更新で消える。
    // セカンドオピニオンの実行中は条件に含めない（Issue #1244。統括ページの
    // backgroundRunning列は拡張側のChatStateから判定しており、webviewだけが知る
    // セカンドオピニオンの実行状態を含められないため、ここも条件を合わせた）
    expect(source).toContain('function applyBackgroundRunning(busy)');
    expect(source).toContain("'background-running', !busy && hasBackgroundTerminals");
    // secondOpinionRunningメッセージ自体（ボタンの二重起動防止）は残るが、
    // 枠色の判定用の変数代入は無くなっている
    expect(source).not.toContain('secondOpinionRunning = data.running');
    expect(source).not.toContain('let secondOpinionRunning');
    // 状態更新側も同じ関数を通る（旧実装のように条件式を直接書かない）
    expect(source).toContain('applyBackgroundRunning(!!state.busy);');
    expect(source).not.toContain("'background-running',\n      !state.busy &&");
  });

  it('showRewindを省略すると巻き戻しボタンを出さない（既定はfalse）', () => {
    const source = chatScript('Codex', { mode: 'quickPick' });
    expect(source).toContain('SHOW_REWIND = false');
  });

  it('showRewindを立てるとその値が埋め込まれる', () => {
    const source = chatScript('Claude Code', { mode: 'command', commandName: 'code-review' }, true);
    expect(source).toContain('SHOW_REWIND = true');
    expect(source).toContain("type: 'rewind'");
  });

  it('showTurnForkを省略すると既定でfalseが埋め込まれる（issue #333、design.md §14.61）', () => {
    const source = chatScript('Codex', { mode: 'quickPick' });
    expect(source).toContain('SHOW_TURN_FORK = false');
  });

  it('showTurnForkを立ててもスクリプトが構文として成立している', () => {
    expect(() =>
      parses(
        chatScript(
          'Claude Code',
          { mode: 'command', commandName: 'code-review' },
          true,
          [],
          false,
          true,
          'ctrlEnter',
          '{}',
          'claude',
          true,
        ),
      ),
    ).not.toThrow();
  });

  it('showTurnForkを立てるとその値が埋め込まれ、分岐ボタンの対象が発言自身のidになる', () => {
    const source = chatScript(
      'Claude Code',
      { mode: 'command', commandName: 'code-review' },
      true,
      [],
      false,
      true,
      'ctrlEnter',
      '{}',
      'claude',
      true,
    );
    expect(source).toContain('SHOW_TURN_FORK = true');
    // Claude Code画面は「押した発言自身」のidを対象にする（拡張機能がそのuuidから
    // transcriptで切る位置を引く、Issue #2210）。Codex画面は押した発言自身の
    // turnIdを `beforeTurnId` として渡す（Issue #1161）
    expect(source).toContain('if (SHOW_TURN_FORK) return item.id;');
    expect(source).toContain('return item.turnId;');
    expect(source).toContain("type: 'fork', turnId: node.forkTarget");
  });

  it('editResendの書き直し欄は、editResendResultで送れたと返ったときだけ閉じる（Issue #2210）', () => {
    const source = chatScript(
      'Claude Code',
      { mode: 'command', commandName: 'code-review' },
      true,
      [],
      false,
      true,
      'ctrlEnter',
      '{}',
      'claude',
      true,
    );
    const submit = source.slice(
      source.indexOf('function submitEdit(node)'),
      source.indexOf('function finishEditSubmit(ok)'),
    );
    // 送った時点では閉じない（止めた・失敗したときに本文が消えないように）
    expect(submit).toContain("type: 'editResend'");
    expect(submit).not.toContain('endEdit(node)');
    expect(source).toContain("data.type === 'editResendResult'");
    expect(source).toContain('finishEditSubmit(data.ok === true)');
  });

  it('脇道の質問（sideQuestion）とセカンドオピニオン（Issue #894）、ターン終了時の要約（endSummary、Issue #1473）の本文もMarkdown描画経路に載る（issue #332×#334、issue #340横断レビュー指摘）', () => {
    // chatScript.tsのuseMarkdown判定はvitestのnode環境では実行できない
    // （実VSCode webviewが無いため。design.md §14.60参照）ため、生成されたソースの
    // 判定条件に'sideQuestion'が含まれることを固定し、回帰（X1のMarkdown描画対象から
    // 脇道の質問が外れる）を検出する。実際に表・ネストしたリスト・引用として描画される
    // ことはdocs/manual-test.mdのU-32で手動確認する
    const source = chatScript('Claude Code', { mode: 'quickPick' });
    expect(source).toContain(
      [
        "(item.kind === 'userMessage' ||",
        "        item.kind === 'agentMessage' ||",
        "        item.kind === 'sideQuestion' ||",
        "        item.kind === 'secondOpinion' ||",
        "        item.kind === 'endSummary')",
      ].join('\n'),
    );
  });

  it('ワークフロー・Mission Control・進捗・引き継ぎのボタンがメッセージを送る', () => {
    const source = chatScript('Codex', { mode: 'quickPick' });

    for (const id of [
      'workflowMenu',
      'teamWorkflow',
      'workflowView',
      'missionControl',
      'openProgress',
      'handoffToNewSession',
    ]) {
      expect(source).toContain(`el('${id}')`);
      expect(source).toContain(`type: '${id}'`);
    }
  });

  it('ワークフローのボタンは応答中も無効化しない（issue #250）', () => {
    // 送信中に落とす要素は state.busy を見て disabled を立てている。
    // ワークフローは会話と独立した操作なので、その一覧に入っていないことを確かめる。
    const source = chatScript('Codex', { mode: 'quickPick' });

    expect(source).not.toContain("el('workflowMenu').disabled");
  });

  it('三点メニューは表示可能な側へ開き、表示可能な高さでスクロールする', () => {
    const source = chatScript('Codex', { mode: 'quickPick' });

    expect(source).toContain('function positionOverflowMenu()');
    expect(source).toContain('const above = Math.max(0, rect.top - gap)');
    expect(source).toContain('const below = Math.max(0, window.innerHeight - rect.bottom - gap)');
    expect(source).toContain('composerOverflowMenu.style.maxHeight');
  });

  it('showInputModeHintsを省略すると !/# の案内を出さない（既定はfalse、issue #5/#6）', () => {
    const source = chatScript('Codex', { mode: 'quickPick' });
    expect(source).toContain('SHOW_INPUT_MODE_HINTS = false');
  });

  it('showInputModeHintsを立てるとその値が埋め込まれる（Claude Code画面のみ使う）', () => {
    const source = chatScript(
      'Claude Code',
      { mode: 'command', commandName: 'code-review' },
      true,
      [],
      true,
    );
    expect(() => parses(source)).not.toThrow();
    expect(source).toContain('SHOW_INPUT_MODE_HINTS = true');
    expect(source).toContain('inputModeHint');
  });

  it('文字列リテラルが改行で分断されていない', () => {
    // テンプレートリテラル内に `\n` と書くと実際の改行に展開され、
    // 文字列リテラルが途中で切れて構文エラーになる。
    const lines = chatScript('Codex', { mode: 'quickPick' }).split('\n');
    const broken = lines.filter((line) => (line.match(/'/g)?.length ?? 0) % 2 === 1);
    expect(broken).toEqual([]);
  });

  it('テンプレートリテラルを閉じる文字が混ざっていない', () => {
    // スクリプトはテンプレートリテラルの中身。バッククォートや ${ } の展開が
    // 紛れ込むと、そこでリテラルが切れて別物になる
    const source = chatScript('Codex', { mode: 'quickPick' });
    expect(source.includes('`')).toBe(false);
    expect(/\$\{/.test(source)).toBe(false);
  });

  it('Web検索結果のクリックはホストへopenUrlを送るだけで、動的な文字列をHTMLへ組み込まない（issue #18）', () => {
    const source = chatScript('Codex', { mode: 'quickPick' });
    expect(source).toContain("type: 'openUrl'");
    // タイトル・URLはtextContentで入れる（innerHTML系を使うとHTMLとして解釈されうる）
    expect(source.includes('innerHTML')).toBe(false);
    expect(source.includes('outerHTML')).toBe(false);
    expect(source.includes('insertAdjacentHTML')).toBe(false);
  });

  it('追加クレジット（issue #204）: 上限到達時にフッターから/usage-creditsを送る導線を含む', () => {
    const source = chatScript('Claude Code', { mode: 'command', commandName: 'code-review' });
    expect(source).toContain('usageCreditsLimited');
    expect(source).toContain('formatExtraUsage');
    expect(source).toContain("type: 'usageCreditsRequest'");
  });

  it('デバッグログ（issue #205）: 設定行の導線がopenDebugLog/debugCommandを送る', () => {
    const source = chatScript('Claude Code', { mode: 'command', commandName: 'code-review' });
    expect(source).toContain("type: 'openDebugLog'");
    expect(source).toContain("type: 'debugCommand'");
  });

  it('sendOnを省略すると既定のctrlEnterが埋め込まれる（issue #288）', () => {
    const source = chatScript('Codex', { mode: 'quickPick' });
    expect(source).toContain('SEND_ON = "ctrlEnter"');
  });

  it('sendOnを指定するとその値が埋め込まれる（issue #288）', () => {
    const source = chatScript('Codex', { mode: 'quickPick' }, false, [], false, true, 'enter');
    expect(() => parses(source)).not.toThrow();
    expect(source).toContain('SEND_ON = "enter"');
  });

  it('IME変換の追跡とdecideSendKeyActionの呼び出しを配線している（issue #288）', () => {
    const source = chatScript('Codex', { mode: 'quickPick' });
    expect(source).toContain('compositionstart');
    expect(source).toContain('compositionend');
    expect(source).toContain('decideSendKeyAction(');
  });

  it('入力欄の履歴移動はキャレットが端にあるときだけ発火する（issue #698）', () => {
    const source = chatScript('Codex', { mode: 'quickPick' });
    expect(() => parses(source)).not.toThrow();
    // 行頭ではなく入力全体の先頭・末尾で判定する（1行目の途中で押しても履歴へ飛ばない）
    expect(source).toContain('function atInputStart(input)');
    expect(source).toContain('function atInputEnd(input)');
    expect(source).toContain('input.selectionStart === 0 && input.selectionEnd === 0');
    // 行単位の旧判定は残さない（残ると列位置を見ない経路が復活する）
    expect(source).not.toContain('atFirstLine');
    expect(source).not.toContain('atLastLine');
    // 連続で押している間はキャレットが末尾でも履歴をたどり続ける
    expect(source).toContain('navigable || atInputStart(input)');
    expect(source).toContain('navigable || atInputEnd(input)');
    expect(source).toContain('historyNavigating = true');
  });

  it('セッション累計のトークン数（issue #294）: state.sessionTokensがフッターへ出る配線がある', () => {
    const source = chatScript('Codex', { mode: 'quickPick' });
    expect(source).toContain('formatSessionTokens');
    expect(source).toContain('state.sessionTokens');
    // 値が数値で届いていない間は枠ごと出さない（0や-を出さない。受入基準）
    expect(source).toContain("typeof tokens !== 'number'");
  });

  it('セッション累計のトークン数: Claude Codeのコスト表示（formatSessionCost）と共存する', () => {
    // 既存のコスト表示のロジックを壊していないことを、両方の関数が揃って残っていることで
    // 機械的に確かめる（issue #294のやらないこと「コスト表示を作り変えない」）
    const source = chatScript('Claude Code', { mode: 'command', commandName: 'code-review' });
    expect(source).toContain('function formatSessionCost(cost)');
    expect(source).toContain('function formatSessionTokens(tokens)');
  });

  it(
    'LOOP_STOP_LABELはLoopStopReasonの全メンバーを網羅している' +
      '（画面に生の識別子が出た再発防止。`src/loop/loopController.ts`の`LoopStopReason`を' +
      '真として読み取り、そこに理由を足してchatScript.tsのLOOP_STOP_LABELを足し忘れると' +
      'このテストが落ちる）',
    () => {
      const loopControllerSource = readFileSync(
        path.resolve(__dirname, '../../src/loop/loopController.ts'),
        'utf8',
      );
      const typeStart = loopControllerSource.indexOf('export type LoopStopReason =');
      expect(typeStart).toBeGreaterThan(0);
      const typeEndOffset = loopControllerSource.indexOf(';', typeStart);
      expect(typeEndOffset).toBeGreaterThan(typeStart);
      const typeBody = loopControllerSource.slice(typeStart, typeEndOffset);

      // 値ごとにJSDocコメントが挟まる複数行のstring literal union。コメント本文にも
      // 他の値の名前（例: `stalled`の説明中に出てくる`taskStopped`）が登場するため、
      // 行頭が`| '...'`の形になっている行だけを拾う（コメント行は`|`から始まらない）
      const allStopReasons = [...typeBody.matchAll(/^\s*\|\s*'(\w+)'/gm)].map((m) => m[1]);
      // 範囲・抽出に失敗すると0件になりうる。0件だと後続のSet同士のtoEqualが
      // 空集合同士で素通りしてしまうため、ここで空でないことを先に固定する
      expect(allStopReasons.length).toBeGreaterThan(0);

      const source = chatScript('Codex', { mode: 'quickPick' });
      const labelMatch = source.match(/const LOOP_STOP_LABEL = \{([\s\S]*?)\n {2}\};/);
      expect(labelMatch).not.toBeNull();
      const body = labelMatch?.[1] ?? '';
      const labelKeys = [...body.matchAll(/^\s*(\w+):/gm)].map((m) => m[1]);
      expect(new Set(labelKeys)).toEqual(new Set(allStopReasons));
    },
  );

  it(
    'KIND_LABELとKIND_TITLEが同じ語彙を持つ' +
      '（appserver/transcriptMarkdown.tsのJSDocが「chatScript.tsのKIND_LABELと語彙を' +
      '揃えてある」と書いているが、実際にずれてMarkdown書き出しの見出しが英語の' +
      '識別子になっていた）',
    () => {
      // この2つは片方が型で、もう片方が実装という関係ではない。どちらも手書きの
      // 辞書で、ChatItem.kindはstring型（未知の種類も捨てない方針）のため
      // 突き合わせる相手の型が無い。片方に足してもう片方に足し忘れる事故だけを
      // 捕まえる
      const markdownSource = readFileSync(
        path.resolve(__dirname, '../../src/appserver/transcriptMarkdown.ts'),
        'utf8',
      );
      const titleStart = markdownSource.indexOf('const KIND_TITLE');
      expect(titleStart).toBeGreaterThan(0);
      const titleEnd = markdownSource.indexOf('};', titleStart);
      expect(titleEnd).toBeGreaterThan(titleStart);
      const titleBody = markdownSource.slice(titleStart, titleEnd);
      const titleKeys = [...titleBody.matchAll(/^\s*(\w+):/gm)].map((m) => m[1]);
      expect(titleKeys.length).toBeGreaterThan(0);

      const source = chatScript('Codex', { mode: 'quickPick' });
      const labelMatch = source.match(/const KIND_LABEL = \{([\s\S]*?)\n {2}\};/);
      expect(labelMatch).not.toBeNull();
      const body = labelMatch?.[1] ?? '';
      const labelKeys = [...body.matchAll(/^\s*(\w+):/gm)].map((m) => m[1]);
      expect(labelKeys.length).toBeGreaterThan(0);

      // agentMessageだけはKIND_TITLE側に無い。見出しが呼び出し側の渡すagentLabel
      // （Codex / Claude Code）で決まるためで、意図的な除外（transcriptMarkdown.tsの
      // JSDocに明記されている）
      expect(new Set(labelKeys)).toEqual(new Set([...titleKeys, 'agentMessage']));
    },
  );

  it(
    'createDiff内のkindLabelはFileDiffKindの全値を網羅している' +
      '（テンプレートリテラルの中にあり型検査が届かない。フォールバック（|| diff.kind）が' +
      '効くため、キーを足し忘れても緑のまま画面に生の識別子が出る。Issue #668）',
    () => {
      const chatStateSource = readFileSync(
        path.resolve(__dirname, '../../src/appserver/chatState.ts'),
        'utf8',
      );
      const typeStart = chatStateSource.indexOf('export type FileDiffKind =');
      expect(typeStart).toBeGreaterThan(0);
      // 1行で書かれたstring literal union。LOOP_STOP_LABELテストの
      // /^\s*\|\s*'(\w+)'/gm（行頭が | の行だけを拾う）をこの型へ掛けると0件になる
      // （実測済み）。宣言行だけを範囲にして、行頭を要求せずに拾う
      const declLineEnd = chatStateSource.indexOf('\n', typeStart);
      expect(declLineEnd).toBeGreaterThan(typeStart);
      const typeBody = chatStateSource.slice(typeStart, declLineEnd);
      const allDiffKinds = [...typeBody.matchAll(/'(\w+)'/g)].map((m) => m[1]);
      // 抽出に失敗すると0件になり、後続のSet同士のtoEqualが空集合同士で素通りする
      expect(allDiffKinds.length).toBeGreaterThan(0);

      const source = chatScript('Codex', { mode: 'quickPick' });
      const labelMatch = source.match(/const kindLabel = \{([^}]*)\}/);
      expect(labelMatch).not.toBeNull();
      const body = labelMatch?.[1] ?? '';
      // こちらも1行に3キーが並ぶ。他の表と同じ /^\s*(\w+):/gm を掛けると先頭の1件しか
      // 拾えない（実測済み）
      const labelKeys = [...body.matchAll(/(\w+):/g)].map((m) => m[1]);
      expect(labelKeys.length).toBeGreaterThan(0);
      expect(new Set(labelKeys)).toEqual(new Set(allDiffKinds));
    },
  );

  describe('ツール出力の既定折りたたみ（issue #679）', () => {
    const source = chatScript('Codex', { mode: 'quickPick' });

    it('構文として成立している', () => {
      expect(() => parses(source)).not.toThrow();
    });

    it('対象7kindがFOLD_KINDSに揃っている', () => {
      const match = source.match(/const FOLD_KINDS = new Set\(\[([\s\S]*?)\]\);/);
      expect(match).not.toBeNull();
      const body = match?.[1] ?? '';
      const kinds = [...body.matchAll(/'(\w+)'/g)].map((m) => m[1]);
      expect(new Set(kinds)).toEqual(
        new Set([
          'commandExecution',
          'reasoning',
          'mcpToolCall',
          'subAgentActivity',
          'collabAgentToolCall',
          'autoApprovalReview',
          'fileRead',
        ]),
      );
    });

    it('SKILL.md本文（skillContext）は会話に描画しない（issue #1968）', () => {
      expect(source).toContain("const HIDDEN_KINDS = new Set(['skillContext']);");
      expect(source).toContain('if (HIDDEN_KINDS.has(item.kind)) continue;');
    });

    it('fold対象は<details>要素として生成される', () => {
      expect(source).toContain("body = document.createElement('details')");
      expect(source).toContain("body.className = 'body-fold'");
      expect(source).toContain("bodySummary = document.createElement('summary')");
    });

    it('20行超で末尾だけ表示する旧ロジック（MAX_VISIBLE_LINES）は無い', () => {
      expect(source).not.toContain('MAX_VISIBLE_LINES');
    });

    it('展開ボタン（expand）は無く、<details>標準の開閉に統一されている', () => {
      expect(source).not.toContain('expand.addEventListener');
      expect(source).not.toContain('node.expand');
    });

    it('summary文言は行数、reasoningは要約文で組み立てる', () => {
      expect(source).toContain('出力を表示');
      expect(source).toContain('summaryLabel = text');
    });

    it('コピーは畳んだ状態でも全文（node.fullText）を対象にする', () => {
      expect(source).toContain('node.fullText');
    });
  });

  describe('本文の行長（issue #713）', () => {
    const source = chatScript('Codex', { mode: 'quickPick' });

    it('生テキストで出す本文に plain クラスを付ける', () => {
      // CSSは本文が '.body' 自身に載っているかを見分けられない。renderBody が印を付ける
      const body = source.slice(source.indexOf('function renderBody'));
      expect(body).toContain("node.body.classList.toggle('plain', !useMarkdown)");
    });
  });

  describe('ツール実行の成否の色分け（issue #715）', () => {
    const source = chatScript('Codex', { mode: 'quickPick' });

    /** `const <name> = { ... }` のキーを取り出す。 */
    const keysOf = (name: string): string[] => {
      const start = source.indexOf(`const ${name} = {`);
      expect(start, `${name} が見つからない`).toBeGreaterThan(-1);
      const block = source.slice(start, source.indexOf('};', start));
      return [...block.matchAll(/^\s+([A-Za-z]+):/gmu)].map((m) => m[1]!);
    };

    it('見出しへ状態のクラスを付ける', () => {
      const update = source.slice(source.indexOf('function updateNode'));
      expect(update).toContain('statusClassOf(item.status)');
      expect(update).toContain('node.wrap.classList.toggle(name, name === statusClass)');
    });

    it('終了コードで失敗したコマンドとClaude Codeのエラーを失敗の色にする（Issue #2583）', () => {
      // webviewへ出る文字列から表と関数を切り出して、そのまま実行する
      const table = source.slice(source.indexOf('const STATUS_CLASS = {'));
      const tableSrc = table.slice(0, table.indexOf('};') + 2);
      const fn = source.slice(source.indexOf('function statusClassOf'));
      const fnSrc = fn.slice(0, fn.indexOf('\n  }\n') + 4);
      const statusClassOf = new Function(`${tableSrc}\n${fnSrc}\nreturn statusClassOf;`)() as (
        status: string | undefined,
      ) => string | undefined;
      for (const failed of ['exit 1', 'exit 127', 'exit -1', 'エラー', 'failed']) {
        expect(statusClassOf(failed), failed).toBe('status-failed');
      }
      // Codexの成功したコマンドは exit 0 になる。成功に色を付けない
      for (const plain of ['exit 0', 'completed', undefined, '', 'exit', 'exit 1x']) {
        expect(statusClassOf(plain), String(plain)).toBeUndefined();
      }
      expect(statusClassOf('running')).toBe('status-running');
    });

    it('プロファイルの会話の使用率を、状態と取得時刻つきで出す（Issue #2427）', () => {
      const fn = source.slice(source.indexOf('function formatProfileUsage'));
      const fnSrc = fn.slice(0, fn.indexOf('\n  }\n') + 4);
      const format = new Function(`${fnSrc}\nreturn formatProfileUsage;`)() as (
        view: unknown,
      ) => string;
      expect(format(undefined)).toBe('');
      expect(format({ name: '試用', status: 'loginRequired' })).toBe(
        'プロファイル「試用」 要ログイン',
      );
      expect(format({ name: '試用', status: 'deleted' })).toBe('プロファイル「試用」 削除済み');
      expect(format({ name: '試用', status: 'unavailable' })).toBe(
        'プロファイル「試用」 使用率を取得中',
      );
      // 取得に失敗したら、古い値の代わりに取得できないことを出す（Codex。Issue #2427）
      expect(format({ name: '試用', status: 'failed' })).toBe(
        'プロファイル「試用」 使用率を取得できません',
      );
      const readAt = Date.now() - 5 * 60_000;
      expect(format({ name: '試用', status: 'ok', fiveHourPct: 16.4, weeklyPct: 23, readAt })).toBe(
        'プロファイル「試用」 5時間16%・週23%（5分前）',
      );
    });

    it('状態のラベルと色の割り当てが食い違っていない', () => {
      // ラベルを足したのに色を割り当て忘れる、を防ぐ。成否でない5つだけが対象外
      // （cancelled は利用者が止めた結果であり失敗ではない。Issue #940。
      // note はAdvisorが指摘なしで終わった周にも付くため、色を当てると blocker が埋もれる。
      // issue #1009）
      const uncolored = ['completed', 'approved', 'interacted', 'cancelled', 'note'];
      const expected = keysOf('STATUS_LABEL').filter((key) => !uncolored.includes(key));
      expect(keysOf('STATUS_CLASS').sort()).toEqual(expected.sort());
    });

    it('付け外しの対象がクラス名の一覧と一致する', () => {
      // 一覧から漏れたクラスは、状態が変わっても消えずに残る
      const names = new Set([...source.matchAll(/'(status-[a-z]+)'/gu)].map((m) => m[1]!));
      const listed = source.slice(source.indexOf('const STATUS_CLASS_NAMES'));
      for (const name of names) {
        expect(listed.slice(0, listed.indexOf(';'))).toContain(name);
      }
    });
  });

  describe('見出しの種別アイコン（issue #714）', () => {
    const source = chatScript('Codex', { mode: 'quickPick' });

    /** `const <name> = {` から `};` までのキーを取り出す。 */
    const keysOf = (name: string): string[] => {
      const start = source.indexOf(`const ${name} = {`);
      expect(start, `${name} が見つからない`).toBeGreaterThan(-1);
      const block = source.slice(start, source.indexOf('};', start));
      return [...block.matchAll(/^\s+([A-Za-z]+):/gmu)].map((m) => m[1]!);
    };

    it('見出しの先頭へアイコンを差し込む', () => {
      const create = source.slice(source.indexOf('function createNode'));
      expect(create).toContain('createKindIcon(kindClass)');
      expect(create).toContain("iconWrap.className = 'head-icon'");
      // 操作ボタンを右端へ押し付けるため、ラベル側にもクラスが要る
      expect(create).toContain("label.className = 'head-label'");
    });

    it('SVGはDOM APIで組み、innerHTMLを使わない', () => {
      // エージェントの出力を扱う画面なので、HTML文字列の流し込み経路を増やさない
      expect(source).toContain("document.createElementNS(SVG_NS, 'svg')");
      expect(source).toContain("document.createElementNS(SVG_NS, 'path')");
      expect(source.includes('innerHTML')).toBe(false);
    });

    it('色を見出しから継ぐ（テーマと状態の色分けに追随する）', () => {
      const icon = source.slice(source.indexOf('function createKindIcon'));
      expect(icon.slice(0, icon.indexOf('\n  }'))).toContain("'stroke', 'currentColor'");
    });

    it('種別の4種すべてに図案がある', () => {
      // CLASS_OF が返す値のどれかに図案が無いと、その種別だけアイコンが出ない
      const classOf = source.slice(source.indexOf('const CLASS_OF = {'));
      const values = new Set(
        [...classOf.slice(0, classOf.indexOf('};')).matchAll(/:\s*'([a-z]+)'/gu)].map((m) => m[1]!),
      );
      expect(values.size).toBeGreaterThan(0);
      expect(keysOf('KIND_ICON_PATHS').sort()).toEqual([...values].sort());
    });
  });

  describe('コードブロックの構文強調（issue #717）', () => {
    const source = chatScript('Codex', { mode: 'quickPick' });

    it('トークナイザを埋め込んでいる', () => {
      // 実装は highlight.ts の HIGHLIGHT_SOURCE。差し込み忘れると highlightCode が未定義になる
      expect(source).toContain('function highlightCode(lang, code)');
    });

    it('分類した断片をspanで包んで組み立てる', () => {
      const create = source.slice(source.indexOf('function createCodeBlock'));
      const body = create.slice(0, create.indexOf('\n  }'));
      expect(body).toContain('highlightCode(token.lang, token.code)');
      expect(body).toContain("span.className = 'tok-' + piece.type");
      // 地の文はspanを作らずテキストノードのまま入れる
      expect(body).toContain('document.createTextNode(piece.value)');
    });

    it('コピー・挿入・開くは着色前のコードを渡す', () => {
      const create = source.slice(source.indexOf('function createCodeBlock'));
      const body = create.slice(0, create.indexOf('\n  }'));
      expect(body).toContain('navigator.clipboard.writeText(token.code)');
      expect(body).toContain("type: 'insertCode', code: token.code");
      expect(body).toContain("type: 'openCodeFile', code: token.code");
      // 組み立てたDOMからコードを読み直す形にすると、着色の切れ目が混ざる余地ができる
      expect(body.includes('code.textContent')).toBe(false);
    });
  });

  describe('AskUserQuestionの選択UI（issue #696）', () => {
    const source = chatScript('Claude Code', { mode: 'command', commandName: 'code-review' });

    it('選択肢に加えて自由記述（その他）の入力欄を出す', () => {
      const field = source.slice(source.indexOf('function buildAskUserQuestionField'));
      expect(field).toContain("otherLabel.textContent = 'その他'");
      expect(field).toContain("other.type = 'text'");
      expect(field).toContain("other.className = 'other'");
    });

    it('その他はmultiSelectに合わせてcheckbox/radioを切り替える', () => {
      expect(source).toContain("otherPick.type = question.multiSelect ? 'checkbox' : 'radio'");
    });

    it('その他が空欄（空白のみを含む）なら回答に数えない（未回答として送信が止まる）', () => {
      const field = source.slice(source.indexOf('function buildAskUserQuestionField'));
      expect(field).toContain('const free = other.value.trim();');
      expect(field).toContain("if (free !== '') picked.push(free);");
    });
  });

  describe('質問カードの使い回しとラジオグループの分離（issue #1186）', () => {
    const source = chatScript('Codex', { mode: 'quickPick' });
    // 関数の中だけを見る（末尾まで取ると他の関数の記述を拾い、否定の検査が空振りする）
    const start = source.indexOf('function renderPrompts');
    const renderPrompts = source.slice(start, source.indexOf('\n  function ', start + 1));

    it('関数の本体を切り出せている（陽性対照）', () => {
      expect(renderPrompts).toContain('function renderPrompts(prompts)');
      expect(renderPrompts).toContain("const box = el('prompts');");
      // 次の関数まででちゃんと切れている（切り出しに失敗して全文になっていない）
      expect(renderPrompts).not.toContain('function defaultLabel');
    });

    it('既存カードはrequestIdで引き当て、作り直さない', () => {
      // 回答前の入力はDOMだけが持つ。質問が1件増減しただけで作り直すと、
      // 残る質問の未送信の本文・選択まで消える
      expect(renderPrompts).toContain('card.dataset.requestId !== undefined');
      expect(renderPrompts).toContain('existing.get(id)');
      expect(renderPrompts).toContain('created.dataset.requestId = id;');
    });

    it('一覧から消えた要求のカードだけを外す', () => {
      expect(renderPrompts).toContain('for (const card of existing.values()) card.remove();');
      // 一括で作り直す旧実装（顔ぶれのキー比較 + replaceChildren）へ戻っていない
      expect(renderPrompts).not.toContain('box.replaceChildren()');
      expect(source).not.toContain('box.dataset.key');
    });

    it('位置がずれたカードだけを動かす', () => {
      // 並べ直しのために全部を付け替えると、入力中の欄からフォーカスが外れる
      expect(renderPrompts).toContain('if (box.children[index] !== card)');
    });

    it('選択肢のグループ名をrequestIdでscopeする', () => {
      // 別カードが同じfield.idを持つと、nameの衝突で片方の選択が解除される
      expect(source).toContain("const name = 'prompt-' + String(requestId) + '-' + field.id;");
      expect(source).toContain('function buildOptions(requestId, box, field, options, readers)');
      expect(source).toContain('buildField(prompt.requestId, field, readers, errorSetters)');
    });
  });

  describe('MCPフォームの制約を送信前に見る（issue #1188）', () => {
    const source = chatScript('Codex', { mode: 'quickPick' });
    // 関数の中だけを見る（末尾まで取ると他の関数の記述を拾い、否定の検査が空振りする）
    const start = source.indexOf('  function renderPrompt(prompt)');
    const renderPrompt = source.slice(start, source.indexOf('\n  function ', start + 1));
    const checkStart = source.indexOf('  function promptFieldError(field, given)');
    const promptFieldError = source.slice(
      checkStart,
      source.indexOf('\n  function ', checkStart + 1),
    );

    it('関数の本体を切り出せている（陽性対照）', () => {
      expect(renderPrompt).toContain('function renderPrompt(prompt)');
      expect(renderPrompt).not.toContain('function promptErrors');
      expect(promptFieldError).toContain('function promptFieldError(field, given)');
      expect(promptFieldError).not.toContain('function buildField');
    });

    it('必須・数値・整数・範囲をホスト側と同じ規則で見る', () => {
      expect(promptFieldError).toContain("return field.required ? '必須項目です' : '';");
      expect(promptFieldError).toContain('!Number.isFinite(value)');
      expect(promptFieldError).toContain("'数値を入力してください'");
      expect(promptFieldError).toContain('field.integer && !Number.isInteger(value)');
      expect(promptFieldError).toContain("'整数を入力してください'");
      expect(promptFieldError).toContain(
        "typeof field.minimum === 'number' && value < field.minimum",
      );
      expect(promptFieldError).toContain(
        "typeof field.maximum === 'number' && value > field.maximum",
      );
    });

    it('制約に反する回答は送らず、ボタンも無効化しない', () => {
      // 送ってしまうとカードが消え、同じフォームで直せない
      expect(renderPrompt).toContain('const errors = promptErrors(prompt.fields || [], values);');
      expect(renderPrompt).toContain('if (Object.keys(errors).length > 0) {');
      expect(renderPrompt).toContain('applyErrors(errors);');
      // 検証より先にボタンを無効化すると、止めたあと押せないまま残る
      expect(renderPrompt.indexOf('const errors = promptErrors(')).toBeLessThan(
        renderPrompt.indexOf('(b.disabled = true)'),
      );
    });

    it('項目名が __proto__ でも理由を落とさない', () => {
      // 項目名はMCPサーバが決める。素のオブジェクトへの代入は握り潰される
      const errorsStart = source.indexOf('  function promptErrors(fields, values)');
      const promptErrors = source.slice(
        errorsStart,
        source.indexOf('\n  function ', errorsStart + 1),
      );
      expect(promptErrors).toContain('function promptErrors(fields, values)');
      expect(promptErrors).toContain('return Object.fromEntries(errors);');
      expect(promptErrors).not.toContain('errors[field.id] = message');
      expect(renderPrompt).toContain('const errorSetters = new Map();');
    });

    it('差し戻された理由はカードを作り直さずに載せ替える', () => {
      const renderStart = source.indexOf('function renderPrompts');
      const renderPrompts = source.slice(
        renderStart,
        source.indexOf('\n  function ', renderStart + 1),
      );
      expect(renderPrompts).toContain('card.applyPromptErrors(prompt.errors)');
      expect(renderPrompts).not.toContain('box.replaceChildren()');
      // 差し戻しで押せなくなったままにしない
      expect(renderPrompt).toContain('(b.disabled = false)');
    });

    it('理由は項目ごとに出し、数値欄へはスキーマの制約を渡す', () => {
      expect(source).toContain("error.className = 'field-error';");
      expect(source).toContain('errorSetters.set(field.id, (message) => {');
      expect(source).toContain("if (field.integer) input.step = '1';");
      expect(source).toContain(
        "if (typeof field.minimum === 'number') input.min = String(field.minimum);",
      );
      expect(source).toContain(
        "if (typeof field.maximum === 'number') input.max = String(field.maximum);",
      );
    });
  });
});

describe('controlPanelScript', () => {
  it('構文として成立している', () => {
    expect(() => parses(controlPanelScript(JSON.stringify(approvalLevelMeta())))).not.toThrow();
  });

  it('承認レベルのメタを注入してもスクリプトが壊れない', () => {
    const source = controlPanelScript(JSON.stringify(approvalLevelMeta()));
    expect(() => parses(source)).not.toThrow();
    // 表示名の定義元は src/provider/approvalLevel.ts。ここへ書き写していないことを、
    // 注入された値が実際に含まれることで確かめる
    expect(source).toContain('全確認');
    expect(source).toContain("type: 'updateApprovalLevel'");
  });

  it('承認レベルをラジオから読み書きする（issue #744）', () => {
    const source = controlPanelScript(JSON.stringify(approvalLevelMeta()));
    // <select>のvalue代入ではなく、ラジオのcheckedを立てる形になっていること
    expect(source).toContain('input[type="radio"]');
    expect(source).toContain('input.checked = checked');
    // 「カスタム」という選択肢を足す作りは無くなっている（どれも選ばれていない状態で表す）
    expect(source).not.toContain('カスタム（詳細で個別に指定）');
    expect(source).toContain('承認の詳細で個別に指定されています');
    // プロバイダごとに変わる実効値だけはメタから入れる（HTML側に埋めると片方が嘘になる）
    expect(source).toContain('.levelOption-effective');
    expect(source).toContain('meta.effective[provider]');
  });

  it('一覧の空・取得失敗の表示が共通のヘルパーを通る（issue #745）', () => {
    const source = controlPanelScript(JSON.stringify(approvalLevelMeta()));

    // 母数は、セクションごとに散らばっていた旧い書き方（p.className = 'xxxEmpty' など）。
    // 先に、この正規表現が旧い書き方を拾えることを確かめてから0件を主張する
    const legacy = /className = '\w+(Empty|Error)'/;
    expect(legacy.test("p.className = 'mcpEmpty';"), '検査の正規表現が旧い書き方を拾えない').toBe(
      true,
    );
    expect(source).not.toMatch(legacy);

    // 置き換え先が実際に使われていること（0件になっただけ、を弾く）
    expect(source.match(/appendState\(container, 'empty'/g)?.length ?? 0).toBeGreaterThan(0);
    expect(source.match(/appendError\(container,/g)?.length ?? 0).toBeGreaterThan(0);
    expect(source).toContain("appendState(container, 'loading'");

    // DOMはDOM APIで組む（このリポジトリの方針。innerHTML系は使わない）
    expect(source).toContain('createElementNS');
    expect(source).not.toContain('innerHTML');
  });

  it('取得に失敗した一覧から再試行できる（issue #745）', () => {
    const source = controlPanelScript(JSON.stringify(approvalLevelMeta()));
    expect(source).toContain("type: 'retrySection'");

    // どのセクションを読み直すかは SECTION_CONTAINERS から逆引きする。
    // 描画関数へsectionIdを配って回る作りだと、渡し忘れた1つだけ再試行できなくなる
    expect(source).toContain('SECTION_OF_CONTAINER');
    const build = source.match(
      /const SECTION_OF_CONTAINER = \{\};[\s\S]*?SECTION_OF_CONTAINER\[containerId\] = sectionId;/,
    );
    expect(build, 'SECTION_OF_CONTAINER が SECTION_CONTAINERS から導かれていない').not.toBeNull();
    expect(build?.[0]).toContain('SECTION_CONTAINERS[sectionId]');
  });

  it('セクションを開いたときにtoggleSectionをホストへ送る（issue #225）', () => {
    const source = controlPanelScript(JSON.stringify(approvalLevelMeta()));
    expect(source).toContain("type: 'toggleSection'");
  });

  it('開閉状態をprovider選択と同じvscode.setStateへ保存する（issue #225）', () => {
    const source = controlPanelScript(JSON.stringify(approvalLevelMeta()));
    expect(source).toContain('openSections');
    // setStateは呼び出しごとに丸ごと置き換わるため、providerとopenSectionsを
    // 必ず同時に書く1箇所（saveState）にまとまっていることを確かめる
    expect(source.match(/vscode\.setState\(/g)?.length).toBe(1);
  });

  it(
    'ホストからのopenSectionメッセージを受けてセクションを展開する（issue #227、' +
      'toggleSectionとは逆向きのホスト→webview経路）',
    () => {
      const source = controlPanelScript(JSON.stringify(approvalLevelMeta()));
      expect(source).toContain("event.data.type === 'openSection'");
      // 新しく取得ロジックを重複させず、既存のtoggleイベント（details.open代入）へ
      // 合流させる実装になっていることを確かめる
      expect(source).toContain('details.open = true');
    },
  );

  it(
    'importDetailKindLabelはImportItemDetailGroupのkindの全メンバーを網羅している' +
      '（画面に生の識別子が出た再発防止。`src/provider/import.ts`の' +
      '`ImportItemDetailGroup.kind`を真として読み取る）',
    () => {
      const importSource = readFileSync(
        path.resolve(__dirname, '../../src/provider/import.ts'),
        'utf8',
      );
      const interfaceStart = importSource.indexOf('export interface ImportItemDetailGroup');
      expect(interfaceStart).toBeGreaterThan(0);
      // 同じファイルには別のunion（ImportItemType。'AGENTS_MD'など大文字の値）もあるため、
      // ImportItemDetailGroup内のkindプロパティの範囲だけへ絞って抽出する
      const kindStart = importSource.indexOf('kind:', interfaceStart);
      expect(kindStart).toBeGreaterThan(interfaceStart);
      const kindEnd = importSource.indexOf(';', kindStart);
      expect(kindEnd).toBeGreaterThan(kindStart);
      const kindBody = importSource.slice(kindStart, kindEnd);
      const allKinds = [...kindBody.matchAll(/'(\w+)'/g)]
        .map((m) => m[1])
        .filter((k): k is string => k !== undefined);
      expect(allKinds.length).toBeGreaterThan(0);
      // 範囲の切り出しに失敗してImportItemType（大文字の値）が混ざっていないことも確かめる
      for (const kind of allKinds) {
        expect(kind).not.toBe(kind.toUpperCase());
      }

      const source = controlPanelScript(JSON.stringify(approvalLevelMeta()));
      const labelMatch = source.match(
        /function importDetailKindLabel\(kind\) \{\s*const labels = \{([\s\S]*?)\n {4}\};/,
      );
      expect(labelMatch).not.toBeNull();
      const body = labelMatch?.[1] ?? '';
      const labelKeys = [...body.matchAll(/^\s*(\w+):/gm)].map((m) => m[1]);
      expect(new Set(labelKeys)).toEqual(new Set(allKinds));
    },
  );

  it(
    'formatProvides内のlabelOfと索き用の固定配列がPluginProvidesのプロパティを網羅している' +
      '（画面に生の識別子・undefinedが出た再発防止。labelOfにフォールバックが無いため、' +
      '固定配列に足してlabelOfへ足し忘れると画面にundefinedが出る。' +
      '`src/provider/plugins.ts`の`PluginProvides`を真として読み取る）',
    () => {
      const pluginsSource = readFileSync(
        path.resolve(__dirname, '../../src/provider/plugins.ts'),
        'utf8',
      );
      const interfaceStart = pluginsSource.indexOf('export interface PluginProvides');
      expect(interfaceStart).toBeGreaterThan(0);
      const interfaceEnd = pluginsSource.indexOf('}', interfaceStart);
      expect(interfaceEnd).toBeGreaterThan(interfaceStart);
      const interfaceBody = pluginsSource.slice(interfaceStart, interfaceEnd);
      const allProps = [...interfaceBody.matchAll(/^\s*(\w+):/gm)].map((m) => m[1]);
      expect(allProps.length).toBeGreaterThan(0);

      const source = controlPanelScript(JSON.stringify(approvalLevelMeta()));
      const labelOfMatch = source.match(/const labelOf = \{([^}]*)\};/);
      expect(labelOfMatch).not.toBeNull();
      const labelOfKeys = [...(labelOfMatch?.[1] ?? '').matchAll(/(\w+):/g)].map((m) => m[1]);

      const arrayMatch = source.match(/for \(const key of \[([^\]]*)\]\)/);
      expect(arrayMatch).not.toBeNull();
      const arrayKeys = [...(arrayMatch?.[1] ?? '').matchAll(/'(\w+)'/g)].map((m) => m[1]);

      expect(new Set(labelOfKeys)).toEqual(new Set(allProps));
      expect(new Set(arrayKeys)).toEqual(new Set(allProps));
    },
  );
});

describe('workflowScript のグラフの現在地表示（issue #753）', () => {
  it('スクロール位置から可視範囲の割合を出す', () => {
    const source = workflowScript();
    // 陽性対照: 帯を引き直す関数がある（綴り違いで空振りしていない）
    expect(source).toContain('function updateGraphViewport()');
    expect(source).toContain("window_.style.left = (wrap.scrollLeft / total) * 100 + '%';");
    expect(source).toContain("window_.style.width = (visible / total) * 100 + '%';");
  });

  it('全体表示のときと横スクロールが無いときは隠す', () => {
    const source = workflowScript();
    expect(source).toContain(
      "zoomMode === 'fit' || total <= 0 || visible <= 0 || total - visible < 1",
    );
    expect(source).toContain('bar.hidden = true;');
  });

  it('スクロールは次のフレームまでまとめる', () => {
    const source = workflowScript();
    expect(source).toContain('requestAnimationFrame');
    expect(source).toContain("el('graphWrap').addEventListener('scroll', scheduleGraphViewport);");
    // 二重に予約しない
    expect(source).toContain('if (viewportFrame !== 0) return;');
  });
});

describe('workflowScript のカンバンバッジからの状態別強調（issue #752、issue #1037）', () => {
  it('バッジはボタンで、押下状態を aria-pressed で持つ', () => {
    const source = workflowScript();
    // 陽性対照: バッジを作る関数がある（綴り違いで空振りしていない）
    expect(source).toContain('function kanbanBadge(bucket, count)');
    expect(source).toContain("text(\n      'button',");
    expect(source).toContain("button.setAttribute('aria-pressed'");
    expect(source).toContain("button.type = 'button';");
  });

  it('押すとトグルし、0件のバッジは押せない', () => {
    const source = workflowScript();
    expect(source).toContain('kanbanHighlight = kanbanHighlight === bucket ? undefined : bucket;');
    expect(source).toContain('button.disabled = count === 0;');
  });

  it('該当しないノードは消さずに淡くする', () => {
    const source = workflowScript();
    expect(source).toContain("' dimmed'");
    expect(workflowStyles()).toContain('.wf-node.dimmed');
  });

  it('バケットの分類はWebview側で振り分け直さない', () => {
    const source = workflowScript();
    // 拡張機能側が付けた kanbanBucket をそのまま使う（Issue #104の再発防止）
    expect(source).toContain('task.kanbanBucket !== kanbanHighlight');
    expect(source).not.toContain("state === 'failed' || state === 'blocked'");
  });

  it('強調中のバケットが0件になったら解除する', () => {
    const source = workflowScript();
    expect(source).toContain('kanbanHighlight = undefined;');
    expect(source).toContain('!(kanban[kanbanHighlight] > 0)');
  });

  it('強調はバッジ・グラフ・表をまとめて引き直す（issue #1037）', () => {
    const source = workflowScript();
    // 関数の本体ごと照合する。`renderTable(currentSnapshot);` はこの関数の外にもあるので、
    // 部分文字列を個別に見るだけでは「表を引き直していない」実装でも通ってしまう
    expect(source).toContain(
      [
        '  function applyKanbanHighlight() {',
        '    renderKanban(currentKanban);',
        '    if (currentSnapshot && currentLayout) {',
        '      renderGraph(currentSnapshot, currentLayout);',
        '    }',
        '    if (currentSnapshot) {',
        '      renderTable(currentSnapshot);',
        '    }',
        '  }',
      ].join('\n'),
    );
    // バッジの押下と解除ボタンの両方が同じ経路を通る
    expect(source).toContain(
      'kanbanHighlight = kanbanHighlight === bucket ? undefined : bucket;\n      applyKanbanHighlight();',
    );
  });

  it('集計が無いrunでは強調を残さない（issue #1037）', () => {
    const source = workflowScript();
    // バッジも解除ボタンも出ない状態で強調が残ると、表の行だけが強調されたまま解除できない
    expect(source).toContain(['    if (!kanban) {', '      box.hidden = true;'].join('\n'));
    expect(source).toContain(
      ['      kanbanHighlight = undefined;', '      announcedKanbanHighlight = undefined;'].join(
        '\n',
      ),
    );
  });

  it('表は行を消さず、対象行へクラスと視覚非表示テキストを付ける（issue #1037）', () => {
    const source = workflowScript();
    expect(source).toContain(
      'const isHighlighted = kanbanHighlight !== undefined && task.kanbanBucket === kanbanHighlight;',
    );
    expect(source).toContain("el2('tr', 'task-row' + (isHighlighted ? ' highlighted' : ''))");
    expect(source).toContain("'sr-only'");
    // 表は正の強調だけで、対象外の行は薄くしない（9列の淡色化は可読性を損なう）
    expect(workflowStyles()).toContain('#taskTable tr.task-row.highlighted td');
    expect(workflowStyles()).not.toContain('#taskTable tr.task-row.dimmed');
    expect(workflowStyles()).toContain('.sr-only');
  });

  it('強調中は適用範囲と件数を出し、解除ボタンを添える（issue #1037）', () => {
    const source = workflowScript();
    // 陽性対照: 強調中表示を引き直す関数がある
    expect(source).toContain('function renderKanbanHighlightStatus(kanban)');
    expect(source).toContain("el('kanbanHighlightStatus')");
    expect(source).toContain('を強調中（依存グラフと一覧の両方。他の行・ノードは消えていません）');
    expect(source).toContain("el('kanbanHighlightClearBtn').addEventListener('click', () => {");
  });

  it('バッジ群はグループ化し、通知は可視の欄と分けた live region へ入れる（issue #1037）', () => {
    // workflowView.ts は vscode に依存するため import せず、HTMLの雛形をソースから読む
    const viewSource = readFileSync(
      path.resolve(__dirname, '../../src/view/workflowView.ts'),
      'utf8',
    );
    expect(viewSource).toContain('id="kanbanBadgeGroup"');
    expect(viewSource).toContain('role="group"');
    expect(viewSource).toContain('id="kanbanHighlightStatus"');
    expect(viewSource).toContain('id="kanbanHighlightClearBtn"');
    // 解除すると可視の欄は hidden になり読み上げられないため、通知は別の要素が持つ
    expect(viewSource).toContain(
      '<div id="kanbanHighlightLive" class="sr-only" aria-live="polite">',
    );
    expect(viewSource).not.toContain('class="kanban-highlight-status" aria-live="polite"');
  });

  it('解除と自動解除も通知し、同じ内容は繰り返し読み上げない（issue #1037）', () => {
    const source = workflowScript();
    expect(source).toContain("el('kanbanHighlightLive').textContent");
    expect(source).toContain('状態別の強調を解除しました。全てのタスクを表示しています。');
    // 状態が届くたびの再描画で同じ文言を書き直さない
    expect(source).toContain('if (announcedKanbanHighlight === kanbanHighlight) {');
  });
});

describe('workflowScript の全体進捗バー（issue #754）', () => {
  it('区画の集計は拡張機能側の結果をそのまま当てる', () => {
    const source = workflowScript();
    // 陽性対照: 区画を描く関数がある（綴り違いで空振りしていない）
    expect(source).toContain('function renderProgressBar(progress, segments)');
    // Webview側で状態を数え直さない（Issue #104の再発防止と同じ方針）
    // 1通の`feed`メッセージの中の`state`から受け取る（Issue #1272）
    expect(source).toContain('s.progressSegments');
    expect(source).not.toContain('counts.failed + counts.blocked');
  });

  it('件数が0の区画は隠す', () => {
    const source = workflowScript();
    expect(source).toContain('element.hidden = true;');
    expect(source).toContain("element.style.width = '0%';");
  });

  it('区切り線は2つ目以降の区画にだけ付ける', () => {
    const source = workflowScript();
    // 隣接セレクタだと、件数0で隠した区画も兄弟として残り先頭に線が付く
    expect(source).toContain("(isFirst ? '' : ' divided')");
    expect(workflowStyles()).toContain('#progressBar .fill.divided');
    expect(workflowStyles()).not.toContain('#progressBar .fill + .fill');
  });

  it('完了率の数字は従来どおり出す', () => {
    const source = workflowScript();
    expect(source).toContain("el('progressPercent').textContent = progress.percentDone + '%';");
  });

  it('色を読めなくても内訳が分かるよう読み上げ用の文字を持つ', () => {
    const source = workflowScript();
    expect(source).toContain("setAttribute(\n      'aria-label',");
    expect(source).toContain('SEGMENT_LABEL');
  });
});

describe('workflowStyles', () => {
  // Issue #280: 一覧のバッジはグラフのノード枠と同じ配色を使う。どちらか片方だけ
  // 色を足して図と一覧が食い違う事故を機械的に防ぐ
  it('状態ごとのバッジの色を定義している', () => {
    const styles = workflowStyles();
    for (const state of [
      'running',
      'waitingApproval',
      'waitingReply',
      'blocked',
      'done',
      'merging',
      'failed',
    ]) {
      expect(styles).toContain('.state-pill.state-' + state);
    }
    expect(styles).toContain('--wf-state-color');
  });

  it('オーケストレーター欄のスタイルを定義している（design.md §16.23、Issue #326）', () => {
    const styles = workflowStyles();
    expect(styles).toContain('#orchestrator');
    expect(styles).toContain('.orch-summary');
    expect(styles).toContain('.orch-unread');
  });

  it('辺の強調と矢印の色を定義している（Issue #282）', () => {
    const styles = workflowStyles();
    expect(styles).toContain('.wf-edge.related');
    expect(styles).toContain('.wf-edge.faded');
    expect(styles).toContain('.wf-arrow-head');
  });

  it('バッジの色にグラフのノード枠と同じ変数を使う', () => {
    const styles = workflowStyles();
    for (const color of [
      '--vscode-charts-blue',
      '--vscode-charts-yellow',
      '--vscode-charts-green',
      '--vscode-errorForeground',
    ]) {
      expect(styles).toContain(color);
    }
  });

  it('実行中は赤、失敗は紫で示す（チャットとMission Controlにそろえる。Issue #2573）', () => {
    const styles = workflowStyles();
    expect(styles).toMatch(/\.seg-active \{ background-color: var\(--vscode-charts-red\)/u);
    expect(styles).toMatch(
      /\.wf-node\.state-running \.wf-node-rect \{ stroke: var\(--vscode-charts-red\)/u,
    );
    expect(styles).toMatch(
      /\.state-pill\.state-running \{ --wf-state-color: var\(--vscode-charts-red\)/u,
    );
    expect(styles).toMatch(
      /\.wf-node\.state-failed \.wf-node-rect \{ stroke: var\(--vscode-charts-purple\)/u,
    );
    expect(styles).toMatch(
      /\.state-pill\.state-failed \{ --wf-state-color: var\(--vscode-charts-purple\)/u,
    );
    expect(styles).toMatch(/\.wf-mark-failed \{ stroke: var\(--vscode-charts-purple\)/u);
    const kanbanSource = readFileSync(
      path.resolve(__dirname, '../../src/view/taskRunKanbanView.ts'),
      'utf8',
    );
    expect(kanbanSource).toContain(
      '.card.running { border-left: 4px solid var(--vscode-charts-red); }',
    );
    expect(kanbanSource).toContain(
      '.tr-node.running .tr-node-rect { stroke: var(--vscode-charts-red);',
    );
    // 既定のサイバー外装が実行中を水色（--agent-neon-1）で上書きしない（Issue #2578）
    expect(kanbanSource).toMatch(
      /body\.skin-cyber \.card\.running \{ border-left-color: var\(--vscode-charts-red\);/u,
    );
    expect(kanbanSource).toMatch(
      /body\.skin-cyber \.card\.running \.card-title::before[^{]*\{[^}]*background: var\(--vscode-charts-red\)/u,
    );
    expect(kanbanSource).toContain(
      'body.skin-cyber .tr-node.running .tr-node-rect { stroke: var(--vscode-charts-red); }',
    );
    // 注意はサイバー外装でもピンク（--agent-neon-3）ではなく黄にして、実行中の赤と分ける（Issue #2581）
    expect(kanbanSource).toMatch(
      /body\.skin-cyber \.card\.attention \{ border-left-color: var\(--vscode-charts-yellow\);/u,
    );
    expect(kanbanSource).toMatch(
      /body\.skin-cyber \.card\.attention \.card-title::before \{ background: var\(--vscode-charts-yellow\);/u,
    );
    expect(kanbanSource).toContain(
      'body.skin-cyber .tr-node.attention .tr-node-rect { stroke: var(--vscode-charts-yellow); }',
    );
    expect(kanbanSource).toMatch(
      /body\.skin-cyber\.has-attention::before \{[^}]*linear-gradient\(to right, transparent, var\(--vscode-charts-yellow\), transparent\)/u,
    );
  });
});

describe('workflowScript', () => {
  it('構文として成立している', () => {
    expect(() => parses(workflowScript())).not.toThrow();
  });

  it('文字列リテラルが改行で分断されていない', () => {
    const lines = workflowScript().split('\n');
    const broken = lines.filter((line) => (line.match(/'/g)?.length ?? 0) % 2 === 1);
    expect(broken).toEqual([]);
  });

  it('テンプレートリテラルを閉じる文字が混ざっていない', () => {
    const source = workflowScript();
    expect(source.includes('`')).toBe(false);
    expect(/\$\{/.test(source)).toBe(false);
  });

  it(
    'FAILURE_LABELはTaskFailureReasonの全kindを網羅している' +
      '（Issue #579横断レビュー指摘。`src/orchestrator/runState.ts`の`TaskFailureReason`を' +
      '真として読み取り、そこにkindを足してworkflowScript.tsのFAILURE_LABELを足し忘れると' +
      'このテストが落ちる。ハードコードの配列と付き合わせる形だと、kindを足す側で配列も' +
      'ラベルも両方忘れたときにすり抜ける（コーディネーターレビュー指摘）ため、' +
      '配列自体を持たずrunState.tsから毎回抽出する）',
    () => {
      const runStateSource = readFileSync(
        path.resolve(__dirname, '../../src/orchestrator/runState.ts'),
        'utf8',
      );
      // `TaskFailureReason`の定義範囲だけを切り出す。同じ`| { readonly kind: '...' }`という
      // 形は`AutoResumeOutcome`など他のdiscriminated unionにも登場するため、範囲を切らずに
      // ファイル全体からkindを拾うと母数が混ざる。
      //
      // **ここに母数の件数を書かない。**以前は「ファイル全体で何件、内訳はいくつといくつ」
      // と書いてあったが、実測と合わなくなっていた（`AutoResumeOutcome`の`resumed`は
      // この正規表現の形をしておらず、そもそも拾われない）。書き写した数字は、型に値が
      // 足されたときにも正規表現が変わったときにも腐る。母数を知りたいときは、この
      // 正規表現を実際にファイル全体へ流して数えること。
      const typeStart = runStateSource.indexOf('export type TaskFailureReason =');
      expect(typeStart).toBeGreaterThan(0);
      const typeEndOffset = runStateSource.indexOf('};', typeStart);
      expect(typeEndOffset).toBeGreaterThan(typeStart);
      const typeBody = runStateSource.slice(typeStart, typeEndOffset);

      const allFailureKinds = [...typeBody.matchAll(/\{ readonly kind: '(\w+)'/g)].map((m) => m[1]);

      // 範囲の切り出しに失敗すると0件になりうる。0件だと後続の検査（forループ・空集合同士の
      // Set一致）が何も検査しないまま素通りしてしまうため、件数そのものを先に主張して固定する
      // （Issue #1663で`superseded`を足して17種）。kindを足すときはこの数字も直すことになり、
      // それは意図した変更として差分に出る。
      expect(allFailureKinds).toHaveLength(17);
      // 範囲を切らずに拾うと`AutoResumeOutcome`のkindが混ざる。正規表現を緩めて範囲チェックが
      // 効かなくなったときに、これらが入っていないことで検出する。`resumed`だけは現状の
      // 正規表現では拾われない形（この行の一覧に残してあるのは、書き方が揃えられたときに
      // 検査が効くようにするため）。
      const autoResumeOutcomeKinds = [
        'nothingToResume',
        'blockedByOtherFailure',
        'blockedByAllowGate',
        'resumed',
      ];
      for (const kind of autoResumeOutcomeKinds) {
        expect(allFailureKinds).not.toContain(kind);
      }

      const source = workflowScript();
      const failureLabelMatch = source.match(/const FAILURE_LABEL = \{([\s\S]*?)\n {2}\};/);
      expect(failureLabelMatch).not.toBeNull();
      const body = failureLabelMatch?.[1] ?? '';
      for (const kind of allFailureKinds) {
        expect(body).toMatch(new RegExp(`\\b${kind}:\\s*'`));
      }
      const labelKeys = [...body.matchAll(/^\s*(\w+):/gm)].map((m) => m[1]);
      expect(new Set(labelKeys)).toEqual(new Set(allFailureKinds));
    },
  );

  it('オーケストレーター欄が1行の指示を送り、会話を開く導線を持つ（design.md §16.23、Issue #326）', () => {
    const source = workflowScript();
    expect(source).toContain("type: 'orchestratorSend'");
    expect(source).toContain("type: 'orchestratorReveal'");
    expect(source).toContain("el('orchSendBtn')");
    expect(source).toContain("el('orchOpenBtn')");
    // 要約の押下でも会話を開く
    expect(source).toContain("el('orchSummary').addEventListener");
  });

  it('オーケストレーター欄は応答の全文をDOMへ入れず、要約だけをtextContentで挿入する', () => {
    const source = workflowScript();
    expect(source).toContain('orch.lastResponseSummary');
    // 応答本文はスナップショットに無い。名前で参照していないことを機械的に固定する
    expect(source).not.toContain('lastResponseText');
    expect(source).not.toContain('innerHTML');
  });

  it('セッションを開けていないrunでは入力欄と会話を開くを無効にする', () => {
    const source = workflowScript();
    expect(source).toContain('orch.available');
    expect(source).toContain('利用できません');
  });

  it('オーケストレーター欄に応答なし・立て直し中と立て直した回数を出す（Issue #1513）', () => {
    const source = workflowScript();
    expect(source).toContain('orch.health');
    expect(source).toContain('応答なし');
    expect(source).toContain('立て直し中');
    expect(source).toContain('orch.respawnCount');
    expect(source).toContain('立て直し ');
    // 応答中は最後の変化からの経過時間を出す（1秒ごとの再描画で進める）
    expect(source).toContain('orch.lastActivityAt');
    expect(source).toContain('最後の変化から');
    expect(source).toContain('data-active-since');
  });

  it('未読の印を出す（design.md §16.23「人が最後に見てから応答が増えていれば」）', () => {
    const source = workflowScript();
    expect(source).toContain('orch.unreadCount');
    expect(source).toContain("el('orchUnread')");
  });

  it('ask_userの回答待ちを描き、選択ボタンで答えを送る（design.md §16.33、Issue #583）', () => {
    const source = workflowScript();
    expect(source).toContain("el('orchAskUser')");
    expect(source).toContain('snapshot.pendingAskUser');
    expect(source).toContain("type: 'answerAskUser'");
    expect(source).toContain('choiceIndex');
    // 質問文は外部（エージェント）由来の文字列なので、この関数もinnerHTMLは使わない
    expect(source).toContain("text('div', 'orch-ask-user-question', pending.question)");
  });

  it(
    'ask_userの答え済み・配送待ちの間はボタンを出さない（二重回答の防止。design.md §16.33、' +
      'レビュー指摘: busy中の回答が失われる穴の修正）',
    () => {
      const source = workflowScript();
      expect(source).toContain('pending.answered');
    },
  );

  it('グラフの描画幅を拡張機能へ伝える（段の折り返し用）', () => {
    const source = workflowScript();
    expect(source).toContain("type: 'viewport'");
    expect(source).toContain('ResizeObserver');
  });

  it('グラフのズーム操作を配線している（拡大・縮小・全体表示）', () => {
    const source = workflowScript();
    expect(source).toContain("el('graphZoomInBtn')");
    expect(source).toContain("el('graphZoomOutBtn')");
    expect(source).toContain("el('graphZoomFitBtn')");
  });

  it('依存の辺を矢印付きの曲線で描く（Issue #282）', () => {
    const source = workflowScript();
    expect(source).toContain('marker-end');
    expect(source).toContain("svgEl('defs')");
    // 直線ではなくpathのベジェで描く（line要素は状態の記号に使うため残る）
    expect(source).toContain("' C '");
    expect(source).toContain('d: edgePath(');
  });

  it('選択中のタスクに繋がる辺だけを強調する（Issue #282）', () => {
    const source = workflowScript();
    expect(source).toContain("' related'");
    expect(source).toContain("' faded'");
  });

  it('タスク一覧の状態に状態ごとのクラスを付ける（Issue #280）', () => {
    const source = workflowScript();
    expect(source).toContain("'state-pill state-' + task.state");
  });

  it('続きを試せる失敗かつセッションが生きているタスクにだけ「続ける」を出す（Issue #284、#891）', () => {
    const source = workflowScript();
    expect(source).toContain("'続ける'");
    expect(source).toContain("type: 'continueTask'");
    // 続きを試せる失敗（回数切れ・停滞・撤退の申告・Advisorの指摘・時間切れ）に限る。
    // それ以外の失敗や、リロード後（セッションが無い）のタスクには出さない。拡張機能側の
    // 同じ集合は runState.ts の isResumableFailure にあり、両者は揃えて直す
    // （design.md §14.79、issue #957）
    expect(source).toContain(
      "const resumableKinds = ['maxReached', 'stalled', 'escalated', 'advised', 'conflicted', 'timedOut']",
    );
    expect(source).toContain('resumableKinds.includes(task.failure.kind)');
    expect(source).toContain('task.hasLiveSession === true');
  });

  it('マージ解決中バッジは承認待ちとLLM作業中を区別する（Issue #413 PR4）', () => {
    const source = workflowScript();
    // 出し分けの本体（mergeResolutionBadgeLabel）が承認待ちフラグを見ていること
    expect(source).toContain('task.mergeResolutionWaitingApproval');
    expect(source).toContain('マージ解決中（承認待ち）');
    expect(source).toContain("'マージ解決中'");
    // mergeResolutionBadgeLabel(task) の呼び出しは3箇所（SVGバッジ・タイトル属性・
    // テーブルのhint）。関数定義を残したまま特定の呼び出し1箇所だけを固定文字列
    // （'マージ解決中'）へ差し戻す退行は、関数名や文言だけをtoContainで見ていると
    // 検出できない（レビュー指摘）。呼び出し文脈を含む断片で個別に固定する
    expect(source).toContain('badge.textContent = mergeResolutionBadgeLabel(task);');
    expect(source).toContain(
      "(task.mergeResolutionActive ? ' ・ ' + mergeResolutionBadgeLabel(task) : '')",
    );
    expect(source).toContain("text('span', 'hint', '（' + mergeResolutionBadgeLabel(task) + '）')");
    // 出現回数そのものも固定する（関数定義1箇所＋呼び出し3箇所＝4）。上の3つの断片が
    // 同じ1箇所を重複して数えていないことの担保
    const occurrenceCount = (source.match(/mergeResolutionBadgeLabel\(task\)/g) ?? []).length;
    expect(occurrenceCount).toBe(4);
  });

  it('動的な値をHTMLへ文字列結合しない（innerHTML/outerHTMLを使わない）', () => {
    // design.md §16.8「画面に出す動的な文字列は必ずテキストノードとして挿入する」。
    // innerHTML系のAPIを使わないことをここで機械的に固定しておく
    // （実際のDOM組み立てはtextContent/createElement系のみで行う）
    const source = workflowScript();
    expect(source.includes('innerHTML')).toBe(false);
    expect(source.includes('outerHTML')).toBe(false);
    expect(source.includes('insertAdjacentHTML')).toBe(false);
  });

  it(
    'STATE_LABELはTASK_STATESの全状態を網羅している' +
      '（画面に生の識別子が出た再発防止。`src/orchestrator/runState.ts`の`TASK_STATES`を' +
      '真として読み取り、そこに状態を足してworkflowScript.tsのSTATE_LABELを足し忘れると' +
      'このテストが落ちる）',
    () => {
      const runStateSource = readFileSync(
        path.resolve(__dirname, '../../src/orchestrator/runState.ts'),
        'utf8',
      );
      // union型ではなく`as const`の配列リテラルなので、kindの正規表現ではなく
      // 配列要素の抽出になる
      const arrayStart = runStateSource.indexOf('export const TASK_STATES = [');
      expect(arrayStart).toBeGreaterThan(0);
      const arrayEnd = runStateSource.indexOf('] as const;', arrayStart);
      expect(arrayEnd).toBeGreaterThan(arrayStart);
      const arrayBody = runStateSource.slice(arrayStart, arrayEnd);
      const allStates = [...arrayBody.matchAll(/'(\w+)'/g)].map((m) => m[1]);
      expect(allStates.length).toBeGreaterThan(0);

      const source = workflowScript();
      const labelMatch = source.match(/const STATE_LABEL = \{([\s\S]*?)\n {2}\};/);
      expect(labelMatch).not.toBeNull();
      const body = labelMatch?.[1] ?? '';
      const labelKeys = [...body.matchAll(/^\s*(\w+):/gm)].map((m) => m[1]);
      expect(new Set(labelKeys)).toEqual(new Set(allStates));
    },
  );
});

describe('会話の一番下へジャンプするボタン', () => {
  it('#logのスクロール位置に応じてボタンのhiddenを切り替え、クリックで最下部へ戻す配線が入っている', () => {
    // 実DOMでのscrollHeight/scrollTop計算はvitestのnode環境では動かせない
    // （実webviewが無いため）。配線がソースに残っていることを固定して回帰を検出する
    const source = chatScript('Codex', { mode: 'quickPick' });

    expect(source).toContain('function isLogNearBottom(log)');
    expect(source).toContain('function updateScrollToBottomVisibility()');
    expect(source).toContain('function updateScrollNavigation()');
    expect(source).toContain("el('log').addEventListener('scroll', updateScrollNavigation)");
    expect(source).toContain("el('scrollToBottom').addEventListener('click'");
    expect(source).toContain('log.scrollTop = log.scrollHeight');
  });

  it('state更新のたびにボタンの表示状態を再計算する（apply内でupdateScrollToBottomVisibilityを呼ぶ）', () => {
    const source = chatScript('Codex', { mode: 'quickPick' });
    const applyMatch = source.match(/function apply\(state\) \{[\s\S]*?\n {2}\}/u);
    expect(applyMatch).not.toBeNull();
    expect(applyMatch![0]).toContain('updateScrollToBottomVisibility();');
  });
});

describe('自分の発言間を移動する会話ナビゲーション', () => {
  it('自分の発言だけを前後の移動対象にし、スクロール位置と会話更新でボタンを更新する', () => {
    // 実DOMでのoffsetTopはvitestのnode環境では計算できないため、対象抽出と配線を固定する
    const source = chatScript('Codex', { mode: 'quickPick' });

    expect(source).toContain("querySelectorAll('.item.user')");
    expect(source).toContain('function userMessageTarget(direction)');
    expect(source).toContain("direction === 'previous'");
    expect(source).toContain("el('previousUserMessage').addEventListener('click'");
    expect(source).toContain("el('nextUserMessage').addEventListener('click'");
    expect(source).toContain("scrollToUserMessage('previous')");
    expect(source).toContain("scrollToUserMessage('next')");
    expect(source).toContain('updateUserMessageNavigation();');
    expect(source).toContain("window.matchMedia('(prefers-reduced-motion: reduce)').matches");
    expect(source).toContain("reducedMotion ? 'auto' : 'smooth'");
  });
});

describe('progressScript', () => {
  it('構文として成立している', () => {
    expect(() => parses(progressScript())).not.toThrow();
  });

  it('本文をHTMLとして組み立てない（issue #721）', () => {
    // 指示・応答・パス・コマンドはエージェントの出力。テキストノードとしてのみ入れる
    const source = progressScript();
    expect(source).not.toContain('innerHTML');
    expect(source).toContain('textContent');
  });

  it('隠す領域をすべて開閉できる（issue #721）', () => {
    const source = progressScript();
    for (const id of ['empty', 'summary', 'checklistSection', 'filesSection', 'timelineSection']) {
      expect(source.includes(id), `${id} を扱う処理が無い`).toBe(true);
    }
  });

  it('アイコンをインラインSVGで作る（issue #781）', () => {
    const source = progressScript();
    // codiconのフォントはvsce package --no-dependenciesで配布物から落ちるため使えない。
    // SVGならCSPを広げずに済む（font-src / img-src を足さない）
    expect(source).toContain('createElementNS');
    expect(source).toContain('http://www.w3.org/2000/svg');
    expect(source).not.toContain('codicon');
  });

  it('KPIのタイルをすべて書き換える（issue #781）', () => {
    const source = progressScript();
    for (const id of ['kpiTurns', 'kpiFiles', 'kpiCommands', 'kpiTodo']) {
      expect(source.includes(id), `${id} を扱う処理が無い`).toBe(true);
    }
    // TODOが無いセッションでは0%の棒を出さずに隠す
    expect(source).toContain('progressRow');
    expect(source).toContain('progressPercent');
  });

  it('変更したファイルをディレクトリごとに出す（issue #749）', () => {
    const source = progressScript();
    // 陽性対照: グループを組み立てる関数がある（綴り違いで空振りしていない）
    expect(source).toContain('function fileGroupRow(group, names)');
    expect(source).toContain('renderFiles(view.summary.editedFileGroups);');
    // 打ち切りはグループ数ではなくファイル数で数える
    expect(source).toContain('FILES_SHOWN - shown');
    expect(source).toContain('残り');
    // 平坦な一覧を作る旧経路は残さない
    expect(source).not.toContain('fillPathList');
  });

  it('ファイル一覧の展開を覚えて再描画で失わない（issue #1013）', () => {
    const source = progressScript();
    // 陽性対照: 展開を覚える入れ物がある（綴り違いで空振りしていない）
    expect(source).toContain('let filesExpanded = false;');
    // 展開後は打ち切らず全件出す
    expect(source).toContain(
      'const room = filesExpanded ? group.files.length : FILES_SHOWN - shown;',
    );
    // ボタンはDOMへ直接足さず、フラグを立てて描き直す（次の状態更新でも保たれる）
    expect(source).toContain('filesExpanded = true;');
    expect(source).toContain('renderFiles(groups);');
    expect(source).not.toContain('button.remove();');
  });

  it('ターンの開閉を覚えて再描画で失わない（issue #750）', () => {
    const source = progressScript();
    // 陽性対照: 開閉を覚える入れ物がある（綴り違いで空振りしていない）
    expect(source).toContain('const turnOpen = {};');
    // 人の操作は summary のクリックで拾う。toggle は描画時の代入でも発火するため使わない
    expect(source).toContain("head.addEventListener('click'");
    expect(source).toContain('turnOpen[turn.index] = !article.open;');
    expect(source).not.toContain("addEventListener('toggle'");
    // 覚えた値は既定（末尾 OPEN_TURNS 件）より優先する
    expect(source).toContain('const remembered = turnOpen[turn.index];');
    expect(source).toContain('remembered === undefined');
  });

  it('畳まれたターンがあるときだけ「開く」を出す（issue #750）', () => {
    const source = progressScript();
    expect(source).toContain('renderExpandAll');
    expect(source).toContain('timelineMore');
    // 閉じているターンが0件なら何も出さない（3件以下のセッションで死んだボタンを見せない）
    expect(source).toContain('if (closed === 0) {');
  });

  it('応答中の最新ターンは既定で開く（issue #750）', () => {
    const source = progressScript();
    expect(source).toContain('isLatest && isBusy');
    expect(source).toContain('isBusy = summary.busy === true;');
  });

  it('応答中は上端の稼働バーを出し、終わると隠す（issue #751）', () => {
    const source = progressScript();
    // 陽性対照: そもそもこの要素を触る処理がある（idの綴り違いで空振りしていない）
    expect(source).toContain('busyBar');
    expect(source).toContain("el('busyBar').hidden = !summary.busy;");
    // 進捗が1件も無い（サマリごと隠す）経路でも消す
    expect(source).toContain("el('busyBar').hidden = true;");
  });

  it('古いターンを畳み、ファイル一覧を打ち切る（issue #781）', () => {
    const source = progressScript();
    expect(source).toContain('OPEN_TURNS');
    expect(source).toContain('FILES_SHOWN');
    // 折りたたみは <details> の open で行う
    expect(source).toContain("node('details'");
    expect(source).toContain('残り');
  });

  it('中身が変わっていないターンのDOMを作り直さない（issue 1025）', () => {
    const source = progressScript();
    // 陽性対照: 前回のDOMを持つ入れ物がある（綴り違いで空振りしていない）
    expect(source).toContain('const turnCache = new Map();');
    // 指紋が一致したら作り直さず、開閉だけ属性で合わせる
    expect(source).toContain('const cached = turnCache.get(turn.index);');
    expect(source).toContain('article = cached.node;');
    expect(source).toContain('article.open = isOpen;');
    // 更新のたびにタイムライン全体を空にする旧経路は残さない。
    // 陽性対照: 他の領域では clear は今も使われている
    expect(source).not.toContain('clear(timeline)');
    expect(source).toContain('clear(list)');
    // 空にするのは会話が変わったときだけ（前の会話のDOMを持ち越さないため）
    expect(source).toContain('turnCache.clear();');
    expect(source).toContain("clear(el('timeline'));");
    // 指紋に開閉を混ぜない（開閉のたびに作り直すと元の問題へ戻る）
    expect(source).toContain('function turnKey(turn, isLatest)');
    expect(source).not.toContain('turnKey(turn, isLatest, isOpen)');
  });

  it('作り直した要素へフォーカスを戻す（issue 1025）', () => {
    const source = progressScript();
    // 陽性対照: 目印を付ける処理がある
    expect(source).toContain("head.dataset.focusKey = 'turn:' + turn.index;");
    expect(source).toContain("button.dataset.focusKey = 'files-more';");
    expect(source).toContain("button.dataset.focusKey = 'timeline-more';");
    // 描き直す前に控え、描き終えてから戻す
    expect(source).toContain('const focusKey = focusedKey();');
    expect(source).toContain('restoreFocus(focusKey);');
    // 既に当たっているなら focus を呼ばない（読み上げが同じ場所を読み直すため）
    expect(source).toContain('next !== document.activeElement');
  });

  it('状態の変化だけを読み上げへ流す（issue 1025）', () => {
    const source = progressScript();
    expect(source).toContain('function announceBusy(busy)');
    expect(source).toContain('announceBusy(isBusy);');
    expect(source).toContain("el('liveStatus').textContent");
    // 同じ状態が続く間は書き換えない。画面を開いた直後の1回も流さない
    expect(source).toContain('if (announcedBusy === busy) {');
    expect(source).toContain('if (first) {');
  });
});

describe('progressStyles', () => {
  it('色をVS Codeのテーマ変数から取る（issue #781）', () => {
    const source = progressStyles();
    // 生の色指定はストライプの透過白のみ。他はテーマ変数に追随させる
    const literals = source.match(/#[0-9a-fA-F]{3,8}\b/g) ?? [];
    expect(literals).toEqual([]);
  });

  it('読み上げ専用の領域を面積だけ潰す（issue 1025）', () => {
    const source = progressStyles();
    // display:none や visibility:hidden にすると読み上げからも消える
    expect(source).toContain('.srOnly');
    expect(source).toContain('clip-path: inset(50%);');
    expect(source).not.toContain('.srOnly { display: none');
  });

  it('サマリーを上に固定し、下の内容が透けないようにする（issue #781）', () => {
    const source = progressStyles();
    expect(source).toContain('position: sticky');
    expect(source).toContain('--vscode-editor-background');
  });

  it('動きを減らす設定に追随する（issue #760）', () => {
    expect(progressStyles()).toContain('prefers-reduced-motion');
  });

  it('稼働バーはtransformだけで動かす（issue #751）', () => {
    const source = progressStyles();
    const rule = source.slice(source.indexOf('@keyframes busySlide'));
    const body = rule.slice(0, rule.indexOf('}\n'));
    // 陽性対照: keyframesの本体を切り出せている（空文字列に対する検査ではない）
    expect(body).toContain('translateX');
    // width / background-position を毎フレーム変えるとレイアウトと再描画が走る
    expect(body).not.toContain('width');
    expect(body).not.toContain('background-position');
  });

  it('稼働バーは画面上端に固定し、完了率バーと位置で分ける（issue #751）', () => {
    const source = progressStyles();
    const rule = source.slice(source.indexOf('#busyBar {'));
    const body = rule.slice(0, rule.indexOf('}'));
    expect(body).toContain('position: fixed');
    expect(body).toContain('top: 0');
    // 完了率バーはサマリの中に置いたまま（固定しない）
    const fill = source.slice(source.indexOf('#progressFill {'));
    expect(fill.slice(0, fill.indexOf('}'))).not.toContain('position: fixed');
  });
});

describe('workflowScript のノード内の文字の切り詰め（issue #1011）', () => {
  it('実測幅で切り詰める関数があり、SVGへ入れたあとに当てる', () => {
    const source = workflowScript();
    // 陽性対照: 関数がある（綴り違いで空振りしていない）
    expect(source).toContain('function fitNodeText(node, maxWidth)');
    // 文字数ではなく実測幅で判断する
    expect(source).toContain('node.getComputedTextLength()');
    // getComputedTextLengthはDOMへ接続され描画されている要素でしか測れないため、
    // appendのあとに当てる
    expect(source).toContain('svg.appendChild(nodeGroup);');
    expect(source).toContain("nodeGroup.querySelectorAll('text[data-fit]')");
  });

  it('id・状態・要約の3つに収める幅を持たせる', () => {
    const source = workflowScript();
    // ノードの幅168pxから左右の余白を引いた値。idの行だけは記号のぶん開始位置が右へずれる
    expect(source).toContain('const NODE_TEXT_MAX_WIDTH = 148;');
    expect(source).toContain('const NODE_ID_MAX_WIDTH = 132;');
    expect((source.match(/'data-fit':/g) ?? []).length).toBe(3);
  });

  it('文字数だけで切る実装が残っていない', () => {
    const source = workflowScript();
    // 以前は26文字で切っており、日本語だと実測264pxで枠（148px）を超えていた
    expect(source).not.toContain('lastResponseSummary.slice(0, 26)');
    // 粗い上限は残す（長い応答をそのまま測ると1回目のレイアウトだけが重くなる）
    expect(source).toContain('const NODE_TEXT_SCAN_LIMIT = 40;');
  });

  it('測れなかったときの下支えとしてクリップを当てる', () => {
    const source = workflowScript();
    expect(source).toContain("const clip = svgEl('clipPath', { id: NODE_CLIP_ID });");
    // 3つのtextすべてに当てる（測定が0を返す場合の保険）
    expect((source.match(/'clip-path': 'url\(#' \+ NODE_CLIP_ID \+ '\)'/g) ?? []).length).toBe(3);
  });

  it('切り詰めても <title> には完全な id を入れる（Issue #1035）', () => {
    const source = workflowScript();
    // title は切り詰めの対象（data-fit）にしない
    expect(source).toContain("title.textContent = task.id + ' ・ '");
  });
});

describe('workflowScript のタスクごとの model / effort 表示（Issue #1035）', () => {
  const viewSource = (): string =>
    readFileSync(path.resolve(__dirname, '../../src/view/workflowView.ts'), 'utf8');

  it('表に model / effort の列があり、provider の直後に並ぶ', () => {
    expect(viewSource()).toContain(
      '<th class="col-issue">Issue</th><th class="col-cleanup">cleanup</th>' +
        '<th class="col-provider">provider</th><th class="col-model">model / effort</th>' +
        '<th class="col-context">コンテキスト</th><th class="col-elapsed">経過</th>',
    );
  });

  it('拡張機能側で解決済みの値をそのまま出し、役割から引き直さない', () => {
    const source = workflowScript();
    // 陽性対照: 文言を組む関数がある
    expect(source).toContain('function describeTaskModel(task)');
    expect(source).toContain('if (task.model) parts.push(task.model);');
    expect(source).toContain('if (task.effort) parts.push(task.effort);');
    // 役割の既定値をWebview側で再解決していない
    expect(source).not.toContain('roleDefaults');
    expect(source).not.toContain('TIER_MODELS');
  });

  it('どちらも未指定なら空欄にせず「既定」と出す', () => {
    const source = workflowScript();
    expect(source).toContain("return parts.length === 0 ? '既定' : parts.join(' / ');");
    expect(source).toContain("modelCell.classList.add('hint');");
  });

  it('title だけに情報を置かず、可視テキストにも同じ値を出す', () => {
    const source = workflowScript();
    expect(source).toContain("const modelCell = text('td', 'model-cell col-model', modelText);");
    expect(source).toContain('modelCell.title = modelText;');
  });

  it('承認行・展開行の colSpan は列数の定数に追随し、thead の列数と一致する', () => {
    const source = workflowScript();
    expect(source).toContain('const TASK_TABLE_COLUMNS = 14;');
    expect(source).not.toContain('cell.colSpan = 10;');
    expect((source.match(/cell\.colSpan = TASK_TABLE_COLUMNS;/g) ?? []).length).toBe(2);
    const view = viewSource();
    const thead = view.slice(view.indexOf('<thead>'), view.indexOf('</thead>'));
    expect((thead.match(/<th\b/g) ?? []).length).toBe(14);
  });

  it('狭幅のカード表示でも列の見出しが1つずつずれて揃う', () => {
    const styles = workflowStyles();
    expect(styles).toContain("td:nth-child(6)::before { content: '完了根拠'; }");
    expect(styles).toContain("td:nth-child(10)::before { content: 'model'; }");
    expect(styles).toContain("td:nth-child(11)::before { content: 'コンテキスト'; }");
    expect(styles).toContain("td:nth-child(14)::before { content: '操作'; }");
    expect(styles).toContain('#taskTable tr.task-row td:nth-child(14) { grid-column: 1 / -1; }');
    expect(styles).not.toContain("td:nth-child(13)::before { content: '操作'; }");
  });

  it('狭幅のカード表示では省略を外して折り返す（見出しごと切れないように）', () => {
    const styles = workflowStyles();
    const narrow = styles.slice(styles.indexOf('@media (max-width: 680px)'));
    // 陽性対照: 広幅側では省略する
    expect(styles).toContain('text-overflow: ellipsis;');
    expect(narrow).toContain(
      '#taskTable .model-cell { max-width: none; overflow: visible; white-space: normal; overflow-wrap: anywhere; }',
    );
  });
});
