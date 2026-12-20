import { describe, expect, it } from 'vitest';

import {
  MAX_SETTING_EVENTS,
  explainAgySetting,
  recordReached,
  recordRequested,
  recordSetting,
  startTrail,
} from '../../src/antigravity/settingOrigin';
import { HIDDEN_SETTING_VALUE } from '../../src/view/settingOrigin';

const brief = (key: 'model' | 'mode', trail: Parameters<typeof explainAgySetting>[1]) =>
  explainAgySetting(key, trail).orderedSources.map(({ origin, value, state }) => [
    origin,
    value,
    state,
  ]);

describe('Antigravityの設定の採用経路（#2405）', () => {
  it('新規の会話はCLIの既定を採用し、値が届かなければ空のまま採用にする', () => {
    const trail = startTrail('cliDefault', { model: 'g', mode: '' });
    expect(explainAgySetting('model', trail)).toMatchObject({
      winner: 'cliDefault',
      maskedValue: 'g',
      orderedSources: [
        { origin: 'cliDefault', state: 'winner', note: expect.stringContaining('未確認') },
      ],
    });
    expect(brief('mode', trail)).toEqual([['cliDefault', '', 'winner']]);
  });

  it('読み込んだ会話はCLIが復元した値として示す', () => {
    expect(
      explainAgySetting('model', startTrail('restored', { model: 'g', mode: 'plan' })).winner,
    ).toBe('restored');
  });

  it('CLIの既定と同じ値を指定しても、採用元は指定に移り、既定は上書き済みになる', () => {
    const trail = recordRequested(
      startTrail('cliDefault', { model: 'g', mode: 'default' }),
      'launch',
      { model: 'g', mode: '' },
      { model: 'g', mode: 'default' },
    );
    expect(brief('model', trail)).toEqual([
      ['launch', 'g', 'winner'],
      ['cliDefault', 'g', 'shadowed'],
    ]);
    // 空の指定はCLIの値のまま
    expect(brief('mode', trail)).toEqual([['cliDefault', 'default', 'winner']]);
  });

  it('使えない指定は無視として残し、選び直した値を採用する', () => {
    const trail = recordRequested(
      startTrail('cliDefault', { model: 'g', mode: 'default' }),
      'sidebar',
      { model: 'x', mode: 'y' },
      { model: 'm', mode: '' },
    );
    expect(brief('model', trail)).toEqual([
      ['repick', 'm', 'winner'],
      ['sidebar', 'x', 'ignored'],
      ['cliDefault', 'g', 'shadowed'],
    ]);
    // 選び直しが「CLIの既定で続行」なら、CLIの値のまま
    expect(brief('mode', trail)).toEqual([
      ['sidebar', 'y', 'ignored'],
      ['cliDefault', 'default', 'winner'],
    ]);
    expect(explainAgySetting('model', trail).orderedSources[1]?.note).toBe('この会話では使えない');
  });

  it('開始時の指定が途中で失敗したら、今の値まで届いた設定だけを記録する', () => {
    const start = startTrail('cliDefault', { model: 'g', mode: 'default' });
    // モデルは変わり、モードの変更で失敗した
    const trail = recordReached(
      start,
      'branch',
      { model: 'm', mode: 'plan' },
      { model: 'm', mode: 'plan' },
      { model: 'm', mode: 'default' },
    );
    expect(brief('model', trail)).toEqual([
      ['branch', 'm', 'winner'],
      ['cliDefault', 'g', 'shadowed'],
    ]);
    expect(brief('mode', trail)).toEqual([['cliDefault', 'default', 'winner']]);
    // 何も変えられなければ記録しない
    expect(
      recordReached(
        start,
        'branch',
        { model: 'm', mode: 'plan' },
        { model: 'm', mode: 'plan' },
        {
          model: 'g',
          mode: 'default',
        },
      ),
    ).toEqual(start);
  });

  it('後からの変更が採用になり、変更の失敗は値を未確認として採用にする', () => {
    let trail = startTrail('cliDefault', { model: 'g', mode: 'default' });
    trail = recordSetting(trail, 'mode', { origin: 'conversation', value: 'plan' });
    trail = recordSetting(trail, 'mode', { origin: 'cliNotice', value: 'default' });
    expect(brief('mode', trail)).toEqual([
      ['cliNotice', 'default', 'winner'],
      ['conversation', 'plan', 'shadowed'],
      ['cliDefault', 'default', 'shadowed'],
    ]);
    trail = recordSetting(trail, 'mode', { origin: 'failed', value: '' });
    expect(explainAgySetting('mode', trail)).toMatchObject({ winner: 'failed', maskedValue: '' });
    // 他方の設定は変わらない
    expect(brief('model', trail)).toEqual([['cliDefault', 'g', 'winner']]);
  });

  it('上限を超えたら開始時の値を残して古い変更から捨てる', () => {
    let trail = startTrail('cliDefault', { model: 'g', mode: '' });
    for (let i = 0; i < MAX_SETTING_EVENTS + 5; i++)
      trail = recordSetting(trail, 'model', { origin: 'conversation', value: `m${String(i)}` });
    const sources = explainAgySetting('model', trail).orderedSources;
    expect(sources).toHaveLength(MAX_SETTING_EVENTS);
    expect(sources[0]).toMatchObject({
      value: `m${String(MAX_SETTING_EVENTS + 4)}`,
      state: 'winner',
    });
    expect(sources.at(-1)).toMatchObject({ origin: 'cliDefault', value: 'g' });
  });

  it('名前の形でない値は伏せる', () => {
    const trail = startTrail('cliDefault', { model: 'sk-abc def', mode: '' });
    expect(explainAgySetting('model', trail).orderedSources[0]?.value).toBe(HIDDEN_SETTING_VALUE);
  });

  it('どの経路も開く先を持たない', () => {
    const trail = recordSetting(startTrail('cliDefault', { model: 'g', mode: '' }), 'model', {
      origin: 'list',
      value: 'm',
    });
    expect(explainAgySetting('model', trail).orderedSources.every((s) => !s.openable)).toBe(true);
  });
});
