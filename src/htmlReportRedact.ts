import { CREDENTIAL_KEY_PATTERN, REDACTION_MARK, redactCredentials } from './secondOpinion/redact';

// 認証方式だけで行が終わる場合は、方式までを見出しに含めて次行から値を探す。
const authorization =
  /\b(?:proxy-)?authorization[*_\x60]*[ \t]*[:：](?:[*_\x60 \t]*(?:Bearer|Basic|Token)[*_\x60 \t]*$)?/;

// 代入・次行・表の見出し・複合キーで同じ判定を使う。
const field = String.raw`(?:(?:(?<![a-z0-9])(?:set-cookie|cookie|passphrase|github_pat)|(?<![a-z0-9_-])${CREDENTIAL_KEY_PATTERN.source})(?![a-z0-9])|パスワード|ログイン情報|秘密鍵|認証情報|APIキー|ログイン)["'*_\x60]*\s*(?:(?:[はが]\s*)?[:：=＝|｜]|[はが](?=\s*["'\x60]|[*_\x60\s]*$))`;
// 複合キーは代入時と同じ集合を使う。単独の技術用語をキーと誤認しない。
const heading = String.raw`^[\s>#*_\x60+-]*(?!tokenizer[*_\x60\s]*$)(?:パスワード|秘密鍵|APIキー|(?:set-)?cookie|passphrase|(?:proxy-)?authorization|github_pat|(?<![a-z0-9_-])${CREDENTIAL_KEY_PATTERN.source})[*_\x60\s]*$`;
const label = new RegExp(`${authorization.source}|${field}|${heading}`, 'iu');

// YAMLの二重引用符ではバックスラッシュ、単一引用符では引用符の重ね書きを読み飛ばす。
function quoteEnd(line: string, quote: string): number {
  for (let i = 0; i < line.length; i++) {
    if (quote !== "'" && line[i] === '\\') i++;
    else if (line.startsWith(quote, i)) {
      if (quote === "'" && line[i + 1] === quote) i++;
      else return i + quote.length;
    }
  }
  return -1;
}

const labels = new RegExp(label.source, 'giu');

