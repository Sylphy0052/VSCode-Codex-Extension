// HTML報告の先頭に出すボード。JavaScriptは使わず、CSSと`details`だけで組む。
import {
  boardSections,
  plainText,
  type BoardKind,
  type BoardSection,
} from './htmlReportBoardNotes';

export interface BoardTask {
  /** `T01`の形。詳細は`#e-T01`にある。 */
  id: string;
  title: string;
  result: string;
  at: string;
  requestOmitted?: boolean | undefined;
  exampleLines?: readonly number[] | undefined;
  session?: { key: string; provider: string } | undefined;
  /** 本文を切り詰めた回答で、切り詰める前に取り出した残り。 */
  boardSections?: readonly BoardSection[] | undefined;
}

export interface BoardInput {
  isChat: boolean;
  tasks: readonly BoardTask[];
  /** 解決の宣言がまだ無い、番号付きの残課題。 */
  pending: readonly { id: string; text: string; refs: readonly string[] }[];
  /** 冒頭に出す現在の状況。 */
  summary: string;
  escape: (text: string) => string;
}

interface Card {
  text: string;
  /** 無ければ、特定の記録ではなく現在の状況から取った項目。 */
  taskId?: string;
  label?: string;
  /** 最新の回答から何件前の記載か。 */
  age?: number;
}

interface Column {
  cards: Card[];
  /** 新しい回答で触れられなくなったが、今の残りとみなす範囲の回答にある記載。 */
  recent: Card[];
  /** 範囲より古い回答の記載。 */
  older: Card[];
  /** 今の記載が、最新の回答から何件前のものか。 */
  age: number | undefined;
}

interface SessionGroup {
  name: string;
  provider: string | undefined;
  tasks: BoardTask[];
}

const COLUMNS: readonly {
  kind: BoardKind;
  title: string;
  /** runの進捗に項目が無いとき。 */
  empty: string;
  /** 会話の回答から項目を拾えないとき、言い切れないこと。 */
  unjudged: string;
}[] = [
  {
    kind: 'ask',
    title: '判断待ち',
    empty: '判断を求める記載はありません。',
    unjudged: '判断が要らないかどうかは判定していません。',
  },
  {
    kind: 'todo',
    title: '残りの作業',
    empty: '残りの作業の記載はありません。',
    unjudged: '作業がすべて済んだかどうかは判定していません。',
  },
  {
    kind: 'unverified',
    title: '未確認',
    empty: '未確認の記載はありません。',
    unjudged: 'すべて確認済みかどうかは判定していません。',
  },
];

const PROVIDER_NAMES: Readonly<Record<string, string>> = {
  codex: 'Codex',
  claude: 'Claude Code',
  antigravity: 'Antigravity',
};

const CARD_TEXT_MAX = 160;
const TITLE_MAX = 90;
const OLDER_CARDS_MAX = 20;
/** 「残りの作業」の列で、折り畳まずに見せる以前の記載の数。 */
const RECENT_CARDS_MAX = 3;
/**
 * 何件前の回答までの記載を今の残りとみなすか。判断の依頼は、次の発言で答えが出ている
 * 見込みが高いため、最新の回答に書かれたものだけにする。
 */
const CURRENT_AGE_MAX: Readonly<Record<BoardKind, number>> = { ask: 0, todo: 10, unverified: 10 };
const OPEN_SESSIONS = 2;
const RECENT_SESSIONS = 8;
const RECENT_TASKS = 6;

function clip(text: string, limit: number): string {
  const line = plainText(text);
  return line.length <= limit ? line : `${line.slice(0, limit)}…`;
}

function formatTime(at: string): string {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return at;
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getMonth() + 1}/${date.getDate()} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** 依頼文を保存していない回答では、見出しや記号を飛ばした最初の1文を題名にする。 */
function taskTitle(task: BoardTask): string {
  if (!task.requestOmitted) return clip(task.title, TITLE_MAX);
  const skipped = new Set(task.exampleLines);
  const line = task.result
    .split('\n')
    .find(
      (row, index) =>
        row.trim() && !skipped.has(index) && !/^\s*(?:#{1,6}\s|-{3,}|\||```)/u.test(row),
    );
  return clip((line ?? task.title).replace(/^\s*(?:[-*+]|\d+[.)])\s+/u, ''), TITLE_MAX);
}

function byTime(tasks: readonly BoardTask[]): BoardTask[] {
  return [...tasks].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
}

/**
 * 種類ごとに、その見出しを持つ最も新しい回答の記載だけを今の残りとみなす。
 * それより前の記載は、済んだかどうかを本文から決められないため分けて返す。
 */
