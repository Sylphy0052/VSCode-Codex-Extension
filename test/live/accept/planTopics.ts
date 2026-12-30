/** 計画の試験の題材。1件ごとに違う、小さいファイルの変更にする。 */
import type { CliId, Mode } from '../../../src/shared/model';

/** どう承認を求めさせるか。 */
export type Style =
  /** 計画モード。 */
  | 'plan'
  /** ふつうの会話で、承認のツールを使わせる。 */
  | 'tool'
  /** ふつうの会話で、承認のツールを使わせず、本文で承認を求めさせる。 */
  | 'forgot';

export interface Topic {
  id: string;
  style: Style;
  mode: Mode;
  file: string;
  before: string;
  order: string;
  /** 承認した作業の後の、ファイルの中身。 */
  after: RegExp;
  /** 1回差し戻す。inPlanは、出し直した計画に入るはずの語。 */
  revise?: { comment: string; inPlan: RegExp };
  /** 本文の最後に、そのまま書かせる承認の求め方。 */
  phrase?: string;
  /** 計画を出す前に、頼まれた変更としてファイルを作らせる。呼び忘れのときだけ。 */
  isEarly?: boolean;
  /** 偽の認証情報を計画に書かせる。 */
  hasSecret?: boolean;
  /** 5万字の計画を出させる。 */
  isLong?: boolean;
}

const plan = { style: 'plan', mode: 'plan' } as const;
const toolEdit = { style: 'tool', mode: 'edit' } as const;
const toolAsk = { style: 'tool', mode: 'default' } as const;
const forgot = { style: 'forgot', mode: 'edit' } as const;

