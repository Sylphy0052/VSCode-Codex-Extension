import { describe, expect, it } from 'vitest';
import type { SkillView } from '../../src/provider/skills';
import { findExplicitCodexSkill, shouldSelectSkill } from '../../src/reflex/skillSelect';

describe('Reflexのskill選択を省く境界', () => {
  it.each([
    ['ありがとう', false, false],
    ['ありがとうございます！', false, false],
    ['ありがとう', true, true],
    ['ありがとう。続けてレビューして', false, true],
    ['スキルは使わないで。', true, false],
    ['スキルは使わないで。代わりにコミットして', false, true],
    ['レビューせずに変更をコミットして', false, true],
    ['レビューかコミットが必要か、候補を判断して', false, true],
    [' /review この差分', true, false],
    [' ', true, false],
  ])('%s（添付 %s）の判定要否は%s', (text, hasAttachments, expected) => {
    expect(shouldSelectSkill(text, hasAttachments)).toBe(expected);
  });

  const review: SkillView = {
    name: 'review',
    description: 'コードレビュー',
    key: '/skills/review/SKILL.md',
    enabled: true,
    origin: 'user',
    originDetail: undefined,
    toggleable: true,
  };

  it('先頭の単独指定を有効なskillに解決する', () => {
    expect(findExplicitCodexSkill('$review この差分', [review])).toEqual({
      name: 'review',
      path: review.key,
    });
    expect(findExplicitCodexSkill('$review かんたんに見て', [review])?.name).toBe('review');
    const qualified = { ...review, name: 'team.review' };
    expect(findExplicitCodexSkill('$team.review この差分', [qualified])).toEqual({
      name: qualified.name,
      path: qualified.key,
    });
  });

  it.each([
    '$review は使わないで、変更をコミットして',
    '$review を使わずにコミットして',
    '$review は実行しないで、コミットして',
    '$review について説明して',
    '$review かコミットか判断して',
    '$review is not needed. Commit the changes.',
  ])('先頭のskill名への言及を明示選択と見なさない: %s', (text) => {
    expect(findExplicitCodexSkill(text, [review])).toBeUndefined();
    expect(shouldSelectSkill(text, true)).toBe(true);
  });

  it('同名、無効、未知、複数指定は従来判定へ戻す', () => {
    expect(
      findExplicitCodexSkill('$review', [review, { ...review, key: '/other/SKILL.md' }]),
    ).toBeUndefined();
    expect(findExplicitCodexSkill('$review', [{ ...review, enabled: false }])).toBeUndefined();
    expect(findExplicitCodexSkill('$review', [])).toBeUndefined();
    expect(findExplicitCodexSkill('$review と $commit', [review])).toBeUndefined();
    expect(findExplicitCodexSkill('候補は $review', [review])).toBeUndefined();
  });
});
