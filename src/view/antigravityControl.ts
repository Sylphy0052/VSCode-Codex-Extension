import type { ListControlOutcome } from '../antigravity/listControl';
import type { Logger } from '../log';
import { parseAttachmentInputs } from '../provider/attachments';
import type { CapabilitiesView } from '../provider/capabilities';
import {
  sanitizeCapabilitiesView,
  sanitizeCapabilityReason,
} from '../provider/capabilitiesSanitize';
import { CITATION_ELSEWHERE_ERROR, hasCitationMarker } from '../provider/sharedReferences';
import type { McAntigravityControl, McRemovedCitation } from '../webview/missionControl/protocol';
import { parseSessionRoots } from '../session/rootGrants';
import { parseAutoModelRequest } from './autoModel';
import { isCompactThresholdPercent } from './compactThreshold';

/**
 * Mission Controlの一覧からAntigravityのタブを操作する要求の受け口（Issue #2654）。
 *
 * CodexとClaudeの操作（`sessionControlMessage.ts`）とは別の要求にして、対応する操作だけを型に出す。
 * ここで知らない操作は断り、ほかのCLIの処理へは渡さない。
 */

/** 会話のID・設定の値・操作IDの長さの上限。どれも実際の値より十分長い。 */
const MAX_ID_LENGTH = 256;

export const INVALID = '操作の指定が正しくありません';

const OUTCOME_MESSAGES: Record<ListControlOutcome, string | undefined> = {
  sent: '指示を送りました',
  queued: '応答中のため、待ち行列へ入れました',
  interrupting: '応答を止めています。止まったら、この指示を次の1件として送ります',
  done: undefined,
};

export function isId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value !== '' &&
    value.length <= MAX_ID_LENGTH &&
    !/[\r\n]/u.test(value)
  );
}

/** 要求を確かめる。受けられないときは理由の文を返す。 */
export function parseAntigravityControl(
  message: Record<string, unknown>,
): McAntigravityControl | string {
  const { threadId, cwd, action } = message;
  if (!isId(threadId) || typeof cwd !== 'string' || cwd === '') return INVALID;
  const target = { threadId, cwd };
  switch (action) {
    case 'reveal':
    case 'interrupt':
      return { ...target, action };
    case 'changeSetting': {
      const { setting, value } = message;
      if (setting === 'autoModel') {
        const request = value === null ? null : parseAutoModelRequest(value);
        return request === undefined ? INVALID : { ...target, action, setting, value: request };
      }
      if (setting === 'compactThreshold')
        return value === null || isCompactThresholdPercent(value)
          ? { ...target, action, setting, value }
          : INVALID;
      if (setting === 'roots') {
        const roots = parseSessionRoots(value);
        return roots === undefined ? INVALID : { ...target, action, setting, value: roots };
      }
      if ((setting !== 'model' && setting !== 'mode') || !isId(value)) return INVALID;
      return { ...target, action, setting, value };
    }
    case 'send': {
      const { text, model, mode, operationId, sendMode } = message;
      if (typeof text !== 'string' || typeof model !== 'string' || typeof mode !== 'string')
        return INVALID;
      if (!isId(operationId)) return INVALID;
      if (sendMode !== undefined && sendMode !== 'wait' && sendMode !== 'interrupt') return INVALID;
      if (text.trim() === '') return '指示が空です';
      const attachments =
        message.attachments === undefined ? [] : parseAttachmentInputs(message.attachments);
      if (attachments === undefined)
        return '添付の枚数か大きさが上限を超えているか、画像として読めません。外すか、添付し直してください';
      return {
        ...target,
        action,
        text,
        model,
        mode,
        operationId,
        ...(sendMode === 'interrupt' ? { sendMode } : {}),
        ...(attachments.length === 0 ? {} : { attachments }),
      };
    }
    default:
      return 'Antigravityの会話では使えない操作です';
  }
}

/** ブラウザーから受けてよい操作か。自動で承認する範囲を決める実行モードは変えさせない。 */
export function isBrowserAntigravityControlAllowed(message: Record<string, unknown>): boolean {
  switch (message.action) {
    case 'reveal':
    case 'interrupt':
    case 'send':
      return true;
    case 'changeSetting':
      // 自動選択（Issue #2426）と自動圧縮のしきい値（Issue #2720）は、Claude Code・Codexの会話と
      // 同じくブラウザーからも変えられる。
      // 追加するリポジトリ（Issue #2420）は読み書きの範囲を広げるので、Claude Code・Codexと同じく断る
      return (
        message.setting === 'model' ||
        message.setting === 'autoModel' ||
        message.setting === 'compactThreshold'
      );
    default:
      return false;
  }
}

