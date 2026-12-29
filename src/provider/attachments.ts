/**
 * 発言に添える画像。
 *
 * **一時ファイルは使わない**。CodexもClaude Codeも中身をそのまま受け取れることを
 * 実測で確かめてある（Codexは `image` のデータURL、Claude Codeは `image` ブロックの
 * base64。どちらも32pxの赤い画像を送って「赤」と答えた）。パスを渡す形
 * （Codexの `localImage`）も通るが、貼り付けた画像には実体が無いので一度ファイルへ
 * 書くことになり、消す責任と、再開したセッションからパスが切れる問題を抱える。
 * 中身を直接渡せば、貼付・ドロップ・ファイル選択が全部同じ経路になる。
 *
 * 代わりに履歴（Codexのrollout、Claude Codeのtranscript）へbase64がそのまま残るため、
 * 枚数と大きさに上限を設けて膨らみを抑える。
 */

export interface Attachment {
  /** 画面で見分けるためのid。取り消しの指定にも使う。 */
  id: string;
  /** 表示名。ファイル名か、貼り付けたものなら既定の名前。 */
  name: string;
  /** `image/png` など。 */
  mediaType: string;
  /** 中身のbase64（データURLの接頭辞を含まない）。 */
  data: string;
  /** 元データのバイト数。 */
  bytes: number;
  /**
   * 範囲を選んだ添付（Issue #2341）の、選ぶ前の中身。拡張機能側に残すだけで、CLIへは送らない。
   */
  original?: Pick<Attachment, 'mediaType' | 'data' | 'bytes'>;
  /** 何を送って何を送らないかの表示。`original`があるときだけ持つ。 */
  note?: string;
}

/** 画面で選んだ範囲（Issue #2341）。大きさはすべてピクセル。 */
export interface AttachmentRegion {
  /** 元の画像の大きさ。 */
  sourceWidth: number;
  sourceHeight: number;
  /** 切り抜いた範囲の大きさ（縮小の前）。 */
  cropWidth: number;
  cropHeight: number;
  /** 縮小の倍率。 */
  scale: 1 | 0.5;
}

/** 受け付ける形式。ここに無いものは弾く。 */
export const SUPPORTED_MEDIA_TYPES = [
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
] as const;

/**
 * ドロップを受け取れなかったときに画面へ出す理由（issue #241）。
 *
 * Webviewから届く種類だけを文言に変える。**知らない値では何も返さない**
 * （Webviewは信用できない入力元なので、通知の文言をあちら側に作らせない）。
 *
 * 理由を出すこと自体に切り分けの意味もある。ドロップがWebviewまで届いていれば
 * どれかが出るため、何も出ないときはVS Code本体が横取りしていると分かる。
 */
export function dropRejectionReason(kind: unknown): string | undefined {
  if (kind === 'notImage') {
    return 'ドロップされたファイルに画像がありませんでした';
  }
  if (kind === 'pathOnly') {
    // ホストは会話に出てきたパスしか読まない（imageRefs.ts）。VS Codeのエクスプローラーや
    // 他のツリーからのドラッグはパスだけを載せてくるため、この経路では受け取れない
    return 'VS Code内からのドラッグには対応していません。「画像」ボタンかCtrl+Vで添えてください';
  }
  if (kind === 'empty') {
    return 'ドロップされた内容にファイルがありませんでした';
  }
  return undefined;
}

/** 1枚の上限。 */
export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
/** 1回の送信に添えられる合計。 */
export const MAX_TOTAL_BYTES = 10 * 1024 * 1024;
/** 1回の送信に添えられる枚数。 */
export const MAX_ATTACHMENTS = 5;

/**
 * データURLを添付にする。
 *
 * 受け付けられないものは理由を返す。**画面へ出すのは理由のほうで、黙って捨てない**
 * （貼ったのに何も起きない状態を作らないため）。
 */
