import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ChatItem } from '../../src/appserver/chatState';
import { collectIssueWork, detectIssueWork } from '../../src/view/issueWork';

/** 着手（Issue番号つきのブランチの作成・切り替え）とmergeをコマンドから拾う（Issue #2935）。 */

describe('detectIssueWork', () => {
  const startsIn = (command: string) =>
    detectIssueWork(command).flatMap((w) => (w.kind === 'issueStart' ? [w.issue] : []));

  it.each([
    ['git branch -m feature/12/list', [12]],
    ['git branch -m worktree-list feature/12/list', [12]],
    ['git branch --move --force old fix/12/list', [12]],
    ['git branch feature/12/list origin/main', [12]],
    ['git checkout -b feature/12/list', [12]],
    ['git checkout -B feature/12/list origin/main', [12]],
    ['git checkout feature/12/list', [12]],
    ['git switch -c feature/12/list main', [12]],
    ['git switch --create feature/12/list', [12]],
    ['git switch -q feature/12/list', [12]],
    ['git worktree add -b feature/12/list /tmp/wt origin/main', [12]],
    ['git worktree add /tmp/wt -b feature/12/list origin/main', [12]],
    ['git worktree add /tmp/wt feature/12/list', [12]],
    ['git -C /repo worktree add -q -b feature/12/list /tmp/wt', [12]],
    [`/bin/bash -lc 'git switch -c feature/12/list'`, [12]],
    ['git fetch origin && git switch -c feature/12/a; git switch fix/34/b', [12, 34]],
    ['git switch -cfeature/12/list', [12]],
    ['git switch --create=feature/12/list', [12]],
    ['PAGER=cat timeout 30 git switch -c feature/12/list', [12]],
    ['echo $((1<<n))\ngit switch -c feature/12/list', [12]],
    ['cat <<A <<B\ngit switch -c a/1/x\nA\ngit switch -c a/2/x\nB\ngit switch -c a/3/x', [3]],
    ['cat <<-A\ngit switch -c a/1/x\n\tA\ngit switch -c a/3/x', [3]],
    ['cat <<<word\ngit switch -c a/1/x\nword', [1]],
    ['cat > a.md <<EOF\ngit switch -c feature/34/b\nEOF\ngit switch -c feature/12/a', [12]],
  ])('%s は着手', (command, issues) => {
    expect(startsIn(command)).toEqual(issues);
  });

  it.each([
    'git branch -d feature/12/list',
    'git branch -D feature/12/list',
    'git branch --list feature/12/list',
    'git branch -u origin/feature/12/list',
    'git branch --show-current',
    'git checkout -- feature/12/list',
    'git checkout feature/12/list src/a.ts',
    'git checkout --detach feature/12/list',
    'git switch main',
    'git switch -c list',
    'git switch -c feature/0/list',
    'git worktree add --detach /tmp/wt feature/12/list',
    'git worktree remove /tmp/feature/12/list',
    'git push -u origin feature/12/list',
    'git log feature/12/list',
    'echo git switch -c feature/12/list',
    'git checkout docs/12/readme.md',
    "cat > a.md <<'EOF'\ngit switch -c feature/12/list\nEOF",
  ])('%s は着手ではない', (command) => {
    expect(startsIn(command)).toEqual([]);
  });

  it.each([
    ['gh pr merge 5 --merge', 1],
    ['glab mr merge 5 --yes', 1],
    ['gh api -X PUT repos/o/r/pulls/5/merge', 1],
    ['gh pr merge --help; gh pr merge 5 --merge', 1],
    ['gh pr merge --help', 0],
    ['gh pr merge 5 --disable-auto', 0],
    ['gh pr view 5', 0],
    ['echo gh pr merge 5', 0],
    ["cat > a.md <<'EOF'\ngh pr merge 5 --merge\nEOF", 0],
  ])('%s のmergeは%i件', (command, count) => {
    expect(detectIssueWork(command)).toEqual(Array(count).fill({ kind: 'merge' }));
  });

  it('1つのコマンドに着手とmergeがあれば、書かれた順に返す', () => {
    expect(
      detectIssueWork('gh pr merge 5 --merge && git switch -c fix/12/a; gh pr merge 6 --merge'),
    ).toEqual([{ kind: 'merge' }, { kind: 'issueStart', issue: 12 }, { kind: 'merge' }]);
  });
});

