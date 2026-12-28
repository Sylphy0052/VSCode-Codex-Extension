import { describe, expect, it, vi } from 'vitest';
import {
  AUTO_CLAUDE_MODEL,
  runHeadlessPromptDetailed,
  CODEX_CONFIG_OVERRIDES,
  CODEX_DENIED_FEATURES,
  buildClaudeHeadlessArgs,
  buildCodexHeadlessArgs,
} from '../../src/loop/headlessCli';
import { configureCodexModelSource } from '../../src/codex/modelFamily';
import type { ModelInfo } from '../../src/codex/modelCatalog';

const { spawnMock } = vi.hoisted(() => ({ spawnMock: vi.fn() }));
vi.mock(import('node:child_process'), async (original) => ({
  ...(await original()),
  spawn: spawnMock,
}));

/**
 * 脇役（Evaluator / Advisor / ゴール下書き）を起動する引数（issue #962）。
 *
 * ここで確かめるのは書き方ではなく**安全契約**そのもの。実測では、禁止の列挙が無い状態の
 * Codexが作業ディレクトリの外・ホーム配下・環境変数を読み、さらに利用者のアカウントに
 * 繋がった外部アプリのツールまで呼べた。引数が1つ欠けるとその状態へ戻るため、
 * 欠落が黙って通らないようにテストで固定する。
 */

/** `--disable X` の X を並び順のまま取り出す。 */
function disabledFeatures(args: readonly string[]): string[] {
  return args.flatMap((arg, index) => (args[index - 1] === '--disable' ? [arg] : []));
}

/** `-c K=V` の K=V を並び順のまま取り出す。 */
function configOverrides(args: readonly string[]): string[] {
  return args.flatMap((arg, index) => (args[index - 1] === '-c' ? [arg] : []));
}

describe('buildCodexHeadlessArgs', () => {
  it('禁止する能力をすべて落とす', () => {
    const args = buildCodexHeadlessArgs('auto', '/tmp/out.txt');
    // 実測で到達を確認した経路。1つでも欠けると読み取りか外部到達が復活する。
    expect(disabledFeatures(args)).toEqual([
      'shell_tool',
      'unified_exec',
      'apps',
      'plugins',
      'browser_use',
      'browser_use_external',
      'browser_use_full_cdp_access',
      'in_app_browser',
      'computer_use',
      'image_generation',
      'multi_agent',
      'view_image',
      'code_mode_host',
    ]);
  });

  it('フラグで落とせない能力を設定値で塞ぐ', () => {
    const args = buildCodexHeadlessArgs('auto', '/tmp/out.txt');
    expect(configOverrides(args)).toEqual([
      'tools.web_search=false',
      'shell_environment_policy.inherit=none',
    ]);
  });

  it('公開している禁止リストと実際の引数が一致する', () => {
    // 定数だけ直して引数の組み立てを直し忘れる、の逆も同じく防ぐ。
    const args = buildCodexHeadlessArgs('auto', '/tmp/out.txt');
    expect(disabledFeatures(args)).toEqual([...CODEX_DENIED_FEATURES]);
    expect(configOverrides(args)).toEqual([...CODEX_CONFIG_OVERRIDES]);
  });

  it('既存の必須引数を残す', () => {
    const args = buildCodexHeadlessArgs('auto', '/tmp/out.txt');
    expect(args[0]).toBe('exec');
    expect(args).toContain('--ephemeral');
    expect(args).toContain('--ignore-user-config');
    expect(args).toContain('--skip-git-repo-check');
    expect(args[args.indexOf('--sandbox') + 1]).toBe('read-only');
    expect(args[args.indexOf('-o') + 1]).toBe('/tmp/out.txt');
  });

  it('modelの指定によらず禁止の集合が変わらない', () => {
    const auto = buildCodexHeadlessArgs('auto', '/tmp/out.txt');
    const empty = buildCodexHeadlessArgs('', '/tmp/out.txt');
    const explicit = buildCodexHeadlessArgs('gpt-5-codex', '/tmp/out.txt');
    expect(disabledFeatures(empty)).toEqual(disabledFeatures(auto));
    expect(disabledFeatures(explicit)).toEqual(disabledFeatures(auto));
    expect(configOverrides(explicit)).toEqual(configOverrides(auto));
  });

  it('modelは指定したときだけ渡す', () => {
    expect(buildCodexHeadlessArgs('auto', '/tmp/out.txt')).not.toContain('-m');
    expect(buildCodexHeadlessArgs('', '/tmp/out.txt')).not.toContain('-m');
    const explicit = buildCodexHeadlessArgs('gpt-5-codex', '/tmp/out.txt');
    expect(explicit[explicit.indexOf('-m') + 1]).toBe('gpt-5-codex');
  });

  it('禁止リストが空でないこと（テストの陽性対照）', () => {
    // 上の比較はどちらも空なら通ってしまうため、空でないことを別に押さえる。
    expect(CODEX_DENIED_FEATURES.length).toBeGreaterThan(0);
    expect(CODEX_CONFIG_OVERRIDES.length).toBeGreaterThan(0);
  });
});