export function parseDataUrl(
  id: string,
  name: string,
  dataUrl: string,
): { attachment: Attachment } | { reason: string } {
  const matched = /^data:([^;,]+);base64,(.*)$/su.exec(dataUrl);
  const mediaType = matched?.[1];
  const data = matched?.[2];
  if (mediaType === undefined || data === undefined || data === '') {
    return { reason: '画像として読み取れませんでした' };
  }
  if (!isSupported(mediaType)) {
    return { reason: `${mediaType} は送れません（png / jpeg / gif / webp のみ）` };
  }
  const bytes = base64Bytes(data);
  if (bytes > MAX_ATTACHMENT_BYTES) {
    return {
      reason: `1枚あたり ${formatSize(MAX_ATTACHMENT_BYTES)} までです（${formatSize(bytes)}）`,
    };
  }
  return { attachment: { id, name, mediaType, data, bytes } };
}

/** すでに添えているものへ足せるか。足せないなら理由を返す。 */
export function checkRoom(existing: readonly Attachment[], next: Attachment): string | undefined {
  if (existing.length >= MAX_ATTACHMENTS) {
    return `一度に送れるのは ${MAX_ATTACHMENTS} 枚までです`;
  }
  const total = existing.reduce((sum, a) => sum + a.bytes, 0) + next.bytes;
  if (total > MAX_TOTAL_BYTES) {
    return `合計 ${formatSize(MAX_TOTAL_BYTES)} までです（${formatSize(total)} になります）`;
  }
  return undefined;
}

/** 画像の1辺として受け付ける上限。表示の文へ載る値を抑えるためだけの上限。 */
const MAX_IMAGE_SIDE = 100_000;

/** 画面から届いた範囲を確かめる。画面の値は信用しないので、形と大小が合わなければ`undefined`。 */
export function parseAttachmentRegion(value: unknown): AttachmentRegion | undefined {
  if (typeof value !== 'object' || value === null) {
    return undefined;
  }
  const { sourceWidth, sourceHeight, cropWidth, cropHeight, scale } = value as Record<
    string,
    unknown
  >;
  const isSide = (n: unknown, max: number): n is number =>
    typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= max;
  if (
    !isSide(sourceWidth, MAX_IMAGE_SIDE) ||
    !isSide(sourceHeight, MAX_IMAGE_SIDE) ||
    !isSide(cropWidth, sourceWidth) ||
    !isSide(cropHeight, sourceHeight) ||
    (scale !== 1 && scale !== 0.5)
  ) {
    return undefined;
  }
  return { sourceWidth, sourceHeight, cropWidth, cropHeight, scale };
}

/** 選んだ範囲を、送る大きさと送らない割合の文にする。 */
export function describeAttachmentRegion(region: AttachmentRegion): string {
  const { sourceWidth, sourceHeight, cropWidth, cropHeight, scale } = region;
  const side = (n: number): string => String(Math.max(1, Math.round(n * scale)));
  const isCropped = cropWidth < sourceWidth || cropHeight < sourceHeight;
  const action =
    isCropped && scale !== 1
      ? 'に切り抜き、縮小して送る'
      : isCropped
        ? 'に切り抜いて送る'
        : scale === 1
          ? 'を送る'
          : 'に縮小して送る';
  const outside = 1 - (cropWidth * cropHeight) / (sourceWidth * sourceHeight);
  // 少しでも落とすなら「0%」と出さず、少しでも送るなら「100%」と出さない
  const excluded = isCropped
    ? `、範囲外の${String(Math.min(99, Math.max(1, Math.round(outside * 100))))}%は送らない`
    : '';
  return `${side(cropWidth)}×${side(cropHeight)}${action}（元は${String(sourceWidth)}×${String(sourceHeight)}${excluded}）`;
}

/**
 * 発言に添えて読み込ませるCodexのskill（issue #1451）。`skills/list`が返す名前とSKILL.mdのパス。
 */
export interface CodexSkillInput {
  name: string;
  path: string;
}

export type CodexSkillSelection = CodexSkillInput | readonly CodexSkillInput[];

/**
 * Codexの `turn/start` へ渡す `input`。
 *
 * `UserInput` はタグ付きunionで、画像はデータURLを `url` に入れる形が通る（実測）。
 * テキストは画像の後に置く。画像を見てから指示を読ませたいため。skillはテキストの後に
 * `{type:'skill', name, path}`で足すと、skillの一覧を外したスレッドでも中身が注入される（実測）。
 */
