import { describe, expect, it } from 'vitest';
import {
  initialChatState,
  type ChatItem,
  type ChatState,
  type TodoItem,
  type TodoSnapshot,
} from '../../src/appserver/chatState';
import { buildProgress, diffTodos, groupEditedFiles } from '../../src/view/progressModel';

/**
 * 進捗画面の表示モデル（issue #721）。ターンの区切り・集計・TODOの差分を固定する。
 */

const item = (kind: string, over: Partial<ChatItem> = {}): ChatItem => ({
  id: over.id ?? `${kind}-${Math.random()}`,
  kind,
  text: '',
  detail: '',
  status: undefined,
  turnId: undefined,
  diffs: [],
  ...over,
});

const todo = (content: string, status: string): TodoItem => ({
  content,
  status,
  activeForm: `${content}中`,
});

const stateWith = (items: ChatItem[], over: Partial<ChatState> = {}): ChatState => ({
  ...initialChatState,
  items,
  ...over,
});

const fileChange = (path: string): ChatItem =>
  item('fileChange', {
    diffs: [{ path, kind: 'update', movePath: undefined, diff: '', editReplace: undefined }],
  });

describe('buildProgress', () => {
  it.each(['hookFeedback', 'peerMessage'])(
    '%sではターンを区切らず、その後の応答を指示の応答として出す（Issue #2833）',
    (kind) => {
      const view = buildProgress(
        stateWith([
          item('userMessage', { text: '直して' }),
          item('agentMessage', { text: '直した' }),
          item(kind, { text: '根拠を添えて' }),
          item('agentMessage', { text: '根拠はこれ' }),
        ]),
      );
      expect(view.turns.map((t) => [t.instruction, t.response])).toEqual([
        ['直して', '根拠はこれ'],
      ]);
    },
  );

  it.each([
    ['Claude Codeの失敗', 'エラー'],
    ['Codexの失敗', 'failed'],
    ['Codexの拒否', 'declined'],
  ])('%sした編集は変更したファイルに数えない（Issue #2785・#2876）', (_, status) => {
    const view = buildProgress(
      stateWith([
        item('userMessage', { text: '直して' }),
        { ...fileChange('denied.ts'), status },
        { ...fileChange('ok.ts'), status },
        { ...fileChange('ok.ts'), status: 'completed' },
      ]),
    );
    expect(view.turns[0]?.editedFiles).toEqual(['ok.ts']);
    expect(view.turns[0]?.fileEditCounts['ok.ts']).toBe(1);
  });

  it('ユーザーの発言でターンを区切る', () => {
    const view = buildProgress(
      stateWith([
        item('userMessage', { text: '最初の指示' }),
        item('agentMessage', { text: '応答1' }),
        item('userMessage', { text: '次の指示' }),
        item('agentMessage', { text: '応答2' }),
      ]),
    );

    expect(view.turns).toHaveLength(2);
    expect(view.turns[0]?.instruction).toBe('最初の指示');
    expect(view.turns[0]?.response).toBe('応答1');
    expect(view.turns[1]?.index).toBe(1);
    expect(view.summary.turnCount).toBe(2);
  });

  it('ターンの応答は最後のものを出す', () => {
    const view = buildProgress(
      stateWith([
        item('userMessage', { text: '指示' }),
        item('agentMessage', { text: '途中' }),
        item('agentMessage', { text: '最後' }),
      ]),
    );

    expect(view.turns[0]?.response).toBe('最後');
  });

  it('ユーザーの発言より前の項目も捨てずに最初のターンへ入れる', () => {
    const view = buildProgress(stateWith([item('commandExecution', { detail: 'ls' })]));

    expect(view.turns).toHaveLength(1);
    expect(view.turns[0]?.instruction).toBe('');
    expect(view.turns[0]?.commands).toEqual(['ls']);
  });

  it('ファイルとコマンドを集計する（ファイルは重複を除く）', () => {
    const view = buildProgress(
      stateWith([
        item('userMessage', { text: '指示' }),
        fileChange('a.ts'),
        fileChange('a.ts'),
        item('commandExecution', { detail: 'npm test' }),
        item('userMessage', { text: '続き' }),
        fileChange('b.ts'),
        item('commandExecution', { detail: 'npm test' }),
      ]),
    );

    expect(view.turns[0]?.editedFiles).toEqual(['a.ts']);
    expect(view.summary.editedFiles).toEqual(['a.ts', 'b.ts']);
    // 同じコマンドの繰り返しは別々に数える（何回走らせたかが進捗の材料になる）
    expect(view.summary.commandCount).toBe(2);
  });

  it('同じファイルへ何回書き込んだかを別に数える（issue #781）', () => {
    const view = buildProgress(
      stateWith([
        item('userMessage', { text: '指示' }),
        fileChange('a.ts'),
        fileChange('a.ts'),
        fileChange('b.ts'),
        item('userMessage', { text: '続き' }),
        fileChange('a.ts'),
      ]),
    );

    // 一覧は重複を落としたまま。回数だけをこちらで持つ
    expect(view.turns[0]?.editedFiles).toEqual(['a.ts', 'b.ts']);
    expect(view.turns[0]?.fileEditCounts).toEqual({ 'a.ts': 2, 'b.ts': 1 });
    // 回数はターンごとに数え直す（前のターンの分を持ち越さない）
    expect(view.turns[1]?.fileEditCounts).toEqual({ 'a.ts': 1 });
  });

  it('TODOの履歴をターンごとの変化として配る', () => {
    const history: TodoSnapshot[] = [
      { todos: [todo('A', 'pending'), todo('B', 'pending')], turnIndex: 0 },
      { todos: [todo('A', 'completed'), todo('B', 'in_progress')], turnIndex: 1 },
    ];
    const view = buildProgress(
      stateWith([item('userMessage', { text: '指示' }), item('userMessage', { text: '続き' })], {
        todos: [todo('A', 'completed'), todo('B', 'in_progress')],
        todoHistory: history,
      }),
    );

    expect(view.turns[0]?.todoChanges).toEqual([
      { content: 'A', kind: 'added' },
      { content: 'B', kind: 'added' },
    ]);
    expect(view.turns[1]?.todoChanges).toEqual([
      { content: 'A', kind: 'completed' },
      { content: 'B', kind: 'started' },
    ]);
    expect(view.summary.todoTotal).toBe(2);
    expect(view.summary.todoCompleted).toBe(1);
  });

  it('同じTODOが1ターンで何度も変わったときは最後の変化だけを残す', () => {
    const history: TodoSnapshot[] = [
      { todos: [todo('A', 'pending')], turnIndex: 0 },
      { todos: [todo('A', 'in_progress')], turnIndex: 0 },
      { todos: [todo('A', 'completed')], turnIndex: 0 },
    ];
    const view = buildProgress(
      stateWith([item('userMessage', { text: '指示' })], {
        todos: [todo('A', 'completed')],
        todoHistory: history,
      }),
    );

    expect(view.turns[0]?.todoChanges).toEqual([{ content: 'A', kind: 'completed' }]);
  });

  it('先頭が切り詰められた履歴でも、残った分の差は積み上がる（issue #1325）', () => {
    // 上限（`MAX_TODO_HISTORY`）で古い側が捨てられた状態。残った先頭は空との差として
    // 読まれるため、途中から始まる履歴でも全件の追加として扱われ、そこから先はずれない
    const history: TodoSnapshot[] = [
      { todos: [todo('A', 'in_progress'), todo('B', 'pending')], turnIndex: 0 },
      { todos: [todo('A', 'completed'), todo('B', 'in_progress')], turnIndex: 1 },
    ];
    const view = buildProgress(
      stateWith([item('userMessage', { text: '指示' }), item('userMessage', { text: '続き' })], {
        todos: [todo('A', 'completed'), todo('B', 'in_progress')],
        todoHistory: history,
      }),
    );

    expect(view.turns[0]?.todoChanges).toEqual([
      { content: 'A', kind: 'added' },
      { content: 'B', kind: 'added' },
    ]);
    expect(view.turns[1]?.todoChanges).toEqual([
      { content: 'A', kind: 'completed' },
      { content: 'B', kind: 'started' },
    ]);
    // 現在の一覧は `state.todos` が持つため、履歴を削っても集計はずれない
    expect(view.summary.todoTotal).toBe(2);
    expect(view.summary.todoCompleted).toBe(1);
  });

  it('範囲外のturnIndexは最後のターンへ寄せる', () => {
    const view = buildProgress(
      stateWith([item('userMessage', { text: '指示' })], {
        todos: [todo('A', 'completed')],
        todoHistory: [{ todos: [todo('A', 'completed')], turnIndex: 7 }],
      }),
    );

    expect(view.turns[0]?.todoChanges).toEqual([{ content: 'A', kind: 'added' }]);
  });

  it('TODOを持たないセッション（Codex）ではチェックリストが空になる', () => {
    const view = buildProgress(
      stateWith([
        item('userMessage', { text: '指示' }),
        item('commandExecution', { detail: 'ls' }),
      ]),
    );

    expect(view.checklist).toEqual([]);
    expect(view.summary.todoTotal).toBe(0);
    expect(view.turns[0]?.todoChanges).toEqual([]);
  });

  it('応答中かどうかをそのまま持つ', () => {
    expect(buildProgress(stateWith([], { busy: true })).summary.busy).toBe(true);
  });
});