/** 送信前の引用の照合で送らなかったときの応答の追加分（Issue #2416）。 */
export interface McCitationResult {
  /** 使えない引用を外した下書き。指示欄をこれに置き換える。 */
  citationDraft?: string | undefined;
  citationsRemoved?: McRemovedCitation[] | undefined;
}

/** 引用のために送信を断るときの例外。外した下書きも画面へ返す（Issue #2716）。 */
export class CitationRefusedError extends Error {
  constructor(
    message: string,
    readonly citation: McCitationResult = {},
  ) {
    super(message);
  }
}

/**
 * 送る直前に本文の引用を照合し、CLIへ送る本文を返す（Issue #2716）。送れないときは
 * `CitationRefusedError`にする。
 */
export type PrepareSend = (text: string) => string;

/** 照合する手段が無いときの`PrepareSend`。引用の印がある本文は断る。 */
export const refuseCitations: PrepareSend = (text) => {
  if (hasCitationMarker(text)) throw new CitationRefusedError(CITATION_ELSEWHERE_ERROR);
  return text;
};

/**
 * タブを操作する側（`AntigravityChats`）。断るときは理由の文で例外にする。`prepareSend`は、
 * 初めて届いた送信でだけ呼ぶ（届き直しは送らないので、1回目の結果を返す）。
 */
export type AntigravityControlPort = (
  request: McAntigravityControl,
  prepareSend: PrepareSend,
) => Promise<{ outcome: ListControlOutcome; isRepeat: boolean }>;

/** 要求を確かめてタブへ渡し、画面へ返す応答を作る。ログには指示の本文を書かない。 */
export async function runAntigravityControl(
  message: Record<string, unknown>,
  control: AntigravityControlPort,
  log: Pick<Logger, 'info' | 'warn'>,
  prepareSend: PrepareSend = refuseCitations,
): Promise<
  { ok: true; message: string | undefined } | ({ ok: false; error: string } & McCitationResult)
> {
  const request = parseAntigravityControl(message);
  if (typeof request === 'string') {
    log.warn(`Mission Control: Antigravityの操作を断った（${request}）`);
    return { ok: false, error: request };
  }
  const name = `${request.action}、会話${request.threadId.slice(0, 8)}`;
  try {
    const { outcome, isRepeat } = await control(request, prepareSend);
    log.info(
      `Mission Control: Antigravityの操作を受け付けた（${name}、${outcome}${isRepeat ? '、同じ送信の2回目' : ''}）`,
    );
    return { ok: true, message: OUTCOME_MESSAGES[outcome] };
  } catch (e: unknown) {
    const error = e instanceof Error ? e.message : String(e);
    if (e instanceof CitationRefusedError) {
      // 理由の文には資料の題名が入るので、ログには書かない
      log.warn(`Mission Control: Antigravityの操作を断った（${name}）: 引用を送れない`);
      return { ok: false, error, ...e.citation };
    }
    log.warn(`Mission Control: Antigravityの操作を断った（${name}）: ${error}`);
    return { ok: false, error };
  }
}

/** 会話で使えるスキル・MCPを照会する側（`AntigravityChats`）。断るときは理由の文で例外にする。 */
export type AntigravityCapabilitiesPort = (target: {
  threadId: string;
  cwd: string;
}) => Promise<CapabilitiesView>;

/** スキル・MCPの照会（Issue #2404）を確かめてタブへ渡し、画面へ返す応答を作る。 */
export async function runAntigravityCapabilities(
  message: Record<string, unknown>,
  port: AntigravityCapabilitiesPort,
  log: Pick<Logger, 'warn'>,
): Promise<{ ok: true; capabilities: CapabilitiesView } | { ok: false; error: string }> {
  const { threadId, cwd } = message;
  if (!isId(threadId) || typeof cwd !== 'string' || cwd === '')
    return { ok: false, error: INVALID };
  try {
    return { ok: true, capabilities: sanitizeCapabilitiesView(await port({ threadId, cwd })) };
  } catch (e: unknown) {
    const error = sanitizeCapabilityReason(e instanceof Error ? e.message : String(e));
    log.warn(
      `Mission Control: Antigravityのスキル・MCPを照会できなかった（会話${threadId.slice(0, 8)}）: ${error}`,
    );
    return { ok: false, error: `使えるスキル・ツールを取り寄せられませんでした: ${error}` };
  }
}