export function buildCodexInput(
  text: string,
  attachments: readonly Attachment[],
  skill?: CodexSkillSelection,
): unknown[] {
  const input: unknown[] = attachments.map((a) => ({
    type: 'image',
    url: toDataUrl(a),
  }));
  input.push({ type: 'text', text });
  for (const selected of skill === undefined ? [] : 'path' in skill ? [skill] : skill) {
    input.push({ type: 'skill', name: selected.name, path: selected.path });
  }
  return input;
}

/**
 * Claude Codeの `user` メッセージへ渡す `content`。
 *
 * 画像ブロックは `{ type: 'image', source: { type: 'base64', media_type, data } }`（実測）。
 */
export function buildClaudeContent(text: string, attachments: readonly Attachment[]): unknown[] {
  const content: unknown[] = attachments.map((a) => ({
    type: 'image',
    source: { type: 'base64', media_type: a.mediaType, data: a.data },
  }));
  content.push({ type: 'text', text });
  return content;
}

/** 画面へ渡す形。base64そのものは重いので、サムネイル用のデータURLだけ作る。 */
export function toDataUrl(attachment: Attachment): string {
  return `data:${attachment.mediaType};base64,${attachment.data}`;
}

/** バイト数を読める形にする。 */
export function formatSize(bytes: number): string {
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
  }
  if (bytes >= 1024) {
    return `${Math.round(bytes / 1024)}KB`;
  }
  return `${bytes}B`;
}

/**
 * 画面の外（Mission Control・別ウィンドウの要求ファイル）から届く添付1件（Issue #2158）。
 * 中身の判定（形式・大きさ）は受け取った会話の`AttachmentBox.add`が持つ。
 */
export interface AttachmentInput {
  name: string;
  dataUrl: string;
}

/** 添付の表示名の長さの上限。ファイル名として十分な長さ。 */
const MAX_ATTACHMENT_NAME_CHARS = 255;
/** データURLの接頭辞（`data:image/webp;base64,`）に見込む長さ。 */
const DATA_URL_PREFIX_ALLOWANCE = 64;
/** 1枚のデータURLの長さの上限。base64は元の4/3倍になる。 */
export const MAX_ATTACHMENT_DATA_URL_CHARS =
  Math.ceil((MAX_ATTACHMENT_BYTES * 4) / 3) + DATA_URL_PREFIX_ALLOWANCE;
/** 1回の送信に載るデータURLの合計の長さの上限。 */
export const MAX_TOTAL_DATA_URL_CHARS =
  Math.ceil((MAX_TOTAL_BYTES * 4) / 3) + DATA_URL_PREFIX_ALLOWANCE * MAX_ATTACHMENTS;

/**
 * 外から届いた添付の並びを形と長さだけで確かめる（Issue #2158）。
 *
 * 信頼境界の外（webview・共有ディレクトリの要求ファイル）から来る値なので、`AttachmentBox`へ
 * 渡す前に、枚数と長さの上限で弾く。上限は`AttachmentBox`と同じ値から作る（ここを通っても
 * 形式違いなどで`AttachmentBox`が断ることはある）。合わなければ`undefined`。
 */
export function parseAttachmentInputs(value: unknown): AttachmentInput[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_ATTACHMENTS) {
    return undefined;
  }
  const inputs: AttachmentInput[] = [];
  let total = 0;
  for (const item of value as unknown[]) {
    if (typeof item !== 'object' || item === null) {
      return undefined;
    }
    const { name, dataUrl } = item as Record<string, unknown>;
    if (
      typeof name !== 'string' ||
      name.length > MAX_ATTACHMENT_NAME_CHARS ||
      typeof dataUrl !== 'string' ||
      !dataUrl.startsWith('data:') ||
      dataUrl.length > MAX_ATTACHMENT_DATA_URL_CHARS
    ) {
      return undefined;
    }
    total += dataUrl.length;
    if (total > MAX_TOTAL_DATA_URL_CHARS) {
      return undefined;
    }
    inputs.push({ name, dataUrl });
  }
  return inputs;
}

