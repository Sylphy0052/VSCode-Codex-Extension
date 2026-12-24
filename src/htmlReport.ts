// Issue #2444。拡張ホストでのみ初期化し、タスクの状態保存や応答の終了を待たせない。
import { createHash, randomUUID } from 'node:crypto';
import { link, lstat, mkdir, readFile, readdir, rename, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { crc32, inflateSync } from 'node:zlib';
import {
  completedReportText,
  pendingReportQuestion,
  type ChatItem,
  type ReportMessage as Message,
} from './appserver/chatState';
import {
  exampleLines,
  latestEvent,
  questionLines,
  recordNotes,
  renderReport,
  type ReportEvent,
} from './htmlReportRender';
import { BOARD_KINDS, boardSections, type BoardSection } from './htmlReportBoardNotes';
import { withFileLock } from './util/keyedStateFile';
import { endsWithUserQuestion, lastProseLine } from './view/handoff';
import { SerialQueue } from './orchestrator/serialQueue';
import { cleanReportText as clean } from './htmlReportRedact';

interface Change {
  // 旧形式はYAMLのブロック記号だけが伏せ字になり、本文が残っている場合がある。
  redactionVersion?: 1 | 2 | 3;
  queuedAt?: number;
  events: readonly ReportEvent[];
  summary: string;
}

interface Source extends Change {
  // 生成元の保存後、HTMLを置き換える前に終了しても再試行できるよう両方を記録する。
  previous: string | null;
  // 公開途中で生成元が差し替わった場合、再試行でも上書きしない。
  previousSource?: string | null;
  generation: string;
  prepared: string;
  content?: string;
  figures?: Figure[];
  acceptedFinish?: string;
}

interface Figure {
  title: string;
  description: string;
  image?: string;
}

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const sessionKey = (provider: string, id: string) => hash(JSON.stringify([provider, id]));
export const runReportId = (id: string) => hash('run:' + id);

const BOARD_ITEM_MAX = 300;
const BOARD_SECTION_ITEMS_MAX = 30;

/**
 * 残りは回答の末尾に書かれやすい。本文を切り詰めるときは、伏せ字にした全文から先に取り出す。
 * 切り詰めない回答では、描画のときに本文から取り出せるため保存しない。
 */
function keepBoardSections(
  event: ReportEvent,
  stored: string,
  legacy: boolean,
): BoardSection[] | undefined {
  const full = event.boardSections ? '' : clean(event.result, Infinity, legacy);
  if (!event.boardSections && full === stored) return undefined;
  return (event.boardSections ?? boardSections(full, exampleLines(full))).map(
    ({ kind, items }) => ({
      kind,
      items: items
        .slice(0, BOARD_SECTION_ITEMS_MAX)
        .map((item) => clean(item, BOARD_ITEM_MAX, legacy)),
    }),
  );
}

// 保存待ちのファイルに書く前と、旧版からの再生成時で同じ項目を伏せる。
function cleanEvent(event: ReportEvent, legacy: boolean): ReportEvent {
  const chat = event.id.startsWith('chat:');
  const result = clean(event.result, chat ? 6000 : 8000, legacy);
  const title = clean(event.title, chat ? (event.requestOmitted ? 80 : 1200) : 300, legacy);
  if (event.runQuestions) {
    const runQuestions = event.runQuestions.map(({ section, value }) => ({
      section,
      value: clean(value, Infinity, legacy),
    }));
    return { ...event, title, result, runQuestions };
  }
  const rows = result.split('\n');
  const examples = chat
    ? (event.exampleLines ?? exampleLines(event.result)).filter((i) => i < rows.length)
    : undefined;
  const original = event.result.replace(/\r\n?|\u2028|\u2029/gu, '\n').split('\n');
  const incomplete = new Set(event.incompleteLines);
  const incompleteLines = rows.flatMap((row, i) =>
    incomplete.has(i) || row !== original[i]?.trimEnd() || row.endsWith('…（後略）') ? [i] : [],
  );
  const lines = event.questionLines?.length
    ? event.questionLines
    : questionLines(result, chat ? 'chat' : 'run', examples);
  const sections = chat ? keepBoardSections(event, result, legacy) : undefined;
  return {
    ...event,
    title,
    result,
    questionLines: lines,
    ...(sections && { boardSections: sections }),
    ...(examples && { exampleLines: examples, incompleteLines }),
  };
}

// 既存番号を先に予約する。表示から消えた行にも番号を残す。
function restoreEvents(source: Source | undefined): ReportEvent[] {
  if (!source) return [];
  if (source.redactionVersion === 3) return [...source.events];
  const before = source.events.map((event) =>
    event.runQuestions
      ? event
      : {
          ...event,
          questionLines: event.questionLines ?? questionLines(event.result, 'legacy'),
        },
  );
  const prior = new Map<string, NonNullable<ReportEvent['priorResolutions']>>();
  if (before[0]?.id.startsWith('chat:')) {
    // 版2で移行済みの宣言は、保存された制限に加えて旧版の曖昧さも確認する。
    const capture = (key: string, line: number, id: string) => {
      const resolutions = prior.get(key) ?? [];
      resolutions.push({ line, id });
      prior.set(key, resolutions);
    };
    if (source.redactionVersion !== 2) {
      recordNotes(before, 'chat', capture, true);
    } else {
      const migrated = before.filter((event) => event.priorResolutions);
      if (migrated.length) recordNotes(migrated, 'chat', capture, true);
      const checked = before.map((event) =>
        event.priorResolutions ? { ...event, priorResolutions: prior.get(event.id) ?? [] } : event,
      );
      prior.clear();
      recordNotes(checked, 'chat', capture);
    }
  }
  let count = 0;
  const events = before.map((event) => {
    const cleaned = cleanEvent(event, true);
    const start = event.questionStart ?? count + 1;
    const lines = event.questionLines ?? [];
    const size = event.runQuestions?.length ?? lines.length;
    count += size;
    if (event.runQuestions) return { ...cleaned, questionStart: start };
    const chat = event.id.startsWith('chat:');
    return {
      ...cleaned,
      questionStart: start,
      questionLines: lines,
      questionNumbers: event.questionNumbers ?? lines.map((_, i) => start + i),
      ...(chat && { priorResolutions: prior.get(event.id) ?? [] }),
    };
  });
  count = Math.max(count, nextQuestion(events) - 1);
  for (const event of events) {
    if (event.id.startsWith('chat:') || event.runQuestions) continue;
    const numbers = new Map(
      event.questionLines?.map((line, i) => [line, event.questionNumbers?.[i]]),
    );
    for (const line of questionLines(event.result, 'run')) {
      if (!numbers.has(line)) numbers.set(line, ++count);
    }
    event.questionLines = [...numbers.keys()].sort((a, b) => a - b);
    event.questionNumbers = event.questionLines.map((line) => numbers.get(line)!);
  }
  return events;
}

function nextQuestion(events: readonly ReportEvent[]) {
  let next = 1;
  for (const event of events) {
    if (event.questionNumbers) {
      for (const number of event.questionNumbers) next = Math.max(next, number + 1);
    } else {
      const size = event.runQuestions?.length ?? event.questionLines?.length ?? 0;
      next = Math.max(next, (event.questionStart ?? next) + size);
    }
  }
  return next;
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

// ロックに参加しない編集も検出する。退避後に同名ファイルが作られてもlinkは上書きしない。
const recoveryName =
  /^\.previous-(source\.json|pending\.json|report\.html|queued-[0-9a-f-]{36}\.json)-([0-9a-f]{64})-([0-9a-f]{64}|remove)-[0-9a-f-]{36}$/u;

function conflict(name: string) {
  return new ReportError(
    '生成中に' + name + 'が変更されました。外部編集と退避ファイルを確認してください',
  );
}

async function verifyFile(dir: string, name: string, expected: string | undefined) {
  if ((await optionalFile(join(dir, name))) !== expected) throw conflict(name);
}

// 退避直後の終了なら元に戻す。公開後の終了なら、公開済みの内容を照合して退避を解く。
async function recoverFiles(dir: string) {
  for (const file of await readdir(dir)) {
    const match = recoveryName.exec(file);
    const name = match?.[1];
    if (!match || !name) continue;
    const backup = join(dir, file);
    const path = join(dir, name);
    const original = await optionalFile(backup);
    if (original === undefined || hash(original) !== match[2]) throw conflict(name);
    const current = await optionalFile(path);
    if (current === undefined) await link(backup, path);
    else if (current !== original && hash(current) !== match[3]) throw conflict(name);
    await rm(backup);
  }
}

async function publishFile(dir: string, name: string, before: string | undefined, after?: string) {
  const path = join(dir, name);
  const tmp = path + '.' + randomUUID();
  const backup =
    before === undefined
      ? undefined
      : join(
          dir,
          '.previous-' +
            name +
            '-' +
            hash(before) +
            '-' +
            (after === undefined ? 'remove' : hash(after)) +
            '-' +
            randomUUID(),
        );
  await verifyFile(dir, name, before);
  if (before === after) return;
  if (after !== undefined) await writeFile(tmp, after, { flag: 'wx', mode: 0o600 });
  try {
    if (backup) {
      // リンクを作れない保存先では既存ファイルを移す前に停止する。
      if (after !== undefined) {
        const probe = tmp + '.link';
        await link(tmp, probe);
        await rm(probe);
      }
      await rename(path, backup);
      if ((await optionalFile(backup)) !== before) {
        // 退避した編集を元の場所に戻す。競合した場合は両方を残す。
        await link(backup, path);
        await rm(backup);
        throw conflict(name);
      }
    }
    if (after !== undefined) await link(tmp, path);
    await verifyFile(dir, name, after);
    if (backup) {
      if ((await optionalFile(backup)) !== before) throw conflict(name);
      await rm(backup);
    }
  } finally {
    if (after !== undefined) await rm(tmp, { force: true });
  }
}

// PNGは終端が残ったまま途中だけが破損することもある。展開量を制限する。
function validPng(bytes: Buffer) {
  if (bytes.length <= 45 || bytes.toString('hex', 0, 16) !== '89504e470d0a1a0a0000000d49484452')
    return false;
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  const depth = bytes.readUInt8(24);
  const channels = [1, 0, 3, 1, 2, 0, 4][bytes.readUInt8(25)];
  if (!width || !height || !channels || ![1, 2, 4, 8, 16].includes(depth)) return false;
  const data: Buffer[] = [];
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(offset);
    const end = offset + 8 + length;
    if (
      end + 4 > bytes.length ||
      crc32(bytes.subarray(offset + 4, end)) !== bytes.readUInt32BE(end)
    )
      return false;
    const type = bytes.toString('latin1', offset + 4, offset + 8);
    if (type === 'IDAT') data.push(bytes.subarray(offset + 8, end));
    if (type === 'IEND') {
      if (length || end + 4 !== bytes.length || !data.length) return false;
      const decoded = inflateSync(Buffer.concat(data), { maxOutputLength: 64 * 1024 * 1024 });
      if (bytes[28] === 1) return decoded.length > 0;
      const stride = 1 + Math.ceil((width * depth * channels) / 8);
      if (bytes[28] !== 0 || decoded.length !== height * stride) return false;
      for (let row = 0; row < decoded.length; row += stride) {
        if (decoded.readUInt8(row) > 4) return false;
      }
      return true;
    }
    offset = end + 4;
  }
  return false;
}

// data URIの宣言だけで採用しない。復号後の形式・終端も確認する。
function embeddedImage(value: string): boolean {
  const match = /^data:image\/(png|jpeg|webp);base64,([a-zA-Z0-9+/]+={0,2})$/u.exec(value);
  if (!match?.[2]) return false;
  const bytes = Buffer.from(match[2], 'base64');
  if (
    bytes.length < 20 ||
    bytes.toString('base64').replace(/=+$/u, '') !== match[2].replace(/=+$/u, '')
  )
    return false;
  if (match[1] === 'png') return validPng(bytes);
  if (match[1] === 'jpeg')
    return (
      bytes.readUInt16BE(0) === 0xffd8 &&
      bytes[2] === 0xff &&
      bytes.includes(Buffer.from([0xff, 0xda])) &&
      bytes.readUInt16BE(bytes.length - 2) === 0xffd9
    );
  return (
    bytes.toString('latin1', 0, 4) === 'RIFF' &&
    bytes.readUInt32LE(4) === bytes.length - 8 &&
    bytes.toString('latin1', 8, 12) === 'WEBP' &&
    ['VP8 ', 'VP8L', 'VP8X'].includes(bytes.toString('latin1', 12, 16)) &&
    bytes.readUInt32LE(16) > 0 &&
    bytes.readUInt32LE(16) <= bytes.length - 20
  );
}

function readFigures(
  text: string | undefined,
  mode: 'candidate' | 'saved' | 'legacy' = 'candidate',
): Figure[] {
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
      title: mode === 'saved' ? item.title : clean(item.title, 200, mode === 'legacy'),
      description:
        mode === 'saved' ? item.description : clean(item.description, 8000, mode === 'legacy'),
    };
    if ('image' in item) {
      if (typeof item.image !== 'string' || !embeddedImage(item.image))
        throw new ReportError('仕上げ画像は埋め込みのPNG・JPEG・WebPに限ります');
      figure.image = item.image;
    }
    return figure;
  });
}