function chatColumns(tasks: readonly BoardTask[]): Record<BoardKind, Column> {
  const columns: Record<BoardKind, Column> = {
    ask: { cards: [], recent: [], older: [], age: undefined },
    todo: { cards: [], recent: [], older: [], age: undefined },
    unverified: { cards: [], recent: [], older: [], age: undefined },
  };
  for (const [age, task] of byTime(tasks).reverse().entries()) {
    const sections = task.boardSections ?? boardSections(task.result, task.exampleLines);
    for (const { kind } of COLUMNS) {
      const matched = sections.filter((section) => section.kind === kind);
      if (matched.length === 0) continue;
      const column = columns[kind];
      const cards = matched
        .flatMap(({ items }) => items)
        .map((text) => ({ text, taskId: task.id, age }));
      if (column.age === undefined && age <= CURRENT_AGE_MAX[kind]) {
        column.age = age;
        column.cards.push(...cards);
      } else (age <= CURRENT_AGE_MAX[kind] ? column.recent : column.older).push(...cards);
    }
  }
  return columns;
}

function newestFirst(cards: readonly Card[]): Card[] {
  return [...cards].sort((a, b) => (a.age ?? 0) - (b.age ?? 0));
}

/**
 * 会話では解決の宣言が書かれないまま進むことが多い。番号付きの残課題も、
 * それより新しい回答に残りの記載があれば以前の記載に回す。
 */
function addPending(columns: Record<BoardKind, Column>, input: BoardInput): void {
  const ages = new Map(
    byTime(input.tasks)
      .reverse()
      .map((task, age) => [task.id, age] as const),
  );
  const notes = input.pending.map((note) => {
    const taskId = note.refs[0] ?? '';
    const age = ages.get(taskId) ?? 0;
    return {
      kind: note.text.startsWith('未実測の場面｜') ? ('unverified' as const) : ('todo' as const),
      age,
      card: { text: note.text.slice(note.text.indexOf('｜') + 1), taskId, label: note.id, age },
    };
  });
  for (const { kind } of COLUMNS) {
    const column = columns[kind];
    const limit = input.isChat ? (column.age ?? CURRENT_AGE_MAX[kind]) : Infinity;
    const matched = notes.filter((note) => note.kind === kind);
    column.cards.push(...matched.filter(({ age }) => age <= limit).map(({ card }) => card));
    const before = matched.filter(({ age }) => age > limit).map(({ card }) => card);
    const inRange = (card: Card) => (card.age ?? 0) <= CURRENT_AGE_MAX[kind];
    column.recent = newestFirst([...before.filter(inRange), ...column.recent]);
    column.older = newestFirst([...before.filter((card) => !inRange(card)), ...column.older]);
  }
}

/** runの進捗は、`タスク｜工程（実行中）`の行に未完了のタスクが並ぶ。 */
function runColumns(input: BoardInput): Record<BoardKind, Column> {
  const columns = chatColumns([]);
  for (const line of input.summary.split('\n')) {
    if (/｜.+（(?:実行中|未完了)）$/u.test(line)) columns.todo.cards.push({ text: line });
  }
  return columns;
}

/**
 * 会話の件数は、拾えた記載の数であって未完了の数ではない。以前の記載は別に数え、
 * 拾えなかった種類は、残りが無いと読まれないように「0件」と書かない。
 */
function headline(columns: Record<BoardKind, Column>, isChat: boolean): string {
  if (!isChat)
    return COLUMNS.map(({ kind, title }) => `${title}${columns[kind].cards.length}件`).join('・');
  const found: string[] = [];
  const missing: string[] = [];
  for (const { kind, title } of COLUMNS) {
    const current = columns[kind].cards.length;
    const before = kind === 'todo' ? columns[kind].recent.length : 0;
    if (current)
      found.push(`${title}${current}件${before ? `（ほかに以前の記載${before}件）` : ''}`);
    else if (before) found.push(`${title}は以前の記載${before}件だけ`);
    else missing.push(title);
  }
  return [found.join('・'), missing.length ? `${missing.join('・')}は自動抽出で該当なし` : '']
    .filter(Boolean)
    .join('｜');
}

function groupSessions(tasks: readonly BoardTask[]): SessionGroup[] {
  const groups = new Map<string, SessionGroup>();
  let count = 0;
  for (const task of byTime(tasks)) {
    const key = task.session?.key ?? '';
    const group = groups.get(key);
    if (group) group.tasks.push(task);
    else {
      if (key) count++;
      groups.set(key, {
        name: key ? `セッション${count}` : 'セッションの記録なし',
        provider: task.session?.provider,
        tasks: [task],
      });
    }
  }
  return [...groups.values()];
}

