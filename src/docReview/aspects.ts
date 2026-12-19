/**
 * 文書レビュー（Issue #2623）の観点の定義。`vscode`に依存しない。
 *
 * 見る点はこのrepoの中で新しく書いたもの。評価で見逃しが多い観点は、ここを直す。
 */

export const DOC_REVIEW_ASPECT_IDS = [
  'author',
  'reader',
  'editor',
  'manager',
  'engineer',
  'novice',
  'aiSmell',
] as const;

export type DocReviewAspectId = (typeof DOC_REVIEW_ASPECT_IDS)[number];

export interface DocReviewAspect {
  id: DocReviewAspectId;
  label: string;
  /** 依頼文へ書く、見る点。 */
  focus: string;
}

export const DOC_REVIEW_ASPECTS: readonly DocReviewAspect[] = [
  {
    id: 'author',
    label: '筆者',
    focus:
      '伝えたい結論が先頭で分かるか。主張と根拠が対応しているか。書き手の意図と違う読み方ができる文が無いか。',
  },
  {
    id: 'reader',
    label: '読者',
    focus: '想定する読者が、読んだ後に何をすればよいか分かるか。読者が知りたい順に並んでいるか。',
  },
  {
    id: 'editor',
    label: '編集者',
    focus: '構成、重複、冗長な文、用語と表記の統一、見出しと中身の対応。',
  },
  {
    id: 'manager',
    label: 'マネージャー',
    focus:
      '判断に要る結論・費用・期限・リスク・次の行動が書かれているか。数字に比較の対象があるか。',
  },
  {
    id: 'engineer',
    label: 'エンジニア',
    focus:
      '技術的な記述が正確か。再現できる手順か。作業フォルダーの実物（コード・設定・文書）と食い違わないか。食い違いは、実際にファイルを読んで確かめてから指摘する。',
  },
  {
    id: 'novice',
    label: '前提知識のない人',
    focus: '説明なしに出てくる用語、省かれた前提、話の飛躍。',
  },
  {
    id: 'aiSmell',
    label: 'AIらしい言い回し',
    focus:
      '型どおりの言い回し、中身のない強調、同じ形の繰り返し、過剰な箇条書きと太字。AIが書いたと分かる癖。',
  },
];

const BY_ID: ReadonlyMap<string, DocReviewAspect> = new Map(
  DOC_REVIEW_ASPECTS.map((aspect) => [aspect.id, aspect]),
);

export function isDocReviewAspectId(value: unknown): value is DocReviewAspectId {
  return typeof value === 'string' && BY_ID.has(value);
}