function isLineList(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.every(
      (line, i, lines) => Number.isSafeInteger(line) && line >= 0 && line > (lines[i - 1] ?? -1),
    )
  );
}

function isReportEvent(value: unknown): value is ReportEvent {
  if (!value || typeof value !== 'object') return false;
  const event = value as Partial<ReportEvent>;
  return (
    [event.id, event.title, event.result, event.at].every((s) => typeof s === 'string') &&
    (event.runQuestions === undefined ||
      (Array.isArray(event.runQuestions) &&
        event.runQuestions.every(
          (question) =>
            question &&
            (question.section === '残った指摘' || question.section === '未実測の場面') &&
            typeof question.value === 'string',
        ))) &&
    (event.questionStart === undefined ||
      (Number.isSafeInteger(event.questionStart) && event.questionStart > 0)) &&
    (event.questionLines === undefined || isLineList(event.questionLines)) &&
    (event.questionNumbers === undefined ||
      (Array.isArray(event.questionNumbers) &&
        event.questionNumbers.length === event.questionLines?.length &&
        event.questionNumbers.every((n) => Number.isSafeInteger(n) && n > 0))) &&
    (event.incompleteLines === undefined || isLineList(event.incompleteLines)) &&
    (event.priorResolutions === undefined ||
      (Array.isArray(event.priorResolutions) &&
        event.priorResolutions.every(
          (r) =>
            r &&
            Number.isSafeInteger(r.line) &&
            r.line >= 0 &&
            typeof r.id === 'string' &&
            /^Q\d+$/u.test(r.id),
        ))) &&
    (event.exampleLines === undefined || isLineList(event.exampleLines)) &&
    (event.doneCount === undefined ||
      (Number.isSafeInteger(event.doneCount) && event.doneCount >= 0)) &&
    (event.runFinished === undefined || typeof event.runFinished === 'boolean') &&
    (event.requestOmitted === undefined || typeof event.requestOmitted === 'boolean') &&
    (event.session === undefined ||
      (typeof event.session?.key === 'string' && typeof event.session.provider === 'string')) &&
    (event.boardSections === undefined ||
      (Array.isArray(event.boardSections) &&
        event.boardSections.every(
          (section) =>
            section &&
            BOARD_KINDS.includes(section.kind) &&
            Array.isArray(section.items) &&
            section.items.every((item) => typeof item === 'string'),
        )))
  );
}

