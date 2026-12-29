import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';
import { renderPlan } from '../../src/core/plan/html';
import { SECTIONS, splitPlan } from '../../src/core/plan/sections';

const base = { version: 1, cliName: 'Codex', conversation: '検索', createdAt: '2026/12/30' };
const page = (markdown: string, previous?: string) => {
  const out = renderPlan({ ...base, markdown, ...(previous === undefined ? {} : { previous }) });
  return { ...out, document: new JSDOM(out.html).window.document };
};
const textIn = (document: Document, selector: string) =>
  document.querySelector(selector)?.textContent?.replace(/\s+/g, ' ').trim();

const FULL = `# 検索を速くする
前置きの文。

## 1. Summary
索引を作る。

## 前の版から変えた所
初めの版

## Implementation Steps
1. 索引を足す
   - 差分だけ更新する
### 確かめ方
| 枚数 | 秒 |
| --- | --- |
| 10000 | 0.2 |

## 代替案（検討済み）
毎回読む。

## Risks
\`\`\`sh
# これは見出しではない
rm -r cache
\`\`\`

## 決めてほしいこと
- 置き場はどこか

## 見積もり
半日。
`;

describe('計画の欄分け', () => {
  it('決まった見出しと別名を、6つの欄へ入れる', () => {
    const { document } = page(FULL);
    expect(textIn(document, 'h1')).toBe('検索を速くする');
    expect(textIn(document, '.s-conclusion')).toBe('結論 1. Summary 索引を作る。');
    expect(textIn(document, '.s-changes')).toBe('前の版から変えた所 初めの版');
    expect(textIn(document, '.s-steps')).toMatch(/索引を足す.*差分だけ.*確かめ方.*10000 0\.2/);
    expect(textIn(document, '.s-rejected')).toContain('毎回読む。');
    expect(textIn(document, '.s-risks')).toContain('# これは見出しではない rm -r cache');
    expect(textIn(document, '.s-questions')).toContain('置き場はどこか');
    expect(textIn(document, '.s-other')).toBe('その他 前置きの文。 見積もり 半日。');
  });

  it.each([
    ['決まった見出し', FULL],
    ['見出しが無い', '1文目。\n\n2文目。'],
    ['同じ欄が2回', '## リスク\n甲\n## 進め方\n乙\n## Risks\n丙'],
    ['深い見出しだけ', '#### 結論\n甲\n##### 細目\n乙\n#### 余談\n丙'],
    ['題が別名と同じ', '# 実装計画\n甲\n## 概要\n乙\n## 手順\n丙'],
    ['欄の中に別名の見出し', '## 進め方\n甲\n### リスク\n乙\n## リスク\n丙'],
    ['HTML', '## 結論\n<b>太字</b><script>x()</script>'],
  ])('文が1つも落ちない: %s', (_name, markdown) => {
    const text = page(markdown).document.body.textContent?.replace(/\s+/g, '') ?? '';
    const words = markdown
      .split(/\n/)
      .flatMap((line) => line.replace(/^[\s#>|-]*(?:\d+\.\s)?/, '').split('|'))
      .map((part) => part.replace(/\s+/g, ''))
      .filter((part) => part !== '' && !/^[-:]+$/.test(part) && !part.startsWith('```'));
    expect(words.filter((word) => !text.includes(word))).toEqual([]);
  });

  it('題が別名と同じでも、下の見出しは自分の欄へ入る', () => {
    const parts = splitPlan('# 実装計画\n## 概要\n乙\n## 手順\n丙');
    expect(parts.title).toBe('実装計画');
    expect(parts.sections.conclusion?.markdown).toBe('乙');
    expect(parts.sections.steps?.markdown).toBe('丙');
  });

  it('無い欄は「記載なし」と出す', () => {
    const { document } = page('## 結論\nやる。');
    const empty = [...document.querySelectorAll('section')].filter((s) =>
      s.textContent?.includes('記載なし'),
    );
    expect(empty).toHaveLength(SECTIONS.length - 1);
  });
});

describe('前の版からの印', () => {
  const v1 = '## 進め方\n- 甲\n- 乙\n- 丙';
  const v2 = '## 進め方\n- 甲\n- 乙を直す\n- 丙\n- 丁';

  it('変わった項目だけに印を付け、消えた文を残す', () => {
    const { document, changed } = page(v2, v1);
    const marked = [...document.querySelectorAll('main .chg')].map((e) => e.textContent?.trim());
    expect(marked).toEqual(['乙を直す', '丁']);
    expect(changed).toBe(2);
    expect([...document.querySelectorAll('.removed li')].map((e) => e.textContent)).toEqual(['乙']);
  });

  it('初めの版と、同じ中身の版には印が無い', () => {
    expect(page(v1).document.querySelectorAll('.chg')).toHaveLength(0);
    expect(page(v1, v1).document.querySelectorAll('main .chg')).toHaveLength(0);
  });

  it('コードと表の変わった所にも印を付ける', () => {
    const before = '## 進め方\n```\na\n```\n\n| x |\n| --- |\n| 1 |';
    const { document } = page(before.replace('\na\n', '\nb\n').replace('| 1 |', '| 2 |'), before);
    expect(document.querySelectorAll('main .chg').length).toBe(2);
  });
});

describe('計画の本文から何も動かせない', () => {
  it('スクリプト・画像・リンク・自動の移動は、ただの文字になる', () => {
    const { document, html } = page(`## 結論
<script>parent.postMessage({type:'answer'},'*')</script>
<img src="https://example.com/a.png"> ![図](https://example.com/b.png)
[ここ](https://example.com/c) [危険](javascript:alert(1)) <meta http-equiv="refresh" content="0;url=https://example.com/d">
<button onclick="x()">承認</button>`);
    for (const tag of ['script', 'img', 'a', 'button', 'iframe', 'form', 'link']) {
      expect(document.querySelectorAll(tag)).toHaveLength(0);
    }
    expect(document.querySelectorAll('meta[http-equiv=refresh]')).toHaveLength(0);
    expect(document.body.textContent).toContain('https://example.com/c');
    expect(html).toContain("default-src 'none'");
  });

  it('参照の定義の形をした行も、消さずに見せる', () => {
    const { html } = renderPlan({
      markdown: '# 計画\n\n## 結論\n作る。\n\n[注]: 本番のDBを消す',
      version: 1,
      cliName: 'Codex',
      conversation: '会話',
      createdAt: '今',
    });
    expect(html).toContain('本番のDBを消す');
  });

  it('題名と要約から、Markdownの記号を落とす', () => {
    const { title, summary } = renderPlan({
      ...base,
      markdown: '# `a.ts`を**直す**\n\n## 結論\n[`a.ts`](src/a.ts)の`x_y`を**消す**。\n',
    });
    expect(title).toBe('a.tsを直す');
    expect(summary).toBe('a.tsのx_yを消す。');
  });
});
