import { describe, expect, it } from 'vitest';

import type { McTurn } from '../../src/webview/missionControl/protocol';
import {
  formatDuration,
  longestTools,
  timingLabel,
} from '../../src/webview/missionControl/toolTimingFormat';

describe('formatDuration', () => {
  it('1分未満は小数1桁の秒、以上は分と秒', () => {
    expect(formatDuration(7000)).toBe('7.0秒');
    expect(formatDuration(125_000)).toBe('2分05秒');
  });

  it('丸めて60秒になる値は分で出す', () => {
    expect(formatDuration(59_940)).toBe('59.9秒');
    expect(formatDuration(59_950)).toBe('1分00秒');
  });

  it('負・NaNは0秒', () => {
    expect(formatDuration(-5)).toBe('0.0秒');
    expect(formatDuration(Number.NaN)).toBe('0.0秒');
  });
});

describe('timingLabel', () => {
  it('確定は実行と待機を出す', () => {
    expect(timingLabel({ state: 'done', activeMs: 7000, waitingMs: 3000 })).toBe(
      '実行 7.0秒・待機 3.0秒',
    );
  });

  it('待機が0なら実行だけ', () => {
    expect(timingLabel({ state: 'done', activeMs: 1000, waitingMs: 0 })).toBe('実行 1.0秒');
  });

  it('記録が無ければ「記録なし」（#2700）', () => {
    expect(timingLabel({ state: 'unrecorded' })).toBe('記録なし');
  });

  it('計測中・未確定を区別する', () => {
    expect(timingLabel({ state: 'running' })).toBe('計測中');
    expect(timingLabel({ state: 'running', waitingMs: 2000 })).toBe('計測中（待機 2.0秒）');
    expect(timingLabel({ state: 'partial' })).toBe('未確定');
    expect(timingLabel({ state: 'partial', activeMs: 6000, waitingMs: 4000 })).toBe(
      '未確定（実行 6.0秒・待機 4.0秒）',
    );
  });
});

describe('longestTools', () => {
  it('実行時間の長い順に上位3件、求まらない行は除く', () => {
    const turns: McTurn[] = [
      { role: 'user', text: 'q', truncated: false },
      {
        role: 'tool',
        text: '',
        truncated: false,
        title: 'a',
        timing: { state: 'done', activeMs: 1 },
      },
      {
        role: 'tool',
        text: '',
        truncated: false,
        title: 'b',
        timing: { state: 'done', activeMs: 5 },
      },
      { role: 'tool', text: '', truncated: false, title: 'c', timing: { state: 'running' } },
      {
        role: 'diff',
        text: '',
        truncated: false,
        title: 'd',
        timing: { state: 'done', activeMs: 3 },
      },
      {
        role: 'tool',
        text: '',
        truncated: false,
        title: 'e',
        timing: { state: 'done', activeMs: 4 },
      },
    ];
    expect(longestTools(turns).map((t) => [t.index, t.title])).toEqual([
      [2, 'b'],
      [5, 'e'],
      [4, 'd'],
    ]);
  });
});
