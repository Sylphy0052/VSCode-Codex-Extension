import { describe, expect, it } from 'vitest';
import { isFromDescendantFrame } from '../../src/webview/missionControl/bridge';

describe('isFromDescendantFrame（Issue #2519のレビュー）', () => {
  // 最上位のウィンドウは自分自身を親に持つ
  const top: { parent?: unknown } = {};
  top.parent = top;
  const self = { parent: top };

  it('子と孫のフレームは子孫とみなす', () => {
    const child = { parent: self };
    const grandChild = { parent: child };
    expect(isFromDescendantFrame(child, self)).toBe(true);
    expect(isFromDescendantFrame(grandChild, self)).toBe(true);
  });

  it('source無し・自分自身・親（VS Code版のホスト）は子孫ではない', () => {
    expect(isFromDescendantFrame(undefined, self)).toBe(false);
    expect(isFromDescendantFrame(null, self)).toBe(false);
    expect(isFromDescendantFrame(self, self)).toBe(false);
    expect(isFromDescendantFrame(top, self)).toBe(false);
  });

  it('別の枝のフレームは子孫ではなく、たどり切れないほど深いものは子孫として扱う', () => {
    expect(isFromDescendantFrame({ parent: top }, self)).toBe(false);
    let deep: { parent: unknown } = { parent: self };
    for (let i = 0; i < 20; i += 1) deep = { parent: deep };
    expect(isFromDescendantFrame(deep, self)).toBe(true);
  });
});
