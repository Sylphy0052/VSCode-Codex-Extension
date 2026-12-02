import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ClaudeStreamSession, type ClaudeSpawnPort } from '../../src/claude/streamSession';
import { emptyClaudeConfig } from '../../src/claude/types';
import type { Logger } from '../../src/log';
import { createFakeChildProcess } from '../helpers/fakeChildProcess';

const fakeLogger: Logger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  show: () => undefined,
};

const KEYS = ['SKILL_RETRO_DISABLE', 'DECISION_GATE_DISABLE'] as const;
const saved: Partial<Record<(typeof KEYS)[number], string | undefined>> = {};

beforeEach(() => {
  for (const k of KEYS) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
});

afterEach(() => {
  for (const k of KEYS) {
    const v = saved[k];
    if (v === undefined) {
      delete process.env[k];
    } else {
      process.env[k] = v;
    }
  }
});

/** セッションを起動し、spawnへ渡った環境変数を返す。 */
function launchEnv(suppress: boolean): NodeJS.ProcessEnv {
  let captured: NodeJS.ProcessEnv | undefined;
  const spawnProcess: ClaudeSpawnPort = (_command, _args, options) => {
    captured = options.env;
    return createFakeChildProcess().proc;
  };
  const session = new ClaudeStreamSession(
    () => 'claude',
    fakeLogger,
    () => undefined,
    () => undefined,
    () => undefined,
    undefined,
    spawnProcess,
  );
  if (suppress) {
    session.setSuppressSkillRetro(true);
  }
  session.start({
    cwd: '/w',
    target: { kind: 'new' },
    sessionId: '11111111-1111-1111-1111-111111111111',
    config: emptyClaudeConfig,
  });
  if (captured === undefined) {
    throw new Error('spawnが呼ばれなかった');
  }
  return captured;
}

describe('ClaudeStreamSession: 工程セッションのpluginのhookを止める環境変数（Issue #2087・#2238）', () => {
  it('工程セッションにはSKILL_RETRO_DISABLEとDECISION_GATE_DISABLEを1で渡す', () => {
    const env = launchEnv(true);

    expect(env['SKILL_RETRO_DISABLE']).toBe('1');
    expect(env['DECISION_GATE_DISABLE']).toBe('1');
  });

  it('通常の会話には渡さない', () => {
    const env = launchEnv(false);

    expect(env['SKILL_RETRO_DISABLE']).toBeUndefined();
    expect(env['DECISION_GATE_DISABLE']).toBeUndefined();
  });
});
