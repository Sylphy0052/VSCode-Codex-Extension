import { describe, expect, it } from 'vitest';

import { describeForkLaunchFailure, findForkPoint } from '../../src/claude/forkPoint';

const U1 = '11111111-1111-4111-8111-111111111111';
const A1 = '22222222-2222-4222-8222-222222222222';
const S1 = '33333333-3333-4333-8333-333333333333';
const U2 = '44444444-4444-4444-8444-444444444444';
const U3 = '55555555-5555-4555-8555-555555555555';

const line = (value: Record<string, unknown>): string => JSON.stringify(value);
const user = (uuid: string, parentUuid: unknown): string =>
  line({ type: 'user', uuid, parentUuid, message: { role: 'user', content: 'x' } });

const BASE = [
  user(U1, null),
  line({ type: 'assistant', uuid: A1, parentUuid: U1 }),
  // 親はsystem行（hookの記録など）であることが多い
  line({ type: 'system', subtype: 'stop_hook_summary', uuid: S1, parentUuid: A1 }),
  user(U2, S1),
];

describe('findForkPoint: resume-session-atで切る位置の事前検証（Issue #2210）', () => {
  it('途中の発言は親のuuidで切る', () => {
    expect(findForkPoint(BASE.join('\n'), U2)).toEqual({ kind: 'cut', resumeAt: S1 });
  });

  it('最初の発言（親がnull）はfirst', () => {
    expect(findForkPoint(BASE.join('\n'), U1)).toEqual({ kind: 'first' });
  });

  it('transcriptに無い発言はnotFound', () => {
    expect(findForkPoint(BASE.join('\n'), U3)).toEqual({ kind: 'notFound' });
  });

  it('assistantの行のuuidは対象にしない', () => {
    expect(findForkPoint(BASE.join('\n'), A1)).toEqual({ kind: 'notFound' });
  });

  it('最後のcompact_boundaryより前の発言はbeforeCompact', () => {
    const content = [
      ...BASE,
      line({ type: 'system', subtype: 'compact_boundary', uuid: 'c', parentUuid: null }),
      user(U3, 'c'),
    ].join('\n');
    expect(findForkPoint(content, U2)).toEqual({ kind: 'beforeCompact' });
  });

  it('compactより後の発言は切れる', () => {
    const content = [
      line({ type: 'system', subtype: 'compact_boundary', uuid: S1, parentUuid: null }),
      user(U3, S1),
    ].join('\n');
    expect(findForkPoint(content, U3)).toEqual({ kind: 'cut', resumeAt: S1 });
  });

  it('親がuuidの形でなければ切らない（起動引数への注入を防ぐ）', () => {
    const content = user(U2, '--dangerously-skip-permissions');
    expect(findForkPoint(content, U2)).toEqual({ kind: 'notFound' });
  });

  it('壊れた行・空行は読み飛ばす', () => {
    const content = ['{broken', '', ...BASE, '"string"'].join('\n');
    expect(findForkPoint(content, U2)).toEqual({ kind: 'cut', resumeAt: S1 });
  });

  it('同じuuidの行が複数あれば最後の行を採る', () => {
    const content = [...BASE, user(U2, A1)].join('\n');
    expect(findForkPoint(content, U2)).toEqual({ kind: 'cut', resumeAt: A1 });
  });
});

describe('describeForkLaunchFailure: resume-session-atでの起動失敗の文言', () => {
  it('古いCLIが引数を知らないときは更新を促す', () => {
    const text = describeForkLaunchFailure("error: unknown option '--resume-session-at'");
    expect(text).toContain('CLIを更新');
  });

  it('それ以外はそのまま返す', () => {
    expect(describeForkLaunchFailure('No message found')).toBe('No message found');
  });
});
