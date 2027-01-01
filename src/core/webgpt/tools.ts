/** WebGPTとの議論のために、会話のAIへ見せるツール。 */
import type { Raw } from '../adapters/raw';
import type { Tool } from '../peers/mcp';
import { ACTIONS, KEYS, MAX_WAIT_S } from './discussion';
import { CHATGPT, DEFAULT_SENDS, MAX_SENDS, MAX_TEXT, MAX_URLS } from './request';

const words = (description: string): Raw => ({ type: 'string', description });

export function webGptTools(run: { start: Tool['run']; use: Tool['run'] }): readonly Tool[] {
  return [
    {
      name: 'start_webgpt_discussion',
      description:
        '利用者が頼んだときだけ、WebGPT（ブラウザーのChatGPT）との議論を始める。始める前に、利用者の画面へ議題と送信先が出て、利用者は取り消せる。始まると進め方が返るので、それに従ってwebgpt_pageで議論する。断られたら、頼み直さずに理由を利用者へ伝える。',
      inputSchema: {
        type: 'object',
        properties: {
          topic: words(
            `議題。目的・制約・論点を書く。${MAX_TEXT}字まで。認証情報や個人情報は書かない`,
          ),
          maxSends: {
            ...{ type: 'integer', minimum: 1, maximum: MAX_SENDS, default: DEFAULT_SENDS },
            description: '会話ごとの、送る回数の上限',
          },
          urls: {
            ...{ type: 'array', items: { type: 'string' }, maxItems: MAX_URLS },
            description: `続けるChatGPTの会話（${CHATGPT}/c/<番号>）。利用者が示したときだけ渡す。無ければ、新しい会話を作る`,
          },
        },
        required: ['topic'],
        additionalProperties: false,
      },
      run: run.start,
    },
    {
      name: 'webgpt_page',
      description:
        'start_webgpt_discussionで始めた議論のタブを操作する。議論の間だけ使える。open: 会話を開く。read: 画面の文と、操作に使う番号（ref）を読む。click: リンクでない物を押す（送る回数に数える）。type: 入力欄の中身を置き換えて入力する。press: キーを押す。wait: 待つ。end: 議論を終える（タブは残る）。',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ACTIONS },
          url: words('open: 議論の会話のURL。会話が1つなら省ける'),
          ref: words('click・type: 直前のreadで読んだ番号。例: e12'),
          text: words('type: 入力する文。送る回数に数える'),
          submit: {
            type: 'boolean',
            description: 'type: 入力した後に、Enterで送るか。ふつうはtrue',
          },
          key: {
            type: 'string',
            enum: KEYS,
            description: 'press: 押すキー。Enterは、入力して送っていない文があるときだけ',
          },
          seconds: {
            ...{ type: 'number', minimum: 1, maximum: MAX_WAIT_S },
            description: 'wait: 待つ秒数',
          },
          older: {
            ...{ type: 'integer', minimum: 0 },
            description: 'read: 画面の下端から、いくつ前の分を読むか。省くと下端の分',
          },
        },
        required: ['action'],
        additionalProperties: false,
      },
      run: run.use,
    },
  ];
}
