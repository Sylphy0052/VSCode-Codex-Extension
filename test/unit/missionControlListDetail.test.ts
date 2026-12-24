import { describe, expect, it } from 'vitest';
import { resolveKey } from '../../src/webview/missionControl/keys';
import { logMaxHeight } from '../../src/webview/missionControl/logFit';
import {
  EMPTY_FILTER,
  nextWaitingRow,
  revealFilter,
  rowTitle,
  type McFilter,
} from '../../src/webview/missionControl/logic';

describe('Mission Controlの一覧と詳細（Issue #2825）', () => {
  describe('revealFilter', () => {
    const item = { provider: 'codex' as const, isCurrentWindow: false, repoKey: '/w/a' };
    const base: McFilter = { ...EMPTY_FILTER, query: '在庫', repoKey: '/w/a', provider: 'codex' };

    it('見えている項目では何も外さない', () => {
      expect(revealFilter(base, item, () => true)).toBe(base);
    });

    it('合わない条件だけを外し、合う条件と検索語は残す', () => {
      const filter: McFilter = { ...base, currentWindowOnly: true };
      expect(revealFilter(filter, item, (f) => !f.currentWindowOnly)).toEqual(base);
    });

    it('CLI・リポジトリ・状態が合わなければ、それぞれ「すべて」に戻す', () => {
      const filter: McFilter = {
        ...base,
        provider: 'claude',
        repoKey: '/w/b',
        activity: 'idle',
      };
      const next = revealFilter(filter, { ...item, activity: 'running' }, (f) => f !== filter);
      expect(next).toMatchObject({ provider: 'all', query: '在庫' });
      expect(next.repoKey).toBeUndefined();
      expect(next.activity).toBeUndefined();
    });

    it('検索語は、ほかを外しても隠れているときだけ消す', () => {
      expect(revealFilter(base, item, (f) => f.query === '')).toEqual({ ...base, query: '' });
    });
  });

  it('nextWaitingRowは、選択が一覧に無ければ端から探し、当たる行が無ければundefined', () => {
    const ids = ['a', 'b', 'c'];
    expect(nextWaitingRow(ids, new Set(['a', 'c']), undefined, 1)).toBe('a');
    expect(nextWaitingRow(ids, new Set(['a', 'c']), undefined, -1)).toBe('c');
    // 選択中の1件だけが返事待ちなら、その場に留まる
    expect(nextWaitingRow(ids, new Set(['b']), 'b', 1)).toBe('b');
    expect(nextWaitingRow(ids, new Set(), 'b', 1)).toBeUndefined();
    expect(nextWaitingRow([], new Set(['b']), 'b', -1)).toBeUndefined();
  });

  it('rowTitleは、先頭のCLI名だけを省く', () => {
    expect(rowTitle('Claude Code: 在庫')).toBe('在庫');
    expect(rowTitle('Claude: 分岐')).toBe('分岐');
    expect(rowTitle('Codex: 在庫')).toBe('在庫');
    expect(rowTitle('Codexの設定: 在庫')).toBe('Codexの設定: 在庫');
    expect(rowTitle('比較 Codex: 在庫')).toBe('比較 Codex: 在庫');
    expect(rowTitle('Codex: ')).toBe('Codex: ');
  });

  it('会話の欄は指示欄が収まる高さまで伸ばし、180pxより低くしない', () => {
    expect(logMaxHeight(537, 334)).toBe(193);
    expect(logMaxHeight(537, 500)).toBe(180);
  });

  it('Shift+EnterとEnterを見分け、送信のCtrl+EnterはShiftを問わない', () => {
    const input = { ctrlKey: false, metaKey: false, altKey: false, inEditable: false };
    const kind = (over: Partial<Parameters<typeof resolveKey>[0]>): string | undefined =>
      resolveKey({ ...input, key: 'Enter', ...over })?.command.kind;
    expect(kind({})).toBe('detail');
    expect(kind({ shiftKey: true })).toBe('openTab');
    expect(kind({ shiftKey: true, inEditable: true })).toBeUndefined();
    expect(kind({ ctrlKey: true })).toBe('submit');
    expect(kind({ ctrlKey: true, shiftKey: true })).toBe('submit');
  });
});
