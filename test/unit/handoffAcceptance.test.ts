import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { ChatState } from '../../src/appserver/chatState';
import {
  buildHandoffAcceptanceInstruction,
  buildHandoffFactsSection,
  extractCreatedReferences,
  hasHandoffAcceptance,
  resolveHandoffGitFacts,
  stateHasHandoffAcceptance,
  withAutoHandoffAcceptance,
} from '../../src/view/handoffAcceptance';

const ID = '20260930T010203-abc123';

describe('buildHandoffAcceptanceInstruction', () => {
  it('系列を渡す場合は照合を報告の前に置く', () => {
    const text = buildHandoffAcceptanceInstruction(ID, true);
    expect(text).toMatch(/1\. 現在有効な指示で旧ログの照合.*\n2\. .*3点/u);
    expect(buildHandoffAcceptanceInstruction(ID)).not.toContain('旧ログの照合');
  });

  it('「これからやること」は範囲の中の手順で、範囲外の工程の着手許可ではないと添える（Issue #2238）', () => {
    for (const withChecklist of [false, true]) {
      const text = buildHandoffAcceptanceInstruction(ID, withChecklist);

      expect(text).toContain(
        '「これからやること」は前セッションで決まった範囲の中の手順であり、範囲外の工程の着手許可ではない',
      );
      expect(text).toContain(`HANDOFF_ACCEPTED ${ID}`);
      // 受領行は手順の最後に残り、範囲の注意は手順より前に置く
      const lines = text.split('\n');
      expect(lines[lines.length - 1]).toContain(`HANDOFF_ACCEPTED ${ID}`);
      expect(text.indexOf('範囲外の工程の着手許可ではない')).toBeLessThan(
        text.indexOf('受け取ったら、次の順で応答すること'),
      );
    }
  });
});

describe('withAutoHandoffAcceptance', () => {
  // 依頼が終わった後に、引き継ぎ先が別の作業を始めないようにする（Issue #2735）
  it('本文の後に、頼まれた作業が終わったら止まる条件と受領行を添える', () => {
    const text = withAutoHandoffAcceptance('本文', ID);
    expect(text.startsWith('本文\n')).toBe(true);
    expect(text).toContain('頼まれた作業が終わったら');
    expect(text).toContain('結果を報告して止まる');
    expect(text.split('\n').at(-1)).toContain(ID);
  });
});

describe('hasHandoffAcceptance', () => {
  it('単独行の一致を受領とみなす', () => {
    expect(hasHandoffAcceptance(`3点\nHANDOFF_ACCEPTED ${ID}\n`, ID)).toBe(true);
  });
  it('idが違う行・装飾付きの行は数えない', () => {
    expect(hasHandoffAcceptance('HANDOFF_ACCEPTED other', ID)).toBe(false);
    expect(hasHandoffAcceptance(`**HANDOFF_ACCEPTED ${ID}**`, ID)).toBe(false);
  });
});

describe('stateHasHandoffAcceptance', () => {
  const state = (items: unknown[]): ChatState => ({ items }) as unknown as ChatState;
  it('agentMessageに行があれば真、userMessageだけなら偽', () => {
    expect(
      stateHasHandoffAcceptance(
        state([{ kind: 'agentMessage', text: `HANDOFF_ACCEPTED ${ID}` }]),
        ID,
      ),
    ).toBe(true);
    expect(
      stateHasHandoffAcceptance(
        state([{ kind: 'userMessage', text: `HANDOFF_ACCEPTED ${ID}` }]),
        ID,
      ),
    ).toBe(false);
  });
});

describe('extractCreatedReferences', () => {
  const cmd = (detail: string, text: string, status = 'completed') =>
    ({ kind: 'commandExecution', detail, text, status }) as never;
  it('成功したcreateの出力URLだけ拾う', () => {
    const refs = extractCreatedReferences([
      cmd('gh pr create --title x', 'https://github.com/o/r/pull/12\n'),
      cmd('gh issue create --title x', 'https://github.com/o/r/issues/7'),
      cmd('gh pr view 3', 'https://github.com/o/r/pull/3'),
      cmd('gh pr create', 'https://github.com/o/r/pull/99', 'failed'),
    ]);
    expect(refs.map((r) => `${r.kind}#${r.number}`)).toEqual(['pr#12', 'issue#7']);
  });
});

describe('buildHandoffFactsSection', () => {
  it('作成物なしと不明値を表す', () => {
    const text = buildHandoffFactsSection(
      { branch: undefined, head: 'abc', diffHash: 'clean' },
      [],
    );
    expect(text).toContain('branch: 不明');
    expect(text).toContain('作成したIssue・PR: なし');
  });
  it('作成物を列挙する', () => {
    const text = buildHandoffFactsSection({ branch: 'b', head: 'h', diffHash: 'd' }, [
      { kind: 'pr', number: '5', url: 'https://x/pull/5' },
    ]);
    expect(text).toContain('PR #5 (https://x/pull/5)');
  });
});

describe('resolveHandoffGitFacts', () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
    dir = undefined;
  });
  it('未追跡ファイルの追加・変更でdiffHashが変わる', async () => {
    dir = mkdtempSync(join(tmpdir(), 'handoff-facts-'));
    const run = (...args: string[]): void => {
      execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
    };
    run('init', '-q');
    run('-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '-q', '--allow-empty', '-m', 'i');
    expect((await resolveHandoffGitFacts(dir, 'b')).diffHash).toBe('clean');
    writeFileSync(join(dir, 'new.txt'), 'a');
    const first = await resolveHandoffGitFacts(dir, 'b');
    expect(first.diffHash).not.toBe('clean');
    writeFileSync(join(dir, 'new.txt'), 'b');
    const second = await resolveHandoffGitFacts(dir, 'b');
    expect(second.diffHash).not.toBe(first.diffHash);
  });
  it('cwd未指定はundefined', async () => {
    expect(await resolveHandoffGitFacts(undefined, 'b')).toEqual({
      branch: 'b',
      head: undefined,
      diffHash: undefined,
    });
  });
});
