/** 画像を作るために、Claude Codeの会話のAIへ見せるツール。 */
import type { Tool } from '../peers/mcp';
import { MAX_DRAWINGS, MAX_INPUTS, MAX_PROMPT, type Made } from './desk';

export const imageTool = (run: Tool['run']): Tool => ({
  name: 'generate_image',
  description:
    '利用者が画像を頼んだときだけ使い、Codexの画像生成で画像を作るか直す。利用者のCodexの利用枠を使う。1回に1枚で、数十秒かかる。できた画像は利用者の画面に出るので、出し直さない。返るのは、画像の絶対パスと、Codexが実際に使った説明。失敗したら、頼み直さずに理由を利用者へ伝える。' +
    `計画が承認されるまでは使えない。利用者の発言1つにつき${MAX_DRAWINGS}枚まで。`,
  inputSchema: {
    type: 'object',
    properties: {
      prompt: {
        ...{ type: 'string', minLength: 1, maxLength: MAX_PROMPT },
        description: `作る画像の説明か、直し方。${MAX_PROMPT}字まで。認証情報や個人情報は書かない`,
      },
      images: {
        ...{ type: 'array', items: { type: 'string' }, maxItems: MAX_INPUTS },
        description:
          '直したいか、手本にする画像の場所。このツールが返した場所（引き継いだ前の会話の物も使える）か、会話の作業場所の中のpng・jpeg・webp。1枚30MBまで',
      },
    },
    required: ['prompt'],
    additionalProperties: false,
  },
  run,
});

/** できた後に、AIへ返す文。 */
export const describeMade = ({ path, said }: Made): string =>
  [
    `画像を1枚作り、利用者の画面に出した: ${path}`,
    ...(said === '' ? [] : [`Codexが実際に使った説明: ${said}`]),
  ].join('\n');