describe('buildClaudeHeadlessArgs', () => {
  it('ツールと利用者設定を無効化する', () => {
    const args = buildClaudeHeadlessArgs('auto');
    expect(args).toContain('-p');
    expect(args[args.indexOf('--tools') + 1]).toBe('');
    expect(args[args.indexOf('--setting-sources') + 1]).toBe('');
    expect(args[args.indexOf('--output-format') + 1]).toBe('json');
  });

  it('modelの既定を補い、指定があれば従う', () => {
    const auto = buildClaudeHeadlessArgs('auto');
    expect(auto[auto.indexOf('--model') + 1]).toBe(AUTO_CLAUDE_MODEL);
    const empty = buildClaudeHeadlessArgs('');
    expect(empty[empty.indexOf('--model') + 1]).toBe(AUTO_CLAUDE_MODEL);
    const explicit = buildClaudeHeadlessArgs('sonnet');
    expect(explicit[explicit.indexOf('--model') + 1]).toBe('sonnet');
  });
});

describe('runHeadlessPromptDetailed（ローカルの会話）', () => {
  it.each(['claude', 'codex'] as const)(
    'localなら子プロセスを起動せず、失敗理由がlocal-conversationになる (%s)',
    async (provider) => {
      spawnMock.mockClear();
      const cacheable = vi.fn(() => true);
      const outcome = await runHeadlessPromptDetailed(
        {
          provider,
          conversationInference: 'local',
          executable: 'fixture',
          model: 'auto',
          timeoutMs: 1_000,
          cacheable,
        },
        'fixture-prompt',
      );
      expect(outcome).toEqual({ ok: false, reason: 'local-conversation' });
      expect(spawnMock).not.toHaveBeenCalled();
      expect(cacheable).not.toHaveBeenCalled();
    },
  );
});

describe('runHeadlessPromptDetailed（系統名のモデル。Issue #2923）', () => {
  it('codex execへは一覧の最新の版を渡す', async () => {
    configureCodexModelSource({
      list: async () => [{ slug: 'gpt-6-luna' }, { slug: 'gpt-6.1-luna' }] as ModelInfo[],
      warn: () => undefined,
    });
    spawnMock.mockClear();
    spawnMock.mockImplementation(() => {
      throw new Error('fixture');
    });
    try {
      await runHeadlessPromptDetailed(
        {
          provider: 'codex',
          conversationInference: 'cloud',
          executable: 'fixture',
          model: 'luna',
          timeoutMs: 1_000,
        },
        'fixture-prompt',
      );
    } finally {
      configureCodexModelSource(undefined);
    }
    const args = spawnMock.mock.calls[0]?.[1] as string[];
    expect(args[args.indexOf('-m') + 1]).toBe('gpt-6.1-luna');
  });
});
