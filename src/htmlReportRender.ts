import { createHash } from 'node:crypto';
import MarkdownIt from 'markdown-it';
import { BOARD_STYLE, renderBoard } from './htmlReportBoard';
import type { BoardSection } from './htmlReportBoardNotes';

export interface RunQuestion {
  section: '残った指摘' | '未実測の場面';
  value: string;
}

export interface ReportEvent {
  id: string;
  /** 回答したセッション。keyは会話IDのハッシュで、元のIDは残さない。導入前の記録には無い。 */
  session?: { key: string; provider: string };
  /** 本文を切り詰めた回答で、切り詰める前に取り出した残り。伏せ字は済んでいる。 */
  boardSections?: BoardSection[];
  requestOmitted?: boolean;
  // 元の行番号を発生順に保持する。再マスクで消えた課題の番号は再利用しない。
  questionLines?: number[];
  // コード例の閉じ記号が伏せ字や抜粋で失われても、解決宣言に読み替えない。
  exampleLines?: number[];
  questionStart?: number;
  // 旧版で未採番の行を既存の行と混ぜても、後続の番号は変えない。
  questionNumbers?: number[];
  // 移行で候補が消えても、以前は曖昧だった宣言を有効にしない。
  priorResolutions?: { line: number; id: string }[];
  incompleteLines?: number[];
  runQuestions?: RunQuestion[];
  title: string;
  result: string;
  at: string;
  doneCount?: number;
  runFinished?: boolean;
}

// 同一時刻ならrun終了、次に完了件数を優先。古い通知を後から取り込んでも見出しと集計を揃える。
export function latestEvent(a: ReportEvent | undefined, b: ReportEvent): ReportEvent {
  if (!a || a.at < b.at) return b;
  if (a.at > b.at) return a;
  if (!!a.runFinished !== !!b.runFinished) return a.runFinished ? a : b;
  return (a.doneCount ?? 0) > (b.doneCount ?? 0) ? a : b;
}

interface Explanation {
  title: string;
  description: string;
  image?: string;
}

// 表示用テキストをHTML、属性、雛形の画像置換記号として解釈させない。
function escapeText(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
    .replaceAll('{', '&#123;');
}

function excerpt(text: string, limit: number): string {
  const line = text.replace(/\s+/gu, ' ').trim();
  return escapeText(line.length <= limit ? line : `${line.slice(0, limit)}…`);
}

export type TemplateVersion = 'classic' | 'phased';

/** 対応する雛形。skillは拡張機能と別に導入されるため、旧版のままの環境でも更新を続ける。 */
export const TEMPLATE_VERSIONS: ReadonlyMap<string, TemplateVersion> = new Map([
  ['a487324b231fb3b154c2b5e9bf78ae37db76bdc140bbeb548f7d9bc1d2494810', 'classic'],
  // 結論・流れ・結果・仕組み・詳細のタブに分かれ、共有用の保存がある版。
  ['e6839ac724ead3750cf46be2034c3751bc8a10a990f7629b26a95b181291480e', 'phased'],
]);

function readLayout(template: string) {
  const source = template.replace(/\r\n?/gu, '\n');
  // 改行を統一した配布版のSHA-256で照合する。中のスクリプトを報告で動かすため、部分一致では許可しない。
  const version = TEMPLATE_VERSIONS.get(createHash('sha256').update(source).digest('hex'));
  if (!version) throw new Error('未対応のhtml-report-templateです。');
  return extractLayout(source, version);
}

