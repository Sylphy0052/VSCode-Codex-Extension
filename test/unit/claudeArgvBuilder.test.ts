import { describe, expect, it } from 'vitest';
import { buildClaudeStreamArgs, isUnsafeClaudeCombination } from '../../src/claude/argvBuilder';
import { emptyClaudeConfig, type ClaudeConfig } from '../../src/claude/types';

const ID = '019fd79f-1e16-7b60-b9d2-0324b275ed81';
const NEW_ID = '019fd7a6-d25e-7bd2-b181-751e467277f3';

const config = (overrides: Partial<ClaudeConfig> = {}): ClaudeConfig => ({
  ...emptyClaudeConfig,
  ...overrides,
});

describe('buildClaudeStreamArgs', () => {
  it('withoutToolsではツールもMCPも渡さず、利用者の追加引数で戻せない（Issue #2428）', () => {
    const build = (withoutTools: boolean) =>
      buildClaudeStreamArgs({
        target: { kind: 'new' },
        sessionId: NEW_ID,
        cwd: '/w/repo',
        config: config({ withoutTools, additionalArgs: ['--mcp-config', '/x.json'] }),
      }).args;
    const args = build(true);
    expect(args[args.indexOf('--tools') + 1]).toBe('');
    expect(args).toContain('--strict-mcp-config');
    expect(args).not.toContain('--mcp-config');
    expect(build(false)).not.toContain('--tools');
    expect(build(false)).toContain('--mcp-config');
  });

  it('常駐チャット用のstream-json引数を組み立てる', () => {
    const { args } = buildClaudeStreamArgs({
      target: { kind: 'new' },
      sessionId: NEW_ID,
      cwd: '/w/repo',
      config: config({ model: 'sonnet' }),
    });
    expect(args.slice(0, 10)).toEqual([
      '--print',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--verbose',
      '--include-partial-messages',
      '--replay-user-messages',
      '--permission-prompt-tool',
      'stdio',
    ]);
    expect(args).toContain('--session-id');
    expect(args).toContain(NEW_ID);
    expect(args).toContain('sonnet');
  });

  // issue #276: これが無いとCLIは承認要求を出さずにツール呼び出しを自動拒否する
  it('承認要求をcontrol protocolへ流す指定を必ず含む', () => {
    for (const permissionMode of ['', 'manual', 'acceptEdits', 'plan', 'bypassPermissions']) {
      const { args } = buildClaudeStreamArgs({
        target: { kind: 'new' },
        sessionId: NEW_ID,
        cwd: '/w/repo',
        config: config({ permissionMode }),
      });
      const at = args.indexOf('--permission-prompt-tool');
      expect(at).toBeGreaterThanOrEqual(0);
      expect(args[at + 1]).toBe('stdio');
    }
  });

  it('resumeでは -r を使い --session-id を渡さない', () => {
    const { args } = buildClaudeStreamArgs({
      target: { kind: 'resume', sessionId: ID },
      sessionId: undefined,
      cwd: '/w/repo',
      config: config(),
    });
    expect(args).toContain('-r');
    expect(args).not.toContain('--session-id');
  });

  it('forkでは -r <元> --fork-session --session-id <新> を渡す（Issue #2209）', () => {
    const forkId = '11111111-2222-4333-8444-555555555555';
    const { args } = buildClaudeStreamArgs({
      target: { kind: 'fork', sessionId: ID },
      sessionId: forkId,
      cwd: '/w/repo',
      config: config(),
    });
    expect(args).toEqual(
      expect.arrayContaining(['-r', ID, '--fork-session', '--session-id', forkId]),
    );
  });

  it('forkで新idが不正なら例外にする', () => {
    expect(() =>
      buildClaudeStreamArgs({
        target: { kind: 'fork', sessionId: ID },
        sessionId: '--evil',
        cwd: '/w/repo',
        config: config(),
      }),
    ).toThrow();
  });

  it('途中からの分岐では --resume-session-at <切る位置> を足す（Issue #2210）', () => {
    const forkId = '11111111-2222-4333-8444-555555555555';
    const at = '66666666-7777-4888-9999-aaaaaaaaaaaa';
    const { args } = buildClaudeStreamArgs({
      target: { kind: 'fork', sessionId: ID, resumeSessionAt: at },
      sessionId: forkId,
      cwd: '/w/repo',
      config: config(),
    });
    expect(args).toEqual(
      expect.arrayContaining(['-r', ID, '--fork-session', '--resume-session-at', at]),
    );
    expect(args[args.indexOf('--resume-session-at') + 1]).toBe(at);
  });

  it('切る位置が無ければ --resume-session-at を付けない', () => {
    const { args } = buildClaudeStreamArgs({
      target: { kind: 'fork', sessionId: ID },
      sessionId: '11111111-2222-4333-8444-555555555555',
      cwd: '/w/repo',
      config: config(),
    });
    expect(args).not.toContain('--resume-session-at');
  });

  it('切る位置がuuidの形でなければ例外にする（フラグの注入を防ぐ）', () => {
    expect(() =>
      buildClaudeStreamArgs({
        target: { kind: 'fork', sessionId: ID, resumeSessionAt: '--dangerously-skip-permissions' },
        sessionId: '11111111-2222-4333-8444-555555555555',
        cwd: '/w/repo',
        config: config(),
      }),
    ).toThrow();
  });
});

describe('isUnsafeClaudeCombination', () => {
  it('全承認スキップだけを危険とみなす', () => {
    expect(isUnsafeClaudeCombination(config({ permissionMode: 'bypassPermissions' }))).toBe(true);
    expect(isUnsafeClaudeCombination(config({ permissionMode: 'acceptEdits' }))).toBe(false);
    expect(isUnsafeClaudeCombination(config())).toBe(false);
  });

  it('追加引数での迂回も検出する', () => {
    expect(
      isUnsafeClaudeCombination(config({ additionalArgs: ['--dangerously-skip-permissions'] })),
    ).toBe(true);
  });
});
