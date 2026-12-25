import { beforeEach, describe, expect, it } from 'vitest';
import { __mock } from '../mocks/vscode';
import { pickHandoffCostPreset } from '../../src/view/handoffModelChoice';
import { modelMatches } from '../../src/view/handoffModelVerify';

/** モデルの並びを3〜4段にした影響が、照合と選択画面に届いているか（Issue #2843）。 */
describe('引き継ぎ先の照合', () => {
  it('別名fableを、解決後の完全なIDと照合する', () => {
    expect(modelMatches('fable', 'claude-fable-5-2')).toBe(true);
    expect(modelMatches('fable', 'claude-opus-5-6')).toBe(false);
  });
});

describe('コスト方針の選択画面', () => {
  beforeEach(() => {
    __mock.reset();
  });

  async function details(agent: 'codex' | 'claude'): Promise<string[]> {
    let shown: string[] = [];
    __mock.showQuickPickAnswer = (items) => {
      shown = (items as { detail?: string }[]).map((item) => item.detail ?? '');
      return undefined;
    };
    await pickHandoffCostPreset(agent);
    return shown;
  }

  it('Claude CodeはlowがSonnetになることと、Fableの請求を示す', async () => {
    const [low, balanced, full] = await details('claude');
    expect(low).toContain('Sonnet');
    expect(balanced).toContain('Fableは使わない');
    expect(full).toContain('利用クレジット');
  });

  it('CodexはCodexの系統名を示す', async () => {
    const [, balanced] = await details('codex');
    expect(balanced).toContain('Astra');
  });
});