/** 信頼済みskillの共通部分だけを採用し、記入例・部品見本を持ち込まない。 */
export function extractLayout(source: string, version: TemplateVersion) {
  function between(start: string, end: string): string {
    const from = source.indexOf(start);
    const to = source.indexOf(end, from + start.length);
    if (from < 0 || to < 0) throw new Error('html-report-templateの雛形に対応していません。');
    return source.slice(from + start.length, to);
  }
  const style = between('<style>', '</style>');
  const templateTabs = between('<nav class="tabs"', '<main class="wrap">');
  const templatePanels = between('<div class="view" id="results"', '</main>');
  const script = between('<script>', '</script>');
  if (
    !source.includes('<script type="application/json" id="brief-record">') ||
    !['customer', 'results', 'logic', 'engineering', 'ai'].every((id) =>
      templateTabs.includes(`data-view="${id}"`),
    ) ||
    !['results-grid', 'ai', 'ai-save', 'ai-panes', 'lightbox'].every((id) =>
      templatePanels.includes(`id="${id}"`),
    ) ||
    !script.includes('#brief-record') ||
    !script.includes('#results-grid') ||
    /\{\{(?:IMG|SVG):/u.test(templateTabs + templatePanels)
  ) {
    throw new Error('html-report-templateの雛形に対応していません。');
  }
  const isPhased = version === 'phased';
  const boardTabs = templateTabs.replace(/(data-view="customer"[^>]*>)[^<]*/u, '$1ボード');
  // 「流れ」は自動更新では書く内容が無い。
  const tabs = isPhased
    ? boardTabs.replace(/[ \t]*<a [^>]*data-view="story"[^>]*>[^<]*<\/a>\n?/u, '')
    : boardTabs;
  // 雛形の案内文とスクリプトが、この名前でタブを指す。
  const detailTab = isPhased ? '詳細' : 'エンジニア向け';
  // 回答の全文は詳細のタブにあり、「結果」にも写る。「仕組み」には仕上げで作った説明と図が入る。
  // 確かめずに渡さないよう、共有用の保存ではどれも初めから外しておく。
  const share = isPhased ? ' data-share="ask"' : '';
  const panels = isPhased
    ? share +
      templatePanels.replace(/[ \t]*<section [^>]*id="r-summary"[^>]*>[\s\S]*?<\/section>\n?/u, '')
    : templatePanels;
  // 変更の一覧は、版ごとのスクリプトが書き換える要素に合わせる。
  const changes = isPhased
    ? `<details class="fold changes" id="c-changes" data-share="no" hidden>
    <summary>前回からの変更</summary><ul id="changes-list"></ul></details>`
    : `<section class="block changes" id="c-changes" hidden>
    <h2>前回からの変更</h2><ul id="changes-list"></ul></section>`;
  const hash = createHash('sha256').update(script).digest('base64');
  return { style, tabs, detailTab, share, panels, changes, script, hash };
}

function explanation(item: Explanation, index: number): string {
  const title = escapeText(item.title);
  if (item.image && !/^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+=*$/u.test(item.image)) {
    throw new Error('仕上げの画像はPNG・JPEG・WebPの埋め込み画像に限ります。');
  }
  const figure = item.image
    ? `<figure class="fig"><img alt="${title}" src="${escapeText(item.image)}">
       <figcaption><span class="figlabel fl-concept">概念図｜</span>${title}</figcaption></figure>`
    : '';
  return `<section class="block logic-step" id="l-L${index + 1}">
    <h2>${title}</h2><p class="report-text">${escapeText(item.description)}</p>${figure}</section>`;
}

interface Note {
  id: string;
  text: string;
  refs: string[];
}

// 旧版の行番号を移行するときだけ、当時のコード枠の判定と採番を使う。
type NoteFormat = 'chat' | 'run' | 'legacy';

// リストの途中で始まるコード枠や引用内の例も、Markdownの元の行番号で除外する。
// HTMLは生成しない。伏せ字をHTMLタグとして解釈させない。
const markdown = new MarkdownIt('commonmark');

// markdown-itはインラインコード内の改行を空白に変える。ブロックの解析後に
// 改行位置を記しておくと、コードと同じ段落にある別の宣言を除外せずに済む。
markdown.core.ruler.before('inline', 'report_lines', (state) => {
  for (const token of state.tokens) {
    if (token.type !== 'inline' || !token.map || !token.content.includes('\x60')) continue;
    let line = token.map[0];
    token.content = token.content.replaceAll('\uE000', ' ').replace(/\n/gu, () => {
      line++;
      return '\n\uE000' + String(line) + '\uE000';
    });
  }
});

export function exampleLines(result: string): number[] {
  const excluded = new Set<number>();
  const source = result.replace(/\u2028|\u2029/gu, '\n').replaceAll('<MASKED>', '［伏せ字］');
  for (const token of markdown.parse(source, {})) {
    if (!token.map) continue;
    if (['fence', 'code_block', 'blockquote_open', 'html_block'].includes(token.type)) {
      for (let i = token.map[0]; i < token.map[1]; i++) excluded.add(i);
    }
    for (const child of token.children ?? []) {
      if (child.type !== 'code_inline') continue;
      for (const mark of child.content.matchAll(/\uE000(\d+)\uE000/gu)) {
        const line = Number(mark[1]);
        excluded.add(line - 1);
        excluded.add(line);
      }
    }
  }
  return [...excluded].sort((a, b) => a - b);
}

function* noteEntries(
  result: string,
  format: NoteFormat,
  savedExamples?: readonly number[],
  version1 = false,
) {
  const legacy = format === 'legacy';
  let section = '';
  const examples = format === 'chat' ? new Set(savedExamples ?? exampleLines(result)) : undefined;
  let legacyFence = false;
  let hasBody = false;
  for (const [index, raw] of result.split('\n').entries()) {
    // formatTaskResultDetailLinesの見出しと箇条書き。外部由来の指摘は本文のまま扱う。
    if (format === 'run' && raw.startsWith('    ')) {
      const heading = /^ {4}(残った指摘|未実測の場面):\s*$/u.exec(raw);
      const value = /^ {6}- (.+)$/u.exec(raw)?.[1]?.trim();
      if (heading) section = heading[1] ?? '';
      else if (value && (section === '残った指摘' || section === '未実測の場面'))
        yield { index, section, value };
      else section = '';
      continue;
    }
    if (legacy && /^\s*(?:`{3,}|~{3,})/u.test(raw)) {
      legacyFence = !legacyFence;
      section = '';
      continue;
    }
    if (legacyFence || examples?.has(index)) {
      section = '';
      continue;
    }
    if (/^\s*(?:#{1,6}\s|\*\*[^*]+\*\*|---+$)/u.test(raw) || (!raw.trim() && hasBody)) {
      section = '';
    }
    const body = raw.trim().replace(/^(?:#{1,6}|[-*+]|\d+\.)\s+/u, '');
    // 版1までの宣言が当時どの課題に一致したかを、移行時だけ再現する。
    const line = version1
      ? body.replace(/^\*\*([^*]+)\*\*\s+(?![：:｜])/u, '$1｜').replaceAll('**', '')
      : body
          .replace(/^\*\*([^*：:｜]+)([：:｜])\*\*\s*/u, '$1$2')
          .replace(/^\*\*([^*：:｜]+)\*\*\s*(?=[：:｜]|$)/u, '$1')
          .replace(/^\*\*([^*：:｜]+)\*\*\s+/u, '$1｜')
          // 宣言全体の強調は外側だけを外し、値の中の ** は保持する。
          .replace(/^\*\*([^*：:｜]+[：:｜].+)\*\*$/u, '$1');
    const resolution = /^(?:解決済み?|解決|対応済み?)[：:｜]\s*(.+)$/u.exec(line)?.[1]?.trim();
    if (format === 'chat' && resolution) {
      section = '';
      // 旧形式で番号を太字にした宣言も同じ課題を指す。本文中の演算子は保持する。
      yield { index, section: '解決', value: resolution.replace(/^\*\*(Q\d+)\*\*$/u, '$1') };
      continue;
    }
    const match =
      /^(前提条件|前提|制約|判断理由|判断|決定事項|決定|残課題|未解決点|残作業|残った指摘|未実測の場面|review)(?:[：:｜]\s*(.*))?$/u.exec(
        line,
      );
    if (match) {
      section = match[1] ?? '';
      hasBody = false;
    } else if (hasBody && !/^\s*(?:[-*+]|\d+\.)\s+/u.test(raw)) section = '';
    const value = (match ? match[2] : line)?.trim();
    if (!section || !value) continue;
    yield { index, section, value };
    hasBody = true;
    if (match) section = '';
  }
}

function isQuestion(section: string, value: string) {
  return (
    !/^(?:前提|制約|判断|決定|review|解決)/u.test(section) &&
    !/^(?:なし|ありません|解決済み|0件)。?$/u.test(value)
  );
}

export function questionLines(
  result: string,
  format: NoteFormat = 'chat',
  examples?: readonly number[],
): number[] {
  return [...noteEntries(result, format, examples)]
    .filter(({ section, value }) => isQuestion(section, value))
    .map(({ index }) => index);
}

export function recordNotes(
  tasks: readonly {
    id: string;
    result: string;
    questionLines?: number[] | undefined;
    exampleLines?: readonly number[] | undefined;
    questionStart?: number | undefined;
    questionNumbers?: readonly number[] | undefined;
    priorResolutions?: ReportEvent['priorResolutions'];
    incompleteLines?: readonly number[] | undefined;
    runQuestions?: readonly RunQuestion[] | undefined;
  }[],
  format: 'chat' | 'run' = 'chat',
  onResolution?: (taskId: string, line: number, id: string) => void,
  version1 = false,
) {
  const premises: Note[] = [];
  const constraints: Note[] = [];
  const pending: Note[] = [];
  const decisions: Note[] = [];
  const resolved = new Map<string, string>();
  const incomplete = new Map<string, string>();
  const omitted = /<MASKED>|［認証情報を含む可能性があるため省略］|…（後略）/u;
  let questionCount = 0;
  for (const task of tasks) {
    const changed = new Set(task.incompleteLines);
    const questions = format === 'run' ? task.runQuestions : undefined;
    const lines = questions
      ? []
      : (task.questionLines ?? questionLines(task.result, format, task.exampleLines));
    const start = task.questionStart ?? questionCount + 1;
    const numbers = new Map(lines.map((line, i) => [line, task.questionNumbers?.[i] ?? start + i]));
    questionCount += questions?.length ?? lines.length;
    questions?.forEach(({ section, value }, i) => {
      pending.push({
        id: 'Q' + String(start + i).padStart(2, '0'),
        text: section + '｜' + value,
        refs: [task.id],
      });
    });
    for (const { index, section, value } of noteEntries(
      task.result,
      format,
      task.exampleLines,
      version1,
    )) {
      if (section === '解決') {
        const byId = /^Q\d+$/u.test(value);
        // 伏せ字で同じ文になった異なる課題は、番号を指定した場合だけ閉じる。
        if (changed.has(index) || omitted.test(value)) continue;
        // 本文が途中までしか残っていない未解決の候補も、一意性の判定に含める。
        if (
          !byId &&
          [...incomplete].some(([id, prefix]) => !resolved.has(id) && value.startsWith(prefix))
        )
          continue;
        const matches = pending.filter(
          (note) =>
            !resolved.has(note.id) &&
            (byId ? note.id === value : note.text.slice(note.text.indexOf('｜') + 1) === value),
        );
        const target = matches.length === 1 ? matches[0] : undefined;
        if (
          target &&
          (!task.priorResolutions ||
            task.priorResolutions.some((r) => r.line === index && r.id === target.id))
        ) {
          resolved.set(target.id, task.id);
          onResolution?.(task.id, index, target.id);
        }
        continue;
      }
      const add = (list: Note[], prefix: string, n = list.length + 1) => {
        list.push({
          id: prefix + String(n).padStart(2, '0'),
          text: section + '｜' + value,
          refs: [task.id],
        });
      };
      if (section.startsWith('前提')) add(premises, 'P');
      else if (section === '制約') add(constraints, 'C');
      else if (/^(?:判断|決定|review)/u.test(section)) add(decisions, 'E');
      else if (numbers.has(index) && isQuestion(section, value)) {
        add(pending, 'Q', numbers.get(index));
        if (changed.has(index) || omitted.test(value)) {
          const note = pending.at(-1);
          if (note) incomplete.set(note.id, value.split(omitted, 1)[0] ?? '');
        }
      }
    }
  }
  // 解決後もQ番号を変えず、元の結果と解決宣言の双方から経緯を辿れるようにする。
  for (const note of pending) {
    const resolution = resolved.get(note.id);
    if (resolution)
      decisions.push({
        id: note.id,
        text: '解決済み｜' + note.text,
        refs: [...new Set([...note.refs, resolution])],
      });
  }
  return {
    premises,
    constraints,
    pending: pending.filter((note) => !resolved.has(note.id)),
    decisions,
  };
}

/**
 * eventsは追記順のまま受け取る。表示を畳んでも既存の項目番号とリンクは変えない。
 * 仕上げの図は呼び出し側で検証済みのPNG・JPEG・WebPのdata URIに限る。
 */
export function renderReport(
  template: string,
  events: readonly ReportEvent[],
  summary: string,
  explanations: readonly Explanation[] = [],
): string {
  const first = events[0];
  if (!first) throw new Error('報告できる記録がありません。');
  // 複数の窓からの通知順と完了順が違う場合も、本文のIDは追記順で固定する。
  const latest = events.reduce(latestEvent, first);
  const layout = readLayout(template);
  const chat = first.id.startsWith('chat:');
  const scope = chat ? '通常チャット' : 'オーケストレータ';
  const tasks = events.map((event, index) => {
    const number = String(index + 1).padStart(2, '0');
    return {
      id: `T${number}`,
      title: event.title,
      status: '済',
      result: event.result,
      source: event.at,
      report: `e-T${number}`,
      ...(chat && !event.requestOmitted ? { user_refs: [`S${number}`] } : {}),
    };
  });
  const record = {
    report_id: createHash('sha256').update(first.id).digest('hex').slice(0, 16),
    as_of: latest.at,
    prev_as_of:
      events.reduce<string>((prev, e) => (e.at < latest.at && e.at > prev ? e.at : prev), '') ||
      null,
    scope,
    prior_record: null,
    instructions: chat
      ? tasks
          .filter((task) => task.user_refs)
          .map((task) => ({
            id: `S${task.id.slice(1)}`,
            text: task.title,
            source: `${scope}（応答完了日時｜${task.source}）`,
          }))
      : [],
    ...recordNotes(
      tasks.map((task, index) => ({
        ...task,
        questionLines: events[index]?.questionLines,
        exampleLines: events[index]?.exampleLines,
        questionStart: events[index]?.questionStart,
        questionNumbers: events[index]?.questionNumbers,
        priorResolutions: events[index]?.priorResolutions,
        incompleteLines: events[index]?.incompleteLines,
        runQuestions: events[index]?.runQuestions,
      })),
      chat ? 'chat' : 'run',
    ),
    status: [{ id: 'R01', title: '現在の状況', detail: summary, refs: tasks.map((t) => t.id) }],
    tasks,
  };
  // scriptのraw textではHTMLエンティティが展開されない。JSONのエスケープを使う。
  const json = JSON.stringify(record).replaceAll('<', '\\u003c').replaceAll('{{', '\\u007b\\u007b');
  const board = renderBoard({
    isChat: chat,
    tasks: tasks.map((task, index) => ({
      id: task.id,
      title: task.title,
      result: task.result,
      at: task.source,
      requestOmitted: events[index]?.requestOmitted,
      exampleLines: events[index]?.exampleLines,
      session: events[index]?.session,
      boardSections: events[index]?.boardSections,
    })),
    pending: record.pending,
    summary,
    detailTab: layout.detailTab,
    escape: escapeText,
  });
  const links = tasks.map(
    (task) => `<li><a href="#${task.report}">${task.id}｜${excerpt(task.title, 40)}</a></li>`,
  );
  const details = tasks.map(
    (task) => `<details class="tsec" id="${task.report}" data-since="${escapeText(task.source)}">
      <summary><span class="id">${task.id}</span><span class="ttl">${excerpt(task.title, 90)}</span>
      <span class="badge b-plain">${chat ? '回答済み' : '完了'}</span></summary>
      <section class="block task"><h3>${chat ? (task.user_refs ? '依頼' : '回答の抜粋') : '対象'}</h3>
      <p class="report-text">${escapeText(task.title)}</p>
      <div class="table-wrap"><table>
        <caption><span class="figlabel fl-table">結果表｜</span>${escapeText(task.source)}</caption>
        <tbody><tr><th scope="row">${chat ? '回答' : '結果'}</th>
        <td class="report-text">${escapeText(task.result)}</td></tr></tbody>
      </table></div>
      <p class="src"><a href="#${task.id}">AI向け記録を開く</a></p></section></details>`,
  );
  return `<!DOCTYPE html>
<html lang="ja"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; base-uri 'none'; form-action 'none'; style-src 'unsafe-inline'; img-src data:; script-src 'sha256-${layout.hash}'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${excerpt(first.title, 64)}｜進捗報告</title>
<style>${layout.style}
.view { overflow-wrap: anywhere; }
.report-text { white-space: pre-wrap; }${BOARD_STYLE}</style></head><body>
<div class="topbar"><div class="in">
<p class="ttl">進捗報告<span>${scope}</span></p>
<nav class="tabs"${layout.tabs}
<main class="wrap">
<div class="view" id="customer" data-title="ボード">
  ${board}
  ${layout.changes}
</div>
<div class="view" id="logic" data-title="仕組み"${layout.share} hidden>
  <section class="block" id="l-overview"><h1>報告の仕組み</h1>
    <p>${chat ? '依頼に対する応答が完了した時点で、回答を記録します。依頼文は保存を選んだ場合だけ表示します。' : 'タスクやrunの完了を保存した時点で、結果と全体の進捗を記録します。'}
    検証結果の記載がない項目は未確認です。</p>
    <a href="#engineering">記録の詳細を見る→</a></section>
  ${explanations.map(explanation).join('')}
</div>
<div class="view" id="engineering" data-title="${layout.detailTab}"${layout.share} hidden>
  <div class="eng-grid"><nav class="side" aria-label="${layout.detailTab}の目次">
    <ul><li><a href="#e-conclusion">現在の状況</a></li>${links.join('')}</ul></nav>
    <div><section class="block" id="e-conclusion"><h2>現在の状況</h2>
      <p class="report-text">${escapeText(summary)}</p></section>${details.join('')}</div>
  </div>
</div>
<div class="view" id="results"${layout.panels}
</main>
<script type="application/json" id="brief-record">${json}</script>
<script>${layout.script}</script>
</body></html>`;
}