describe('collectIssueWork', () => {
  const item = (
    id: string,
    detail: string,
    status = 'completed',
    kind: ChatItem['kind'] = 'commandExecution',
    text = '',
  ) => ({ id, kind, detail, status, text });
  const user = item('u', '', '', 'userMessage');

  it('直近の2ターンで成功した着手とmergeを、実行した順に返す', () => {
    const items = [
      item('old', 'git switch -c feature/1/old'),
      user,
      item('a', 'git switch -c feature/12/a'),
      user,
      item('b', 'gh pr merge 5 --merge'),
      item('c', `bash -lc 'git switch -c fix/34/b'`, 'exit 0'),
    ];
    expect(collectIssueWork({ busy: true, turnCompletionSeq: 0, items })).toEqual({
      restored: false,
      events: [
        { itemId: 'a', kind: 'issueStart', issue: 12 },
        { itemId: 'b', kind: 'merge' },
        { itemId: 'c', kind: 'issueStart', issue: 34 },
      ],
    });
  });

  it('EnterWorktreeで入ったブランチも着手とし、出たときと番号の無いブランチは数えない', () => {
    const tool = (id: string, detail: string, text: string) =>
      item(id, detail, 'completed', 'mcpToolCall', text);
    const items = [
      user,
      tool('a', 'EnterWorktree', 'Entered worktree at “/r/wt” on branch “feature/12/a”. The'),
      tool('b', 'EnterWorktree', 'Created worktree at “/r/wt” on branch “worktree-list”. The'),
      tool('c', 'ExitWorktree', 'Exited worktree. at “/r/wt” on branch “feature/34/b”.'),
    ];
    expect(collectIssueWork({ busy: true, turnCompletionSeq: 0, items })?.events).toEqual([
      { itemId: 'a', kind: 'issueStart', issue: 12 },
    ]);
  });

  it('失敗・実行中のコマンドと、コマンドではない項目は数えない', () => {
    const items = [
      user,
      item('a', 'git switch -c feature/12/a', 'failed'),
      item('b', 'git switch -c feature/12/a', 'inProgress'),
      item('c', 'git switch -c feature/12/a', 'exit 1'),
      item('d', 'git switch -c feature/12/a', 'completed', 'agentMessage'),
    ];
    expect(collectIssueWork({ busy: true, turnCompletionSeq: 0, items })).toBeUndefined();
  });

  it('履歴から開いただけの会話は、過去の操作だと分かるようにする', () => {
    const items = [user, item('a', 'git switch -c feature/12/a')];
    const restoredWhen = (busy: boolean, turnCompletionSeq: number) =>
      collectIssueWork({ busy, turnCompletionSeq, items })?.restored;
    expect(restoredWhen(false, 0)).toBe(true);
    expect(restoredWhen(true, 0)).toBe(false);
    expect(restoredWhen(false, 1)).toBe(false);
  });
});

// extension.tsの配線は単体テストで動かせないので、ソースで固定する
describe('extension.tsの配線', () => {
  const source = readFileSync(path.resolve(__dirname, '../../src/extension.ts'), 'utf8').replace(
    /\s+/g,
    ' ',
  );

  it.each([
    "issueWorkOf: (provider, threadId) => { const state = (provider === 'codex' ? chat : claudeChat).getChatState(threadId); return state === undefined ? undefined : collectIssueWork(state); },",
    'lineageIdOf: (threadId) => lineageRootOf(context.globalStorageUri.fsPath, threadId,',
    'workHistory.recordHandoff(provider, parentThreadId, childThreadId, detail);',
  ])('%s', (wiring) => {
    expect(source).toContain(wiring);
  });
});
