import { describe, expect, it } from 'vitest';
import {
  appendRequestInstructions,
  describeRequestInstructions,
  restoreRequestInstructions,
  setRequestInstruction,
} from '../../src/view/requestInstructions';

const configs = (prosCons: boolean, turnSummary: boolean) => ({
  prosCons: { enabled: prosCons, instruction: '比較' },
  turnSummary: { enabled: turnSummary, instruction: '要約' },
});

describe('任意指示の依頼単位の指定（Issue #2340）', () => {
  it.each([
    ['既定OFFでは付けない', {}, configs(false, false), '依頼'],
    ['設定がオンなら毎回付ける', {}, configs(true, true), '依頼\n\n比較\n\n要約'],
    ['オフでも今回だけ付ける', { turnSummary: true }, configs(false, false), '依頼\n\n要約'],
    ['オンでも今回だけ外す', { prosCons: false }, configs(true, true), '依頼\n\n要約'],
  ])('%s', (_, overrides, config, expected) => {
    expect(appendRequestInstructions('依頼', overrides, config)).toBe(expected);
  });

  it('操作の名前と、押したときに置く値がそろう', () => {
    const config = configs(true, false);
    const { actions } = describeRequestInstructions({}, config);
    expect(actions.prosCons).toEqual({ label: '次の送信だけメリデメ説明を外す', value: false });
    expect(actions.turnSummary).toEqual({ label: '次の送信だけターン要約を付ける', value: true });

    const chosen = setRequestInstruction({}, 'prosCons', actions.prosCons.value);
    const cancel = describeRequestInstructions(chosen, config).actions.prosCons;
    expect(cancel).toEqual({ label: 'メリデメ説明の今回の指定を取り消す', value: null });
    expect(setRequestInstruction(chosen, 'prosCons', cancel.value)).toEqual({});
  });

  it('次の送信に付く指示と、今回だけ外す指示を示す', () => {
    const hint = (...args: Parameters<typeof describeRequestInstructions>) =>
      describeRequestInstructions(...args).hint;
    expect(hint({}, configs(false, false))).toBe('');
    expect(hint({ turnSummary: true }, configs(true, false))).toBe(
      '次の送信に追加: メリデメ説明・ターン要約（今回だけ）',
    );
    expect(hint({ prosCons: false }, configs(true, false))).toBe('今回は外す: メリデメ説明');
    // 指示文が空なら実際には付かない
    const empty = { ...configs(true, false), prosCons: { enabled: true, instruction: ' ' } };
    expect(hint({}, empty)).toBe('');
  });

  it('戻すときは、待つ間に置かれた新しい指定を残す', () => {
    expect(
      restoreRequestInstructions({ prosCons: false }, { prosCons: true, turnSummary: true }),
    ).toEqual({ prosCons: false, turnSummary: true });
  });
});
