import {
  base64Bytes,
  formatSize,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENT_DATA_URL_CHARS,
  MAX_ATTACHMENTS,
  MAX_TOTAL_BYTES,
  MAX_TOTAL_DATA_URL_CHARS,
} from './attachments';

/**
 * 容量超過で送れなかった指示を、外す添付を選んで送り直す（Issue #2402）。
 *
 * 判定は送る前に画面側で行う。超えていれば何も送らないので「元の送信は未受理」が確定し、
 * 送り直しても二重に届かない。上限の値はホストの`AttachmentBox`・`parseAttachmentInputs`と
 * 同じ定数から作る（片方だけ直して「画面では通ったのに送れない」状態にしない）。
 */

/** 送り先のCLI。 */
export type AttachmentProvider = 'claude' | 'codex' | 'antigravity';

export interface AttachmentLimits {
  /** 1回に添えられる枚数。 */
  count: number;
  /** 1枚の大きさ（バイト）。 */
  perFileBytes: number;
  /** 合計の大きさ（バイト）。 */
  totalBytes: number;
  /** 伝送の上限: 1枚のデータURLの長さ。 */
  perFileChars: number;
  /** 伝送の上限: データURLの合計の長さ。 */
  totalChars: number;
}

/**
 * CLIごとの上限。Claude CodeとCodexは同じ`AttachmentBox`を通り、Antigravityのチャットタブも
 * 同じ箱で追加時に断るので、今は3つとも同じ値になる。CLIごとに変わったらここだけ直す。
 */
export function attachmentLimits(_provider: AttachmentProvider): AttachmentLimits {
  return {
    count: MAX_ATTACHMENTS,
    perFileBytes: MAX_ATTACHMENT_BYTES,
    totalBytes: MAX_TOTAL_BYTES,
    perFileChars: MAX_ATTACHMENT_DATA_URL_CHARS,
    totalChars: MAX_TOTAL_DATA_URL_CHARS,
  };
}

/** 送り直しの対象になる添付1件。`id`は指示欄の中で変わらない。 */
export interface RetryItem {
  id: string;
  name: string;
  dataUrl: string;
}

/** 送れなかった指示。送った時点の本文・添付の並び・指示欄の版を持つ。 */
export interface PendingSend {
  sendId: string;
  text: string;
  items: readonly RetryItem[];
  /** 送った時点の指示欄の版。送り直す前に版が進んでいたら古い計画として扱う。 */
  revision: string;
}

export interface AttachmentSize {
  id: string;
  name: string;
  bytes: number;
  /** データURLとして読めず、長さから見積もった値か。 */
  estimated: boolean;
  /** 1枚の上限を超えているか。 */
  overLimit: boolean;
}

export interface RetryPlan {
  sendId: string;
  /** 残す添付の大きさ（指示欄の順）。 */
  sizes: AttachmentSize[];
  totalBytes: number;
  /** この選択なら送れるか。 */
  accepted: boolean;
  /** 送れない理由。`accepted`なら空。 */
  reasons: string[];
  /** 指示欄の版が送った時点から変わっていて、この計画では送れない。 */
  stale: boolean;
  /** 送り直す添付（指示欄の順）。 */
  keep: RetryItem[];
}

/** データURLの中身の大きさ。base64として読めなければ長さから見積もる。 */
export function dataUrlSize(dataUrl: string): { bytes: number; estimated: boolean } {
  const matched = /^data:[^;,]+;base64,([A-Za-z0-9+/]*={0,2})$/u.exec(dataUrl);
  if (matched?.[1] !== undefined) {
    return { bytes: base64Bytes(matched[1]), estimated: false };
  }
  return { bytes: Math.floor((dataUrl.length * 3) / 4), estimated: true };
}

/** 添付の並びが上限に収まるかを確かめる。送る前の判定と送り直しの判定で同じものを使う。 */
export function measureAttachments(
  items: readonly RetryItem[],
  limits: AttachmentLimits,
): { sizes: AttachmentSize[]; totalBytes: number; reasons: string[] } {
  const sizes = items.map((item) => {
    const { bytes, estimated } = dataUrlSize(item.dataUrl);
    return {
      id: item.id,
      name: item.name,
      bytes,
      estimated,
      overLimit: bytes > limits.perFileBytes || item.dataUrl.length > limits.perFileChars,
    };
  });
  const totalBytes = sizes.reduce((sum, s) => sum + s.bytes, 0);
  const totalChars = items.reduce((sum, item) => sum + item.dataUrl.length, 0);
  const reasons: string[] = [];
  if (items.length > limits.count) {
    reasons.push(
      `一度に送れるのは ${String(limits.count)} 枚までです（${String(items.length)} 枚）`,
    );
  }
  for (const s of sizes) {
    if (s.overLimit) {
      reasons.push(
        `${s.name}: 1枚あたり ${formatSize(limits.perFileBytes)} までです（${formatSize(s.bytes)}）`,
      );
    }
  }
  if (totalBytes > limits.totalBytes || totalChars > limits.totalChars) {
    reasons.push(
      `合計 ${formatSize(limits.totalBytes)} までです（${formatSize(totalBytes)} になります）`,
    );
  }
  return { sizes, totalBytes, reasons };
}

/**
 * 外す添付を選んだあとの送り直しの計画を作る。`keepIds`は残す添付のid。並びは元の指示欄の順を
 * 保つ（選んだ順にはしない。CLIへ渡る順が画面の並びと食い違わないように）。
 */
export function retryAttachments(
  pending: PendingSend,
  keepIds: ReadonlySet<string> | readonly string[],
  revision: string,
  limits: AttachmentLimits,
): RetryPlan {
  const keepSet = keepIds instanceof Set ? keepIds : new Set(keepIds as readonly string[]);
  const keep = pending.items.filter((item) => keepSet.has(item.id));
  const { sizes, totalBytes, reasons } = measureAttachments(keep, limits);
  const stale = revision !== pending.revision;
  if (stale) {
    reasons.unshift('送れなかった後に指示欄が変わりました。もう一度送信してください');
  }
  if (keep.length === 0 && pending.text.trim() === '') {
    reasons.push('本文が空なので、添付を1つ以上残してください');
  }
  return {
    sendId: pending.sendId,
    sizes,
    totalBytes,
    accepted: reasons.length === 0,
    reasons,
    stale,
    keep,
  };
}