describe('変更ファイルの重複除去（issue #1013）', () => {
  it('セッション全体の一覧は最初に変更した順で、重複を1件へまとめる', () => {
    const view = buildProgress(
      stateWith([
        item('userMessage', { text: '1回目' }),
        fileChange('src/b.ts'),
        fileChange('src/a.ts'),
        fileChange('src/b.ts'),
        item('userMessage', { text: '2回目' }),
        fileChange('src/a.ts'),
        fileChange('src/c.ts'),
      ]),
    );

    // 名前順（a, b, c）ではなく、最初に触った順であることまで固定する
    expect(view.summary.editedFiles).toEqual(['src/b.ts', 'src/a.ts', 'src/c.ts']);
  });

  it('ターン内の重複は一覧から落とし、回数だけを数える', () => {
    const view = buildProgress(
      stateWith([
        item('userMessage', { text: '指示' }),
        fileChange('src/a.ts'),
        fileChange('src/a.ts'),
        fileChange('src/a.ts'),
        fileChange('src/b.ts'),
      ]),
    );

    expect(view.turns[0]?.editedFiles).toEqual(['src/a.ts', 'src/b.ts']);
    expect(view.turns[0]?.fileEditCounts).toEqual({ 'src/a.ts': 3, 'src/b.ts': 1 });
  });

  // Object.prototype の名前と重なるパス。`__proto__` だけは判定（issue #1013）に加えて
  // 入れ物側もプロトタイプを持たない必要がある（issue #1017）
  const inheritedNames = ['toString', 'constructor', 'hasOwnProperty', '__proto__'];

  for (const name of inheritedNames) {
    it(`パスが ${name} でも一覧は1件で、回数を数える`, () => {
      const view = buildProgress(
        stateWith([
          item('userMessage', { text: '指示' }),
          fileChange(name),
          fileChange(name),
          fileChange(name),
        ]),
      );

      expect(view.turns[0]?.editedFiles).toEqual([name]);
      expect(view.turns[0]?.fileEditCounts[name]).toBe(3);
      expect(view.summary.editedFiles).toEqual([name]);
    });
  }

  it('回数の入れ物はプロトタイプを持たない（issue #1017）', () => {
    // 陽性対照: `__proto__` を own property として持てることまで見る。
    // `{}` で作ると代入が継承アクセサへ吸われ、この検査が落ちる
    const view = buildProgress(
      stateWith([
        item('userMessage', { text: '指示' }),
        // `__proto__` の下にキーがある形。`{}` の入れ物へ素通しすると
        // `Object.prototype` へ `nested` が生える経路になりうる
        fileChange('__proto__'),
        fileChange('__proto__/nested'),
      ]),
    );
    const counts = view.turns[0]?.fileEditCounts;

    expect(Object.getPrototypeOf(counts)).toBeNull();
    expect(Object.hasOwn(counts ?? {}, '__proto__')).toBe(true);
    // 汚染が起きていないことは、無関係なオブジェクトに値が生えていないかで見る。
    // `({}).__proto__` の比較では見えない（汚染しても `Object.prototype` を返すため）
    expect(({} as Record<string, unknown>)['nested']).toBeUndefined();
    expect(Object.hasOwn(Object.prototype, 'nested')).toBe(false);
  });
});

