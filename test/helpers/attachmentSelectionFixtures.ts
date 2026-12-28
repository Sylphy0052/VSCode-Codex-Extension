/**
 * 添付画像の範囲の選択（Issue #2341）を、Claude CodeとCodexの会話の両方で確かめるための入力。
 * 2つの入口に同じ入力を渡すので、ここに1つだけ置く。
 */

/** 画面へ送る状態に載る、添付1件の形。 */
export interface AttachmentView {
  id: string;
  dataUrl: string;
  note?: string;
}

export const SELECTION_REGION = {
  sourceWidth: 100,
  sourceHeight: 100,
  cropWidth: 50,
  cropHeight: 100,
  scale: 1,
};

/** 受け付けられる差し替え。各ケースはここから1か所だけ崩す。 */
export const SELECTION = { dataUrl: 'data:image/png;base64,iVBORw==', region: SELECTION_REGION };

/** 差し替えに失敗し、警告を出す入力。`[名前, 崩す項目, 警告に含まれる文]`。 */
export const FAILING_SELECTIONS: [string, Record<string, unknown>, string][] = [
  [
    '1枚の上限を超える画像',
    { dataUrl: `data:image/png;base64,${'A'.repeat(7 * 1024 * 1024)}` },
    '1枚あたり',
  ],
  ['画像でない中身', { dataUrl: 'data:text/plain;base64,aGVsbG8=' }, 'text/plain は送れません'],
  ['存在しない添付のid', { id: 'att-999' }, '添付が見つかりません'],
];

/** 形が壊れていて、無視する入力。`[名前, 崩す項目]`。 */
export const MALFORMED_SELECTIONS: [string, Record<string, unknown>][] = [
  ['regionが無い', { region: undefined }],
  ['regionが数値でない', { region: { ...SELECTION_REGION, cropWidth: '50' } }],
  ['regionが負の値になっている', { region: { ...SELECTION_REGION, cropHeight: -1 } }],
  ['dataUrlが文字列でない', { dataUrl: 123 }],
  ['idが文字列でない', { id: 1 }],
];