const blockStart = /^[|>][+\d-]*\s*(?:#.*)?$/u;

// 引用内のキーとブロック指定後のコメントは別の欄として扱わない。
function* fields(line: string) {
  let skip = 0;
  for (const match of line.matchAll(labels)) {
    if (match.index < skip) continue;
    yield match;
    const tail = valueStart(line, match);
    if (blockStart.test(tail) || tail.startsWith('#')) break;
    const quote = openingQuote(tail);
    if (!quote) continue;
    const end = quoteEnd(tail.slice(quote.length), quote);
    if (end < 0) break;
    skip = line.length - tail.length + quote.length + end;
  }
}

function lastLabel(line: string) {
  let last: RegExpExecArray | undefined;
  for (const match of fields(line)) last = match;
  return last;
}

const reportHeading =
  /^ {0,3}(?:(?:#{1,6}|[-*+]|\d+[.)])\s+)?(?:\*\*)?(?:前提条件|前提|制約|判断理由|判断|決定事項|決定|残課題|未解決点|残作業|残った指摘|未実測の場面|review|解決済み?|解決|対応済み?)(?:\*\*\s+|(?:\*\*)?(?:[：:｜]|$))/u;

function valueStart(line: string, match: RegExpExecArray) {
  return line
    .slice(match.index + match[0].length)
    .trimStart()
    .replace(/^(?:\*\*|__)\s*/u, '')
    .replace(/^(?:[!&]\S+\s+)+/u, '');
}

function openingQuote(value: string) {
  return /^["']|^\x60+/u.exec(value)?.[0];
}

// 引用符の開始と終了が別の行でも、閉じた後のキーを調べる。原文の字下げは変更しない。
function quotedContinuations(lines: string[]): Set<number> {
  const hidden = new Set<number>();
  let open: string | undefined;
  let expectValue = false;
  for (const [i, raw] of lines.entries()) {
    let line = raw;
    if (expectValue) {
      const value = raw.trimStart().replace(/^(?:>\s*)+/u, '');
      if (!value) continue;
      expectValue = false;
      // 次行のコード枠は閉じ記号の長さも含めて後段で扱う。
      if (!/^`{3}/u.test(value)) {
        open = openingQuote(value);
        if (open) line = value.slice(open.length);
      }
    }
    if (open) {
      hidden.add(i);
      const end = quoteEnd(line, open);
      if (end < 0) continue;
      line = line.slice(end);
      open = undefined;
      // 終了行に別の欄が続く場合、その欄は字下げ・段落判定にも渡す。
      const next = label.exec(line);
      if (next) {
        lines[i] =
          (raw.match(/^[\t >]*/u)?.[0] ?? '') + REDACTION_MARK + ' ' + line.slice(next.index);
        hidden.delete(i);
      }
    }
    for (const match of fields(line)) {
      if (match[0].endsWith('|') && line.trimStart().startsWith('|')) continue;
      const tail = valueStart(line, match);
      expectValue = !tail;
      if (blockStart.test(tail)) {
        // ブロック内部の引用符で後続の独立した節まで巻き込まない。
        const prefix = /^(?:[ \t]*>[ \t]?)+/u.exec(raw)?.[0] ?? '';
        const indent = /^\s*/u.exec(raw.slice(prefix.length))?.[0] ?? '';
        for (let j = i + 1; j < lines.length; j++) {
          const row = lines[j] ?? '';
          const content = row.startsWith(prefix) ? row.slice(prefix.length) : row;
          if (content.trim() && indent.startsWith(/^\s*/u.exec(content)?.[0] ?? '')) break;
          lines[j] = '';
        }
        break;
      }
      const quote = openingQuote(tail);
      if (quote && quoteEnd(tail.slice(quote.length), quote) < 0) {
        open = quote;
        break;
      }
    }
  }
  return hidden;
}

// ヘッダーやMarkdownの資格情報欄は、値の長さに関係なく伏せる。
// 次行に値がある場合は空行を飛ばし、コード枠なら閉じるまでを対象にする。
function maskCredentialFields(value: string, legacy: boolean): string {
  // 工程の文字数制限で終了行が失われた場合は末尾まで伏せる。行番号は原文と揃える。
  const lines = value
    .replace(/\r\n?|\u2028|\u2029/gu, '\n')
    .replace(
      /-----BEGIN([A-Z ]*)PRIVATE KEY-----[\s\S]*?(?:-----END\1PRIVATE KEY-----|$)/gu,
      (block) => REDACTION_MARK + '\n'.repeat(block.split('\n').length - 1),
    )
    .split('\n');
  const unquote = (line: string) => line.trim().replace(/^(?:>\s*)+/u, '');
  const emptyField = (line: string, match: RegExpExecArray) =>
    /^[*_`\s]*$/u.test(line.slice(match.index + match[0].length));
  // 値が次の見出しにも見える場合は、後続の判定にだけ使い、見出し自体も伏せる。
  let hiddenLabel = -1;
  // 折り返したCookieは行全体を伏せる。途中にtoken=などがあっても前の値を残さない。
  function maskCookieContinuation(index: number) {
    for (let i = index + 1; i < lines.length; i++) {
      const line = lines[i] ?? '';
      if (!/^(?:[ \t]*>)*[ \t]+[^\s=;]+[ \t]*=/u.test(line)) break;
      const nested = lastLabel(line);
      if (nested && emptyField(line, nested)) {
        hiddenLabel = i;
        break;
      }
      lines[i] = '';
    }
  }
  // 値の書式が失われる前に引用範囲と字下げの範囲を決める。
  const quoted = quotedContinuations(lines);
  const continuations = new Set<number>();
  for (let i = 0; i < lines.length; i++) {
    if (quoted.has(i)) continue;
    const line = lines[i] ?? '';
    const match = lastLabel(line);
    // 区切りのない見出しの下でも、字下げが続く限り空行で値を区切らない。
    if (!match || (!/[:：=＝]$/u.test(match[0]) && !emptyField(line, match))) continue;
    const tail = valueStart(line, match).trimEnd();
    if (openingQuote(tail) || blockStart.test(tail)) continue;
    const masked = /^(?:<MASKED>|［認証情報を含む可能性があるため省略］)/u.test(tail);
    // 入力に伏せ字があっても後続の字下げは保護する。
    if (masked && legacy && !reportHeading.test(lines[i + 1] ?? '')) {
      maskValueParagraph(i);
    }
    const prefix = /^(?:[ \t]*>[ \t]?)+/u.exec(line)?.[0] ?? '';
    const indent = /^\s*/u.exec(line.slice(prefix.length))?.[0] ?? '';
    let valueIndent: string | undefined;
    while (i + 1 < lines.length) {
      const next = lines[i + 1] ?? '';
      const content = next.startsWith(prefix) ? next.slice(prefix.length) : next;
      const blank = prefix ? !unquote(next) : !content.trim();
      // 旧版はブロック記号が消えている。空行を挟んでも保護し、独立した報告見出しは残す。
      // 空白とタブを文字数で比較しない。親と同じか、親の字下げの途中まで
      // 一致する行だけで終了し、幅を判定できない混在行は値の続きとして伏せる。
      const nextIndent = /^\s*/u.exec(content)?.[0] ?? '';
      if (!blank && indent.startsWith(nextIndent)) break;
      if (!blank && masked && legacy) {
        valueIndent ??= nextIndent;
        // 明示した太字の報告見出しだけを、字下げが戻ったときに再開する。
        // YAMLの字下げ幅が指定されていた場合、先頭行の余白だけでは終端が分からない。
        if (
          valueIndent !== nextIndent &&
          valueIndent.startsWith(nextIndent) &&
          content.trimStart().startsWith('**') &&
          reportHeading.test(content)
        )
          break;
      } else if (!tail.startsWith('#') && reportHeading.test(content)) break;
      i++;
      continuations.add(i);
    }
  }
  for (const index of quoted) lines[index] = REDACTION_MARK;
  // 見出しの次に引用符も字下げもない値が続く場合は、段落単位で扱う。
  // 次の資格情報欄は元の行を残して、後段でその欄の範囲も判定する。
  function maskValueParagraph(start: number) {
    for (let j = start + 1; j < lines.length; j++) {
      const row = unquote(lines[j] ?? '');
      if (!row || reportHeading.test(row) || /^(?:#{1,6}\s|`{3,}|~{3,})/u.test(row)) break;
      continuations.add(j);
      // キーらしく見える値は先頭も伏せる。後続欄の走査には原文を残す。
      if (label.test(row)) break;
    }
  }

  // 表を先に処理する。「認証情報：」の直後でも、列見出しを消す前に値を伏せる。
  const tables = new Set<number>();
  for (let i = 0; i + 1 < lines.length; i++) {
    const line = lines[i] ?? '';
    if (!line.includes('|')) continue;
    const divider = unquote(lines[i + 1] ?? '');
    if (
      !divider.includes('|') ||
      !divider
        .replace(/^\||\|$/gu, '')
        .split('|')
        .every((cell) => /^:?-+:?$/u.test(cell.trim()))
    )
      continue;
    tables.add(i);
    if (!label.test(line + '|')) continue;
    lines[i] = REDACTION_MARK;
    i++;
    while (i + 1 < lines.length && unquote(lines[i + 1] ?? '').includes('|')) {
      lines[++i] = REDACTION_MARK;
    }
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    const match = label.exec(line);
    if (!match) continue;
    const last = lastLabel(line) ?? match;
    const end = match.index + match[0].length;
    const hidden = i === hiddenLabel || continuations.has(i);
    lines[i] = (hidden ? '' : line.slice(0, end)) + REDACTION_MARK;
    if (!emptyField(line, last)) {
      if (/cookie/iu.test(match[0]) || /cookie/iu.test(last[0])) maskCookieContinuation(i);
      continue;
    }
    while (i + 1 < lines.length && !unquote(lines[i + 1] ?? '')) i++;
    if (i + 1 >= lines.length) break;
    if (tables.has(i + 1)) {
      // 見出しが「名前」「値」だけでも、資格情報欄に続く表は保存しない。
      lines[++i] = REDACTION_MARK;
      i++;
      while (i + 1 < lines.length && unquote(lines[i + 1] ?? '').includes('|'))
        lines[++i] = REDACTION_MARK;
      continue;
    }
    const next = unquote(lines[i + 1] ?? '');
    // 値自体が区切りのないキーにも見えたとき、独立した報告見出しを巻き込まない。
    if (hidden && !/[:：=＝|｜]$/u.test(last[0]) && reportHeading.test(next)) continue;
    const fence = /^(`{3,}|~{3,})/u.exec(next)?.[1];
    // 次の行も資格情報欄なら、欄の前の値は残さず、続きも同じ規則で処理する。
    const nested = !fence && lastLabel(next);
    if (nested && (emptyField(next, nested) || quoted.has(i + 2))) {
      hiddenLabel = i + 1;
      continue;
    }
    i++;
    lines[i] = '';
    if (!fence && !quoted.has(i) && !openingQuote(next)) maskValueParagraph(i);
    if (!fence && /cookie/iu.test(nested ? nested[0] : last[0])) maskCookieContinuation(i);
    if (fence) {
      while (i + 1 < lines.length) {
        const row = unquote(lines[++i] ?? '');
        const closing = row.startsWith(fence) && [...row].every((c) => c === fence[0]);
        lines[i] = '';
        if (closing) break;
      }
    }
  }
  // 途中の欄やコード枠を先に消すと、後続行の伏せ字判定ができなくなる。
  for (const index of continuations) lines[index] = '';
  return lines.join('\n');
}

export function cleanReportText(value: string, limit = Infinity, legacy = false): string {
  // 代入の置換より先に処理する。**Password:** の末尾の ** は値ではない。
  const masked = redactCredentials(maskCredentialFields(value.trimEnd(), legacy), 'report').text;
  // 認証方式についての説明は残し、値の提示を示す区切りがあれば行末まで伏せる。
  const text = masked.replace(
    /((?:パスワード|ログイン情報|秘密鍵|認証情報|APIキー|ログイン|\b(?:password|passwd|passphrase|credentials?)\b)(?:["']?[ \t]*[：:=][ \t]*|は|が|[ \t]+))(.+)$/gimu,
    (line: string, label: string, rest: string) => {
      // 「ログインは成功しました」のような、値や記号を含まない日本語の状況説明。
      if (
        /[はが]$/u.test(label) &&
        /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}ー、]+(?:した|する|したい|している|します|です|ます|ません|だった|できた|できない|済み|完了|成功|失敗)。?$/u.test(
          rest,
        )
      )
        return line;
      return label + '［認証情報を含む可能性があるため省略］';
    },
  );
  return text.length > limit ? text.slice(0, limit) + '…（後略）' : text;
}