describe('diffTodos', () => {
  it('増えた・着手した・完了した・消えたを見分ける', () => {
    const before = [todo('A', 'pending'), todo('B', 'pending'), todo('C', 'pending')];
    const after = [todo('A', 'in_progress'), todo('B', 'completed'), todo('D', 'pending')];

    expect(diffTodos(before, after)).toEqual([
      { content: 'A', kind: 'started' },
      { content: 'B', kind: 'completed' },
      { content: 'D', kind: 'added' },
      { content: 'C', kind: 'removed' },
    ]);
  });

  it('変化が無ければ空を返す', () => {
    const todos = [todo('A', 'pending')];
    expect(diffTodos(todos, todos)).toEqual([]);
  });
});

describe('groupEditedFiles（issue #749）', () => {
  it('ディレクトリごとにまとめる', () => {
    expect(
      groupEditedFiles(['/w/src/view/a.ts', '/w/src/view/b.ts', '/w/test/unit/c.test.ts']),
    ).toEqual([
      { dir: 'src/view/', files: ['a.ts', 'b.ts'] },
      { dir: 'test/unit/', files: ['c.test.ts'] },
    ]);
  });

  it('共通の接頭辞はセグメント単位で落とす（文字単位では切らない）', () => {
    // 文字で比べると `/w/src/view` が共通に見えて `er/b.ts` のような残骸が出る
    expect(groupEditedFiles(['/w/src/view/a.ts', '/w/src/viewer/b.ts'])).toEqual([
      { dir: 'view/', files: ['a.ts'] },
      { dir: 'viewer/', files: ['b.ts'] },
    ]);
  });

  it('全部が同じディレクトリなら階層を出さない', () => {
    expect(groupEditedFiles(['/w/src/a.ts', '/w/src/b.ts'])).toEqual([
      { dir: '', files: ['a.ts', 'b.ts'] },
    ]);
  });

  it('1件だけのときは共通接頭辞を落とさない（どこのファイルか分からなくなるため）', () => {
    expect(groupEditedFiles(['/w/src/view/a.ts'])).toEqual([
      { dir: '/w/src/view/', files: ['a.ts'] },
    ]);
  });

  it('最初に変更した順を保つ（名前順に並べ替えない）', () => {
    expect(groupEditedFiles(['/w/b/z.ts', '/w/a/y.ts', '/w/b/x.ts'])).toEqual([
      { dir: 'b/', files: ['z.ts', 'x.ts'] },
      { dir: 'a/', files: ['y.ts'] },
    ]);
  });

  it('ディレクトリを持たないパスも扱える', () => {
    expect(groupEditedFiles(['README.md', 'LICENSE'])).toEqual([
      { dir: '', files: ['README.md', 'LICENSE'] },
    ]);
  });

  it('空の入力では空の配列', () => {
    expect(groupEditedFiles([])).toEqual([]);
  });
});