export function renderBoard(input: BoardInput): string {
  const { escape, isChat } = input;
  const groups = groupSessions(input.tasks);
  const sessionOf = new Map(
    groups
      .filter((group) => group.provider !== undefined)
      .flatMap((group) => group.tasks.map((task) => [task.id, group.name] as const)),
  );
  const columns = isChat ? chatColumns(input.tasks) : runColumns(input);
  addPending(columns, input);

  const card = ({ text, taskId, label }: Card) => {
    const where = taskId
      ? [sessionOf.get(taskId), taskId].filter(Boolean).join('・')
      : '現在の状況';
    const target = taskId ? `e-${taskId}` : 'e-conclusion';
    return `<li class="bcard"><p>${label ? `<b>${escape(label)}</b> ` : ''}${escape(clip(text, CARD_TEXT_MAX))}</p>
      <p class="src"><a href="#${escape(target)}">${escape(where)}</a></p></li>`;
  };

  const fold = (title: string, cards: readonly Card[]) =>
    cards.length
      ? `<details class="bfold"><summary>${title}（${cards.length}件）</summary>
         <p class="bnote">済んだかどうかは判定していません。</p>
         <ul>${cards.slice(0, OLDER_CARDS_MAX).map(card).join('')}</ul>
         ${cards.length > OLDER_CARDS_MAX ? `<p class="bnote">ほか${cards.length - OLDER_CARDS_MAX}件は「エンジニア向け」の各回答にあります。</p>` : ''}</details>`
      : '';
  const newest = byTime(input.tasks).reverse();
  const nothing = (kind: BoardKind, age: number | undefined, empty: string, unjudged: string) => {
    const source = newest[age ?? 0];
    if (!isChat || !source) return `<p class="bempty">${empty}</p>`;
    const searched = Math.min(input.tasks.length, CURRENT_AGE_MAX[kind] + 1);
    const reason =
      age === undefined
        ? `該当する項目は見つかりませんでした。${searched > 1 ? `直近${searched}件の回答` : '最新の回答'}を調べました。`
        : '記載はありますが、表示する項目はありません。';
    return `<p class="bempty">${reason}${unjudged}</p>
      <p class="src"><a href="#e-${escape(source.id)}">${age ? 'この記載がある回答を読む' : '最新の回答を読む'}</a></p>`;
  };
  const remaining = COLUMNS.map(({ kind, title, empty, unjudged }) => {
    const { cards, recent, older, age } = columns[kind];
    const note =
      age === undefined
        ? ''
        : age === 0
          ? '最新の回答の記載'
          : `${age}件前の回答の記載${cards.length ? '。その後に済んでいる場合があります' : ''}`;
    const count =
      cards.length || !isChat
        ? `${cards.length}件`
        : age === undefined
          ? '該当なし'
          : '表示項目なし';
    const shown = kind === 'todo' ? recent.slice(0, RECENT_CARDS_MAX) : [];
    const before = shown.length
      ? `<h3 class="bsub">以前の記載<span class="bcount">${shown.length < recent.length ? `${recent.length}件のうち${shown.length}件` : `${recent.length}件`}</span></h3>
         <p class="bnote">済んだかどうかは判定していません。</p>
         <ul>${shown.map(card).join('')}</ul>`
      : '';
    const rest = fold(shown.length ? '以前の記載の続き' : '以前の記載', recent.slice(shown.length));
    const limit = CURRENT_AGE_MAX[kind];
    const oldest = fold(limit ? `${limit + 1}件以上前の回答の記載` : '以前の記載', older);
    return `<section class="bcol bcol-${kind}" aria-labelledby="b-${kind}">
      <h2 id="b-${kind}">${title}<span class="bcount">${count}</span></h2>
      ${note ? `<p class="bnote">${note}</p>` : ''}
      ${cards.length ? `<ul>${cards.map(card).join('')}</ul>` : nothing(kind, age, empty, unjudged)}
      ${before}${rest}${oldest}</section>`;
  }).join('');

  const doneCard = (task: BoardTask) =>
    `<li class="bcard" id="c-${escape(task.id)}"><p>${escape(taskTitle(task))}</p>
      <p class="src">${escape(formatTime(task.at))}｜<a href="#e-${escape(task.id)}">${escape(task.id)}の詳細</a></p></li>`;
  const doneList = (tasks: readonly BoardTask[]) => {
    const newest = [...tasks].reverse();
    const rest = newest.slice(RECENT_TASKS);
    return `<ul>${newest.slice(0, RECENT_TASKS).map(doneCard).join('')}</ul>${
      rest.length
        ? `<details class="bfold"><summary>さらに前（${rest.length}件）</summary><ul>${rest.map(doneCard).join('')}</ul></details>`
        : ''
    }`;
  };
  const session = (group: SessionGroup, index: number) => {
    const from = formatTime(group.tasks[0]?.at ?? '');
    const last = formatTime(group.tasks.at(-1)?.at ?? '');
    const day = from.slice(0, from.indexOf(' ') + 1);
    const to = day && last.startsWith(day) ? last.slice(day.length) : last;
    const provider = group.provider ? (PROVIDER_NAMES[group.provider] ?? group.provider) : '';
    return `<details class="bsession"${index < OPEN_SESSIONS ? ' open' : ''}>
      <summary><b>${escape(group.name)}</b>${index === 0 ? '<span class="badge b-info">最新</span>' : ''}
      <span class="bmeta">${[provider, from === last ? from : `${from}〜${to}`, `回答${group.tasks.length}件`].filter(Boolean).map(escape).join('｜')}</span></summary>
      ${doneList(group.tasks)}</details>`;
  };
  // 最後に回答したセッションから並べる。
  const lastAt = (group: SessionGroup) => group.tasks.at(-1)?.at ?? '';
  const ordered = [...groups].sort((a, b) =>
    lastAt(a) < lastAt(b) ? 1 : lastAt(a) > lastAt(b) ? -1 : 0,
  );
  const hidden = ordered.slice(RECENT_SESSIONS);
  const done = isChat
    ? `${ordered.slice(0, RECENT_SESSIONS).map(session).join('')}${
        hidden.length
          ? `<details class="bfold"><summary>それより前のセッション（${hidden.length}件）</summary>${hidden
              .map((group, i) => session(group, RECENT_SESSIONS + i))
              .join('')}</details>`
          : ''
      }`
    : doneList(byTime(input.tasks));
  const known = groups.filter((group) => group.provider !== undefined).length;
  const doneNote = isChat
    ? `${known > 0 ? `${known}セッション・` : ''}回答${input.tasks.length}件`
    : `${input.tasks.length}件`;

  return `<div class="bhead"><h1>${headline(columns, isChat)}</h1>
    <p>${isChat ? '最新の回答' : '進捗'}｜${escape(clip(input.summary, TITLE_MAX * 2))}</p>
    <p class="src"><a href="#e-conclusion">現在の状況の全文を見る→</a></p></div>
    <div class="board" id="c-board">${remaining}
    <section class="bcol bcol-done" aria-labelledby="b-done">
      <h2 id="b-done">やったこと<span class="bcount">${doneNote}</span></h2>
      ${done}</section></div>`;
}

