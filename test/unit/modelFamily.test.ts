import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  configureCodexModelSource,
  latestCodexFamilyModel,
  resolveCodexModel,
} from '../../src/codex/modelFamily';
import type { ModelInfo } from '../../src/codex/modelCatalog';

function models(...slugs: string[]): ModelInfo[] {
  return slugs.map((slug) => ({ slug }) as ModelInfo);
}

describe('latestCodexFamilyModel', () => {
  it('系統の中で版が最大のものを選ぶ。版は数として比べる', () => {
    const list = models('gpt-6.9-sol', 'gpt-6.10-sol', 'gpt-6.2-sol', 'gpt-7-luna');
    expect(latestCodexFamilyModel('sol', list)).toBe('gpt-6.10-sol');
  });

  it('系統名の後ろに続きがある名前は選ばない', () => {
    expect(latestCodexFamilyModel('sol', models('gpt-6.3-sol-mini'))).toBeUndefined();
  });
});

describe('resolveCodexModel（Issue #2923）', () => {
  afterEach(() => configureCodexModelSource(undefined));

  function use(list: () => Promise<readonly ModelInfo[]>) {
    const warn = vi.fn();
    const spy = vi.fn(list);
    configureCodexModelSource({ list: spy, warn });
    return { warn, list: spy };
  }

  it('系統名は一覧の最新版にする', async () => {
    use(async () => models('gpt-6.1-sol', 'gpt-6.2-sol'));
    expect(await resolveCodexModel('sol')).toBe('gpt-6.2-sol');
  });

  it.each(['gpt-6.1-sol', 'auto', '', 'sonnet'])(
    '系統名でない「%s」は一覧を読まずにそのまま返す',
    async (model) => {
      const { list } = use(async () => models('gpt-6.2-sol'));
      expect(await resolveCodexModel(model)).toBe(model);
      expect(list).not.toHaveBeenCalled();
    },
  );

  it('一覧に系統が無ければ空にして警告する', async () => {
    const { warn } = use(async () => models('gpt-6-luna'));
    expect(await resolveCodexModel('sol')).toBe('');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('sol'));
  });

  it('一覧の取得が失敗しても例外にせず空にする', async () => {
    const { warn } = use(async () => {
      throw new Error('boom');
    });
    expect(await resolveCodexModel('luna')).toBe('');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('boom'));
  });
});

describe('resolveCodexModel（一覧が返らない場合）', () => {
  afterEach(() => {
    configureCodexModelSource(undefined);
    vi.useRealTimers();
  });

  it('上限で打ち切って空にし、警告する', async () => {
    vi.useFakeTimers();
    const warn = vi.fn();
    configureCodexModelSource({ list: () => new Promise(() => {}), warn });
    const resolved = resolveCodexModel('sol');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await resolved).toBe('');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('応答がありません'));
  });
});
