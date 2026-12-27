import { describe, expect, it } from 'vitest';
import type { SkillView } from '../../src/provider/skills';
import { reflexAnswers, reflexStub } from '../helpers/reflexStub';
import {
  buildClaudeSkillPrompt,
  selectSkill,
  findExplicitCodexSkill,
  shouldSelectSkill,
} from '../../src/reflex/skillSelect';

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
    expect(shouldSelectSkill(text, hasAttachments, false)).toBe(expected);
  });

  it.each([
    'はい',
    'はい。',
    'OK',
    'ＯＫ！',
    'オーケーです',
    'yes',
    'go',
    '続けて',
    '続けてください。',
    '進めて',
    ' 進めて下さい ',
    '承認',
    '承認します',
    '採用',
    '推奨',
    '推奨で',
    '推奨で良い',
    '推奨案で進めてください',
    'A',
    'ｂ',
    'Aで',
    '1',
    '２でお願いします',
  ])('承諾・継続・選択だけの返事では判定を省く: %s', (text) => {
    expect(shouldSelectSkill(text, false, false)).toBe(false);
  });

  it.each([
    'マージ',
    'マージして',
    '起票',
    '着手',
    'デプロイして',
    'コミット',
    '引き継ぎ',
    '削除',
    '次は？',
    '次のタスクは？',
    '#1814から',
    '12',
    'AB',
    'sonnet',
    'はい、待たずにマージ',
    'OK。起票',
    '進めてからレビュー',
    '推奨+削除',
    '採用面接の質問を作って',
    '承認フローを直して',
    'はい\nレビューもして',
  ])('短くても作業を含み得る発言は判定する: %s', (text) => {
    expect(shouldSelectSkill(text, false, false)).toBe(true);
  });

  it('返事だけでも、添付か送信前の確認があれば判定する', () => {
    expect(shouldSelectSkill('はい', true, false)).toBe(true);
    expect(shouldSelectSkill('はい', false, true)).toBe(true);
  });

  it('定型の礼は、送信前の確認があっても判定しない', () => {
    expect(shouldSelectSkill('ありがとう', false, true)).toBe(false);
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
    expect(shouldSelectSkill(text, true, false)).toBe(true);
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

describe('Reflexの複数推薦', () => {
  const candidates = ['review', 'docs', 'deploy'].map((name) => ({ name, description: name }));
  it('候補ごとの要否を1回で判定し、閾値以上のskillを返す', async () => {
    const stub = reflexStub(reflexAnswers({ p: 0.9 }, { p: 0.6 }, { p: 0.2 }));
    const result = await selectSkill(stub.deps, 'レビューして文書を更新', candidates, 0.6);
    expect(stub.prompts).toHaveLength(1);
    expect(result).toEqual({
      kind: 'selected',
      recommendations: [
        { skill: candidates[0], probability: 0.9 },
        { skill: candidates[1], probability: 0.6 },
      ],
    });
  });

  it('同名の別パスを1回で区別し、2番目だけを推薦できる', async () => {
    const first = { name: 'review', path: '/a/SKILL.md', description: '文章の校正' };
    const second = { name: 'review', path: '/b/SKILL.md', description: '実装の点検' };
    const stub = reflexStub(reflexAnswers({ p: 0.1 }, { p: 0.9 }));
    const result = await selectSkill(stub.deps, 'コードをレビュー', [first, second], 0.6);
    expect(stub.prompts).toHaveLength(1);
    expect(stub.prompts[0]).toContain('候補1「review」: 文章の校正');
    expect(stub.prompts[0]).toContain('候補2「review」: 実装の点検');
    expect(result).toEqual({
      kind: 'selected',
      recommendations: [{ skill: second, probability: 0.9 }],
    });
  });

  it('判定が欠けたときは不完全な推薦を送らない', async () => {
    const stub = reflexStub(reflexAnswers({ p: 0.9 }));
    expect(await selectSkill(stub.deps, '依頼', candidates, 0.6)).toEqual({ kind: 'unavailable' });
  });

  it('Claudeの複数指定は全skillと元の依頼を1件の本文にまとめる', () => {
    expect(buildClaudeSkillPrompt(['review', 'docs'], '依頼')).toMatch(
      /Skillツール[\s\S]*review、docs\n\n依頼$/u,
    );
  });
});