export const BOARD_STYLE = `
.bhead { margin-bottom: var(--sp-24); }
.bhead h1 { font-size: var(--fs-24); line-height: 1.4; margin: 0 0 var(--sp-8); }
.bhead p { max-width: 45em; margin: 0 0 var(--sp-8); }
.board { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)) minmax(0, 1.4fr); gap: var(--sp-16); align-items: start; margin-bottom: var(--sp-24); }
.bcol { background: var(--surface); border: 1px solid var(--border); border-top: 4px solid var(--text-muted); border-radius: var(--radius); padding: var(--sp-12); min-width: 0; }
.bcol-ask { border-top-color: var(--err); }
.bcol-todo { border-top-color: var(--accent); }
.bcol-unverified { border-top-color: var(--warn); }
.bcol-done { border-top-color: var(--ok); }
.bcol h2, .bsub { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: baseline; gap: var(--sp-4) var(--sp-8); font-size: var(--fs-16); line-height: 1.4; margin: 0 0 var(--sp-8); }
.bcount { font-size: var(--fs-14); font-weight: 400; color: var(--text-muted); }
.bcol .bsub { font-size: var(--fs-14); border-top: 1px solid var(--border); padding-top: var(--sp-12); margin: var(--sp-12) 0 var(--sp-4); }
.bcol ul { list-style: none; margin: 0; padding: 0; }
.bcard { background: var(--bg); border-radius: var(--radius); padding: var(--sp-8) var(--sp-12); margin: 0 0 var(--sp-8); max-width: none; }
.bcard p { font-size: var(--fs-14); line-height: 1.7; margin: 0; max-width: none; }
.bcard .src { font-size: var(--fs-12); }
.bcard .src a, .bhead .src a, .bcol > .src a { display: inline-block; min-height: 24px; line-height: 24px; }
.bnote, .bempty { font-size: var(--fs-12); line-height: 1.7; color: var(--text-muted); margin: 0 0 var(--sp-8); max-width: none; }
.bempty { font-size: var(--fs-14); }
.bfold > summary { cursor: pointer; font-size: var(--fs-14); min-height: 32px; line-height: 32px; }
.bsession { border-top: 1px solid var(--border); padding: var(--sp-8) 0; }
.bsession > summary { cursor: pointer; font-size: var(--fs-14); line-height: 1.7; min-height: 32px; margin-bottom: var(--sp-4); }
.bsession .badge { margin-left: var(--sp-8); }
.bmeta { display: block; font-size: var(--fs-12); color: var(--text-muted); }
@media (max-width: 1000px) { .board { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
@media (max-width: 640px) { .board { grid-template-columns: minmax(0, 1fr); } }
`;
