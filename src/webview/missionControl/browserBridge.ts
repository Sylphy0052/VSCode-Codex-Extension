import { MAX_ATTACHMENT_BYTES, SUPPORTED_MEDIA_TYPES } from '../../provider/attachments';
import { SESSION_TARGET_PREFIX } from '../../orchestrator/sessionBridge';
import type { McAttachment, McTarget } from './protocol';
import { REPORT_URL_ERROR, type Bridge, type ReplyResult } from './bridge';
import type { NoteDockRaw, NoteDockRequest } from './noteDock';

/**
 * ブラウザー版Mission Control（Issue #2517）では、VS Codeのダイアログやクリップボードを使う
 * 操作をブラウザーの中で済ませる。ホスト側の許可表（`missionControlWebPolicy.ts`）はこれらを
 * 拒否するので、ここで送らずに完結させる。
 */
export function isBrowserMissionControl(scope: object): boolean {
  return (scope as { __missionControlBrowser?: unknown }).__missionControlBrowser === true;
}

function readAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
    reader.onerror = () => reject(reader.error ?? new Error('読み込めませんでした'));
    reader.readAsDataURL(file);
  });
}

/** ファイル選択を出し、選ばれたものを返す。閉じただけなら空。 */
function chooseFiles(doc: Document): Promise<File[]> {
  return new Promise((resolve) => {
    const input = doc.createElement('input');
    input.type = 'file';
    input.multiple = true;
    input.accept = SUPPORTED_MEDIA_TYPES.join(',');
    input.addEventListener('change', () => resolve([...(input.files ?? [])]), { once: true });
    input.addEventListener('cancel', () => resolve([]), { once: true });
    input.click();
  });
}

async function pickImages(doc: Document): Promise<ReplyResult> {
  const files = await chooseFiles(doc);
  const attachments: McAttachment[] = [];
  const skipped: string[] = [];
  for (const file of files) {
    if (!(SUPPORTED_MEDIA_TYPES as readonly string[]).includes(file.type)) {
      skipped.push(
        `${file.name}: ブラウザーから添えられるのは画像（png / jpeg / gif / webp）だけです`,
      );
      continue;
    }
    if (file.size > MAX_ATTACHMENT_BYTES) {
      skipped.push(`${file.name}: 1枚あたり5MBまでです`);
      continue;
    }
    try {
      attachments.push({ name: file.name, dataUrl: await readAsDataUrl(file) });
    } catch {
      skipped.push(`${file.name}: 読み込めませんでした`);
    }
  }
  return {
    ok: true,
    attachments,
    paths: [],
    message: skipped.length === 0 ? undefined : skipped.join('\n'),
  };
}

async function copyRef(nav: Navigator, to: McTarget): Promise<ReplyResult> {
  try {
    await nav.clipboard.writeText(
      `${SESSION_TARGET_PREFIX}${to.provider}:${to.windowId}:${to.threadId}`,
    );
    return { ok: true };
  } catch {
    return { ok: false, error: 'コピーできませんでした' };
  }
}

/** 配信の補助スクリプト（`webapp/public/mc-shim.js`）が置く、HTML報告のURLの取り寄せ。 */
type ReportUrlFetcher = (target: McTarget) => Promise<ReplyResult>;

async function reportUrl(scope: object | null, to: McTarget): Promise<ReplyResult> {
  const fetcher = (scope as { __missionControlReportUrl?: unknown } | null)
    ?.__missionControlReportUrl;
  if (typeof fetcher !== 'function') return { ok: false, error: REPORT_URL_ERROR };
  try {
    return await (fetcher as ReportUrlFetcher)({
      windowId: to.windowId,
      provider: to.provider,
      threadId: to.threadId,
    });
  } catch {
    return { ok: false, error: REPORT_URL_ERROR };
  }
}

const NOTEDOCK_ERROR = 'NoteDockを読み込めませんでした';

/** 配信の補助スクリプトが置く、NoteDockの取り寄せ（Issue #2519）。 */
async function noteDock(scope: object | null, request: NoteDockRequest): Promise<NoteDockRaw> {
  const fetcher = (scope as { __missionControlNoteDock?: unknown } | null)
    ?.__missionControlNoteDock;
  if (typeof fetcher !== 'function') return { ok: false, error: NOTEDOCK_ERROR };
  try {
    const result = (await (fetcher as (request: NoteDockRequest) => Promise<unknown>)(request)) as {
      ok?: unknown;
      data?: unknown;
      error?: unknown;
    } | null;
    if (result?.ok === true) return { ok: true, data: result.data };
    return {
      ok: false,
      error: typeof result?.error === 'string' ? result.error : NOTEDOCK_ERROR,
    };
  } catch {
    return { ok: false, error: NOTEDOCK_ERROR };
  }
}

/** ブラウザー用に、VS Codeに頼る操作を差し替えたBridgeを返す。 */
export function withBrowserOperations(bridge: Bridge, doc: Document, nav: Navigator): Bridge {
  return {
    ...bridge,
    browser: true,
    pickAttachments: () => pickImages(doc),
    copyRef: (to) => copyRef(nav, to),
    reportUrl: (to) => reportUrl(doc.defaultView, to),
    noteDock: (request) => noteDock(doc.defaultView, request),
    pickFolder: () =>
      Promise.resolve({ ok: false, error: 'ブラウザーでは一覧のフォルダから選んでください' }),
  };
}