/** 画面へ渡す1件。base64はサムネイルの表示に要るのでデータURLで載せる。 */
export interface AttachmentView {
  id: string;
  name: string;
  /** `1.2MB` のような表示用の大きさ。 */
  size: string;
  dataUrl: string;
  /** 範囲を選んだ添付の、送る内容と送らない内容（Issue #2341）。全体を送るときは無い。 */
  note?: string;
}

/**
 * 送信前の添付を1画面ぶん抱える。
 *
 * 上限の判定をここ1か所に置く。画面側にも同じ規則を書くと、片方だけ直したときに
 * 「サムネイルは出たのに送れない」状態になる。
 */
export class AttachmentBox {
  private items: Attachment[] = [];
  private nextId = 1;

  /** 受け付けられなければ理由を返す。 */
  add(name: string, dataUrl: string): { attachment: Attachment } | { reason: string } {
    const parsed = parseDataUrl(`att-${this.nextId}`, name, dataUrl);
    if ('reason' in parsed) {
      return parsed;
    }
    const full = checkRoom(this.items, parsed.attachment);
    if (full !== undefined) {
      return { reason: full };
    }
    this.nextId += 1;
    this.items = [...this.items, parsed.attachment];
    return parsed;
  }

  remove(id: string): void {
    this.items = this.items.filter((a) => a.id !== id);
  }

  /**
   * 添付の中身を、選んだ範囲の画像へ差し替える（Issue #2341）。元の中身は{@link reset}で戻せる。
   * 受け付けられなければ理由を返し、添付は変えない。
   */
  select(id: string, dataUrl: string, region: AttachmentRegion): { reason: string } | undefined {
    const current = this.items.find((a) => a.id === id);
    if (current === undefined) {
      return { reason: '添付が見つかりません（送信か取り消しの後です）' };
    }
    const parsed = parseDataUrl(id, current.name, dataUrl);
    if ('reason' in parsed) {
      return parsed;
    }
    const { mediaType, data, bytes } = current.original ?? current;
    return this.swap({
      ...parsed.attachment,
      original: { mediaType, data, bytes },
      note: describeAttachmentRegion(region),
    });
  }

  /** 範囲を選んだ添付を、選ぶ前の中身へ戻す。 */
  reset(id: string): { reason: string } | undefined {
    const current = this.items.find((a) => a.id === id);
    if (current?.original === undefined) {
      return undefined;
    }
    return this.swap({ id, name: current.name, ...current.original });
  }

  /** 同じidの添付を入れ替える。合計の上限を超えるなら変えない。 */
  private swap(next: Attachment): { reason: string } | undefined {
    const full = checkRoom(
      this.items.filter((a) => a.id !== next.id),
      next,
    );
    if (full !== undefined) {
      return { reason: full };
    }
    this.items = this.items.map((a) => (a.id === next.id ? next : a));
    return undefined;
  }

  clear(): void {
    this.items = [];
  }

  get list(): readonly Attachment[] {
    return this.items;
  }

  /** 送信用に取り出して空にする。送ったものが残り続けないようにする。 */
  take(): Attachment[] {
    const taken = this.items;
    this.items = [];
    return taken;
  }

  /** 送信に失敗したものを戻す。取り出したまま失わないようにする。 */
  restore(items: readonly Attachment[]): void {
    this.items = [...items, ...this.items];
  }

  snapshot(): AttachmentView[] {
    return this.items.map((a) => ({
      id: a.id,
      name: a.name,
      size: formatSize(a.bytes),
      dataUrl: toDataUrl(a),
      ...(a.note === undefined ? {} : { note: a.note }),
    }));
  }
}

function isSupported(mediaType: string): boolean {
  return (SUPPORTED_MEDIA_TYPES as readonly string[]).includes(mediaType);
}

/** base64の長さから元のバイト数を出す。実データを持たずに大きさを測るため。 */
export function base64Bytes(data: string): number {
  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
  return Math.floor((data.length * 3) / 4) - padding;
}
