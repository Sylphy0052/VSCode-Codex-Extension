// Issue #2444。拡張ホストでのみ初期化し、タスクの状態保存や応答の終了を待たせない。
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, rename, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { latestEvent, questionLines, renderReport, type ReportEvent } from './htmlReportRender';
import { withFileLock } from './util/keyedStateFile';
import { endsWithUserQuestion } from './view/handoff';
import { SerialQueue } from './orchestrator/serialQueue';
import { PRIVATE_KEY_PATTERN, REDACTION_MARK, redactCredentials } from './secondOpinion/redact';

interface Change {
  queuedAt?: number;
  events: readonly ReportEvent[];
  summary: string;
}

interface Source extends Change {
  // 生成元の保存後、HTMLを置き換える前に終了しても再試行できるよう両方を記録する。
  previous: string | null;
  generation: string;
  prepared: string;
}

interface Figure {
  title: string;
  description: string;
  image?: string;
}

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const sessionKey = (provider: string, id: string) => hash(JSON.stringify([provider, id]));
export const runReportId = (id: string) => hash('run:' + id);

// ヘッダーやMarkdownの資格情報欄は、値の長さに関係なく伏せる。
// 次行に値がある場合は空行を飛ばし、コード枠なら閉じるまでを対象にする。
function maskCredentialFields(value: string): string {
  // 行末を消す前にPEM全体を伏せ、開始行だけが消えて本文が残るのを防ぐ。
  const lines = value
    .replace(
      PRIVATE_KEY_PATTERN,
      (block) => REDACTION_MARK + '\n'.repeat(block.split('\n').length - 1),
    )
    .split(/\r?\n/u);
  const unquote = (line: string) => line.trim().replace(/^(?:>\s*)+/u, '');
  const label =
    /(?:(?<![a-z0-9])(?:set-cookie|cookie|password|passwd|passphrase|credentials?|api[-_]?key|token|secret)(?![a-z0-9])|パスワード|ログイン情報|秘密鍵|認証情報|APIキー|ログイン)["'*_`]*\s*(?:(?:[はが]\s*)?[:：=＝|｜]|[はが](?=[*_`\s]*$))/iu;
  const field = (line: string) =>
    label.exec(line) ??
    /^[\s>#*_`+-]*(?:パスワード|(?:set-)?cookie|password)[*_`\s]*$/iu.exec(line);
  const emptyField = (line: string, match: RegExpExecArray) =>
    /^[*_`\s]*$/u.test(line.slice(match.index + match[0].length));
  // 値が次の見出しにも見える場合は、後続の判定にだけ使い、見出し自体も伏せる。
  let hiddenLabel = -1;
  // 折り返したCookieは行全体を伏せる。途中にtoken=などがあっても前の値を残さない。
  function maskCookieContinuation(index: number) {
    for (let i = index + 1; i < lines.length; i++) {
      const line = lines[i] ?? '';
      if (!/^(?:[ \t]*>)*[ \t]+[^\s=;]+[ \t]*=/u.test(line)) break;
      const nested = field(line);
      if (nested && emptyField(line, nested)) {
        hiddenLabel = i;
        break;
      }
      lines[i] = '';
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
    const match = field(line);
    if (!match) continue;
    const end = match.index + match[0].length;
    lines[i] = (i === hiddenLabel ? '' : line.slice(0, end)) + REDACTION_MARK;
    if (!emptyField(line, match)) {
      if (/cookie/iu.test(match[0])) maskCookieContinuation(i);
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
    const fence = /^(`{3,}|~{3,})/u.exec(next)?.[1];
    // 次の行も資格情報欄なら、欄の前の値は残さず、続きも同じ規則で処理する。
    const nested = !fence && field(next);
    if (nested && emptyField(next, nested)) {
      hiddenLabel = i + 1;
      continue;
    }
    i++;
    lines[i] = '';
    if (!fence && /cookie/iu.test(nested ? nested[0] : match[0])) maskCookieContinuation(i);
    if (fence) {
      while (i + 1 < lines.length) {
        const row = unquote(lines[++i] ?? '');
        const closing = row.startsWith(fence) && [...row].every((c) => c === fence[0]);
        lines[i] = '';
        if (closing) break;
      }
    }
  }
  return lines.join('\n');
}

function clean(value: string, limit: number): string {
  // 代入の置換より先に処理する。**Password:** の末尾の ** は値ではない。
  const masked = redactCredentials(maskCredentialFields(value.trim()), 'report').text;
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

function cleanEvent(event: ReportEvent, published = false): ReportEvent {
  const result = clean(event.result, Infinity);
  const lines = published
    ? (event.questionLines ?? questionLines(event.result, true))
    : questionLines(result);
  return { ...event, title: clean(event.title, Infinity), result, questionLines: lines };
}

class ReportError extends Error {}

async function optionalFile(path: string): Promise<string | undefined> {
  try {
    if (!(await lstat(path)).isFile()) throw new ReportError('通常ファイル以外は読み込めません');
    return await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

async function replace(path: string, text: string): Promise<void> {
  const tmp = path + '.' + randomUUID();
  await writeFile(tmp, text, { flag: 'wx', mode: 0o600 });
  try {
    await rename(tmp, path);
  } finally {
    await rm(tmp, { force: true });
  }
}

function readFigures(text: string | undefined): Figure[] {
  if (text === undefined) return [];
  const value: unknown = JSON.parse(text);
  if (!Array.isArray(value)) throw new ReportError('finish.jsonは配列で指定してください');
  return value.map((item: unknown) => {
    if (
      !item ||
      typeof item !== 'object' ||
      !('title' in item) ||
      typeof item.title !== 'string' ||
      !('description' in item) ||
      typeof item.description !== 'string'
    )
      throw new ReportError('仕上げの見出しまたは説明がありません');
    const figure: Figure = {
      title: clean(item.title, 200),
      description: clean(item.description, 8000),
    };
    if ('image' in item) {
      if (
        typeof item.image !== 'string' ||
        !/^data:image\/(?:png|jpeg|webp);base64,[a-zA-Z0-9+/]+=*$/u.test(item.image)
      )
        throw new ReportError('仕上げ画像は埋め込みのPNG・JPEG・WebPに限ります');
      figure.image = item.image;
    }
    return figure;
  });
}

function isReportEvent(value: unknown): value is ReportEvent {
  if (!value || typeof value !== 'object') return false;
  const event = value as Partial<ReportEvent>;
  return (
    [event.id, event.title, event.result, event.at].every((s) => typeof s === 'string') &&
    (event.questionLines === undefined ||
      (Array.isArray(event.questionLines) &&
        event.questionLines.every(
          (line, i, lines) =>
            Number.isSafeInteger(line) && line >= 0 && line > (lines[i - 1] ?? -1),
        ))) &&
    (event.doneCount === undefined ||
      (Number.isSafeInteger(event.doneCount) && event.doneCount >= 0)) &&
    (event.runFinished === undefined || typeof event.runFinished === 'boolean') &&
    (event.requestOmitted === undefined || typeof event.requestOmitted === 'boolean')
  );
}

function isChange(value: unknown): value is Change {
  return (
    !!value &&
    typeof value === 'object' &&
    (!('queuedAt' in value) || Number.isSafeInteger(value.queuedAt)) &&
    'summary' in value &&
    typeof value.summary === 'string' &&
    'events' in value &&
    Array.isArray(value.events) &&
    value.events.length > 0 &&
    value.events.every(isReportEvent)
  );
}

function readSource(text: string | undefined): Source | undefined {
  if (text === undefined) return undefined;
  const source = JSON.parse(text) as Source;
  if (
    !isChange(source) ||
    typeof source.prepared !== 'string' ||
    typeof source.generation !== 'string' ||
    !/^[0-9a-f-]{36}$/u.test(source.generation)
  )
    throw new ReportError('生成元の記録を読み取れません');
  return source;
}

const queuedFile = /^queued-[0-9a-f-]{36}\.json$/u;

async function hasReport(dir: string): Promise<boolean> {
  try {
    return (await readdir(dir)).some(
      (name) => name === 'source.json' || name === 'pending.json' || queuedFile.test(name),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

async function readQueue(dir: string) {
  const files = (await readdir(dir)).filter((name) => queuedFile.test(name));
  const changes: Change[] = [];
  for (const file of files) {
    const text = await optionalFile(join(dir, file));
    const batch: unknown = text && JSON.parse(text);
    if (!Array.isArray(batch) || !batch.length || !batch.every(isChange))
      throw new ReportError('保存待ちの記録を読み取れません');
    changes.push(...batch);
  }
  // UUIDの列挙順には意味がない。既存の報告は並べ替えず、今回の未反映分だけを復元する。
  // 旧版のファイルには受付時刻がないので、先頭の完了日時を使う。
  const order = (change: Change) =>
    change.queuedAt ?? (Date.parse(change.events[0]?.at ?? '') || 0) * 1000;
  changes.sort((a, b) => order(a) - order(b));
  return { files, changes };
}

// 閲覧ファイルを削除した後、新しい報告に以前の図解を取り込まない。
export async function finishName(dir: string): Promise<string> {
  const source = readSource(await optionalFile(join(dir, 'source.json')));
  if (!source) throw new ReportError('生成元がありません');
  return 'finish-' + source.generation + '.json';
}

export class HtmlReports {
  private readonly queue = new SerialQueue();
  // 保存先自体が使えない場合だけ直近の変更をメモリで預かる。
  private pending: { id: string; change: Change }[] = [];
  private epoch = 0;
  private requestEpoch = 0;
  private lastQueuedAt = 0;
  // 対応表の書き込みが失敗しても、引き継ぎ先のIDで別の報告を作らない。
  private readonly pendingLinks = new Map<string, { from: string; existingOnly: boolean }>();

  constructor(
    readonly root: string,
    readonly skill: string,
    readonly enabled: () => boolean,
    readonly includeRequest: () => boolean,
    private readonly warn: (reason: string) => void,
  ) {}

  captureTurn() {
    const epoch = this.epoch;
    const requestEpoch = this.requestEpoch;
    const enabled = this.enabled();
    const include = enabled && this.includeRequest();
    return {
      enabled: () => enabled && epoch === this.epoch && this.enabled(),
      includeRequest: () => include && requestEpoch === this.requestEpoch && this.includeRequest(),
    };
  }

  omitActiveRequests(): void {
    this.requestEpoch++;
  }

  cancelPending(): void {
    this.epoch++;
    this.pending = [];
  }

  private async resolveSession(key: string, seen = new Set<string>()): Promise<string> {
    // 引き継ぎが連続したときも、経路上で解決した各セッションの未保存分を合流させる。
    const id = await this.resolveLink(key, seen);
    for (const pending of this.pending) {
      if (pending.id === 'session:' + key) pending.id = id;
    }
    return id;
  }

  private async resolveLink(key: string, seen: Set<string>): Promise<string> {
    const parent = this.pendingLinks.get(key);
    if (parent) {
      if (seen.has(key)) throw new ReportError('報告の引き継ぎ先が循環しています');
      seen.add(key);
      const id = await this.resolveSession(parent.from, seen);
      // OFF中の引き継ぎでは既存の報告だけをつなぐ。読み取り失敗時は判定自体をやり直す。
      if (parent.existingOnly && !(await hasReport(join(this.root, id)))) {
        this.pendingLinks.delete(key);
        return key;
      }
      try {
        await mkdir(this.root, { recursive: true, mode: 0o700 });
        await replace(join(this.root, key + '.link'), id);
        this.pendingLinks.delete(key);
      } catch {
        this.warn('報告IDの保存に失敗しました。ウィンドウを閉じる前に再試行してください');
      }
      return id;
    }
    const id = await optionalFile(join(this.root, key + '.link'));
    if (id === undefined) return key;
    if (!/^[a-f0-9]{64}$/u.test(id)) throw new ReportError('報告IDを確認できません');
    return id;
  }

  session(provider: string, id: string): Promise<string> {
    return this.queue.enqueue(() => this.resolveSession(sessionKey(provider, id)));
  }

  link(from: string, to: string): void {
    if (from === to) return;
    const existingOnly = !this.enabled();
    void this.queue
      .enqueue(async () => {
        this.pendingLinks.set(to, { from, existingOnly });
        await this.resolveSession(to);
      })
      .catch(() => this.warn('引き継ぎ先に報告IDを保存できませんでした'));
  }

  // 終了時はキューを空にして、メモリにしかない記録も一度だけ保存をやり直す。
  async flush(): Promise<void> {
    await this.queue.enqueue(async () => {
      for (const key of this.pendingLinks.keys()) {
        try {
          await this.resolveSession(key);
        } catch {
          this.warn('引き継ぎ元の報告IDを読み取れませんでした');
        }
      }
    });
    for (const id of new Set(this.pending.map((entry) => entry.id))) {
      if (id.startsWith('session:'))
        await this.update(id.slice('session:'.length), undefined, true);
      else await this.update(id);
    }
  }

  update(key: string, change?: Change, chat = false): Promise<void> {
    const epoch = this.epoch;
    return this.queue
      .enqueue(async () => {
        if (!this.enabled() || epoch !== this.epoch) return;
        if (change) {
          // 同じミリ秒に受け付けた変更にも、ホスト内で単調増加する順番を付ける。
          this.lastQueuedAt = Math.max(Date.now() * 1000, this.lastQueuedAt + 1);
          this.pending.push({
            id: chat ? 'session:' + key : key,
            change: { ...change, queuedAt: this.lastQueuedAt },
          });
          if (this.pending.length > 64) {
            this.pending.shift();
            this.warn('保存に失敗した記録が64件を超えたため、最も古い未保存分を保持できません');
          }
        }
        const id = chat ? await this.resolveSession(key) : key;
        if (epoch !== this.epoch) return;
        const changes = this.pending.filter((p) => p.id === id).map((p) => p.change);
        const dir = join(this.root, id);
        await mkdir(dir, { recursive: true, mode: 0o700 });
        if (!(await lstat(dir)).isDirectory()) throw new ReportError('保存先を確認できません');
        // 別の窓が生成中でも、ロック待ちの前に今回の結果を永続化する。
        if (!this.enabled() || epoch !== this.epoch) return;
        if (changes.length) {
          await replace(join(dir, 'queued-' + randomUUID() + '.json'), JSON.stringify(changes));
          this.pending = this.pending.filter((p) => p.id !== id);
        }
        await withFileLock(
          join(dir, '.lock'),
          async () => {
            if (!this.enabled() || epoch !== this.epoch) return;
            const batch = await readQueue(dir);
            if (change && !batch.files.length) return; // 別の窓が取り込み済み
            await this.publish(dir, batch.changes, epoch, async () => {
              for (const file of batch.files) await rm(join(dir, file), { force: true });
            });
          },
          { keepLiveOwner: true },
        );
      })
      .catch((error: unknown) => {
        this.warn(
          error instanceof ReportError
            ? error.message
            : '保存先の権限と生成元・仕上げ用JSONの形式を確認してください',
        );
      });
  }

  private async publish(
    dir: string,
    changes: Change[],
    epoch: number,
    saved: () => Promise<void>,
  ): Promise<void> {
    const sourcePath = join(dir, 'source.json');
    const htmlPath = join(dir, 'report.html');
    const current = await optionalFile(htmlPath);
    const previous = current === undefined ? null : hash(current);
    // 生成に失敗した場合は未反映の記録を残し、Reload後も同じ内容から再試行する。
    const staging = join(dir, 'pending.json');
    const pending = readSource(await optionalFile(staging));
    const published = readSource(await optionalFile(sourcePath));
    if (previous !== null && previous !== published?.prepared && previous !== pending?.prepared) {
      throw new ReportError(
        '外部で編集されたreport.htmlを保持しました。変更を退避してから再試行してください',
      );
    }
    const source =
      previous === null
        ? pending?.previous === null
          ? pending
          : undefined
        : (pending ?? published);
    // 旧版で伏せられなかった値を次の版に転記しない。未反映分も同じ処理を通す。
    const events = (source?.events ?? []).map((event) => cleanEvent(event, true));
    const ids = new Set(events.map((e) => e.id));
    let latest = events.reduce<ReportEvent | undefined>(latestEvent, undefined);
    let summary = clean(source?.summary ?? '', Infinity);
    let added = false;
    for (const change of changes) {
      for (const event of change.events) {
        if (ids.has(event.id)) continue;
        events.push(cleanEvent(event));
        ids.add(event.id);
        added = true;
        if (latestEvent(latest, event) === event) {
          summary = clean(change.summary, Infinity);
          latest = event;
        }
      }
    }
    if (!events.length) throw new ReportError('次の作業完了時に報告を作成します');
    if (!pending && changes.length && !added && previous === source?.prepared) {
      await saved();
      return;
    }
    if (epoch !== this.epoch || !this.enabled()) return;
    const generation = source?.generation ?? randomUUID();
    const next: Source = { events, summary, previous, generation, prepared: '' };
    // 前回のHTML置換後、生成元の確定前に終了していた場合。
    if (pending && previous === pending.prepared) await rename(staging, sourcePath);
    await replace(staging, JSON.stringify(next));
    await saved();
    const template = await optionalFile(join(this.skill, 'assets', 'report.src.html'));
    if (!template)
      throw new ReportError('CODEX_HOMEのskillsにhtml-report-templateを導入し、再試行してください');
    const figures = readFigures(await optionalFile(join(dir, 'finish-' + generation + '.json')));
    let rendered: string;
    try {
      rendered = renderReport(template, events, summary, figures);
    } catch {
      throw new ReportError(
        'html-report-templateの雛形が非対応です。READMEの「HTML報告を自動更新する」で対応版を確認してください',
      );
    }
    const prepared = hash(rendered);
    if (epoch !== this.epoch || !this.enabled()) return;
    await replace(staging, JSON.stringify({ ...next, prepared }));
    if (epoch !== this.epoch || !this.enabled()) return;
    if ((await optionalFile(htmlPath)) !== current)
      throw new ReportError('生成中にHTMLが変更されました');
    if (epoch !== this.epoch || !this.enabled()) return;
    await replace(htmlPath, rendered);
    await rename(staging, sourcePath);
  }
}

let active: HtmlReports | undefined;
export function configureHtmlReports(reports: HtmlReports): void {
  active = reports;
}

export async function flushHtmlReports(): Promise<void> {
  await active?.flush();
}

export function htmlReportEnabled(): boolean {
  return active?.enabled() === true;
}

// 送信後に依頼文の保存をONにしても、過去の依頼には適用しない。
export function captureHtmlReportTurn() {
  const reports = active;
  const turn = reports?.captureTurn();
  return {
    enabled: () => active === reports && turn?.enabled() === true,
    includeRequest: () => active === reports && turn?.includeRequest() === true,
  };
}

export function linkReportSession(
  fromProvider: string,
  fromId: string,
  toProvider: string,
  toId: string,
): void {
  if (fromId && toId) active?.link(sessionKey(fromProvider, fromId), sessionKey(toProvider, toId));
}

// 共通画面は履歴の再配信と実送信を区別する。Claudeは通常タブ側で記録する。
export function beginConversationReport(
  provider: 'codex' | 'antigravity',
  sessionId: string,
  text: string,
) {
  if (!active?.enabled() || text.trimStart().startsWith('[HTML報告の仕上げ]')) return undefined;
  const { enabled, includeRequest } = captureHtmlReportTurn();
  const request = includeRequest() ? text : '';
  // Codexは進捗と回答を別のitemで送る。古いitemの完了が遅れても最後の回答を保つ。
  const messages = new Map<string, { text: string; excluded: boolean }>();
  let last: { text: string; excluded: boolean } | undefined;
  function message(id: string) {
    if (!enabled()) {
      messages.clear();
      last = undefined;
      return;
    }
    const existing = messages.get(id);
    if (existing) return existing;
    last = { text: '', excluded: false };
    messages.set(id, last);
    return last;
  }
  return {
    discardProgress() {
      messages.clear();
      last = undefined;
    },
    append(chunk: string, id = '') {
      // ACPで先頭の断片だけにIDがある場合、続きも同じ本文に含める。
      const item = provider === 'antigravity' && !id && last && enabled() ? last : message(id);
      if (item && !item.excluded) item.text += chunk;
    },
    setMessage(id: string, body: string, excluded: boolean) {
      const item = message(id);
      if (!item) return;
      item.excluded ||= excluded;
      if (item.excluded || body) item.text = item.excluded ? '' : body;
    },
    complete(turnId: string) {
      if (!enabled() || !last || last.excluded || endsWithUserQuestion(last.text.trim())) return;
      reportChat({
        provider,
        sessionId,
        turnId,
        request: includeRequest() ? request : '',
        response: last.text,
      });
    },
  };
}

export function reportChat(input: {
  provider: string;
  sessionId: string;
  turnId: string;
  request: string;
  response: string;
}): void {
  if (
    !htmlReportEnabled() ||
    !input.sessionId ||
    !input.response.trim() ||
    input.request.trimStart().startsWith('[HTML報告の仕上げ]')
  )
    return;
  const key = sessionKey(input.provider, input.sessionId);
  const result = clean(input.response, 6000);
  const includeRequest = active?.includeRequest() === true && !!input.request.trim();
  void active?.update(
    key,
    {
      events: [
        {
          id: 'chat:' + hash(key + input.turnId),
          title: includeRequest ? clean(input.request, 1200) : clean(result, 80),
          requestOmitted: !includeRequest,
          result,
          at: new Date().toISOString(),
        },
      ],
      summary: clean(result, 500),
    },
    true,
  );
}

export function reportRun(runId: string, events: readonly ReportEvent[], summary: string): void {
  if (!htmlReportEnabled()) return;
  void active?.update(runReportId(runId), {
    events: events.map((e) => ({
      ...e,
      id: hash(e.id),
      title: clean(e.title, 300),
      result: clean(e.result, 8000),
    })),
    summary: clean(summary, 4000),
  });
}
