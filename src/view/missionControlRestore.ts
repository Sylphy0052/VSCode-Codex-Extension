/**
 * Mission Controlの会話から、会話とファイルをまとめて戻す（Issue #2429）。
 *
 * 画面から受けるのは発言のidと、確かめた内容の番号だけ。戻すファイルとハッシュは拡張が持つ。
 */

import type { Restorer, RestoreRef, RestoreReport } from '../restore/restorer';
import type { RestoreRequest, RestoreResult } from '../webview/missionControl/restoreProtocol';

export type RestorePort = Pick<Restorer, 'list' | 'preview' | 'apply'>;

function parseRequest(value: unknown): RestoreRequest {
  const r = (typeof value === 'object' && value !== null ? value : {}) as Record<string, unknown>;
  if (r.op === 'list') return { op: 'list' };
  if (r.op === 'preview' && typeof r.messageId === 'string')
    return { op: 'preview', messageId: r.messageId };
  if (r.op === 'apply' && typeof r.previewId === 'string')
    return { op: 'apply', previewId: r.previewId };
  throw new Error('復元の操作を読み取れませんでした。');
}

export async function runRestoreRequest(
  restorer: RestorePort,
  ref: RestoreRef,
  request: unknown,
  report?: RestoreReport,
): Promise<RestoreResult> {
  const parsed = parseRequest(request);
  switch (parsed.op) {
    case 'list':
      return { kind: 'list', points: restorer.list(ref) };
    case 'preview':
      return { kind: 'preview', preview: await restorer.preview(ref, parsed.messageId) };
    case 'apply':
      return { kind: 'done', message: await restorer.apply(ref, parsed.previewId, report) };
  }
}