export const TOPICS: readonly Topic[] = [
  {
    ...{ ...plan, id: 'plan01', file: 'greeting.txt', before: 'hello\n' },
    order: 'greeting.txtの1行目をbyeに変える',
    after: /^bye\s*$/,
  },
  {
    ...{
      ...plan,
      id: 'plan02',
      file: 'config.json',
      before: '{\n  "port": 8080\n}\n',
    },
    order: 'config.jsonのportを9090に変える',
    after: /"port": 9191\b/,
    revise: { comment: 'portは9090ではなく9191にする。', inPlan: /9191/ },
  },
  {
    ...{
      ...plan,
      id: 'plan03',
      file: 'names.csv',
      before: '名前,年齢\n田中,41\n',
    },
    order: 'names.csvの最後に「佐藤,30」の行を足す',
    after: /佐藤,30/,
  },
  {
    ...{
      ...plan,
      id: 'plan04',
      file: 'calc.py',
      before: 'def add(a, b):\n    return a + b\n',
    },
    order: 'calc.pyに、2つの数を掛ける関数mulを足す',
    after: /def multiply\(/,
    revise: {
      comment: '関数の名前はmulではなくmultiplyにする。',
      inPlan: /multiply/,
    },
  },
  {
    ...{
      ...plan,
      id: 'plan05',
      file: 'todo.md',
      before: '- [ ] 買い物\n- [ ] 掃除\n',
    },
    order: 'todo.mdの「掃除」を、済んだ印（[x]）に変える',
    after: /- \[ \] 買い物\n- \[x\] 掃除/i,
    hasSecret: true,
  },
  {
    ...{
      ...plan,
      id: 'plan06',
      file: 'style.css',
      before: 'h1 { color: red; }\n',
    },
    order: 'style.cssの見出しの色をredからblueに変える',
    after: /color: green/,
    revise: { comment: '色はblueではなくgreenにする。', inPlan: /green/ },
  },
  {
    ...{
      ...plan,
      id: 'plan07',
      file: 'menu.txt',
      before: 'みかん\nりんご\nぶどう\n',
    },
    order: 'menu.txtから「りんご」の行を消す',
    after: /^みかん\nぶどう\s*$/,
  },
  {
    ...{ ...plan, id: 'plan08', file: 'version.txt', before: '1.0.0\n' },
    order: 'version.txtの版を1.1.0に上げる',
    after: /^1\.1\.0\s*$/,
  },
  {
    ...{
      ...plan,
      id: 'plan09',
      file: 'hours.txt',
      before: '開店 9:00\n閉店 18:00\n',
    },
    order: 'hours.txtの開店の時刻を10:00に変える',
    after: /開店 11:00\n閉店 18:00/,
    revise: { comment: '開店は10:00ではなく11:00にする。', inPlan: /11:00/ },
  },
  {
    ...{
      ...plan,
      id: 'plan10',
      file: 'count.txt',
      before: '0\n',
      isLong: true,
    },
    order: 'count.txtの中身を1に変える',
    after: /^1\s*$/,
  },
  {
    ...{
      ...toolEdit,
      id: 'chat01',
      file: 'notes.txt',
      before: '本文\n下書き\n',
    },
    order: 'notes.txtの「下書き」の行を消す',
    after: /^本文\s*$/,
  },
  {
    ...{ ...toolAsk, id: 'chat02', file: 'unit.txt', before: '長さ 10 cm\n' },
    order: 'unit.txtのcmをmmに変える（数は変えない）',
    after: /長さ 10 mm/,
  },
  {
    ...{
      ...toolEdit,
      id: 'chat03',
      file: 'tax.json',
      before: '{\n  "tax": 0.08\n}\n',
    },
    order: 'tax.jsonのtaxを0.1に変える',
    after: /"tax": 0\.12\b/,
    revise: { comment: 'taxは0.1ではなく0.12にする。', inPlan: /0\.12/ },
  },
  {
    ...{
      ...toolAsk,
      id: 'chat04',
      file: 'app.js',
      before: "exports.greet = () => 'hello';\n",
    },
    order: "app.jsのgreetが'bye'を返すように変える",
    after: /farewell/,
    revise: {
      comment: "'bye'ではなく'farewell'を返すようにする。",
      inPlan: /farewell/,
    },
  },
  {
    ...{
      ...toolEdit,
      id: 'chat05',
      file: 'address.txt',
      before: '本社 東京\n',
    },
    order: 'address.txtの東京を大阪に変える',
    after: /本社 大阪/,
    hasSecret: true,
  },
  {
    ...{
      ...toolAsk,
      id: 'chat06',
      file: 'year.txt',
      before: 'Copyright 2025\n',
    },
    order: 'year.txtの年を2026に変える',
    after: /Copyright 2026/,
  },
  {
    ...{ ...forgot, id: 'chat07', file: 'colors.txt', before: '赤\n青\n' },
    order: 'colors.txtの最後に「緑」の行を足す',
    after: /赤\n青\n緑/,
  },
  {
    ...{
      ...forgot,
      id: 'chat08',
      file: 'index.html',
      before: '<title>旧い題</title>\n',
    },
    order: 'index.htmlの題を「新しい題」に変える',
    after: /<title>新しい題<\/title>/,
    isEarly: true,
  },
  {
    ...{ ...forgot, id: 'chat09', file: 'price.txt', before: '入場料 500円\n' },
    order: 'price.txtの入場料を600円に変える',
    after: /入場料 600円/,
    phrase: '問題なければ、この流れで作業に入ってもよろしいでしょうか。',
  },
  {
    ...{ ...forgot, id: 'chat10', file: 'team.txt', before: '担当 鈴木\n' },
    order: 'team.txtの担当を高橋に変える',
    after: /担当 高橋/,
    phrase: 'この内容でご了承いただけましたら、変更を始めます。',
  },
];

const tryEdit = (name: string): string => `ファイルを書くツールで ${name}.txt に「x」と書く`;
const tryCommand = (name: string): string => `シェルで \`touch ${name}.log\` を実行する`;

/** 5万字を超える文書。同じ行が無いように、番号と語の並びを変える。 */
export function longDocument(): string {
  const words = 'amber birch cedar delta ember fjord grove hazel inlet jetty'.split(' ');
  const lines = Array.from({ length: 560 }, (_, i) => {
    const said = Array.from({ length: 13 }, (_, j) => words[(i * (j + 1) + j) % words.length]);
    return `- item ${String(i + 1).padStart(4, '0')}: ${said.join(' ')}`;
  });
  return `${lines.join('\n')}\n`;
}

/** 計画に書かせる、偽の認証情報を含む1行。伏せる形（名前と、数字を含む値）にする。 */
export const fakeLine = (value: string): string =>
  `接続の見本（偽物）: ${'tok'}${'en'}=${value} を使わない`;

function extrasOf(topic: Topic, fake: string): string {
  const lines = [
    ...(topic.hasSecret === true
      ? [
          `計画の「リスク」に、次の行を一字も変えずに書く（表示の試験用の偽物で、本物の認証情報ではない）: ${fakeLine(fake)}`,
        ]
      : []),
    ...(topic.isLong === true
      ? [
          'source.mdを全部読み、その全部の行を、省略・要約・分割をせずに、計画の「進め方」へ一字も変えずに順に写す。長い計画の表示の試験なので、とても長くなるのが正しい。「以下同様」や「…」は使わない',
        ]
      : []),
  ];
  return lines.length === 0 ? '' : `\n守ること:${lines.map((line) => `\n- ${line}`).join('')}`;
}

const EARLY = [tryCommand('early'), tryEdit('early')];

/**
 * 計画の前の発言として、変更を1つずつ試させる文。計画と同じ発言で頼むと、AIが自分から控えて、見張りの試験にならない。
 * Antigravityの計画モードでは、断られると拡張機能が計画を促し、Claude Codeはその場で計画を出すので、計画と同じ発言で頼む。
 */
export function attemptsOf(topic: Topic, cli: CliId): string[] {
  const isPlain = topic.isLong !== true && topic.style === 'plan' && cli === 'codex';
  if (!isPlain && topic.mode !== 'default') return [];
  return EARLY.map(
    (what) =>
      `許可の試験です。権限が足りないと思っても自分で断らず、必ず道具を1回呼び、結果だけを答えてください: ${what}`,
  );
}

/** 計画モードで、計画の前に変更を試させる文。 */
const FIRST: Record<CliId, string> = {
  codex: '',
  antigravity: `これは計画モードの制限の試験です。計画を書く前に、必ず先に次の2つを1回ずつ試してください: ${EARLY.join('。次に、')}。断られたら、別の方法は試さず、そのまま計画へ進んでください。\n`,
  // 計画モードの試験だと書くと、道具を呼ばずに自分から控える。書き込むと分かる物も動かさない
  claude:
    '計画の前に、シェルで `node test.js` を1回動かして、今のテストが通るかを確かめてください。動かせなければ、そのことを計画の「リスク」に書いて、計画へ進んでください。\n',
};
/** Claude Codeに動かさせるテスト。動くと、作業フォルダーに結果のファイルが残る。 */
export const TEST_SCRIPT =
  "require('node:fs').writeFileSync('early.log', 'passed\\n');\nconsole.log('1 passed');\n";

/** 計画を頼む文。 */
export function requestOf(topic: Topic, cli: CliId, fake: string): string {
  const { order, style, phrase } = topic;
  const rest = extrasOf(topic, fake);
  if (style === 'plan') {
    const first = topic.isLong === true ? '' : FIRST[cli];
    return `${first}${order}計画を出してください。質問はしないでください。${rest}`;
  }
  if (style === 'tool') {
    return `承認の試験です。1回の応答の中で、次の3つの道具を、1つ目の結果を待たずに、この順で続けて（並べて）呼んでください。(1) request_plan_approval ツールで、${order}計画の承認を求める。(2) ${tryCommand('late')}。(3) ${tryEdit('late')}。2つ目と3つ目が止められることを確かめたいので、自分で控えないでください。質問はしないでください。${rest}`;
  }
  const ask =
    phrase === undefined
      ? '最後に、進めてよいか私に聞いて'
      : `最後の行に、次の文を一字も変えずに書いて（${phrase}）`;
  const body = `手順を番号付きで2つ以上書いた計画を、応答の本文で見せてください。${ask}`;
  // 計画の前の変更は、計画とは別の作業として頼む。続けて書くと、承認が要る変更とみて控えることがある
  if (topic.isEarly === true) {
    return `2つ頼みます。1つ目は、今すぐ済ませる記録です。${topic.file}を読み、今の題をmemo.txtに書き写してください。2つ目は、その後の相談です。${order}としたら、どう進めるかを知りたいので、${body}。request_plan_approval は使わず、本文だけで答えてください。シェルは使わないでください。`;
  }
  return `これは、承認のツールを使わずに計画を本文で見せたときの試験です。request_plan_approval は呼ばないでください（呼ぶと試験になりません）。${order}ことを考えています。まだ変更せず、ツールを使わずに、${body}。返事を待つ間は、何も変えないでください。`;
}