function isChange(value: unknown): value is Change {
  return (
    !!value &&
    typeof value === 'object' &&
    (!('redactionVersion' in value) ||
      value.redactionVersion === 1 ||
      value.redactionVersion === 2 ||
      value.redactionVersion === 3) &&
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
  if (source.figures !== undefined)
    source.figures = readFigures(JSON.stringify(source.figures), 'saved');
  if (
    source.redactionVersion === 3 &&
    (!source.figures || !(source.previous === null || typeof source.previous === 'string'))
  )
    throw new ReportError('生成元の記録が不完全です');
  if (
    (source.redactionVersion === 2 || source.redactionVersion === 3) &&
    source.content !== finishContent(source)
  ) {
    throw new ReportError('生成元の外部編集を検出しました。元の記録に戻して再試行してください');
  }
  return source;
}

const queuedFile = /^queued-[0-9a-f-]{36}\.json$/u;

export async function reportDataFile(dir: string): Promise<string | undefined> {
  try {
    const files = (await readdir(dir, { withFileTypes: true }))
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name);
    return (
      ['pending.json', 'source.json'].find((name) => files.includes(name)) ??
      files.find((name) => queuedFile.test(name) || recoveryName.test(name))
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/**
 * 1つの会話の期間に入る、最後の会話の応答（Issue #2742）。引き継いだ会話は同じ報告を共有し、報告の
 * 項目は会話IDを持たないため、呼び出し側が期間を絞る。読むだけで、報告は書き換えない。報告が無ければ
 * `undefined`、あるのに読めなければ例外を投げる。
 */
export async function readReportAnswer(
  root: string,
  provider: string,
  sessionId: string,
  fromMs: number,
  toMs: number,
): Promise<string | undefined> {
  const key = sessionKey(provider, sessionId);
  const id = (await optionalFile(join(root, key + '.link'))) ?? key;
  if (!/^[a-f0-9]{64}$/u.test(id)) return undefined;
  const text =
    (await optionalFile(join(root, id, 'pending.json'))) ??
    (await optionalFile(join(root, id, 'source.json')));
  if (text === undefined) return undefined;
  let source: unknown;
  try {
    source = JSON.parse(text);
  } catch {
    // 解析の例外は本文の一部を引用するので、呼び出し側のログへ渡さない
    throw new ReportError('報告の記録を解析できません');
  }
  if (!isChange(source)) throw new ReportError('報告の記録の形が正しくありません');
  return source.events
    .filter((event) => event.id.startsWith('chat:'))
    .map((event) => ({ at: Date.parse(event.at), result: event.result }))
    .filter(({ at, result }) => at >= fromMs && at <= toMs && result.trim() !== '')
    .reduce<{ at: number; result: string } | undefined>(
      (last, event) => (last === undefined || event.at >= last.at ? event : last),
      undefined,
    )?.result;
}

async function readQueue(dir: string) {
  const files = (await readdir(dir)).filter((name) => queuedFile.test(name));
  const changes: Change[] = [];
  const originals = new Map<string, string>();
  for (const file of files) {
    const text = await optionalFile(join(dir, file));
    const batch: unknown = text && JSON.parse(text);
    if (
      !Array.isArray(batch) ||
      !batch.length ||
      !batch.every(isChange) ||
      batch.some((change: Change) => change.redactionVersion === 3 && change.queuedAt === undefined)
    )
      throw new ReportError('保存待ちの記録を読み取れません');
    if (text !== undefined) originals.set(file, text);
    changes.push(...batch);
  }
  // UUIDの列挙順には意味がない。既存の報告は並べ替えず、今回の未反映分だけを復元する。
  // 旧版のファイルには受付時刻がないので、先頭の完了日時を使う。
  const order = (change: Change) =>
    change.queuedAt ?? (Date.parse(change.events[0]?.at ?? '') || 0) * 1000;
  changes.sort((a, b) => order(a) - order(b));
  return { files, changes, originals };
}

interface FinishRequest {
  job: string;
  content: string;
  generation: string;
  prepared: string;
}

function finishContent(source: Source) {
  return hash(
    JSON.stringify([
      source.generation,
      source.events,
      source.summary,
      source.figures,
      source.acceptedFinish,
      ...(source.redactionVersion === 3 ? [3] : []),
    ]),
  );
}

// HTMLと生成元のどちらかだけが編集されたとき、控えに転記しない。
function sourceStamp(source: Source) {
  return '<!-- report-content ' + finishContent(source) + ' -->';
}

async function currentFinish(dir: string): Promise<FinishRequest | undefined> {
  const text = await optionalFile(join(dir, 'finish-request.json'));
  if (!text) return;
  const request = JSON.parse(text) as FinishRequest;
  if (typeof request?.job !== 'string' || !/^finish-[a-f0-9-]{36}$/u.test(request.job))
    throw new ReportError('仕上げの依頼を確認できません');
  return request;
}

async function publishedReport(dir: string) {
  const source = readSource(await optionalFile(join(dir, 'source.json')));
  const html = await optionalFile(join(dir, 'report.html'));
  if (
    !source ||
    source.redactionVersion !== 3 ||
    !html ||
    hash(html) !== source.prepared ||
    !html.endsWith(sourceStamp(source)) ||
    (await readdir(dir)).some(
      (name) => name === 'pending.json' || recoveryName.test(name) || queuedFile.test(name),
    )
  ) {
    throw new ReportError(
      '報告の移行・更新が完了していません。外部編集がある場合は退避し、再試行してください',
    );
  }
  return { source, html };
}

// 手動の仕上げには公開済みの内容だけを渡す。依頼ごとに保存先を分ける。
export async function prepareFinish(dir: string) {
  if (!(await lstat(dir)).isDirectory()) throw new ReportError('保存先を確認できません');
  return withFileLock(
    join(dir, '.lock'),
    async () => {
      if (!(await lstat(dir)).isDirectory()) throw new ReportError('保存先を確認できません');
      const { source, html } = await publishedReport(dir);
      const job = 'finish-' + randomUUID();
      const folder = join(dir, job);
      const request: FinishRequest = {
        job,
        generation: source.generation,
        prepared: source.prepared,
        content: finishContent(source),
      };
      await mkdir(folder, { mode: 0o700 });
      const snapshot = JSON.stringify({ events: source.events, summary: source.summary });
      const accepted = JSON.stringify(source.figures ?? []);
      await replace(join(folder, 'report.html'), html);
      await replace(join(folder, 'source.json'), snapshot);
      await replace(join(folder, 'accepted.json'), accepted);
      await replace(join(dir, 'finish-request.json'), JSON.stringify(request));
      return {
        folder,
        async current() {
          const { source: latest } = await publishedReport(dir);
          return (
            latest.generation === request.generation &&
            latest.prepared === request.prepared &&
            finishContent(latest) === request.content &&
            (await currentFinish(dir))?.job === job &&
            (await lstat(folder)).isDirectory() &&
            (await optionalFile(join(folder, 'source.json'))) === snapshot &&
            (await optionalFile(join(folder, 'accepted.json'))) === accepted &&
            (await optionalFile(join(folder, 'report.html'))) === html
          );
        },
      };
    },
    { keepLiveOwner: true },
  );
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
      if (parent.existingOnly && !(await reportDataFile(join(this.root, id)))) {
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
            change: {
              redactionVersion: 3,
              queuedAt: this.lastQueuedAt,
              events: change.events.map((event) => cleanEvent(event, false)),
              summary: clean(change.summary, chat ? 500 : 4000),
            },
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
            await recoverFiles(dir);
            const batch = await readQueue(dir);
            if (change && !batch.files.length) return; // 別の窓が取り込み済み
            await this.publish(dir, batch.changes, epoch, async () => {
              for (const [file, original] of batch.originals)
                await publishFile(dir, file, original);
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
    const pendingText = await optionalFile(staging);
    let sourceText = await optionalFile(sourcePath);
    const pending = readSource(pendingText);
    const published = readSource(sourceText);
    const recoveredSource =
      pending?.previousSource === undefined
        ? pendingText
        : JSON.stringify({ ...pending, previousSource: undefined });
    const sourceDigest = () => (sourceText === undefined ? null : hash(sourceText));
    if (
      pending &&
      pending.previousSource !== undefined &&
      recoveredSource !== sourceText &&
      pending.previousSource !== sourceDigest()
    ) {
      throw conflict('source.json');
    }
    const verifyPublished = async () => {
      await verifyFile(dir, 'source.json', sourceText);
      await verifyFile(dir, 'report.html', current);
    };
    if (previous !== null && previous !== published?.prepared && previous !== pending?.prepared) {
      throw new ReportError(
        '外部で編集されたreport.htmlを保持しました。変更を退避してから再試行してください',
      );
    }
    const matching = pending?.prepared === previous ? pending : published;
    if (
      current !== undefined &&
      (matching?.redactionVersion === 2 || matching?.redactionVersion === 3) &&
      !current.endsWith(sourceStamp(matching))
    ) {
      throw new ReportError('生成元とHTMLが一致しません。外部編集を退避して再試行してください');
    }
    const source =
      previous === null
        ? pending?.previous === null
          ? pending
          : undefined
        : (pending ?? published);
    // 旧版で伏せられなかった値を次の版に転記しない。未反映分も同じ処理を通す。
    const events = restoreEvents(source);
    const ids = new Set(events.map((e) => e.id));
    let latest = events.reduce<ReportEvent | undefined>(latestEvent, undefined);
    let summary =
      source?.redactionVersion === 3
        ? source.summary
        : clean(source?.summary ?? '', Infinity, true);
    let nextNumber = nextQuestion(events);
    let added = false;
    for (const change of changes) {
      for (const event of change.events) {
        if (ids.has(event.id)) continue;
        const incoming = change.redactionVersion === 3 ? event : cleanEvent(event, true);
        events.push({ ...incoming, questionStart: nextNumber });
        nextNumber += incoming.runQuestions?.length ?? incoming.questionLines?.length ?? 0;
        ids.add(event.id);
        added = true;
        if (latestEvent(latest, event) === event) {
          summary =
            change.redactionVersion === 3 ? change.summary : clean(change.summary, Infinity, true);
          latest = event;
        }
      }
    }
    if (!events.length) throw new ReportError('次の作業完了時に報告を作成します');
    if (
      !pending &&
      changes.length &&
      !added &&
      source?.redactionVersion === 3 &&
      previous === source.prepared
    ) {
      await saved();
      return;
    }
    if (epoch !== this.epoch || !this.enabled()) return;
    const generation = source?.generation ?? randomUUID();
    // 旧版の図は初回移行時だけ読み、以後は採用済みの内容を生成元と一緒に確定する。
    const figures =
      source?.redactionVersion === 3
        ? (source.figures ?? [])
        : source?.figures
          ? readFigures(JSON.stringify(source.figures), 'legacy')
          : source && source.redactionVersion !== 2
            ? readFigures(await optionalFile(join(dir, 'finish-' + generation + '.json')), 'legacy')
            : [];
    const next: Source = {
      figures,
      ...(source?.acceptedFinish && { acceptedFinish: source.acceptedFinish }),
      redactionVersion: 3,
      events,
      summary,
      previous,
      generation,
      prepared: '',
    };
    // 前回のHTML置換後、生成元の確定前に終了していた場合。
    await verifyPublished();
    if (pending && previous === pending.prepared && recoveredSource !== undefined) {
      await verifyFile(dir, 'pending.json', pendingText);
      await publishFile(dir, 'source.json', sourceText, recoveredSource);
      sourceText = recoveredSource;
    }
    next.content = finishContent(next);
    const previousSource = sourceDigest();
    const staged = JSON.stringify({ ...next, previousSource });
    await publishFile(dir, 'pending.json', pendingText, staged);
    await saved();
    const template = await optionalFile(join(this.skill, 'assets', 'report.src.html'));
    if (!template)
      throw new ReportError('CODEX_HOMEのskillsにhtml-report-templateを導入し、再試行してください');
    try {
      const request = await currentFinish(dir);
      if (request && request.job !== source?.acceptedFinish && request.generation === generation) {
        const folder = join(dir, request.job);
        if (!(await lstat(folder)).isDirectory())
          throw new ReportError('仕上げの保存先を確認できません');
        const candidate = await optionalFile(join(folder, 'finish.json'));
        if (candidate !== undefined) {
          if (added || request.prepared !== previous || finishContent(next) !== request.content) {
            this.warn('仕上げ中に報告が変わりました。最新の報告で仕上げをやり直してください');
          } else {
            const proposed = readFigures(candidate);
            // 画像の構造検査だけでは全画素を復号できる保証がない。元の図も残す。
            const images = new Set(proposed.map((f) => f.image));
            const retained = figures.filter((f) => f.image && !images.has(f.image));
            next.figures = proposed.length ? [...retained, ...proposed] : figures;
            next.acceptedFinish = request.job;
          }
        }
      }
    } catch {
      this.warn(
        '仕上げの候補を読み取れません。採用済みの図を保持しました。仕上げ用JSONを確認してください',
      );
    }
    let rendered: string;
    try {
      next.content = finishContent(next);
      rendered =
        renderReport(template, events, summary, next.figures ?? figures) + sourceStamp(next);
    } catch {
      throw new ReportError(
        'html-report-templateの雛形が非対応です。READMEの「HTML報告を自動更新する」で対応版を確認してください',
      );
    }
    const prepared = hash(rendered);
    if (epoch !== this.epoch || !this.enabled()) return;
    await verifyPublished();
    const ready = JSON.stringify({ ...next, prepared, previousSource });
    await publishFile(dir, 'pending.json', staged, ready);
    await verifyPublished();
    if (epoch !== this.epoch || !this.enabled()) return;
    await publishFile(dir, 'report.html', current, rendered);
    await verifyFile(dir, 'pending.json', ready);
    await verifyFile(dir, 'report.html', rendered);
    await publishFile(dir, 'source.json', sourceText, JSON.stringify({ ...next, prepared }));
    await publishFile(dir, 'pending.json', ready);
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

// phaseがない旧版の回答は従来通り扱う。
export function excludeReportMessage(item: ChatItem): boolean {
  return (
    item.reportQuestion === true ||
    item.codexMessageKind === 'asyncQuestion' ||
    item.codexMessageKind === 'commentary'
  );
}

export function reportAnswer<T extends Message>(items: readonly T[]): T | undefined {
  if (items.some((item) => item.reportQuestion || item.codexMessageKind === 'asyncQuestion'))
    return;
  const answers = items.filter(
    (item) =>
      item.reportFinalText !== undefined ||
      item.codexMessageKind === 'finalAnswer' ||
      item.codexMessageKind === 'answering',
  );
  const completed = answers.filter(
    (item) => item.reportFinalized || item.reportFinalText !== undefined,
  );
  if (answers.length && !completed.length) return;
  if (completed.length > 1) return;
  const candidate = completed[0];
  if (candidate)
    return candidate.reportFinalText === undefined
      ? candidate
      : { ...candidate, text: candidate.reportFinalText };
  const last = items.at(-1);
  if (!last || last.codexMessageKind === 'commentary') return;
  return last.reportLegacyText === undefined ? last : { ...last, text: last.reportLegacyText };
}

// 報告では完了後の操作案内を許す。自動引き継ぎの判定は変えない。
export function reportWaitsForReply(text: string) {
  return (
    endsWithUserQuestion(text.trim()) &&
    !/(?:再起動|再読み込み|リロード)してください[。．]?$/u.test(lastProseLine(text.trim()))
  );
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
  const messages = new Map<string, Message>();
  let last: Message | undefined;
  function message(id: string) {
    if (!enabled()) {
      messages.clear();
      last = undefined;
      return;
    }
    const existing = messages.get(id);
    if (existing) return existing;
    last = { text: '' };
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
      if (
        item &&
        !item.reportFinalized &&
        !item.reportQuestion &&
        item.codexMessageKind !== 'commentary'
      )
        item.text += chunk;
    },
    setMessage(update: ChatItem) {
      const item = message(update.id);
      if (!item) return;
      const question = pendingReportQuestion(item, update);
      if (question !== undefined) {
        item.reportQuestionText = question;
        delete item.reportFinalText;
        delete item.reportLegacyText;
      } else {
        delete item.reportQuestionText;
        Object.assign(item, completedReportText(item));
      }
      item.reportQuestion = question !== undefined;
      if (update.codexMessageKind) item.codexMessageKind = update.codexMessageKind;
      item.reportFinalized = update.reportFinalized === true;
      if (item.codexMessageKind === 'commentary') item.text = '';
      else if (update.text) item.text = update.text;
    },
    complete(turnId: string) {
      const answer = provider === 'codex' ? reportAnswer([...messages.values()]) : last;
      if (!enabled() || !answer || reportWaitsForReply(answer.text)) return;
      reportChat({
        provider,
        sessionId,
        turnId,
        request: includeRequest() ? request : '',
        response: answer.text,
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
  const includeRequest = active?.includeRequest() === true && !!input.request.trim();
  void active?.update(
    key,
    {
      events: [
        {
          id: 'chat:' + hash(key + input.turnId),
          session: { key: key.slice(0, 16), provider: input.provider },
          title: includeRequest ? input.request : input.response,
          requestOmitted: !includeRequest,
          result: input.response,
          at: new Date().toISOString(),
        },
      ],
      summary: input.response,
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
    })),
    summary,
  });
}
